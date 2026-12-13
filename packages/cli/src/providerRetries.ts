import {
  isProviderCostLimitError,
  isQuotaExhaustedError,
  isRetryableExtractionError,
  providerRetryAfterMs,
  providerRetryDelayMs,
} from '@open-ocr/engine/providers';
import { waitAbortable, walkErrorChain } from '@open-ocr/engine/shared';
import { CliExitError } from './errors';
import type { ResolvedCliOptions } from './types';

export interface ProviderRetryResult<T> {
  value: T;
  attempts: number;
}

export class ExtractionAttemptsError extends Error {
  constructor(error: unknown, readonly attempts: number) {
    super(error instanceof Error ? error.message : String(error), { cause: error });
    this.name = 'ExtractionAttemptsError';
  }
}

export class AttemptTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`Provider request produced no response within ${(timeoutMs / 1000).toFixed(0)}s; retrying`);
    this.name = 'AttemptTimeoutError';
  }
}

const MIN_ATTEMPT_TIMEOUT_MS = 30_000;
const ATTEMPT_BUDGET_FRACTION = 2 / 3;
const MIN_RETRY_BUDGET_MS = 1_000;

function isRetryableFailure(options: ResolvedCliOptions, error: unknown): boolean {
  if (error instanceof AttemptTimeoutError) return true;
  if (isQuotaExhaustedError(error)) return false;
  if (error instanceof CliExitError) return error.retryable;
  for (const current of walkErrorChain(error)) {
    const rec = current as Record<string, unknown>;
    if (rec.name === 'OcrError' && rec.type === 'OUTPUT_INVALID') return true;
  }
  return isRetryableExtractionError(options.provider, error);
}

export interface ProviderRetryOptions {
  deadlineMs?: number;
  perAttemptTimeout?: boolean;
  minAttemptTimeoutMs?: number;
}

export function attemptTimeoutMs(
  remainingMs: number,
  attemptsLeft: number,
  minAttemptTimeoutMs = MIN_ATTEMPT_TIMEOUT_MS,
): number | undefined {
  if (attemptsLeft <= 1) return undefined;
  const budget = Math.max(minAttemptTimeoutMs, Math.floor(remainingMs * ATTEMPT_BUDGET_FRACTION));
  return budget <= remainingMs - 2 * MIN_RETRY_BUDGET_MS ? budget : undefined;
}

export async function runWithProviderRetries<T>(
  options: ResolvedCliOptions,
  signal: AbortSignal,
  operation: (attemptSignal: AbortSignal) => Promise<T>,
  retryOptions: ProviderRetryOptions = {},
): Promise<ProviderRetryResult<T>> {
  const allowedAttempts = options.mode === 'agentic' ? 1 : options.retries + 1;
  const deadlineMs = retryOptions.deadlineMs ?? Date.now() + options.timeoutSeconds * 1000;

  for (let attempt = 1; attempt <= allowedAttempts; attempt += 1) {
    const timeoutMs = retryOptions.perAttemptTimeout
      ? attemptTimeoutMs(deadlineMs - Date.now(), allowedAttempts - attempt + 1, retryOptions.minAttemptTimeoutMs)
      : undefined;
    const attemptController = new AbortController();
    const relay = (): void => attemptController.abort(signal.reason);
    signal.addEventListener('abort', relay, { once: true });
    if (signal.aborted) relay();
    let attemptTimedOut = false;
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
      attemptTimedOut = true;
      attemptController.abort(new AttemptTimeoutError(timeoutMs));
    }, timeoutMs);

    try {
      return { value: await operation(attemptController.signal), attempts: attempt };
    } catch (rawError) {
      const error = attemptTimedOut && !signal.aborted && timeoutMs !== undefined
        ? new AttemptTimeoutError(timeoutMs)
        : rawError;
      if (signal.aborted || attempt === allowedAttempts || isProviderCostLimitError(error) || !isRetryableFailure(options, error)) {
        throw new ExtractionAttemptsError(error, attempt);
      }
      const delayMs = error instanceof AttemptTimeoutError ? 0 : providerRetryDelayMs(attempt - 1, error);
      if (Date.now() + delayMs + MIN_RETRY_BUDGET_MS >= deadlineMs) {
        const finalError = providerRetryAfterMs(error) !== undefined
          ? new Error(
              `${error instanceof Error ? error.message : String(error)} (provider asked to retry after ${(delayMs / 1000).toFixed(1)}s, beyond the remaining --timeout)`,
              { cause: error },
            )
          : error;
        throw new ExtractionAttemptsError(finalError, attempt);
      }
      try {
        await waitAbortable(delayMs, signal);
      } catch (waitError) {
        throw new ExtractionAttemptsError(waitError, attempt);
      }
    } finally {
      if (timer) clearTimeout(timer);
      signal.removeEventListener('abort', relay);
    }
  }
  throw new ExtractionAttemptsError(new Error('Extraction exhausted its retry budget'), allowedAttempts);
}
