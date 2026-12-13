import { constants as fsConstants, promises as fs } from 'node:fs';
import path from 'node:path';

import { GATEWAY_IDS, GEMINI_MODELS, PROVIDER_IDS } from '@open-ocr/engine/providers';
import { batchMetadataError, CliExitError } from './errors';
import { asRecord, isIsoTimestamp, isOneOf, parseBatchLockOwner } from './jsonValidation';
import { artifactFileExists, parseCliManifest, parseUsageSnapshot } from './manifest';
import {
  artifactPathKey,
  artifactPathVariants,
  batchLockOwnerState,
  transactionFileTarget,
  unreadableManifestError,
  type BatchLockState,
} from './output';
import { CLI_MODES, type BatchSummary, type ManifestEntry, type OcrJobResult } from './types';

export const MAX_STATUS_SCAN_DIRECTORIES = 4_096;

export interface BatchStatusEntry {
  source: string;
  sourceKind: 'path' | 'synthetic';
  status: ManifestEntry['status'];
  queued?: true;
  completedAt: string;
  outputFiles: string[];
  missingOutputFiles: string[];
  sourceExists: boolean;
  error?: string;
}

export interface BatchStatusLock {
  path: string;
  ownerValid: boolean;
  state: BatchLockState;
  pid?: number;
  hostname?: string;
  startedAt?: string;
}

export interface BatchStatusReport {
  outputDirectory: string;
  manifestPath: string;
  summaryPath: string;
  lockPath: string;
  manifestPresent: boolean;
  summaryPresent: boolean;
  activeLock?: BatchStatusLock;
  cumulativeUsage?: BatchSummary['usage'];
  untrackedArtifacts: string[];
  strayTempFiles: string[];
  unscannedDirectories: number;
  lastRun?: Pick<
    BatchSummary,
    'startedAt' | 'completedAt' | 'durationMs' | 'mode' | 'provider' | 'gateway' | 'model' | 'usage' | 'costLimitReached'
  > & { incomplete: boolean };
  counts: {
    total: number;
    succeeded: number;
    partial: number;
    failed: number;
    skipped: number;
    missingArtifacts: number;
    missingSources: number;
    interrupted: number;
    queued: number;
    untrackedArtifacts: number;
    strayTempFiles: number;
  };
  sourceDrift: boolean;
  healthy: boolean;
  entries: BatchStatusEntry[];
}

interface ParsedSummary {
  startedAt: string;
  completedAt: string;
  durationMs: number;
  total: number;
  succeeded: number;
  partial: number;
  failed: number;
  skipped: number;
  mode: BatchSummary['mode'];
  provider: NonNullable<BatchSummary['provider']>;
  gateway: NonNullable<BatchSummary['gateway']>;
  model: BatchSummary['model'];
  usage: BatchSummary['usage'];
  costLimitReached: boolean;
  results: Array<Pick<OcrJobResult, 'status' | 'skipReason'>>;
}

const METADATA_FILES = ['.open-ocr-manifest.json', 'batch-summary.json', '.open-ocr.lock'];
const SKIPPED_DIRECTORY_NAMES = new Set(['node_modules', '.git']);
const ALLOWED_STATUSES = ['succeeded', 'partial', 'failed', 'skipped'] as const;
const ALLOWED_SKIP_REASONS = ['validated', 'resumed', 'cancelled', 'cost-limit', 'fail-fast'] as const;

const isNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const isNonNegNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath, fsConstants.F_OK);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
}

async function readJsonIfPresent(
  filePath: string,
  invalidJson: (error: SyntaxError) => CliExitError = (error) => batchMetadataError(`Invalid JSON in ${filePath}: ${error.message}`),
): Promise<unknown> {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8')) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    if (error instanceof SyntaxError) throw invalidJson(error);
    throw error;
  }
}

