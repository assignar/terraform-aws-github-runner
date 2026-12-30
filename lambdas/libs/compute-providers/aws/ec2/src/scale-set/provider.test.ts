import { CreateFleetCommand, DescribeInstancesCommand, TerminateInstancesCommand } from '@aws-sdk/client-ec2';
import { PutParameterCommand } from '@aws-sdk/client-ssm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { config, createRequest, githubState, jitResult, ownedInstance } from './test/fixtures';
import { createTestProvider, ec2Mock, resetAwsMocks, ssmMock } from './test/provider-harness';

beforeEach(resetAwsMocks);

describe('EC2 scale-set provider orchestration', () => {
  it('rejects non-canonical GitHub ownership scopes before creating clients', () => {
    expect(() => createTestProvider({ githubScope: 'https://GITHUB.com/example/' })).toThrow(
      'githubScope must be a canonical HTTPS GitHub configuration URL',
    );
  });

  it('counts an old tagged handoff as provider capacity without public inventory', async () => {
    const old = ownedInstance('i-old-offline', { runnerId: 100, runnerName: 'runner-i-old-offline' });
    const replacementId = 'i-1234567890abcdef0';
    const replacement = ownedInstance(
      replacementId,
      { runnerId: 101, runnerName: `runner-${replacementId}` },
      {
        launchTime: new Date('2026-08-24T10:10:30Z'),
      },
    );
    ec2Mock
      .on(DescribeInstancesCommand)
      .resolvesOnce({ Reservations: [{ Instances: [old] }] })
      .resolves({ Reservations: [{ Instances: [old, replacement] }] });
    ec2Mock.on(CreateFleetCommand).resolves({ Instances: [{ InstanceIds: [replacementId] }] });
    const computeProvider = createTestProvider({ now: () => new Date('2026-08-24T10:11:00Z').getTime() });
    const completeInventory = createRequest({
      runnerStates: [
        githubState(100, 'runner-i-old-offline', {
          status: 'offline',
          busy: false,
        }),
      ],
    });

    const result = await computeProvider.reconcile(completeInventory);
    const nextResult = await computeProvider.reconcile(completeInventory);

    expect(result).toMatchObject({
      status: 'converged',
      currentRunners: 1,
      actions: { launched: 0, retainedUnknown: 0 },
    });
    expect(nextResult).toMatchObject({
      status: 'converged',
      currentRunners: 1,
      actions: { launched: 0, retainedUnknown: 0 },
    });
    expect(ec2Mock).not.toHaveReceivedCommand(CreateFleetCommand);
  });

  it.each(['provisioning', 'publishing'])(
    'retains interrupted %s capacity but provisions a replacement',
    async (scaleSetState) => {
      const stuck = ownedInstance(
        'i-stuck',
        scaleSetState === 'publishing' ? { runnerId: 100, runnerName: 'runner-i-stuck' } : undefined,
        { scaleSetState },
      );
      const replacement = 'i-1234567890abcdef0';
      ec2Mock
        .on(DescribeInstancesCommand)
        .resolvesOnce({ Reservations: [{ Instances: [stuck] }] })
        .resolves({
          Reservations: [
            {
              Instances: [stuck, ownedInstance(replacement, { runnerId: 101, runnerName: `runner-${replacement}` })],
            },
          ],
        });
      ec2Mock.on(CreateFleetCommand).resolves({ Instances: [{ InstanceIds: [replacement] }] });
      const computeProvider = createTestProvider();

      const result = await computeProvider.reconcile(createRequest());

      expect(result).toMatchObject({
        status: 'retained',
        currentRunners: 2,
        actions: { launched: 1, terminated: 0, retainedUnknown: 1 },
        errors: [],
      });
      expect(ec2Mock).not.toHaveReceivedCommandWith(TerminateInstancesCommand, { InstanceIds: ['i-stuck'] });
      expect(ssmMock).toHaveReceivedCommandWith(PutParameterCommand, {
        Name: `${config.jitConfigParameterPath}/${replacement}`,
      });

      const nextResult = await computeProvider.reconcile(createRequest());
      expect(nextResult).toMatchObject({
        status: 'retained',
        currentRunners: 2,
        actions: { launched: 0, terminated: 0, retainedUnknown: 1 },
        errors: [],
      });
      expect(ec2Mock).toHaveReceivedCommandTimes(CreateFleetCommand, 1);
    },
  );

  it('caps retained-capacity replacement surge when every replacement remains ambiguous', async () => {
    const ambiguous = [
      ownedInstance('i-stuck-1', undefined, { scaleSetState: 'provisioning' }),
      ownedInstance('i-stuck-2', { runnerId: 102, runnerName: 'runner-i-stuck-2' }, { scaleSetState: 'publishing' }),
    ];
    ec2Mock.on(DescribeInstancesCommand).resolves({ Reservations: [{ Instances: ambiguous }] });

    const result = await createTestProvider().reconcile(createRequest());

    expect(result).toMatchObject({
      status: 'retained',
      currentRunners: 2,
      actions: { launched: 0, terminated: 0, retainedUnknown: 2 },
      errors: [],
    });
    expect(ec2Mock).not.toHaveReceivedCommand(CreateFleetCommand);
  });

  describe('when a finished runner is still listed', () => {
    const finished = (number: number, overrides?: Parameters<typeof ownedInstance>[2]) =>
      ownedInstance(
        `i-finished-${number}`,
        { runnerId: 100 + number, runnerName: `runner-finished-${number}` },
        overrides,
      );
    const completed = (number: number, overrides?: Parameters<typeof githubState>[2]) =>
      githubState(100 + number, `runner-finished-${number}`, {
        status: 'unknown',
        busy: undefined,
        lifecycle: 'completed',
        ...overrides,
      });
    const other = ownedInstance('i-other', { runnerId: 201, runnerName: 'runner-other' });
    const ambiguous = (number: number) =>
      ownedInstance(`i-stuck-${number}`, undefined, { scaleSetState: 'provisioning' });
    const generateJitConfiguration = vi.fn(({ runnerName }: { runnerName: string }) =>
      Promise.resolve({ ...jitResult(), runnerName }),
    );

    it.each([1, 2])('launches a runner for each of %i needed runners in the same check', async (count) => {
      const numbers = Array.from({ length: count }, (_, index) => index + 1);
      ec2Mock.on(DescribeInstancesCommand).resolves({
        Reservations: [{ Instances: numbers.map((number) => finished(number)) }],
      });
      ec2Mock
        .on(CreateFleetCommand)
        .resolves({ Instances: [{ InstanceIds: numbers.map((number) => `i-new-${number}`) }] });

      const result = await createTestProvider().reconcile(
        createRequest({
          desiredRunners: count,
          runnerStates: numbers.map((number) => completed(number)),
          generateJitConfiguration,
        }),
      );

      expect(result).toMatchObject({
        status: 'retained',
        currentRunners: count * 2,
        actions: { launched: count, terminated: 0 },
        errors: [],
      });
      expect(ec2Mock).toHaveReceivedCommandTimes(CreateFleetCommand, 1);
      expect(ec2Mock).toHaveReceivedCommandWith(CreateFleetCommand, {
        TargetCapacitySpecification: expect.objectContaining({ TotalTargetCapacity: count }),
      });
    });

    it('launches only the runners that a starting runner does not cover', async () => {
      ec2Mock
        .on(DescribeInstancesCommand)
        .resolves({ Reservations: [{ Instances: [finished(1), finished(2), other] }] });
      ec2Mock.on(CreateFleetCommand).resolves({ Instances: [{ InstanceIds: ['i-new-1'] }] });

      const result = await createTestProvider().reconcile(
        createRequest({ desiredRunners: 2, runnerStates: [completed(1), completed(2)], generateJitConfiguration }),
      );

      expect(result).toMatchObject({ currentRunners: 4, actions: { launched: 1, terminated: 0 }, errors: [] });
      expect(ec2Mock).toHaveReceivedCommandWith(CreateFleetCommand, {
        TargetCapacitySpecification: expect.objectContaining({ TotalTargetCapacity: 1 }),
      });
    });

    it.each([
      ['starting', []],
      ['idle', [githubState(201, 'runner-other')]],
      ['busy', [githubState(201, 'runner-other', { status: 'unknown', busy: undefined, lifecycle: 'started' })]],
    ])('launches no runner when a %s runner covers the need', async (_state, runnerStates) => {
      ec2Mock.on(DescribeInstancesCommand).resolves({ Reservations: [{ Instances: [finished(1), other] }] });

      const result = await createTestProvider().reconcile(
        createRequest({ desiredRunners: 1, runnerStates: [completed(1), ...runnerStates] }),
      );

      expect(result).toMatchObject({ currentRunners: 1, actions: { launched: 0, terminated: 1 } });
      expect(ec2Mock).not.toHaveReceivedCommand(CreateFleetCommand);
      expect(ec2Mock).toHaveReceivedCommandWith(TerminateInstancesCommand, { InstanceIds: ['i-finished-1'] });
    });

    it('counts a completed runner that GitHub still reports as busy', async () => {
      ec2Mock.on(DescribeInstancesCommand).resolves({ Reservations: [{ Instances: [finished(1)] }] });

      const result = await createTestProvider().reconcile(
        createRequest({ desiredRunners: 1, runnerStates: [completed(1, { busy: true })] }),
      );

      expect(result).toMatchObject({ status: 'converged', currentRunners: 1, actions: { launched: 0 } });
      expect(ec2Mock).not.toHaveReceivedCommand(CreateFleetCommand);
    });

    it.each(['config-published', 'publishing'])(
      'keeps the replacement slot for unknown capacity when the finished runner is %s',
      async (scaleSetState) => {
        const instances = [finished(1, { scaleSetState }), ambiguous(1)];
        ec2Mock
          .on(DescribeInstancesCommand)
          .resolvesOnce({ Reservations: [{ Instances: instances }] })
          .resolves({ Reservations: [{ Instances: [...instances, ambiguous(2)] }] });
        ec2Mock.on(CreateFleetCommand).resolves({ Instances: [{ InstanceIds: ['i-new-1'] }] });
        const computeProvider = createTestProvider();
        const request = createRequest({ desiredRunners: 1, runnerStates: [completed(1)], generateJitConfiguration });

        const result = await computeProvider.reconcile(request);
        const cappedResult = await computeProvider.reconcile(request);

        expect(result).toMatchObject({ currentRunners: 3, actions: { launched: 1 }, errors: [] });
        expect(cappedResult).toMatchObject({ currentRunners: 3, actions: { launched: 0 }, errors: [] });
        expect(ec2Mock).toHaveReceivedCommandTimes(CreateFleetCommand, 1);
      },
    );
  });

  it('propagates cancellation instead of converting shutdown into a retry result', async () => {
    const abort = new AbortController();
    abort.abort(new Error('service stopping'));

    await expect(createTestProvider().reconcile(createRequest({ signal: abort.signal }))).rejects.toThrow(
      'service stopping',
    );
    expect(ec2Mock).not.toHaveReceivedCommand(DescribeInstancesCommand);
  });
});
