import { isGeminiQuotaExhaustedError, isRetryableGeminiError, parseDurationSeconds } from '../gemini/client';
import { isRecord, walkErrorChain } from '../shared';
import {
  isQuotaExhaustedProviderError,
  isRetryableProviderError,
  isTransientBudgetProviderError,
} from './openaiCompatible';
import type { ProviderId } from './types';

export const MAX_RETRY_AFTER_MS = 60_000;
const GOOGLE_RPC_RETRY_INFO = 'type.googleapis.com/google.rpc.RetryInfo';

/** Parse an HTTP `Retry-After` header (delta-seconds or HTTP-date) into ms. */
export function parseRetryAfterHeader(value: string | null | undefined, now = Date.now()): number | undefined {
  if (value === null || value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) ? Math.max(0, Math.round(seconds * 1000)) : undefined;
  }
  const date = Date.parse(trimmed);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

export function isRetryableExtractionError(provider: ProviderId, error: unknown): boolean {
  return provider === 'gemini' ? isRetryableGeminiError(error) : isRetryableProviderError(error);
}

export function isQuotaExhaustedError(error: unknown): boolean {
  if (isTransientBudgetProviderError(error)) return false;
  return isQuotaExhaustedProviderError(error) || isGeminiQuotaExhaustedError(error);
}

export function transientRetryDelayMs(retry: number, baseDelayMs = 750): number {
  if (baseDelayMs <= 0) return 0;
  return baseDelayMs * 2 ** retry + Math.floor(Math.random() * 250);
}

function geminiRetryInfoDelayMs(message: string): number | undefined {
  const match = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/u.exec(message);
  if (!match) return undefined;
  const seconds = Number(match[1]);
  return Number.isFinite(seconds) ? Math.round(seconds * 1000) : undefined;
}

function retryInfoDelayFromBody(body: unknown, depth = 0): number | undefined {
  if (depth > 3 || typeof body !== 'object' || body === null) return undefined;
  if (Array.isArray(body)) {
    for (const entry of body) {
      const delay = retryInfoDelayFromBody(entry, depth + 1);
      if (delay !== undefined) return delay;
    }
    return undefined;
  }
  const record = body as Record<string, unknown>;
  const status = isRecord(record.error) ? record.error : record;
  if (!Array.isArray(status.details)) return undefined;
  for (const detail of status.details) {
    if (!isRecord(detail) || detail['@type'] !== GOOGLE_RPC_RETRY_INFO) continue;
    const seconds = typeof detail.retryDelay === 'string' ? parseDurationSeconds(detail.retryDelay) : undefined;
    if (seconds !== undefined) return Math.round(seconds * 1000);
  }
  return undefined;
}

function headerRetryAfterMs(headers: unknown): number | undefined {
  if (typeof headers !== 'object' || headers === null) return undefined;
  const get = (headers as Record<string, unknown>).get;
  if (typeof get !== 'function') return undefined;
  const read = (name: string): string | null => {
    const value: unknown = Reflect.apply(get, headers, [name]);
    return typeof value === 'string' ? value : null;
  };
  const ms = read('retry-after-ms');
  if (ms !== null && /^\d+(?:\.\d+)?$/u.test(ms.trim())) {
    return Math.max(0, Math.round(Number(ms.trim())));
  }
  return parseRetryAfterHeader(read('retry-after'));
}

export function providerRetryAfterMs(error: unknown): number | undefined {
  for (const current of walkErrorChain(error, 8)) {
    if (typeof current !== 'object' || current === null) continue;
    const record = current as Record<string, unknown>;
    if (typeof record.retryAfterMs === 'number' && Number.isFinite(record.retryAfterMs) && record.retryAfterMs >= 0) {
      return record.retryAfterMs;
    }
    const status = record.status ?? record.code;
    const throttled = status === 429 || status === 503;
    for (const key of ['message', 'body'] as const) {
      const text = record[key];
      if (typeof text !== 'string' || !(throttled || /RESOURCE_EXHAUSTED|UNAVAILABLE/u.test(text))) continue;
      const delay = geminiRetryInfoDelayMs(text);
      if (delay !== undefined) return delay;
    }
    if (throttled) {
      const delay = retryInfoDelayFromBody(record.error) ?? headerRetryAfterMs(record.headers);
      if (delay !== undefined) return delay;
    }
  }
  return undefined;
}

export function providerRetryDelayMs(
  retry: number,
  error: unknown,
  baseDelayMs = 750,
  maxRetryAfterMs = MAX_RETRY_AFTER_MS,
): number {
  const requested = providerRetryAfterMs(error);
  return requested !== undefined ? Math.min(requested, maxRetryAfterMs) : transientRetryDelayMs(retry, baseDelayMs);
}