async function readBatchLockIfPresent(lockPath: string): Promise<BatchStatusLock | undefined> {
  let value: unknown;
  try {
    value = JSON.parse(await fs.readFile(lockPath, 'utf8')) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    if (error instanceof SyntaxError) return { path: lockPath, ownerValid: false, state: 'unverifiable' };
    throw error;
  }
  const owner = parseBatchLockOwner(value);
  if (!owner) return { path: lockPath, ownerValid: false, state: 'unverifiable' };
  return {
    path: lockPath,
    ownerValid: true,
    state: batchLockOwnerState(owner),
    pid: owner.pid,
    hostname: owner.hostname,
    startedAt: owner.startedAt,
  };
}

function summaryRecord(value: unknown, label: string): Record<string, unknown> {
  try {
    return asRecord(value, label);
  } catch (error) {
    throw batchMetadataError(error instanceof Error ? error.message : String(error));
  }
}

function parseSummaryResult(value: unknown, label: string): Pick<OcrJobResult, 'status' | 'skipReason'> {
  const rec = summaryRecord(value, label);
  if (!isOneOf(ALLOWED_STATUSES, rec.status)) throw batchMetadataError(`${label} has an invalid status`);
  if (rec.skipReason !== undefined && !isOneOf(ALLOWED_SKIP_REASONS, rec.skipReason)) {
    throw batchMetadataError(`${label} has an invalid skipReason`);
  }
  if (rec.status !== 'skipped' && rec.skipReason !== undefined) {
    throw batchMetadataError(`${label} has a skipReason but is not skipped`);
  }
  return { status: rec.status, ...(rec.skipReason ? { skipReason: rec.skipReason } : {}) };
}

function parseSummary(value: unknown, summaryPath: string): ParsedSummary | undefined {
  if (value === undefined) return undefined;
  const rec = summaryRecord(value, summaryPath);
  const usage = summaryRecord(rec.usage, `${summaryPath}: usage`);
  const { provider, gateway, mode, model } = rec;
  const countKeys = ['total', 'succeeded', 'partial', 'failed', 'skipped'] as const;
  const usageIntKeys = ['requests', 'inputTokens', 'outputTokens', 'thoughtTokens', 'toolTokens', 'cachedTokens', 'totalTokens'] as const;

  if (
    rec.version !== 1
    || !isIsoTimestamp(rec.startedAt)
    || !isIsoTimestamp(rec.completedAt)
    || Date.parse(rec.completedAt) < Date.parse(rec.startedAt)
    || !isOneOf(CLI_MODES, mode)
    || typeof model !== 'string' || model.trim().length === 0
    || !isOneOf(PROVIDER_IDS, provider)
    || !isOneOf(GATEWAY_IDS, gateway)
    || !isNonNegNum(rec.durationMs)
    || countKeys.some((k) => !isNonNegInt(rec[k]))
    || usageIntKeys.some((k) => !isNonNegInt(usage[k]))
    || !isNonNegNum(usage.estimatedCostUsd)
    || typeof rec.costLimitReached !== 'boolean'
    || !Array.isArray(rec.results)
  ) {
    throw batchMetadataError(`Invalid batch summary in ${summaryPath}`);
  }
  const [total, succeeded, partial, failed, skipped] = countKeys.map((k) => rec[k] as number);
  const results = (rec.results as unknown[]).map((r, i) => parseSummaryResult(r, `${summaryPath}: result ${i + 1}`));
  const countOf = (status: OcrJobResult['status']): number => results.filter((r) => r.status === status).length;
  if (
    results.length !== total
    || succeeded + partial + failed + skipped !== total
    || countOf('succeeded') !== succeeded
    || countOf('partial') !== partial
    || countOf('failed') !== failed
    || countOf('skipped') !== skipped
  ) {
    throw batchMetadataError(`Invalid batch summary counts in ${summaryPath}`);
  }
  return {
    startedAt: rec.startedAt,
    completedAt: rec.completedAt,
    durationMs: rec.durationMs,
    total, succeeded, partial, failed, skipped,
    mode, provider, gateway, model,
    usage: parseUsageSnapshot(usage, `${summaryPath}: usage`)!,
    costLimitReached: rec.costLimitReached,
    results,
  };
}

