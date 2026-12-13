import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants as fsConstants, promises as fs, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import path from 'node:path';

import type { ProviderUsageSnapshot } from '@open-ocr/engine/providers';
import { CliExitError } from './errors';
import { escapesRoot } from './fileBoundary';
import { parseBatchLockOwner, type BatchLockOwner } from './jsonValidation';
import { artifactFileExists, parseCliManifest } from './manifest';
import type {
  BatchSummary,
  CliManifest,
  ManifestEntry,
  OcrArtifacts,
  ResolvedCliOptions,
  ResolvedInput,
} from './types';

const EMPTY_MANIFEST: CliManifest = { version: 1, entries: {} };
const OUTPUT_CONFLICT_HINT = 'Choose a new output path, pass --overwrite to replace the existing file(s), or rerun the job that wrote them to resume it.';
const RESUME_DISABLED_CONFLICT_HINT = 'This run has resume disabled, so existing artifacts are never reused or replaced. Drop --no-resume to resume the job that wrote them, pass --overwrite to re-extract and replace them, or choose a new --output directory.';
const PS_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const AGENT_INSTRUCTION_BASENAMES = new Set([
  'claude', 'claude.local', 'agents', 'agent', 'gemini', 'copilot-instructions',
  'codex', 'cursorrules', '.cursorrules', 'windsurfrules', '.windsurfrules',
  '.clinerules', 'conventions', 'skill',
]);
const RECORDED_ARTIFACT_EXTENSIONS = ['.md', '.json', '.csv', '.steps.json'];
const TRANSACTION_SUFFIX = /\.(\d+)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(tmp|bak)$/u;
const ARTIFACT_FILE_EXTENSION = /\.(?:md|json|csv)$/iu;
const HARD_LINK_FALLBACK_CODES = new Set(['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM', 'EXDEV']);
const MAX_LOCK_ACQUIRE_ATTEMPTS = 8;

export const STDIN_MANIFEST_KEY = '<stdin>';
export const MANIFEST_FLUSH_INTERVAL_MS = 1_000;

export interface BatchLockAcquireOptions {
  onWarning?: (message: string) => void;
}

export type BatchLockState = 'live' | 'stale' | 'unverifiable';
export type ArtifactExtension = 'md' | 'json' | 'csv' | 'steps.json';

export interface ArtifactTarget {
  path: string;
  extension: ArtifactExtension;
}

export interface ArtifactAvailabilityOptions {
  reclaimable?: ReadonlySet<string>;
  resumeActive?: boolean;
  resumeDisabled?: boolean;
}

export interface StaleTransactionFile {
  path: string;
  target: string;
  kind: 'tmp' | 'bak';
  pid: number;
}

export interface TransactionRecoveryOptions {
  lockAcquiredAtMs?: number;
}

export interface ManifestLoadOptions {
  unreadable?: 'set-aside' | 'ignore';
}

export interface ManifestLoadResult {
  unreadable?: true;
  setAsidePath?: string;
}

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function outputConflict(message: string, cause?: unknown, hint = OUTPUT_CONFLICT_HINT): CliExitError {
  return new CliExitError(message, 2, {
    ...(cause !== undefined ? { cause } : {}),
    code: 'OUTPUT_CONFLICT',
    category: 'output',
    retryable: false,
    hint,
  });
}

export function procStatStartTicks(stat: string): string | undefined {
  const close = stat.lastIndexOf(')');
  if (close < 0 || stat[close + 1] !== ' ') return undefined;
  const ticks = stat.slice(close + 2).split(' ')[19];
  return ticks && /^\d+$/u.test(ticks) ? ticks : undefined;
}

export function parsePsLstartUtc(text: string): number | undefined {
  const match = /^[A-Z][a-z]{2} +([A-Z][a-z]{2}) +(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/u.exec(text.trim());
  if (!match) return undefined;
  const month = PS_MONTHS.indexOf(match[1]);
  if (month < 0) return undefined;
  const ms = Date.UTC(Number(match[6]), month, Number(match[2]), Number(match[3]), Number(match[4]), Number(match[5]));
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : undefined;
}

export function processStartIdentity(pid: number): string | undefined {
  try {
    if (process.platform === 'linux') {
      const ticks = procStatStartTicks(readFileSync(`/proc/${pid}/stat`, 'utf8'));
      if (!ticks) return undefined;
      let bootId = '';
      try { bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); } catch { /* container */ }
      return `linux:${bootId}:${ticks}`;
    }
    if (process.platform === 'win32') return undefined;
    const started = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2_000,
      env: { ...(process.env.PATH !== undefined ? { PATH: process.env.PATH } : {}), LC_ALL: 'C', LANG: 'C', TZ: 'UTC' },
    });
    const epochSeconds = parsePsLstartUtc(started);
    return epochSeconds === undefined ? undefined : `ps-utc:${epochSeconds}`;
  } catch {
    return undefined;
  }
}

