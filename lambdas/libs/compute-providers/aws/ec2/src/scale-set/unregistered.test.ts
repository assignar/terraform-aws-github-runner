import {
  CreateFleetCommand,
  CreateTagsCommand,
  DescribeInstancesCommand,
  type Instance,
  TerminateInstancesCommand,
} from '@aws-sdk/client-ec2';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { EC2_SCALE_SET_STATE_TAG } from './inventory';
import { createRequest, jitResult, ownedInstance } from './test/fixtures';
import { createTestProvider, ec2Mock, resetAwsMocks } from './test/provider-harness';

const LAUNCH_TIME = new Date('2026-08-24T10:00:00Z');
const minutesAfterLaunch = (minutes: number) => () => LAUNCH_TIME.getTime() + minutes * 60_000;

// EC2 Fleet adds only the ownership tags. The controller adds the state tag
// together with the runner identity.
function unregistered(instanceId: string, launchTime: Date | undefined = LAUNCH_TIME): Instance {
  const instance = ownedInstance(instanceId, undefined, { launchTime });
  return { ...instance, Tags: instance.Tags?.filter(({ Key }) => Key !== EC2_SCALE_SET_STATE_TAG) };
}

const registered = (instanceId: string, runnerId: number, scaleSetState?: string) =>
  ownedInstance(instanceId, { runnerId, runnerName: `runner-${instanceId}` }, { scaleSetState });

function listInstances(...instances: Instance[]): void {
  ec2Mock.on(DescribeInstancesCommand).resolves({ Reservations: [{ Instances: instances }] });
}

beforeEach(resetAwsMocks);