async function scanOutputDirectory(
  outputDirectory: string,
  recorded: Iterable<string>,
  owned: ReadonlySet<string>,
): Promise<{ untrackedArtifacts: string[]; strayTempFiles: string[]; unscannedDirectories: number }> {
  const byDir = new Map<string, Set<string>>();
  const add = (file: string): void => {
    const dir = path.dirname(file);
    let set = byDir.get(dir);
    if (!set) { set = new Set(); byDir.set(dir, set); }
    set.add(path.basename(file));
  };
  for (const name of METADATA_FILES) add(path.join(outputDirectory, name));
  for (const file of recorded) for (const variant of artifactPathVariants(file)) add(variant);

  const untrackedArtifacts: string[] = [];
  const strayTempFiles: string[] = [];
  let scanned = 0;
  let unscannedDirectories = 0;

  for (const [dir, names] of byDir) {
    if (path.relative(outputDirectory, dir).split(path.sep).some((s) => SKIPPED_DIRECTORY_NAMES.has(s))) continue;
    if (scanned >= MAX_STATUS_SCAN_DIRECTORIES) { unscannedDirectories += 1; continue; }
    scanned += 1;
    let entries: Array<{ name: string; isFile(): boolean }>;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES') continue;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const filePath = path.join(dir, entry.name);
      const txTarget = transactionFileTarget(entry.name);
      if (txTarget !== undefined) {
        if (names.has(txTarget)) strayTempFiles.push(filePath);
        continue;
      }
      if (!names.has(entry.name) || (dir === outputDirectory && METADATA_FILES.includes(entry.name))) continue;
      if (!owned.has(artifactPathKey(filePath))) untrackedArtifacts.push(filePath);
    }
  }
  untrackedArtifacts.sort((a, b) => a.localeCompare(b));
  strayTempFiles.sort((a, b) => a.localeCompare(b));
  return { untrackedArtifacts, strayTempFiles, unscannedDirectories };
}

