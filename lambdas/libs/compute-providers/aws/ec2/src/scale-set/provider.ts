import { EC2Client } from '@aws-sdk/client-ec2';
import { SSMClient } from '@aws-sdk/client-ssm';

import type { ScaleSetComputeProvider, ScaleSetReconcileResult } from '../../../../scale-set';
import { createEc2RunnerClient } from '../runners';
import {
  parseEc2ScaleSetProviderConfig,
  validateFactoryInput,
  type CreateEc2ScaleSetProviderInput,
  type Ec2ScaleSetProviderConfig,
} from './configuration';
import { finishedRunnerIds, listOwnedRunners, servingCapacity, type OwnedEc2Runner } from './inventory';
import {
  emptyState,
  finish,
  safeError,
  throwIfAborted,
  validateBootTimeout,
  validateBusyRunners,
  validateDesiredRunners,
} from './reconcile';
import { scaleDown } from './scale-down';
import { scaleUp } from './scale-up';
import { terminateUnregisteredRunners } from './unregistered';

export type { CreateEc2ScaleSetProviderInput, Ec2ScaleSetProviderConfig } from './configuration';
export { parseEc2ScaleSetProviderConfig } from './configuration';
export {
  EC2_GITHUB_RUNNER_ID_TAG,
  EC2_GITHUB_SCOPE_HASH_TAG,
  EC2_RUNNER_CONFIG_TAG,
  EC2_RUNNER_NAME_TAG,
  EC2_SCALE_SET_ID_TAG,
  EC2_SCALE_SET_STATE_TAG,
} from './inventory';

const RETAINED_CAPACITY_REPLACEMENT_SURGE = 1;

export interface Ec2ScaleSetProviderDependencies {
  ec2Client?: EC2Client;
  ssmClient?: SSMClient;
  now?: () => number;
}

function createClients(
  config: Ec2ScaleSetProviderConfig,
  dependencies: Ec2ScaleSetProviderDependencies,
  credentials?: CreateEc2ScaleSetProviderInput['credentials'],
) {
  return {
    ec2Client: dependencies.ec2Client ?? new EC2Client({ region: config.region, credentials }),
    ssmClient:
      dependencies.ssmClient ??
      new SSMClient({
        region: config.region,
        maxAttempts: 10,
        retryMode: 'adaptive',
        credentials,
      }),
  };
}

export function createEc2ScaleSetProvider(
  input: CreateEc2ScaleSetProviderInput,
  dependencies: Ec2ScaleSetProviderDependencies = {},
): ScaleSetComputeProvider {
  const normalizedInput = {
    ...input,
    configuration: parseEc2ScaleSetProviderConfig(input.configuration),
  };
  validateFactoryInput(normalizedInput);
  const clients = createClients(normalizedInput.configuration, dependencies, normalizedInput.credentials);
  const runnerClient = createEc2RunnerClient(clients.ec2Client);
  const now = dependencies.now ?? Date.now;
  const taggedInstanceIds = new Set<string>();

  return {
    async reconcile(request): Promise<ScaleSetReconcileResult> {
      request.signal.throwIfAborted();
      const validationError =
        validateDesiredRunners(request.desiredRunners) ??
        validateBusyRunners(request.busyRunners) ??
        validateBootTimeout(request.bootTimeoutMinutes);
      if (validationError) {
        const state = emptyState(0);
        state.errors.push(validationError);
        return finish(state, request.desiredRunners);
      }

      const runnerOperations = runnerClient.forRequest({ signal: request.signal });
      let ownedRunners: OwnedEc2Runner[];
      try {
        ownedRunners = await listOwnedRunners(normalizedInput, clients.ec2Client, request.signal);
      } catch (error) {
        throwIfAborted(request.signal, error);
        const state = emptyState(0);
        state.errors.push(safeError('list', error));
        return finish(state, request.desiredRunners);
      }

      const state = emptyState(ownedRunners.length);
      const reconcileTime = now();
      const ownedInstanceIds = new Set(ownedRunners.map(({ instanceId }) => instanceId));
      for (const instanceId of taggedInstanceIds) {
        if (!ownedInstanceIds.has(instanceId)) taggedInstanceIds.delete(instanceId);
      }
      // Do this before the count: an instance that can never take a job must not use a
      // replacement slot.
      ownedRunners = await terminateUnregisteredRunners(
        normalizedInput,
        ownedRunners,
        request,
        state,
        runnerOperations,
        taggedInstanceIds,
        reconcileTime,
      );
      const servingRunners = servingCapacity(normalizedInput, ownedRunners, request, state, reconcileTime);
      // A finished runner cannot take a queued job, and its instance shuts down
      // by itself. It does not cover a needed runner or use a replacement slot.
      const finishedIds = finishedRunnerIds(normalizedInput, ownedRunners, request);
      const availableRunnerCount = servingRunners.filter(({ instanceId }) => !finishedIds.has(instanceId)).length;

      if (availableRunnerCount < request.desiredRunners) {
        const capacityDeficit = request.desiredRunners - availableRunnerCount;
        const unfinishedRunnerCount = ownedRunners.length - finishedIds.size;
        const availableReplacementSlots = Math.max(
          0,
          request.desiredRunners + RETAINED_CAPACITY_REPLACEMENT_SURGE - unfinishedRunnerCount,
        );
        const launchCount = Math.min(capacityDeficit, availableReplacementSlots);
        if (launchCount > 0) {
          await scaleUp(
            normalizedInput,
            launchCount,
            request,
            state,
            runnerOperations,
            clients.ssmClient,
            taggedInstanceIds,
          );
        }
      } else if (servingRunners.length > request.desiredRunners) {
        await scaleDown(
          normalizedInput,
          servingRunners,
          servingRunners.length - request.desiredRunners,
          request,
          state,
          runnerOperations,
        );
      }

      return finish(state, request.desiredRunners);
    },
  };
}