describe('EC2 scale-set instances without a registration', () => {
  it('terminates only the unregistered instance at the boot time limit', async () => {
    listInstances(unregistered('i-stuck'), registered('i-serving', 101));

    const result = await createTestProvider({ now: minutesAfterLaunch(10) }).reconcile(createRequest());

    expect(result).toEqual({
      status: 'converged',
      desiredRunners: 1,
      currentRunners: 1,
      actions: { launched: 0, terminated: 1, retainedBusy: 0, retainedUnknown: 0 },
      errors: [],
    });
    expect(ec2Mock).toHaveReceivedCommandTimes(TerminateInstancesCommand, 1);
    expect(ec2Mock).toHaveReceivedCommandWith(TerminateInstancesCommand, { InstanceIds: ['i-stuck'] });
  });

  it('terminates an instance that has the provisioning state and no identity', async () => {
    listInstances(ownedInstance('i-stuck', undefined, { scaleSetState: 'provisioning' }));

    const result = await createTestProvider({ now: minutesAfterLaunch(10) }).reconcile(
      createRequest({ desiredRunners: 0 }),
    );

    expect(result).toMatchObject({ status: 'converged', currentRunners: 0, actions: { terminated: 1 } });
  });

  it('uses the boot time limit of the request and keeps an instance that is younger', async () => {
    listInstances(unregistered('i-starting'));
    const request = createRequest({ desiredRunners: 0, bootTimeoutMinutes: 5 });

    const before = await createTestProvider({ now: () => minutesAfterLaunch(5)() - 1 }).reconcile(request);

    expect(before).toMatchObject({ currentRunners: 1, actions: { terminated: 0, retainedUnknown: 1 } });
    expect(ec2Mock).not.toHaveReceivedCommand(TerminateInstancesCommand);

    const after = await createTestProvider({ now: minutesAfterLaunch(5) }).reconcile(request);

    expect(after).toMatchObject({ currentRunners: 0, actions: { terminated: 1, retainedUnknown: 0 } });
  });

  it.each(['publishing', 'config-published', 'retiring'])(
    'keeps an old instance with an identity in the state %s, because its registration may be in use',
    async (scaleSetState) => {
      listInstances(registered('i-registered', 101, scaleSetState));

      const result = await createTestProvider({ now: minutesAfterLaunch(600) }).reconcile(
        createRequest({ busyRunners: 1 }),
      );

      expect(result.actions.terminated).toBe(0);
      expect(ec2Mock).not.toHaveReceivedCommand(TerminateInstancesCommand);
    },
  );

  it.each(['ghr:github_runner_id', 'ghr:runner_name', EC2_SCALE_SET_STATE_TAG])(
    'keeps an old instance when %s is the only sign of a registration',
    async (remainingTag) => {
      const instance = registered('i-partly-tagged', 101);
      const identityTags = ['ghr:github_runner_id', 'ghr:runner_name', EC2_SCALE_SET_STATE_TAG];
      listInstances({
        ...instance,
        Tags: instance.Tags?.filter(({ Key }) => Key === remainingTag || !identityTags.includes(Key!)),
      });

      await createTestProvider({ now: minutesAfterLaunch(600) }).reconcile(createRequest({ busyRunners: 1 }));

      expect(ec2Mock).not.toHaveReceivedCommand(TerminateInstancesCommand);
    },
  );

  it('keeps an instance when its age is not known', async () => {
    const withoutLaunchTime = { ...unregistered('i-no-launch-time'), LaunchTime: undefined };
    const invalid = unregistered('i-invalid-launch-time', new Date(Number.NaN));
    const future = unregistered('i-future', new Date('2026-08-25T10:00:00Z'));
    listInstances(withoutLaunchTime, invalid, future);

    const result = await createTestProvider({ now: minutesAfterLaunch(600) }).reconcile(
      createRequest({ desiredRunners: 0 }),
    );

    expect(result).toMatchObject({ currentRunners: 3, actions: { terminated: 0, retainedUnknown: 3 } });
    expect(ec2Mock).not.toHaveReceivedCommand(TerminateInstancesCommand);
  });

  it('gives the replacement slots of the terminated instances back in the same reconcile', async () => {
    listInstances(unregistered('i-stuck-1'), unregistered('i-stuck-2'), unregistered('i-stuck-3'));
    ec2Mock.on(CreateFleetCommand).resolves({ Instances: [{ InstanceIds: ['i-new-1', 'i-new-2'] }] });
    const generateJitConfiguration = vi.fn(({ runnerName }: { runnerName: string }) =>
      Promise.resolve({ ...jitResult(), runnerName }),
    );

    const result = await createTestProvider({ now: minutesAfterLaunch(10) }).reconcile(
      createRequest({ desiredRunners: 2, generateJitConfiguration }),
    );

    expect(result).toEqual({
      status: 'converged',
      desiredRunners: 2,
      currentRunners: 2,
      actions: { launched: 2, terminated: 3, retainedBusy: 0, retainedUnknown: 0 },
      errors: [],
    });
    expect(ec2Mock).toHaveReceivedCommandWith(CreateFleetCommand, {
      TargetCapacitySpecification: expect.objectContaining({ TotalTargetCapacity: 2 }),
    });
  });

  it('keeps the lane healthy and continues when EC2 refuses a termination', async () => {
    listInstances(unregistered('i-refused'), unregistered('i-stuck'), registered('i-serving', 101));
    ec2Mock
      .on(TerminateInstancesCommand, { InstanceIds: ['i-refused'] })
      .rejects(Object.assign(new Error('denied'), { name: 'UnauthorizedOperation' }));

    const result = await createTestProvider({ now: minutesAfterLaunch(10) }).reconcile(createRequest());

    expect(result).toEqual({
      status: 'retained',
      desiredRunners: 1,
      currentRunners: 2,
      actions: { launched: 0, terminated: 1, retainedBusy: 0, retainedUnknown: 1 },
      errors: [],
    });
    expect(ec2Mock).toHaveReceivedCommandWith(TerminateInstancesCommand, { InstanceIds: ['i-stuck'] });
  });

  it('counts an instance that EC2 did not terminate against the replacement limit', async () => {
    listInstances(unregistered('i-refused-1'), unregistered('i-refused-2'));
    ec2Mock
      .on(TerminateInstancesCommand)
      .rejects(Object.assign(new Error('denied'), { name: 'UnauthorizedOperation' }));

    const result = await createTestProvider({ now: minutesAfterLaunch(10) }).reconcile(createRequest());

    expect(result).toMatchObject({ status: 'retained', currentRunners: 2, actions: { launched: 0, terminated: 0 } });
    expect(ec2Mock).not.toHaveReceivedCommand(CreateFleetCommand);
  });

  it('keeps a runner that it registered after the limit when the next inventory has no tags yet', async () => {
    const generateJitConfiguration = vi.fn(({ runnerName }: { runnerName: string }) =>
      Promise.resolve({ ...jitResult(), runnerName }),
    );
    ec2Mock.on(DescribeInstancesCommand).resolves({});
    ec2Mock.on(CreateFleetCommand).resolves({ Instances: [{ InstanceIds: ['i-late'] }] });
    const provider = createTestProvider({ now: minutesAfterLaunch(11) });
    await provider.reconcile(createRequest({ generateJitConfiguration }));

    listInstances(unregistered('i-late'), unregistered('i-stuck'));
    for (let check = 0; check < 2; check++) await provider.reconcile(createRequest({ generateJitConfiguration }));

    expect(ec2Mock).not.toHaveReceivedCommandWith(TerminateInstancesCommand, { InstanceIds: ['i-late'] });
    expect(ec2Mock).toHaveReceivedCommandWith(TerminateInstancesCommand, { InstanceIds: ['i-stuck'] });
  });

  it('terminates its own instance later when the tags and the first termination failed', async () => {
    ec2Mock.on(DescribeInstancesCommand).resolves({});
    ec2Mock.on(CreateFleetCommand).resolves({ Instances: [{ InstanceIds: ['i-untagged'] }] });
    ec2Mock.on(CreateTagsCommand).rejects(new Error('tagging failed'));
    ec2Mock.on(TerminateInstancesCommand).rejectsOnce(new Error('termination failed')).resolves({});
    const generateJitConfiguration = vi.fn().mockResolvedValue(jitResult('i-untagged'));
    const provider = createTestProvider({ now: minutesAfterLaunch(10) });
    await provider.reconcile(createRequest({ generateJitConfiguration }));

    listInstances(unregistered('i-untagged'));
    const result = await provider.reconcile(createRequest({ desiredRunners: 0 }));

    expect(result).toMatchObject({ status: 'converged', currentRunners: 0, actions: { terminated: 1 } });
  });

  it('stops when the controller shuts down during a termination', async () => {
    const controller = new AbortController();
    listInstances(unregistered('i-stuck-1'), unregistered('i-stuck-2'));
    ec2Mock.on(TerminateInstancesCommand).callsFake(() => {
      controller.abort(new Error('shutdown'));
      throw new Error('request failed');
    });

    await expect(
      createTestProvider({ now: minutesAfterLaunch(10) }).reconcile(createRequest({ signal: controller.signal })),
    ).rejects.toThrow('shutdown');

    expect(ec2Mock).toHaveReceivedCommandTimes(TerminateInstancesCommand, 1);
    expect(ec2Mock).not.toHaveReceivedCommand(CreateFleetCommand);
  });

  it('removes the instances that a shutdown between launch and registration leaves', async () => {
    const instanceIds = ['i-registered', 'i-left-1', 'i-left-2'];
    ec2Mock.on(DescribeInstancesCommand).resolves({});
    ec2Mock.on(CreateFleetCommand).resolves({ Instances: [{ InstanceIds: instanceIds }] });
    const controller = new AbortController();
    const generateJitConfiguration = vi.fn(({ runnerName }: { runnerName: string }) => {
      if (runnerName !== 'runner-i-registered') controller.abort(new Error('SIGTERM'));
      controller.signal.throwIfAborted();
      return Promise.resolve({ ...jitResult(), runnerName });
    });
    const now = minutesAfterLaunch(0);

    await expect(
      createTestProvider({ now }).reconcile(
        createRequest({ desiredRunners: 3, signal: controller.signal, generateJitConfiguration }),
      ),
    ).rejects.toThrow('SIGTERM');
    expect(ec2Mock).not.toHaveReceivedCommand(TerminateInstancesCommand);

    listInstances(registered('i-registered', 101), unregistered('i-left-1'), unregistered('i-left-2'));
    const result = await createTestProvider({ now: minutesAfterLaunch(10) }).reconcile(createRequest());

    expect(result).toMatchObject({ status: 'converged', currentRunners: 1, actions: { terminated: 2 } });
    expect(ec2Mock).toHaveReceivedCommandWith(TerminateInstancesCommand, { InstanceIds: ['i-left-1'] });
    expect(ec2Mock).toHaveReceivedCommandWith(TerminateInstancesCommand, { InstanceIds: ['i-left-2'] });
  });
});
