import { createChildLogger } from '@aws-github-runner/aws-powertools-util';

import type { ScaleSetReconcileRequest } from '../../../../scale-set';
import type { Ec2RunnerResourceOperations } from '../runners';
import type { CreateEc2ScaleSetProviderInput } from './configuration';
import type { OwnedEc2Runner } from './inventory';
import { retainUnknown, throwIfAborted, type MutableReconcileState } from './reconcile';
import { errorDetails } from './scale-up';

const logger = createChildLogger('ec2-scale-set');

// The controller writes the runner name, the GitHub runner ID and the state in one
// request, and it publishes the registration only after that. So an instance with none
// of the three has no registration. Any one of them means that the registration may be
// in use.
function hasNoRegistration(runner: OwnedEc2Runner): boolean {
  return (
    runner.githubRunnerId === undefined &&
    runner.runnerName === undefined &&
    (runner.scaleSetState === undefined || runner.scaleSetState === 'provisioning')
  );
}

function isPastBootTimeout(runner: OwnedEc2Runner, bootTimeoutMinutes: number, now: number): boolean {
  const launchTime = runner.launchTime?.getTime();
  // An unknown or invalid launch time gives NaN, and the comparison is then false.
  return now - (launchTime ?? Number.NaN) >= bootTimeoutMinutes * 60_000;
}

/**
 * Terminates the instances that have no registration after the boot time limit, and
 * returns the other instances. A controller that stops between the launch and the
 * registration leaves such instances. They can never take a job.
 *
 * A failed termination is not an error of the reconcile, because the lane can still
 * serve jobs. The next reconcile tries again.
 */
export async function terminateUnregisteredRunners(
  input: CreateEc2ScaleSetProviderInput,
  runners: readonly OwnedEc2Runner[],
  request: ScaleSetReconcileRequest,
  state: MutableReconcileState,
  runnerOperations: Ec2RunnerResourceOperations,
  now: number,
): Promise<OwnedEc2Runner[]> {
  const remaining: OwnedEc2Runner[] = [];

  for (const runner of runners) {
    if (!hasNoRegistration(runner) || !isPastBootTimeout(runner, request.bootTimeoutMinutes, now)) {
      remaining.push(runner);
      continue;
    }

    const { instanceId, launchTime } = runner;
    const details = { groupRunnerConfig: input.runnerConfigName, instanceId, launchTime };
    try {
      await runnerOperations.terminate(instanceId);
      state.currentRunners--;
      state.actions.terminated++;
      logger.warn('scale_set_ec2_unregistered_runner_terminated', details);
    } catch (error) {
      throwIfAborted(request.signal, error);
      retainUnknown(state, instanceId);
      remaining.push(runner);
      logger.error('scale_set_ec2_unregistered_runner_termination_failed', {
        ...details,
        ...errorDetails(error),
      });
    }
  }

  return remaining;
}