export function sameProcessStart(recorded: string, current: string): boolean | undefined {
  const recLinux = /^linux:([^:]*):(\d+)$/u.exec(recorded);
  const curLinux = /^linux:([^:]*):(\d+)$/u.exec(current);
  if (recLinux && curLinux) {
    if (recLinux[2] !== curLinux[2]) return false;
    return !(recLinux[1] && curLinux[1] && recLinux[1] !== curLinux[1]);
  }
  const recPs = /^ps-utc:(\d+)$/u.exec(recorded);
  const curPs = /^ps-utc:(\d+)$/u.exec(current);
  if (recPs && curPs) return Math.abs(Number(recPs[1]) - Number(curPs[1])) <= 1;
  return undefined;
}

let ownProcessStart: string | undefined | null = null;
function currentProcessStartIdentity(): string | undefined {
  if (ownProcessStart === null) ownProcessStart = processStartIdentity(process.pid);
  return ownProcessStart;
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    if (code === 'EPERM') return true;
    throw error;
  }
}

export function batchLockOwnerState(owner: BatchLockOwner): BatchLockState {
  if (owner.hostname !== hostname()) return 'unverifiable';
  if (!processIsAlive(owner.pid)) return 'stale';
  if (owner.processStart !== undefined) {
    const current = processStartIdentity(owner.pid);
    if (current !== undefined && sameProcessStart(owner.processStart, current) === false) return 'stale';
  }
  return 'live';
}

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

function csvUnavailable(): CliExitError {
  return new CliExitError('This extraction returned no table rows and the preset declares no columns, so no CSV could be produced', 1, {
    code: 'OUTPUT_INVALID',
    category: 'output',
    retryable: false,
    hint: 'Request --format json or markdown (or all) to keep the extracted fields, or check that the document contains a table.',
  });
}

export function primaryArtifact(artifacts: OcrArtifacts, format: ResolvedCliOptions['format']): string {
  if (format === 'json') {
    if (artifacts.json === undefined) throw new Error('This extraction did not produce JSON output');
    return `${JSON.stringify(artifacts.json, null, 2)}\n`;
  }
  if (format === 'csv') {
    if (!artifacts.csv) throw csvUnavailable();
    return artifacts.csv.replace(/\n?$/, '\n');
  }
  if (!artifacts.markdown) throw new Error('This extraction did not produce Markdown output');
  return artifacts.markdown.replace(/\n?$/, '\n');
}

function artifactEntries(artifacts: OcrArtifacts, format: ResolvedCliOptions['format']): Array<[ArtifactExtension, string]> {
  const entries: Array<[ArtifactExtension, string]> = [];
  if ((format === 'markdown' || format === 'all') && artifacts.markdown) entries.push(['md', artifacts.markdown.replace(/\n?$/, '\n')]);
  if ((format === 'json' || format === 'all') && artifacts.json !== undefined) entries.push(['json', `${JSON.stringify(artifacts.json, null, 2)}\n`]);
  if ((format === 'csv' || format === 'all') && artifacts.csv) entries.push(['csv', artifacts.csv.replace(/\n?$/, '\n')]);
  if (format === 'all' && artifacts.agentSteps) entries.push(['steps.json', `${JSON.stringify(artifacts.agentSteps, null, 2)}\n`]);
  if (format === 'csv' && !artifacts.csv) throw csvUnavailable();
  if (entries.length === 0) throw new Error(`No artifact is available for format ${format}`);
  return entries;
}

export function assertArtifactFormatAvailable(artifacts: OcrArtifacts, format: ResolvedCliOptions['format']): void {
  void artifactEntries(artifacts, format);
}

const withoutLeadingDot = (segment: string): string => (segment.startsWith('.') ? `_${segment}` : segment);

export function neutralizeAgentInstructionPath(directorySegments: string[], name: string): string[] {
  const safeName = AGENT_INSTRUCTION_BASENAMES.has(name.toLowerCase()) ? `${name}.ocr` : name;
  return [...directorySegments.map(withoutLeadingDot), withoutLeadingDot(safeName)];
}

function safeOutputRelative(input: ResolvedInput): string {
  const parsed = path.posix.parse(input.relativePath.replaceAll('\\', '/'));
  const segments = parsed.dir.split('/').filter((s) => s && s !== '.' && s !== '..');
  return path.join(...neutralizeAgentInstructionPath(segments, parsed.name));
}

