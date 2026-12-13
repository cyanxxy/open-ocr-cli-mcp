import { promises as fs } from 'node:fs';

import type { ProviderUsageSnapshot } from '@open-ocr/engine/providers';
import { batchMetadataError } from './errors';
import { asRecord, isIsoTimestamp } from './jsonValidation';
import type { CliManifest, ManifestEntry } from './types';

export async function artifactFileExists(filePath: string): Promise<boolean> {
  try {
    return (await fs.stat(filePath)).isFile();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
}

const isNonEmptyStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((e) => typeof e === 'string' && e.length > 0);

const isNonNegInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0;

function manifestRecord(value: unknown, label: string): Record<string, unknown> {
  try {
    return asRecord(value, label);
  } catch (error) {
    throw batchMetadataError(error instanceof Error ? error.message : String(error));
  }
}

const USAGE_INT_KEYS = [
  'requests', 'inputTokens', 'outputTokens', 'thoughtTokens', 'toolTokens', 'cachedTokens', 'totalTokens',
] as const;

export function parseUsageSnapshot(value: unknown, label: string): ProviderUsageSnapshot | undefined {
  if (value === undefined) return undefined;
  const r = manifestRecord(value, label);
  if (
    USAGE_INT_KEYS.some((k) => !isNonNegInt(r[k]))
    || typeof r.estimatedCostUsd !== 'number' || !Number.isFinite(r.estimatedCostUsd) || r.estimatedCostUsd < 0
    || (r.unreportedUsageRequests !== undefined && !isNonNegInt(r.unreportedUsageRequests))
    || (r.unmeteredPaidRequests !== undefined && !isNonNegInt(r.unmeteredPaidRequests))
  ) {
    throw batchMetadataError(`${label} is invalid`);
  }
  return {
    requests: r.requests as number,
    inputTokens: r.inputTokens as number,
    outputTokens: r.outputTokens as number,
    thoughtTokens: r.thoughtTokens as number,
    toolTokens: r.toolTokens as number,
    cachedTokens: r.cachedTokens as number,
    totalTokens: r.totalTokens as number,
    estimatedCostUsd: r.estimatedCostUsd,
    ...(r.unreportedUsageRequests ? { unreportedUsageRequests: r.unreportedUsageRequests } : {}),
    ...(r.unmeteredPaidRequests ? { unmeteredPaidRequests: r.unmeteredPaidRequests } : {}),
  };
}

export function addUsageSnapshots(left: ProviderUsageSnapshot | undefined, right: ProviderUsageSnapshot): ProviderUsageSnapshot {
  if (!left) return { ...right };
  const unreported = (left.unreportedUsageRequests ?? 0) + (right.unreportedUsageRequests ?? 0);
  const unmeteredPaid = (left.unmeteredPaidRequests ?? 0) + (right.unmeteredPaidRequests ?? 0);
  return {
    requests: left.requests + right.requests,
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    thoughtTokens: left.thoughtTokens + right.thoughtTokens,
    toolTokens: left.toolTokens + right.toolTokens,
    cachedTokens: left.cachedTokens + right.cachedTokens,
    totalTokens: left.totalTokens + right.totalTokens,
    estimatedCostUsd: Number((left.estimatedCostUsd + right.estimatedCostUsd).toFixed(8)),
    ...(unreported > 0 ? { unreportedUsageRequests: unreported } : {}),
    ...(unmeteredPaid > 0 ? { unmeteredPaidRequests: unmeteredPaid } : {}),
  };
}

const VALID_STATUSES = new Set(['succeeded', 'partial', 'failed', 'pending']);

export function parseCliManifest(value: unknown, manifestPath: string): CliManifest {
  const record = manifestRecord(value, manifestPath);
  if (record.version !== 1) throw batchMetadataError(`Unsupported manifest version in ${manifestPath}`);
  const rawEntries = manifestRecord(record.entries, `${manifestPath}: entries`);
  const entries: Record<string, ManifestEntry> = {};

  for (const [source, rawEntry] of Object.entries(rawEntries)) {
    if (!source) throw batchMetadataError(`${manifestPath} has an empty source key`);
    const entry = manifestRecord(rawEntry, `${manifestPath}: entry ${source}`);
    if (typeof entry.status !== 'string' || !VALID_STATUSES.has(entry.status)) {
      throw batchMetadataError(`${manifestPath}: entry ${source} has an invalid status`);
    }
    if (!isNonEmptyStringArray(entry.outputFiles)) {
      throw batchMetadataError(`${manifestPath}: entry ${source} has invalid outputFiles`);
    }
    if (entry.ownedFiles !== undefined && !isNonEmptyStringArray(entry.ownedFiles)) {
      throw batchMetadataError(`${manifestPath}: entry ${source} has invalid ownedFiles`);
    }
    if ((entry.status === 'succeeded' || entry.status === 'partial') && entry.outputFiles.length === 0) {
      throw batchMetadataError(`${manifestPath}: entry ${source} has no resumable output files`);
    }
    if (typeof entry.fingerprint !== 'string' || !entry.fingerprint || !isIsoTimestamp(entry.completedAt)) {
      throw batchMetadataError(`${manifestPath}: entry ${source} is incomplete`);
    }
    if (entry.error !== undefined && typeof entry.error !== 'string') {
      throw batchMetadataError(`${manifestPath}: entry ${source} has an invalid error`);
    }
    if (entry.queued !== undefined && (entry.queued !== true || entry.status !== 'pending')) {
      throw batchMetadataError(`${manifestPath}: entry ${source} has an invalid queued flag`);
    }
    entries[source] = {
      fingerprint: entry.fingerprint,
      status: entry.status as ManifestEntry['status'],
      ...(entry.queued === true ? { queued: true as const } : {}),
      outputFiles: [...entry.outputFiles],
      ...(entry.ownedFiles !== undefined ? { ownedFiles: [...entry.ownedFiles] } : {}),
      completedAt: entry.completedAt,
      ...(entry.error !== undefined ? { error: entry.error } : {}),
    };
  }

  const usage = parseUsageSnapshot(record.usage, `${manifestPath}: usage`);
  return { version: 1, entries, ...(usage ? { usage } : {}) };
}