export async function inspectBatchStatus(output: string, cwd: string): Promise<BatchStatusReport> {
  const outputDirectory = path.resolve(cwd, output);
  const manifestPath = path.join(outputDirectory, '.open-ocr-manifest.json');
  const summaryPath = path.join(outputDirectory, 'batch-summary.json');
  const lockPath = path.join(outputDirectory, '.open-ocr.lock');
  const [manifestValue, summaryValue, activeLock] = await Promise.all([
    readJsonIfPresent(manifestPath, (error) => unreadableManifestError(manifestPath, error)),
    readJsonIfPresent(summaryPath),
    readBatchLockIfPresent(lockPath),
  ]);
  if (manifestValue === undefined && summaryValue === undefined && activeLock === undefined) {
    throw new CliExitError(`No Open OCR batch metadata found in ${outputDirectory}`, 2, {
      code: 'INPUT_NOT_FOUND',
      category: 'input',
      retryable: false,
      hint: 'Point status at the batch output directory (extract writes ./open-ocr-output; run and MCP write .open-ocr-results/<runId>).',
    });
  }
  const manifest = manifestValue === undefined ? undefined : parseCliManifest(manifestValue, manifestPath);
  const summary = parseSummary(summaryValue, summaryPath);
  const owned = new Set<string>();
  const recorded: string[] = [];
  for (const entry of Object.values(manifest?.entries ?? {})) {
    for (const file of [...entry.outputFiles, ...(entry.ownedFiles ?? [])]) {
      owned.add(artifactPathKey(file));
      recorded.push(file);
    }
  }
  const { untrackedArtifacts, strayTempFiles, unscannedDirectories } = await scanOutputDirectory(outputDirectory, recorded, owned);
  const entries = await Promise.all(Object.entries(manifest?.entries ?? {}).map(async ([source, entry]): Promise<BatchStatusEntry> => {
    const existence = await Promise.all(entry.outputFiles.map(async (file) => ({ file, exists: await artifactFileExists(file) })));
    const synthetic = !path.isAbsolute(source);
    return {
      source,
      sourceKind: synthetic ? 'synthetic' : 'path',
      status: entry.status,
      ...(entry.queued ? { queued: true as const } : {}),
      completedAt: entry.completedAt,
      outputFiles: entry.outputFiles,
      missingOutputFiles: existence.filter((e) => !e.exists).map((e) => e.file),
      sourceExists: synthetic ? true : await pathExists(source),
      error: entry.error,
    };
  }));

  const counts = {
    total: summary?.total ?? entries.length,
    succeeded: summary?.succeeded ?? entries.filter((e) => e.status === 'succeeded').length,
    partial: summary?.partial ?? entries.filter((e) => e.status === 'partial').length,
    failed: summary?.failed ?? entries.filter((e) => e.status === 'failed').length,
    skipped: summary?.skipped ?? 0,
    missingArtifacts: entries.reduce((sum, e) => sum + e.missingOutputFiles.length, 0),
    missingSources: entries.filter((e) => !e.sourceExists).length,
    interrupted: entries.filter((e) => e.status === 'pending' && !e.queued).length,
    queued: entries.filter((e) => e.status === 'pending' && e.queued).length,
    untrackedArtifacts: untrackedArtifacts.length,
    strayTempFiles: strayTempFiles.length,
  };
  const lastRunIncomplete = summary?.results.some((r) => r.status === 'skipped' && r.skipReason !== 'resumed' && r.skipReason !== 'validated') ?? false;
  const manifestHasProblems = entries.some((e) => e.status !== 'succeeded' || e.missingOutputFiles.length > 0);
  const lastRunHasProblems = summary !== undefined && (summary.failed > 0 || summary.partial > 0 || summary.costLimitReached || lastRunIncomplete);

  return {
    outputDirectory, manifestPath, summaryPath, lockPath,
    manifestPresent: manifest !== undefined,
    summaryPresent: summary !== undefined,
    ...(activeLock ? { activeLock } : {}),
    ...(manifest?.usage ? { cumulativeUsage: manifest.usage } : {}),
    untrackedArtifacts, strayTempFiles, unscannedDirectories,
    ...(summary ? {
      lastRun: {
        startedAt: summary.startedAt, completedAt: summary.completedAt, durationMs: summary.durationMs,
        mode: summary.mode, provider: summary.provider, gateway: summary.gateway, model: summary.model,
        usage: summary.usage, costLimitReached: summary.costLimitReached, incomplete: lastRunIncomplete,
      },
    } : {}),
    counts,
    sourceDrift: counts.missingSources > 0,
    healthy: activeLock === undefined && !manifestHasProblems && !lastRunHasProblems
      && untrackedArtifacts.length === 0 && strayTempFiles.length === 0 && unscannedDirectories === 0,
    entries,
  };
}