function isLegacyArtifactLayout(outputDirectory: string, filePath: string, inputRelativePath: string): boolean {
  const resolved = path.resolve(filePath);
  const relative = path.relative(outputDirectory, resolved);
  if (escapesRoot(relative)) return false;
  if (relative.split(path.sep).some((seg) => seg.startsWith('.'))) return true;
  const inputName = path.posix.parse(inputRelativePath.replaceAll('\\', '/')).name.toLowerCase();
  if (!AGENT_INSTRUCTION_BASENAMES.has(inputName)) return false;
  const base = path.basename(resolved).toLowerCase();
  return RECORDED_ARTIFACT_EXTENSIONS.some((ext) => base === `${inputName}${ext}`);
}

function plannedArtifactExtensions(options: ResolvedCliOptions): ArtifactExtension[] {
  if (options.format === 'markdown') return ['md'];
  if (options.format === 'json') return ['json'];
  if (options.format === 'csv') return ['csv'];
  return options.mode === 'agentic' ? ['md', 'json', 'steps.json'] : ['md', 'json'];
}

function possibleArtifactExtensions(options: ResolvedCliOptions): ArtifactExtension[] {
  if (options.format !== 'all') return plannedArtifactExtensions(options);
  return options.mode === 'template' ? ['md', 'json', 'csv'] : plannedArtifactExtensions(options);
}

export function defaultOutputDirectory(options: ResolvedCliOptions): string {
  return path.resolve(options.cwd, options.output ?? 'open-ocr-output');
}

export async function resolvesToSingleArtifactFile(options: ResolvedCliOptions, totalInputs: number): Promise<boolean> {
  if (options.outputPathKind === 'directory') return false;
  if (totalInputs !== 1 || !options.output || options.format === 'all') return false;
  if (options.outputPathKind === 'file') return true;
  if (!path.extname(options.output)) return false;
  const explicitOutput = path.resolve(options.cwd, options.output);
  return !(await pathExists(explicitOutput) && (await fs.stat(explicitOutput)).isDirectory());
}

export function artifactTargetFromPath(filePath: string): ArtifactTarget {
  if (filePath.endsWith('.steps.json')) return { path: filePath, extension: 'steps.json' };
  if (filePath.endsWith('.json')) return { path: filePath, extension: 'json' };
  if (filePath.endsWith('.csv')) return { path: filePath, extension: 'csv' };
  return { path: filePath, extension: 'md' };
}

async function resolveArtifactTargets(
  input: ResolvedInput,
  extensions: ArtifactExtension[],
  options: ResolvedCliOptions,
  totalInputs: number,
): Promise<ArtifactTarget[]> {
  if (await resolvesToSingleArtifactFile(options, totalInputs)) {
    return [{ path: path.resolve(options.cwd, options.output!), extension: extensions[0] }];
  }
  const base = path.join(defaultOutputDirectory(options), safeOutputRelative(input));
  return extensions.map((extension) => ({ path: `${base}.${extension}`, extension }));
}

const writesOutputFiles = (options: ResolvedCliOptions, totalInputs: number): boolean =>
  totalInputs > 1 || Boolean(options.output) || options.format === 'all';

export async function plannedArtifactTargets(input: ResolvedInput, options: ResolvedCliOptions, totalInputs: number): Promise<ArtifactTarget[]> {
  return writesOutputFiles(options, totalInputs) ? resolveArtifactTargets(input, plannedArtifactExtensions(options), options, totalInputs) : [];
}

export async function possibleArtifactTargets(input: ResolvedInput, options: ResolvedCliOptions, totalInputs: number): Promise<ArtifactTarget[]> {
  return writesOutputFiles(options, totalInputs) ? resolveArtifactTargets(input, possibleArtifactExtensions(options), options, totalInputs) : [];
}

export const artifactPathKey = (target: string): string => path.resolve(target);

