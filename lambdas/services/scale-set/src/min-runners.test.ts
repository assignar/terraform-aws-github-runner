import { describe, expect, it, vi } from 'vitest';

import { MinRunnersSource, type MinRunnersConfig } from './min-runners';

const NAME = '/warm-runners/linux';
const START = Date.parse('2030-01-31T09:00:00Z');
const LATER = '2030-01-31T10:00:00Z';

function value(minRunners: unknown, expiresAt: unknown = LATER): string {
  return JSON.stringify({ minRunners, expiresAt });
}

function fixture(overrides: Partial<MinRunnersConfig> = {}) {
  const get = vi.fn<(names: readonly string[], signal?: AbortSignal) => Promise<ReadonlyMap<string, string>>>();
  const log = vi.fn();
  const timeout = new AbortController();
  const timeoutSignal = vi.fn(() => timeout.signal);
  const abort = new AbortController();
  let now = START;
  const source = new MinRunnersSource(
    { minRunners: 6, maxRunners: 10, minRunnersParameterName: NAME, ...overrides },
    { parameterStore: { get }, now: () => now, timeoutSignal, log },
  );
  return {
    abort,
    get,
    log,
    timeout,
    timeoutSignal,
    store: (raw?: string) => get.mockResolvedValue(new Map(raw === undefined ? [] : [[NAME, raw]])),
    wait: (milliseconds: number) => {
      now += milliseconds;
    },
    current: async () => await source.current(abort.signal),
  };
}

describe('MinRunnersSource', () => {
  it('uses the configured number and reads nothing when no parameter is configured', async () => {
    const { current, get, log } = fixture({ minRunnersParameterName: undefined });
    await expect(current()).resolves.toBe(6);
    expect(get).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it('uses the configured number and logs nothing while the parameter is missing', async () => {
    const { current, get, log, store } = fixture();
    store();
    await expect(current()).resolves.toBe(6);
    expect(get).toHaveBeenCalledWith([NAME], expect.any(AbortSignal));
    expect(log).not.toHaveBeenCalled();
  });

  it('follows the parameter up, down and back to the configured number, and logs each change once', async () => {
    const { current, log, store, wait } = fixture();
    const numbers: number[] = [];
    for (const raw of [value(8), value(8), value(0), undefined, undefined]) {
      store(raw);
      numbers.push(await current());
      wait(60_000);
    }
    expect(numbers).toEqual([8, 8, 0, 6, 6]);
    expect(log.mock.calls).toEqual([
      [
        'info',
        'scale_set_min_runners_changed',
        { minRunners: 8, previousMinRunners: 6, configuredMinRunners: 6, source: 'parameter' },
      ],
      [
        'info',
        'scale_set_min_runners_changed',
        { minRunners: 0, previousMinRunners: 8, configuredMinRunners: 6, source: 'parameter' },
      ],
      [
        'info',
        'scale_set_min_runners_changed',
        {
          minRunners: 6,
          previousMinRunners: 0,
          configuredMinRunners: 6,
          source: 'configuration',
          reason: 'missing',
        },
      ],
    ]);
  });

  it('limits the number to maxRunners', async () => {
    const { current, store } = fixture();
    store(value(11));
    await expect(current()).resolves.toBe(10);
  });

  it('returns to the configured number when the value expires between two reads', async () => {
    const { current, get, log, store, wait } = fixture();
    store(value(8, '2030-01-31T09:00:10Z'));
    await expect(current()).resolves.toBe(8);
    wait(9_999);
    await expect(current()).resolves.toBe(8);
    wait(1);
    await expect(current()).resolves.toBe(6);
    expect(get).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenLastCalledWith(
      'info',
      'scale_set_min_runners_changed',
      expect.objectContaining({ minRunners: 6, source: 'configuration', reason: 'expired' }),
    );
  });

  it.each([
    ['empty text', ' '],
    ['a bare number', '8'],
    ['null', 'null'],
    ['a negative number', value(-1)],
    ['a fraction', value(7.5)],
    ['a number in text', value('8')],
    ['no expiry time', JSON.stringify({ minRunners: 8 })],
    ['an expiry time without a time zone', value(8, '2030-01-31T10:00:00')],
    ['an expiry time as a number', value(8, START + 60_000)],
    ['a month that does not exist', value(8, '2030-13-31T10:00:00Z')],
    ['a day that does not exist', value(8, '2030-02-31T10:00:00Z')],
    ['an hour that does not exist', value(8, '2030-01-31T24:00:00Z')],
  ])('uses the configured number and warns once for %s', async (_name, raw) => {
    const { current, log, store, wait } = fixture();
    store(raw);
    await expect(current()).resolves.toBe(6);
    wait(60_000);
    await expect(current()).resolves.toBe(6);
    expect(log.mock.calls).toEqual([
      ['warn', 'scale_set_min_runners_changed', expect.objectContaining({ minRunners: 6, reason: 'invalid' })],
    ]);
  });

  it('accepts an expiry time with fractions of a second', async () => {
    const { current, store } = fixture();
    store(value(8, '2030-01-31T10:00:00.5Z'));
    await expect(current()).resolves.toBe(8);
  });

  it('reads the parameter at most once in 15 seconds', async () => {
    const { current, get, store, wait } = fixture();
    store(value(8));
    await current();
    store(value(9));
    wait(14_999);
    await expect(current()).resolves.toBe(8);
    expect(get).toHaveBeenCalledTimes(1);
    wait(1);
    await expect(current()).resolves.toBe(9);
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('keeps the last value while reads fail, until that value expires, and warns once', async () => {
    const { current, get, log, store, wait } = fixture();
    store(value(8));
    await current();
    log.mockClear();
    const error = new Error('denied');
    get.mockRejectedValue(error);
    for (let read = 0; read < 2; read += 1) {
      wait(60_000);
      await expect(current()).resolves.toBe(8);
    }
    expect(log.mock.calls).toEqual([['warn', 'scale_set_min_runners_read_failed', { parameterName: NAME, error }]]);
    wait(3_600_000);
    await expect(current()).resolves.toBe(6);
  });

  it('warns again when reads fail after a successful read', async () => {
    const { current, get, log, store, wait } = fixture();
    for (const fails of [true, false, true]) {
      if (fails) get.mockRejectedValue(new Error('throttled'));
      else store();
      await expect(current()).resolves.toBe(6);
      wait(60_000);
    }
    expect(log).toHaveBeenCalledTimes(2);
  });

  it('does not wait for a read that takes longer than 2 seconds', async () => {
    const { current, get, log, timeout, timeoutSignal } = fixture();
    get.mockReturnValue(new Promise(() => undefined));
    const pending = current();
    expect(get.mock.lastCall?.[1]?.aborted).toBe(false);
    timeout.abort(new Error('timeout'));
    await expect(pending).resolves.toBe(6);
    expect(get.mock.lastCall?.[1]?.aborted).toBe(true);
    expect(timeoutSignal).toHaveBeenCalledWith(2000);
    expect(log).toHaveBeenCalledWith('warn', 'scale_set_min_runners_read_failed', expect.anything());
  });

  it('stops the read without a warning when the controller stops', async () => {
    const { abort, current, get, log } = fixture();
    get.mockReturnValue(new Promise(() => undefined));
    const pending = current();
    abort.abort(new Error('stopping'));
    await expect(pending).resolves.toBe(6);
    expect(get.mock.lastCall?.[1]?.aborted).toBe(true);
    expect(log).not.toHaveBeenCalled();
  });
});