export function renderBatchStatus(report: BatchStatusReport): string {
  const lines = [
    `Batch: ${report.outputDirectory}`,
    `${report.lastRun ? 'Last run documents' : 'Documents'}: ${report.counts.total} total, ${report.counts.succeeded} succeeded, ${report.counts.partial} partial, ${report.counts.failed} failed, ${report.counts.skipped} skipped`,
    `Artifacts: ${report.counts.missingArtifacts === 0 ? 'all present' : `${report.counts.missingArtifacts} missing`}`,
    `Sources: ${report.counts.missingSources === 0 ? 'all present' : `${report.counts.missingSources} missing or moved`}`,
  ];
  if (report.activeLock) {
    const owner = report.activeLock.ownerValid
      ? `PID ${report.activeLock.pid} on ${report.activeLock.hostname}, started ${report.activeLock.startedAt}`
      : 'owner details are invalid or unavailable';
    const state = report.activeLock.state === 'live' ? 'held by a running process'
      : report.activeLock.state === 'stale' ? 'stale; its owner is gone and the next extract reclaims it'
      : 'cannot be verified from this host';
    lines.push(`Batch lock: ${state} (${owner})`);
  }
  if (report.counts.interrupted > 0) lines.push(`Interrupted: ${report.counts.interrupted} document(s) were being written when a run stopped; resume re-extracts them`);
  if (report.unscannedDirectories > 0) lines.push(`Audit incomplete: ${report.unscannedDirectories} artifact ${report.unscannedDirectories === 1 ? 'directory' : 'directories'} beyond the ${MAX_STATUS_SCAN_DIRECTORIES}-directory limit were not checked for untracked or leftover files`);
  if (report.counts.queued > 0) lines.push(`Not started: ${report.counts.queued} document(s) were still queued when a run stopped; resume extracts them`);
  if (report.untrackedArtifacts.length > 0) lines.push(`Untracked files: ${report.untrackedArtifacts.length} artifact-like file(s) no manifest entry owns; resume will not replace them`);
  if (report.strayTempFiles.length > 0) {
    lines.push(report.activeLock?.state === 'live'
      ? `Leftover temp files: ${report.strayTempFiles.length} (a batch is running here; they may be its in-progress writes)`
      : `Leftover temp files: ${report.strayTempFiles.length} (from an interrupted write; the next extract into this directory cleans them up)`);
  }
  const usageLine = (label: string, u: BatchSummary['usage']): string =>
    `${label}: ${u.totalTokens} tokens, ${u.requests} requests, estimated $${u.estimatedCostUsd.toFixed(6)}`
    + (u.unreportedUsageRequests ? ` (${u.unreportedUsageRequests} response(s) reported no usage)` : '');
  if (report.lastRun) {
    lines.push(
      `Last run: ${report.lastRun.completedAt} with ${report.lastRun.provider}/${report.lastRun.model} via ${report.lastRun.gateway} in ${report.lastRun.mode} mode`,
      usageLine('Usage (last run)', report.lastRun.usage),
    );
    if (report.lastRun.provider === 'gemini' && !isOneOf(GEMINI_MODELS, report.lastRun.model)) {
      lines.push(`Note: ${report.lastRun.model} is no longer offered by this release; a rerun needs a current --model, which re-extracts every document.`);
    }
    if (report.lastRun.costLimitReached) lines.push('Last run stopped at its estimated cost limit.');
    else if (report.lastRun.incomplete) lines.push('Last run did not schedule or complete every document.');
  }
  if (report.cumulativeUsage) lines.push(usageLine('Usage (all runs)', report.cumulativeUsage));

  const appendCapped = (heading: string, items: string[]): void => {
    if (items.length === 0) return;
    lines.push('', heading);
    for (const item of items.slice(0, 20)) lines.push(`  - ${item}`);
    if (items.length > 20) lines.push(`  - …and ${items.length - 20} more`);
  };
  const issues = report.entries
    .filter((e) => e.status !== 'succeeded' || e.missingOutputFiles.length > 0)
    .map((e) => `${e.source}: ${[e.status, e.error, e.missingOutputFiles.length > 0 ? `${e.missingOutputFiles.length} missing artifact(s)` : undefined].filter(Boolean).join('; ')}`);
  appendCapped('Needs attention:', issues);
  appendCapped('Untracked artifact files:', report.untrackedArtifacts);
  appendCapped('Leftover temp files:', report.strayTempFiles);
  appendCapped('Source drift (artifacts remain auditable):', report.entries.filter((e) => e.sourceKind === 'path' && !e.sourceExists).map((e) => `${e.source}: missing or moved`));

  const status = report.activeLock?.state === 'live' ? 'Status: batch in progress'
    : report.activeLock?.state === 'stale' ? 'Status: interrupted (stale lock)'
    : report.activeLock ? 'Status: batch in progress or stale lock'
    : report.healthy ? 'Status: healthy' : 'Status: attention required';
  lines.push('', status);
  return `${lines.join('\n')}\n`;
}