export async function assertArtifactTargetsAvailable(
  input: ResolvedInput,
  options: ResolvedCliOptions,
  totalInputs: number,
  availability: ArtifactAvailabilityOptions = {},
): Promise<void> {
  if (!writesOutputFiles(options, totalInputs)) return;
  const reclaimable = availability.reclaimable ?? new Set<string>();
  const targets = await resolveArtifactTargets(input, possibleArtifactExtensions(options), options, totalInputs);
  const existing = (await Promise.all(targets.map(async ({ path: target }): Promise<string | undefined> => {
    try {
      const meta = await fs.lstat(target);
      if (meta.isDirectory()) throw outputConflict(`Output artifact path is occupied by a directory: ${target}`);
      return options.overwrite || reclaimable.has(artifactPathKey(target)) ? undefined : target;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }))).filter((t): t is string => t !== undefined);
  if (existing.length === 0) return;
  if (availability.resumeActive) {
    throw outputConflict(
      `Output already exists before extraction and no resume manifest entry claims it for ${input.displayPath}: ${existing.join(', ')}.`,
      undefined,
      'Move or remove the untracked file, or pick a different output directory; resume only replaces artifacts its own manifest recorded for this input.',
    );
  }
  const hint = availability.resumeDisabled ? RESUME_DISABLED_CONFLICT_HINT : OUTPUT_CONFLICT_HINT;
  throw outputConflict(`Output already exists before extraction: ${existing.join(', ')}. ${hint}`, undefined, hint);
}

export function transactionFileTarget(name: string): string | undefined {
  const match = TRANSACTION_SUFFIX.exec(name);
  return match ? name.slice(0, match.index) : undefined;
}

export function artifactPathVariants(file: string): string[] {
  const resolved = path.resolve(file);
  const ext = ARTIFACT_FILE_EXTENSION.exec(resolved)?.[0];
  if (!ext) return [resolved];
  const stem = resolved.slice(0, -ext.length);
  return ['.md', '.json', '.csv'].map((candidate) => `${stem}${candidate}`);
}

export async function findStaleTransactionFiles(targets: Iterable<string>): Promise<StaleTransactionFile[]> {
  const byDir = new Map<string, Set<string>>();
  for (const target of targets) {
    const resolved = path.resolve(target);
    const dir = path.dirname(resolved);
    let set = byDir.get(dir);
    if (!set) { set = new Set(); byDir.set(dir, set); }
    set.add(path.basename(resolved));
  }
  const found: StaleTransactionFile[] = [];
  await Promise.all([...byDir].map(async ([dir, names]) => {
    let entries: string[];
    try {
      entries = await fs.readdir(dir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return;
      throw error;
    }
    for (const entry of entries) {
      const match = TRANSACTION_SUFFIX.exec(entry);
      if (!match) continue;
      const base = entry.slice(0, match.index);
      if (!names.has(base)) continue;
      found.push({ path: path.join(dir, entry), target: path.join(dir, base), kind: match[2] as 'tmp' | 'bak', pid: Number(match[1]) });
    }
  }));
  return found.sort((a, b) => a.path.localeCompare(b.path));
}

async function lastTouchedMs(filePath: string): Promise<number | undefined> {
  try {
    const stats = await fs.lstat(filePath);
    return Math.max(stats.mtimeMs, stats.ctimeMs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function recoverStaleTransactionFiles(
  targets: Iterable<string>,
  options: TransactionRecoveryOptions = {},
): Promise<{ removed: string[]; restored: string[] }> {
  const removed: string[] = [];
  const restored: string[] = [];
  for (const file of await findStaleTransactionFiles(targets)) {
    if (processIsAlive(file.pid)) {
      if (options.lockAcquiredAtMs === undefined) {
        if (file.pid !== process.pid) continue;
      } else {
        const touched = await lastTouchedMs(file.path);
        if (touched === undefined || touched >= options.lockAcquiredAtMs) continue;
      }
    }
    if (file.kind === 'bak' && !(await pathExists(file.target))) {
      await fs.rename(file.path, file.target);
      restored.push(file.target);
      continue;
    }
    await fs.rm(file.path, { force: true });
    removed.push(file.path);
  }
  return { removed, restored };
}

export async function assertNoOutputCollisions(
  inputs: ResolvedInput[],
  options: ResolvedCliOptions,
  reserveJobMetadata = inputs.length > 1,
): Promise<void> {
  const owners = new Map<string, string[]>();
  const addOwner = (target: string, source: string): void => {
    const key = path.normalize(target).normalize('NFC').toLowerCase();
    const list = owners.get(key);
    if (list) list.push(source);
    else owners.set(key, [source]);
  };
  if (reserveJobMetadata) {
    const dir = defaultOutputDirectory(options);
    for (const file of ['.open-ocr-manifest.json', 'batch-summary.json', '.open-ocr.lock']) {
      addOwner(path.join(dir, file), 'reserved job metadata');
    }
  }
  await Promise.all(inputs.map(async (input) => {
    const targets = await resolveArtifactTargets(input, possibleArtifactExtensions(options), options, inputs.length);
    for (const { path: target } of targets) addOwner(target, input.displayPath);
  }));
  const collisions = [...owners.entries()].filter(([, sources]) => sources.length > 1);
  for (const [target, sources] of owners) {
    let parent = path.dirname(target);
    while (parent !== path.dirname(parent)) {
      const parentOwners = owners.get(parent);
      if (parentOwners) collisions.push([target, [...parentOwners, ...sources]]);
      parent = path.dirname(parent);
    }
  }
  if (collisions.length === 0) return;
  const details = collisions.slice(0, 5).map(([target, sources]) => `${target} <= ${sources.join(', ')}`).join('; ');
  const rem = collisions.length > 5 ? `; and ${collisions.length - 5} more` : '';
  throw outputConflict(
    `Output path collision detected before extraction: ${details}${rem}. Rename same-stem inputs or process them into separate output directories.`,
    undefined,
    'Rename one of the colliding inputs, or extract them into separate --output directories; --overwrite cannot resolve a collision between two inputs of the same run.',
  );
}

async function writeNewFileDurably(file: string, content: string): Promise<void> {
  const handle = await fs.open(file, 'wx');
  try {
    await handle.writeFile(content, { encoding: 'utf8' });
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function syncDirectory(directory: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    handle = await fs.open(directory, 'r');
    await handle.sync();
  } catch { /* best-effort */ } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function writeExclusiveFallback(target: string, content: string): Promise<void> {
  const handle = await fs.open(target, 'wx');
  let failure: unknown;
  try {
    await handle.writeFile(content, { encoding: 'utf8' });
    await handle.sync();
  } catch (error) {
    failure = error;
  }
  try {
    await handle.close();
  } catch (error) {
    failure = failure === undefined ? error : new Error(`${errorMessage(failure)}; close also failed: ${errorMessage(error)}`, { cause: failure });
  }
  if (failure === undefined) return;
  try {
    await fs.rm(target, { force: true });
  } catch (cleanupError) {
    throw new AggregateError([failure, cleanupError], `${errorMessage(failure)}; exclusive-write cleanup also failed: ${errorMessage(cleanupError)}`, { cause: cleanupError });
  }
  throw failure instanceof Error ? failure : new Error(errorMessage(failure));
}

async function commitStagedNoClobber(temporary: string, target: string, content: string): Promise<void> {
  try {
    await fs.link(temporary, target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!code || !HARD_LINK_FALLBACK_CODES.has(code)) throw error;
    await writeExclusiveFallback(target, content);
  }
}

async function mkdirInsideRoot(containRoot: string, realRoot: string, directory: string): Promise<void> {
  const outside = (): CliExitError => outputConflict(`Output artifact directory resolves outside the output directory: ${directory}`);
  const relative = path.relative(containRoot, directory);
  if (escapesRoot(relative)) throw outside();
  let current = containRoot;
  for (const segment of relative.split(path.sep).filter((part) => part.length > 0)) {
    current = path.join(current, segment);
    let meta = await fs.lstat(current).catch((e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? undefined : Promise.reject(e)));
    if (meta === undefined) {
      await fs.mkdir(current).catch((e: NodeJS.ErrnoException) => (e.code === 'EEXIST' ? undefined : Promise.reject(e)));
      meta = await fs.lstat(current);
    }
    if (meta.isSymbolicLink()) {
      const real = await fs.realpath(current).catch(() => { throw outside(); });
      if (escapesRoot(path.relative(realRoot, real))) throw outside();
      meta = await fs.stat(current);
    }
    if (!meta.isDirectory()) throw outputConflict(`Output artifact path component is not a directory: ${current}`);
  }
}

async function commitArtifacts(
  targets: ReadonlyArray<readonly [string, string]>,
  overwrite: boolean,
  reclaimable: ReadonlySet<string> = new Set(),
  containRoot?: string,
): Promise<void> {
  const txId = `${process.pid}-${randomUUID()}`;
  let realRoot: string | undefined;
  if (containRoot !== undefined) {
    await fs.mkdir(containRoot, { recursive: true });
    realRoot = await fs.realpath(containRoot);
  }
  const staged: Array<{ target: string; temporary: string; content: string; replace: boolean; backup?: string; committed: boolean }> = [];
  try {
    for (const [target, content] of targets) {
      const parentDir = path.dirname(target);
      if (containRoot !== undefined && realRoot !== undefined) await mkdirInsideRoot(containRoot, realRoot, parentDir);
      else await fs.mkdir(parentDir, { recursive: true });
      if (realRoot !== undefined && escapesRoot(path.relative(realRoot, await fs.realpath(parentDir)))) {
        throw outputConflict(`Output artifact directory resolves outside the output directory: ${parentDir}`);
      }
      const replace = overwrite || reclaimable.has(artifactPathKey(target));
      if (!replace && await pathExists(target)) throw outputConflict(`Output already exists: ${target}. ${OUTPUT_CONFLICT_HINT}`);
      const temporary = `${target}.${txId}.tmp`;
      await writeNewFileDurably(temporary, content);
      staged.push({ target, temporary, content, replace, committed: false });
    }
    for (const entry of staged) {
      if (entry.replace && await pathExists(entry.target)) {
        if ((await fs.lstat(entry.target)).isDirectory()) throw outputConflict(`Output artifact path is occupied by a directory: ${entry.target}`);
        entry.backup = `${entry.target}.${txId}.bak`;
        await fs.rename(entry.target, entry.backup);
      } else if (!entry.replace && await pathExists(entry.target)) {
        throw outputConflict(`Output already exists: ${entry.target}. ${OUTPUT_CONFLICT_HINT}`);
      }
      if (entry.replace) await fs.rename(entry.temporary, entry.target);
      else {
        await commitStagedNoClobber(entry.temporary, entry.target, entry.content);
        await fs.rm(entry.temporary, { force: true });
      }
      entry.committed = true;
    }
    await Promise.all([...new Set(staged.map((e) => path.dirname(e.target)))].map(syncDirectory));
    await Promise.all(staged.map((e) => (e.backup ? fs.rm(e.backup, { force: true }).catch(() => undefined) : Promise.resolve())));
  } catch (error) {
    const rollbackFailures: string[] = [];
    const tryStep = async (label: string, fn: () => Promise<void>): Promise<void> => {
      try { await fn(); } catch (e) { rollbackFailures.push(`${label}: ${errorMessage(e)}`); }
    };
    for (const entry of [...staged].reverse()) {
      if (entry.committed) await tryStep(`remove committed ${entry.target}`, () => fs.rm(entry.target, { force: true }));
      if (entry.backup) await tryStep(`restore backup ${entry.target}`, () => fs.rename(entry.backup!, entry.target));
      await tryStep(`remove staged ${entry.temporary}`, () => fs.rm(entry.temporary, { force: true }));
    }
    if (rollbackFailures.length > 0) {
      throw new Error(`${errorMessage(error)}; artifact rollback also failed: ${rollbackFailures.join('; ')}`, { cause: error });
    }
    throw error;
  }
}

export async function writeTextFileAtomically(target: string, content: string, overwrite: boolean): Promise<void> {
  await fs.mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}-${randomUUID()}.tmp`;
  try {
    await writeNewFileDurably(temporary, content);
    if (overwrite) {
      await fs.rename(temporary, target);
    } else {
      await commitStagedNoClobber(temporary, target, content);
      await fs.rm(temporary, { force: true }).catch(() => undefined);
    }
  } catch (error) {
    try {
      await fs.rm(temporary, { force: true });
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], `${errorMessage(error)}; staged-file cleanup also failed: ${errorMessage(cleanupError)}`, { cause: cleanupError });
    }
    throw error;
  }
  await syncDirectory(path.dirname(target));
}

export async function writeArtifacts(
  input: ResolvedInput,
  artifacts: OcrArtifacts,
  options: ResolvedCliOptions,
  totalInputs: number,
  reclaimable?: ReadonlySet<string>,
): Promise<ArtifactTarget[]> {
  const entries = artifactEntries(artifacts, options.format);
  const targets = await resolveArtifactTargets(input, entries.map(([ext]) => ext), options, totalInputs);
  await commitArtifacts(
    targets.map((target, index) => [target.path, entries[index][1]] as const),
    options.overwrite,
    reclaimable,
    await resolvesToSingleArtifactFile(options, totalInputs) ? undefined : defaultOutputDirectory(options),
  );
  return targets;
}

export function unreadableManifestError(manifestPath: string, error: SyntaxError): CliExitError {
  return new CliExitError(`Invalid JSON in ${manifestPath}: ${error.message}`, 2, {
    cause: error,
    code: 'INPUT_INVALID',
    category: 'input',
    retryable: false,
    hint: `The resume manifest ${manifestPath} is not valid JSON (a crash during a write can leave it empty). `
      + 'Delete it, or rerun extract with --overwrite, to restart this directory\'s resume state and its cumulative --max-cost total.',
  });
}

export class ManifestStore {
  private readonly manifestPath: string;
  private manifest: CliManifest = { ...EMPTY_MANIFEST, entries: {} };
  private pendingWrite: Promise<void> = Promise.resolve();
  private queuedWrite: Promise<void> | undefined;
  private deferredTimer: NodeJS.Timeout | undefined;
  private deferredFailure: unknown;
  private completedWrites = 0;
  private usageSource: (() => ProviderUsageSnapshot | undefined) | undefined;

  constructor(outputDirectory: string) {
    this.manifestPath = path.join(outputDirectory, '.open-ocr-manifest.json');
  }

  get path(): string { return this.manifestPath; }
  get writeCount(): number { return this.completedWrites; }

  async load(options: ManifestLoadOptions = {}): Promise<ManifestLoadResult> {
    let raw: string;
    try {
      raw = await fs.readFile(this.manifestPath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw error;
    }
    let value: unknown;
    try {
      value = JSON.parse(raw) as unknown;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      if (options.unreadable === 'ignore') return { unreadable: true };
      if (options.unreadable !== 'set-aside') throw unreadableManifestError(this.manifestPath, error);
      const setAsidePath = `${this.manifestPath}.corrupt-${new Date().toISOString().replace(/[:.]/gu, '-')}`;
      await fs.rename(this.manifestPath, setAsidePath);
      return { unreadable: true, setAsidePath };
    }
    this.manifest = parseCliManifest(value, this.manifestPath);
    return {};
  }

  recordedUsage(): ProviderUsageSnapshot | undefined {
    return this.manifest.usage ? { ...this.manifest.usage } : undefined;
  }

  setUsageSource(source: () => ProviderUsageSnapshot | undefined): void {
    this.usageSource = source;
  }

  entry(key: string): ManifestEntry | undefined {
    const entry = this.manifest.entries[key];
    return entry ? { ...entry, outputFiles: [...entry.outputFiles] } : undefined;
  }

  async completedEntry(key: string, fingerprint: string, inputRelativePath = key): Promise<ManifestEntry | undefined> {
    const entry = this.manifest.entries[key];
    if (!entry || entry.status !== 'succeeded' || entry.fingerprint !== fingerprint) return undefined;
    const outputDirectory = path.dirname(this.manifestPath);
    if (entry.outputFiles.some((file) => isLegacyArtifactLayout(outputDirectory, file, inputRelativePath))) return undefined;
    if (!(await Promise.all(entry.outputFiles.map(artifactFileExists))).every(Boolean)) return undefined;
    return { ...entry, outputFiles: [...entry.outputFiles] };
  }

  recordedArtifactPaths(key: string): ReadonlySet<string> {
    const entry = this.manifest.entries[key];
    return new Set([...(entry?.outputFiles ?? []), ...(entry?.ownedFiles ?? [])].map(artifactPathKey));
  }

  allOwnedArtifactPaths(): Set<string> {
    const owned = new Set<string>();
    for (const key of Object.keys(this.manifest.entries)) {
      for (const file of this.recordedArtifactPaths(key)) owned.add(file);
    }
    return owned;
  }

  update(key: string, entry: ManifestEntry, options: { defer?: boolean } = {}): Promise<void> {
    this.apply(key, entry);
    if (options.defer) {
      this.scheduleDeferredWrite();
      return Promise.resolve();
    }
    return this.write();
  }

  updateMany(entries: Iterable<readonly [string, ManifestEntry]>): Promise<void> {
    for (const [key, entry] of entries) this.apply(key, entry);
    return this.write();
  }

  restore(key: string, entry: ManifestEntry | undefined): void {
    if (entry) this.manifest.entries[key] = { ...entry, outputFiles: [...entry.outputFiles] };
    else delete this.manifest.entries[key];
  }

  async flush(): Promise<void> {
    await this.write();
    const failure = this.deferredFailure;
    this.deferredFailure = undefined;
    if (failure !== undefined) throw failure instanceof Error ? failure : new Error(errorMessage(failure));
  }

  scheduleUsageWrite(): void {
    this.scheduleDeferredWrite();
  }

  private apply(key: string, entry: ManifestEntry): void {
    const previous = this.manifest.entries[key];
    const owned = [...new Set([
      ...(previous?.ownedFiles ?? []), ...(previous?.outputFiles ?? []),
      ...(entry.ownedFiles ?? []), ...entry.outputFiles,
    ].map(artifactPathKey))];
    this.manifest.entries[key] = { ...entry, ...(owned.length > 0 ? { ownedFiles: owned } : {}) };
  }

  private scheduleDeferredWrite(): void {
    if (this.deferredTimer) return;
    this.deferredTimer = setTimeout(() => {
      this.deferredTimer = undefined;
      this.write().catch((error: unknown) => { this.deferredFailure ??= error; });
    }, MANIFEST_FLUSH_INTERVAL_MS);
    this.deferredTimer.unref?.();
  }

  private write(): Promise<void> {
    if (this.queuedWrite) return this.queuedWrite;
    const queued = this.pendingWrite.catch(() => undefined).then(async () => {
      this.queuedWrite = undefined;
      if (this.deferredTimer) { clearTimeout(this.deferredTimer); this.deferredTimer = undefined; }
      const usage = this.usageSource?.();
      if (usage) this.manifest.usage = usage;
      await writeTextFileAtomically(this.manifestPath, `${JSON.stringify(this.manifest, null, 2)}\n`, true);
      this.completedWrites += 1;
    });
    this.queuedWrite = queued;
    this.pendingWrite = queued;
    return queued;
  }
}

export class BatchOutputLock {
  private constructor(
    readonly lockPath: string,
    private readonly owner: BatchLockOwner,
    readonly acquiredAtMs: number | undefined,
  ) {}

  static async acquire(outputDirectory: string, options: BatchLockAcquireOptions = {}): Promise<BatchOutputLock> {
    await fs.mkdir(outputDirectory, { recursive: true });
    const lockPath = path.join(outputDirectory, '.open-ocr.lock');
    const processStart = currentProcessStartIdentity();
    const owner: BatchLockOwner = {
      version: 1,
      token: randomUUID(),
      pid: process.pid,
      hostname: hostname(),
      startedAt: new Date().toISOString(),
      ...(processStart ? { processStart } : {}),
    };
    const manualRecovery = `Verify no batch is writing to ${outputDirectory}, then delete ${lockPath}.`;
    let lastError: unknown;

    for (let attempt = 0; attempt < MAX_LOCK_ACQUIRE_ATTEMPTS; attempt += 1) {
      try {
        await writeTextFileAtomically(lockPath, `${JSON.stringify(owner, null, 2)}\n`, false);
        const acquiredAtMs = await fs.stat(lockPath).then((s) => s.mtimeMs).catch(() => undefined);
        return new BatchOutputLock(lockPath, owner, acquiredAtMs);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        lastError = error;
      }

      let existingOwner: BatchLockOwner | undefined;
      try {
        existingOwner = parseBatchLockOwner(JSON.parse(await fs.readFile(lockPath, 'utf8')) as unknown);
      } catch (readError) {
        if ((readError as NodeJS.ErrnoException).code === 'ENOENT') continue;
      }
      if (!existingOwner) {
        throw outputConflict(`Batch output directory is locked and its owner metadata is invalid: ${lockPath}`, lastError, manualRecovery);
      }
      const state = batchLockOwnerState(existingOwner);
      if (state === 'unverifiable') {
        throw outputConflict(
          `Batch output directory is locked by PID ${existingOwner.pid} on host ${existingOwner.hostname} (started ${existingOwner.startedAt}), which cannot be checked from ${hostname()}: ${outputDirectory}`,
          lastError, manualRecovery,
        );
      }
      if (state === 'live') {
        throw outputConflict(
          `Batch output directory is in use by running PID ${existingOwner.pid} (started ${existingOwner.startedAt}): ${outputDirectory}`,
          lastError, 'Wait for that batch to finish, or write to a different output directory.',
        );
      }

      const aside = `${lockPath}.${process.pid}-${randomUUID()}.tmp`;
      try {
        await fs.rename(lockPath, aside);
      } catch (renameError) {
        if ((renameError as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw renameError;
      }
      const movedOwner = await fs.readFile(aside, 'utf8')
        .then((raw) => parseBatchLockOwner(JSON.parse(raw) as unknown))
        .catch(() => undefined);
      if (movedOwner?.token !== existingOwner.token) {
        await fs.link(aside, lockPath).catch(() => undefined);
        await fs.rm(aside, { force: true });
        throw outputConflict(
          `Batch lock ownership changed during stale-lock recovery: ${lockPath}`,
          lastError, 'Another process reclaimed the stale lock first; wait for it to finish, or write to a different output directory.',
        );
      }
      await fs.rm(aside, { force: true });
      options.onWarning?.(
        `Removed stale batch lock left by ${processIsAlive(existingOwner.pid) ? 'reused' : 'dead'} PID ${existingOwner.pid} on ${hostname()}: ${lockPath}`,
      );
    }
    throw outputConflict(
      `Could not acquire the batch lock after ${MAX_LOCK_ACQUIRE_ATTEMPTS} attempts; another process keeps taking it: ${lockPath}`,
      lastError, 'Wait for the other batch to finish, or write to a different output directory.',
    );
  }

  async release(): Promise<void> {
    let current: Partial<BatchLockOwner>;
    try {
      current = JSON.parse(await fs.readFile(this.lockPath, 'utf8')) as Partial<BatchLockOwner>;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    if (current.token !== this.owner.token) {
      throw outputConflict(`Batch lock ownership changed unexpectedly; refusing to remove ${this.lockPath}`);
    }
    await fs.rm(this.lockPath);
  }
}

export async function writeBatchSummary(summary: BatchSummary, outputDirectory: string): Promise<string> {
  const target = path.join(outputDirectory, 'batch-summary.json');
  await writeTextFileAtomically(target, `${JSON.stringify(summary, null, 2)}\n`, true);
  return target;
}
