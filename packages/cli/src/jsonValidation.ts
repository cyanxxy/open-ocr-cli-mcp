import { isRecord } from '@open-ocr/engine/shared';

export { isRecord };

export interface BatchLockOwner {
  version: 1;
  token: string;
  pid: number;
  hostname: string;
  startedAt: string;
  processStart?: string;
}

export function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${label} must contain a JSON object`);
  return value;
}

export function isOneOf<const T extends readonly unknown[]>(allowed: T, value: unknown): value is T[number] {
  return allowed.includes(value);
}

export function isIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string'
    && !Number.isNaN(Date.parse(value))
    && new Date(value).toISOString() === value;
}

export function parseBatchLockOwner(value: unknown): BatchLockOwner | undefined {
  if (!isRecord(value)) return undefined;
  if (
    value.version !== 1
    || typeof value.token !== 'string' || !value.token
    || typeof value.pid !== 'number' || !Number.isInteger(value.pid) || value.pid <= 0
    || typeof value.hostname !== 'string' || !value.hostname
    || !isIsoTimestamp(value.startedAt)
    || (value.processStart !== undefined && (typeof value.processStart !== 'string' || !value.processStart))
  ) {
    return undefined;
  }
  return {
    version: 1,
    token: value.token,
    pid: value.pid,
    hostname: value.hostname,
    startedAt: value.startedAt,
    ...(typeof value.processStart === 'string' ? { processStart: value.processStart } : {}),
  };
}
