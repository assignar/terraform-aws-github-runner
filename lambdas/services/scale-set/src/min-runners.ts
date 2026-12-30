import type { ParameterStore } from './credentials';
import type { ScaleSetLogger } from './logger';

// Many messages can arrive in one second, and all reconcilers share the request
// quota of Parameter Store. An idle reconciler reads the value on each long poll.
const REFRESH_INTERVAL_MS = 15_000;
// A job can wait for the reconciliation that this read is part of.
const READ_TIMEOUT_MS = 2000;
const UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export interface MinRunnersConfig {
  minRunners: number;
  maxRunners: number;
  minRunnersParameterName?: string;
}

export interface MinRunnersDependencies {
  parameterStore: ParameterStore;
  now(): number;
  timeoutSignal(timeoutMs: number): AbortSignal;
  log(level: keyof ScaleSetLogger, event: string, attributes: Record<string, unknown>): void;
}

interface MinRunnersOverride {
  minRunners: number;
  expiresAtMs: number;
}

type FallbackReason = 'missing' | 'invalid' | 'expired';

interface MinRunnersInUse {
  minRunners: number;
  source: 'configuration' | 'parameter';
  reason?: FallbackReason;
}

/**
 * Gives the minimum number of idle runners that a reconciliation must use.
 *
 * An optional parameter can replace the configured number until the expiry time
 * in its value. A problem with the parameter never fails the reconciliation.
 */
export class MinRunnersSource {
  private stored: MinRunnersOverride | 'missing' | 'invalid' = 'missing';
  private inUse: MinRunnersInUse;
  private lastReadAtMs?: number;
  private readFailed = false;

  constructor(
    private readonly config: MinRunnersConfig,
    private readonly dependencies: MinRunnersDependencies,
  ) {
    this.inUse = { minRunners: config.minRunners, source: 'configuration', reason: 'missing' };
  }

  async current(signal: AbortSignal): Promise<number> {
    const parameterName = this.config.minRunnersParameterName;
    if (parameterName === undefined) return this.config.minRunners;
    await this.refresh(parameterName, signal);
    this.use(this.resolve());
    return this.inUse.minRunners;
  }

  private async refresh(parameterName: string, signal: AbortSignal): Promise<void> {
    const now = this.dependencies.now();
    if (this.lastReadAtMs !== undefined && now - this.lastReadAtMs < REFRESH_INTERVAL_MS) return;
    this.lastReadAtMs = now;
    try {
      const readSignal = AbortSignal.any([signal, this.dependencies.timeoutSignal(READ_TIMEOUT_MS)]);
      const values = await rejectOnAbort(this.dependencies.parameterStore.get([parameterName], readSignal), readSignal);
      const raw = values.get(parameterName);
      this.stored = raw === undefined ? 'missing' : (parseOverride(raw) ?? 'invalid');
      this.readFailed = false;
    } catch (error) {
      if (signal.aborted) return;
      // The last value that was read stays in use until it expires.
      if (!this.readFailed)
        this.dependencies.log('warn', 'scale_set_min_runners_read_failed', { parameterName, error });
      this.readFailed = true;
    }
  }

  private resolve(): MinRunnersInUse {
    const { minRunners, maxRunners } = this.config;
    if (typeof this.stored === 'string') return { minRunners, source: 'configuration', reason: this.stored };
    if (this.stored.expiresAtMs <= this.dependencies.now()) {
      return { minRunners, source: 'configuration', reason: 'expired' };
    }
    return { minRunners: Math.min(this.stored.minRunners, maxRunners), source: 'parameter' };
  }

  private use(next: MinRunnersInUse): void {
    const previous = this.inUse;
    this.inUse = next;
    if (previous.minRunners === next.minRunners && previous.source === next.source && previous.reason === next.reason) {
      return;
    }
    this.dependencies.log(next.reason === 'invalid' ? 'warn' : 'info', 'scale_set_min_runners_changed', {
      minRunners: next.minRunners,
      previousMinRunners: previous.minRunners,
      configuredMinRunners: this.config.minRunners,
      source: next.source,
      ...(next.reason === undefined ? {} : { reason: next.reason }),
    });
  }
}

/** Reads `{"minRunners": 8, "expiresAt": "2030-01-31T09:00:00Z"}`. Other fields are ignored. */
function parseOverride(raw: string): MinRunnersOverride | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null) return undefined;
  const { minRunners, expiresAt } = value as Record<string, unknown>;
  if (!Number.isSafeInteger(minRunners) || (minRunners as number) < 0) return undefined;
  if (typeof expiresAt !== 'string' || !UTC_TIMESTAMP.test(expiresAt)) return undefined;
  const expiresAtMs = Date.parse(expiresAt);
  if (Number.isNaN(expiresAtMs)) return undefined;
  // `Date.parse` changes a date that does not exist, such as 31 February, to a later one.
  if (new Date(expiresAtMs).toISOString().slice(0, 19) !== expiresAt.slice(0, 19)) return undefined;
  return { minRunners: minRunners as number, expiresAtMs };
}

// The SDK sends no more requests after an abort. But if the abort comes during the wait
// before an attempt, the SDK rejects only when that wait ends.
async function rejectOnAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return await new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
