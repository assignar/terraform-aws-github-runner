import type { ScaleSetReconcileRequest, ScaleSetRunnerState } from '../../../../scale-set';
import type { Ec2RunnerResourceOperations } from '../runners';
import type { CreateEc2ScaleSetProviderInput } from './configuration';
import {
  indexRunnerStates,
  isBusyState,
  isFinishedState,
  isSafeScaleDownState,
  matchingRunnerState,
  type OwnedEc2Runner,
} from './inventory';
import { retainUnknown, safeError, throwIfAborted, type MutableReconcileState } from './reconcile';

async function terminateKnownIdleRunner(
  runner: OwnedEc2Runner,
  githubState: ScaleSetRunnerState,
  request: ScaleSetReconcileRequest,
  state: MutableReconcileState,
  runnerOperations: Ec2RunnerResourceOperations,
): Promise<boolean> {
  let removalResult;
  try {
    removalResult = await request.removeRunner({
      runnerId: githubState.runnerId,
      runnerName: githubState.runnerName,
      scaleSetId: githubState.scaleSetId,
      signal: request.signal,
    });
  } catch (error) {
    throwIfAborted(request.signal, error);
    state.errors.push(
      safeError('remove_runner', error, { runnerName: githubState.runnerName, resourceId: runner.instanceId }),
    );
    retainUnknown(state, runner.instanceId);
    return false;
  }

  if (removalResult.status === 'retained_busy') {
    state.actions.retainedBusy++;
    return false;
  }
  if (removalResult.status !== 'removed') {
    retainUnknown(state, runner.instanceId);
    return false;
  }

  try {
    await runnerOperations.terminate(runner.instanceId);
    state.currentRunners--;
    state.actions.terminated++;
    return true;
  } catch (error) {
    throwIfAborted(request.signal, error);
    state.errors.push(
      safeError('terminate', error, { runnerName: githubState.runnerName, resourceId: runner.instanceId }),
    );
    retainUnknown(state, runner.instanceId);
    return false;
  }
}

export async function scaleDown(
  input: CreateEc2ScaleSetProviderInput,
  runners: readonly OwnedEc2Runner[],
  count: number,
  request: ScaleSetReconcileRequest,
  state: MutableReconcileState,
  runnerOperations: Ec2RunnerResourceOperations,
): Promise<void> {
  const runnerStateIndex = indexRunnerStates(request.runnerStates, input.scaleSetId);
  const candidates: { runner: OwnedEc2Runner; githubState: ScaleSetRunnerState }[] = [];

  for (const runner of runners) {
    const githubState = matchingRunnerState(runner, runnerStateIndex, input.scaleSetId);
    const hasContradictoryState = runner.runnerName !== undefined && runnerStateIndex.byName.has(runner.runnerName);
    if (!githubState) {
      if (
        !hasContradictoryState &&
        request.busyRunners === 0 &&
        runner.githubRunnerId !== undefined &&
        runner.runnerName !== undefined
      ) {
        candidates.push({
          runner,
          githubState: {
            runnerId: runner.githubRunnerId,
            runnerName: runner.runnerName,
            scaleSetId: input.scaleSetId,
            status: 'unknown',
            busy: false,
            lifecycle: 'unknown',
          },
        });
      } else {
        retainUnknown(state, runner.instanceId);
      }
    } else if (isBusyState(githubState)) {
      state.actions.retainedBusy++;
    } else if (isSafeScaleDownState(githubState)) {
      candidates.push({ runner, githubState });
    } else {
      retainUnknown(state, runner.instanceId);
    }
  }

  // A scale-set runner takes one job. A finished runner cannot serve a queued
  // job, so remove finished runners before runners that can.
  candidates.sort((left, right) => {
    const finishedOrder = Number(isFinishedState(right.githubState)) - Number(isFinishedState(left.githubState));
    if (finishedOrder !== 0) return finishedOrder;
    const launchOrder = (right.runner.launchTime?.getTime() ?? 0) - (left.runner.launchTime?.getTime() ?? 0);
    return launchOrder || left.runner.instanceId.localeCompare(right.runner.instanceId);
  });

  let remaining = count;
  for (const candidate of candidates) {
    if (remaining === 0) break;
    request.signal.throwIfAborted();
    const terminated = await terminateKnownIdleRunner(
      candidate.runner,
      candidate.githubState,
      request,
      state,
      runnerOperations,
    );
    // GitHub removes a finished runner by itself, so its removal here often
    // stays unconfirmed. It is still part of the excess: do not terminate a
    // runner that can take a job in its place.
    if (terminated || isFinishedState(candidate.githubState)) remaining--;
  }
}
