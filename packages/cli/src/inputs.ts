import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { promises as fs, type Stats } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import type { Readable } from 'node:stream';

import { globIterate, Ignore, type IgnoreLike } from 'glob';

import { EXTENSION_TO_MIME, FILE_CONSTRAINTS, maxFileSizeForMime } from '@open-ocr/engine/constants';
import { abortReason, extractBase64Payload } from '@open-ocr/engine/shared';
import { CliExitError, type OcrErrorCode } from './errors';
import { GLOB_SYNTAX, openRegularFile } from './fileBoundary';
import { inspectImageMetadata, pdfjsDocumentAssetOptions } from './nodeRegionCropper';
import type { InspectFileReport, InspectSummary, ResolvedCliOptions, ResolvedInput } from './types';

const SUPPORTED_EXTENSIONS: ReadonlySet<string> = new Set(Object.keys(EXTENSION_TO_MIME));
const SUPPORTED_MIMES: ReadonlySet<string> = new Set([
  ...FILE_CONSTRAINTS.SUPPORTED_IMAGE_MIME_TYPES,
  ...FILE_CONSTRAINTS.SUPPORTED_DOCUMENT_MIME_TYPES,
]);
const DEFAULT_EXCLUDED_DIRECTORIES: ReadonlySet<string> = new Set(['node_modules', 'dist', 'build', 'vendor', 'target']);
const MAX_REPORTED_SKIP_NAMES = 3;
const DISCOVERY_IO_CONCURRENCY = 16;

export const DEFAULT_STDIN_NAME = 'stdin';

export const stdinDisplayPath = (stdinName: string): string =>
  (stdinName === DEFAULT_STDIN_NAME ? '<stdin>' : stdinName);

function inputError(message: string, code: OcrErrorCode = 'INPUT_INVALID', hint?: string): CliExitError {
  return new CliExitError(message, 2, {
    code,
    category: 'input',
    retryable: false,
    hint: hint ?? (code === 'INPUT_NOT_FOUND'
      ? 'Check the input path and working directory.'
      : 'Use a supported, non-empty image or PDF within the documented limits.'),
  });
}

/** Bounded-concurrency async map to prevent FD exhaustion (`EMFILE`) on large directories. */
async function mapLimited<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const worker = async (): Promise<void> => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx], idx);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** Zero-copy view of a Uint8Array as a base64 string. */
export function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.isBuffer(bytes)
    ? bytes.toString('base64')
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
}

/**
 * Parse a 1-based page selection expression like `"1"`, `"1-3"`, `"1-3,5,10-12"`.
 * Returns sorted, deduplicated 1-based page numbers capped at `MAX_SELECTED_PDF_PAGES`.
 */
export function parsePageSelection(spec: string): number[] {
  const trimmed = spec.trim();
  if (!trimmed) throw inputError('Page selection cannot be empty; use values like "1", "1-3", or "1-3,5"');
  const pages = new Set<number>();
  for (const part of trimmed.split(',')) {
    const token = part.trim();
    const match = /^(\d+)(?:\s*-\s*(\d+))?$/u.exec(token);
    if (!match) {
      throw inputError(`Invalid page selection "${token}"; use 1-based page numbers or ranges like "1-3,5"`);
    }
    const start = Number(match[1]);
    const end = match[2] !== undefined ? Number(match[2]) : start;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start || end > FILE_CONSTRAINTS.MAX_PDF_PAGES) {
      throw inputError(`Invalid page range "${token}"; pages must be between 1 and ${FILE_CONSTRAINTS.MAX_PDF_PAGES} with start <= end`);
    }
    for (let page = start; page <= end; page += 1) {
      pages.add(page);
      if (pages.size > FILE_CONSTRAINTS.MAX_SELECTED_PDF_PAGES) {
        throw inputError(`Page selection exceeds the maximum of ${FILE_CONSTRAINTS.MAX_SELECTED_PDF_PAGES} pages per extraction`);
      }
    }
  }
  return [...pages].sort((a, b) => a - b);
}

/** Validate selected page numbers against a document's actual page count. */
export function assertPagesWithinDocument(
  selectedPages: readonly number[],
  pageCount: number,
  displayPath: string,
): void {
  const outOfRange = selectedPages.filter((page) => page > pageCount);
  if (outOfRange.length > 0) {
    throw inputError(
      `${displayPath} has ${pageCount} page${pageCount === 1 ? '' : 's'}, so requested page(s) ${outOfRange.join(', ')} are out of range`,
    );
  }
}

type DiscoveryPath = Parameters<NonNullable<IgnoreLike['ignored']>>[0];

export class ExcludeMatcher {
  private readonly patterns: Array<{ pattern: string; root: Ignore; fromCwd?: Ignore; matched: boolean }>;
  private readonly ambient: ReadonlySet<string>;
  private walked = false;

  constructor(patterns: readonly string[], private readonly cwd: string, ambientPatterns: readonly string[] = []) {
    this.ambient = new Set(ambientPatterns);
    this.patterns = patterns.map((pattern) => {
      const posix = pattern.replaceAll('\\', '/');
      const fromCwd = !path.isAbsolute(pattern) && !posix.startsWith('**')
        ? new Ignore([posix.replace(/^\.\//u, '')], {})
        : undefined;
      return { pattern, root: new Ignore([pattern], {}), ...(fromCwd ? { fromCwd } : {}), matched: false };
    });
  }

  private fromCwdView(entry: DiscoveryPath): DiscoveryPath {
    const fullpath = entry.fullpath();
    const relative = path.relative(this.cwd, fullpath).split(path.sep).join('/');
    return { relative: () => relative, fullpath: () => fullpath } as unknown as DiscoveryPath;
  }

  private test(entry: DiscoveryPath, check: (ignore: Ignore, candidate: DiscoveryPath) => boolean): boolean {
    let ignored = false;
    let view: DiscoveryPath | undefined;
    for (const candidate of this.patterns) {
      const hit = check(candidate.root, entry)
        || (candidate.fromCwd !== undefined && check(candidate.fromCwd, view ??= this.fromCwdView(entry)));
      if (hit) { candidate.matched = true; ignored = true; }
    }
    return ignored;
  }

  ignored(entry: DiscoveryPath): boolean { return this.test(entry, (ig, c) => ig.ignored(c)); }
  childrenIgnored(entry: DiscoveryPath): boolean { return this.test(entry, (ig, c) => ig.childrenIgnored(c)); }
  markWalked(): void { this.walked = true; }
  unmatched(): string[] {
    if (!this.walked) return [];
    return [...new Set(this.patterns.filter((c) => !c.matched && !this.ambient.has(c.pattern)).map((c) => c.pattern))];
  }
}

function discoveryIgnore(excludes: ExcludeMatcher, applyDefaults: boolean): IgnoreLike {
  return {
    ignored: (entry) => entry.isSymbolicLink() || excludes.ignored(entry),
    childrenIgnored: (entry) => entry.isSymbolicLink()
      || excludes.childrenIgnored(entry)
      || (applyDefaults && entry.relative() !== '' && DEFAULT_EXCLUDED_DIRECTORIES.has(entry.name)),
  };
}

function hasDefaultExcludedAncestor(root: string, absolutePath: string): boolean {
  const segments = path.relative(root, absolutePath).split(/[\\/]/u);
  segments.pop();
  return segments.some((seg) => DEFAULT_EXCLUDED_DIRECTORIES.has(seg));
}

export interface InputDiscoverySkips {
  unsupported: { count: number; names: string[] };
  defaultExcluded: { count: number; names: string[] };
  duplicates?: { count: number; names: string[] };
  unmatchedExcludes?: string[];
}

export interface InputDiscovery {
  inputs: ResolvedInput[];
  skipped: InputDiscoverySkips;
}

interface ExpandedInput {
  files: string[];
  unsupportedCount: number;
  unsupportedSample: string[];
  defaultExcludedCount: number;
  defaultExcludedSample: string[];
}

const noExpansionSkips = (): Omit<ExpandedInput, 'files'> => ({
  unsupportedCount: 0, unsupportedSample: [], defaultExcludedCount: 0, defaultExcludedSample: [],
});

export function detectMimeType(filePath: string, explicitMime?: string, bytes?: Uint8Array): string {
  if (explicitMime) {
    if (!SUPPORTED_MIMES.has(explicitMime)) throw inputError(`Unsupported MIME type: ${explicitMime}`);
    return explicitMime;
  }
  const ext = path.extname(filePath).toLowerCase();
  if (EXTENSION_TO_MIME[ext]) return EXTENSION_TO_MIME[ext];
  const sniffed = bytes ? sniffDocumentMimeType(bytes.subarray(0, 256)) : undefined;
  if (sniffed) return sniffed;
  throw inputError(`Unsupported document extension: ${ext || '(none)'}`);
}

async function detectLocalMimeType(absolutePath: string): Promise<string> {
  const declared = EXTENSION_TO_MIME[path.extname(absolutePath).toLowerCase()];
  if (declared) return declared;
  let handle: Awaited<ReturnType<typeof openRegularFile>> | undefined;
  try {
    handle = await openRegularFile(absolutePath);
    const prefix = Buffer.alloc(256);
    const { bytesRead } = await handle.read(prefix, 0, prefix.byteLength, 0);
    return detectMimeType(absolutePath, undefined, prefix.subarray(0, bytesRead));
  } catch (error) {
    if (error instanceof CliExitError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw inputError(`Input no longer exists: ${absolutePath}`, 'INPUT_NOT_FOUND');
    throw inputError(`Could not inspect ${absolutePath}: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    await handle?.close();
  }
}

function sampleSkippedPath(sample: string[], absolutePath: string): void {
  const pos = sample.findIndex((entry) => absolutePath.localeCompare(entry) < 0);
  if (pos === -1) {
    if (sample.length < MAX_REPORTED_SKIP_NAMES) sample.push(absolutePath);
    return;
  }
  sample.splice(pos, 0, absolutePath);
  if (sample.length > MAX_REPORTED_SKIP_NAMES) sample.length = MAX_REPORTED_SKIP_NAMES;
}

function appendDiscoveredFile(files: string[], absolutePath: string, maxFiles: number): void {
  files.push(absolutePath);
  if (files.length > maxFiles) {
    throw inputError(`Matched at least ${files.length} files, exceeding --max-files ${maxFiles}`);
  }
}

async function scanDirectory(
  absolute: string,
  options: ResolvedCliOptions,
  excludes: ExcludeMatcher,
  signal?: AbortSignal,
): Promise<ExpandedInput> {
  const applyDefaults = options.defaultExcludes;
  excludes.markWalked();
  const files: string[] = [];
  const unsupportedSample: string[] = [];
  const defaultExcludedSample: string[] = [];
  let unsupportedCount = 0;
  let defaultExcludedCount = 0;

  for await (const entry of globIterate('**/*', {
    cwd: absolute, withFileTypes: true, dot: options.hidden, follow: false, signal,
    ignore: discoveryIgnore(excludes, applyDefaults),
  })) {
    signal?.throwIfAborted();
    const absolutePath = entry.fullpath();
    if (entry.isDirectory()) {
      if (applyDefaults && DEFAULT_EXCLUDED_DIRECTORIES.has(entry.name)) {
        defaultExcludedCount += 1;
        sampleSkippedPath(defaultExcludedSample, absolutePath);
      }
      continue;
    }
    if (!entry.isFile() || (applyDefaults && hasDefaultExcludedAncestor(absolute, absolutePath))) continue;
    if (SUPPORTED_EXTENSIONS.has(path.extname(absolutePath).toLowerCase())) {
      appendDiscoveredFile(files, absolutePath, options.maxFiles);
    } else {
      unsupportedCount += 1;
      sampleSkippedPath(unsupportedSample, absolutePath);
    }
  }
  return { files, unsupportedCount, unsupportedSample, defaultExcludedCount, defaultExcludedSample };
}

async function expandInput(
  value: string,
  options: ResolvedCliOptions,
  excludes: ExcludeMatcher,
  signal?: AbortSignal,
): Promise<ExpandedInput> {
  signal?.throwIfAborted();
  const absolute = path.resolve(options.cwd, value);
  let entry: Stats | undefined;
  try {
    entry = await fs.stat(absolute);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (entry?.isFile()) return { files: [absolute], ...noExpansionSkips() };
  if (entry?.isDirectory()) return scanDirectory(absolute, options, excludes, signal);
  if (entry) return { files: [], ...noExpansionSkips() };

  if (!GLOB_SYNTAX.test(value)) throw inputError(`Input does not exist: ${value}`, 'INPUT_NOT_FOUND');
  const files: string[] = [];
  excludes.markWalked();
  for await (const match of globIterate(value, {
    cwd: options.cwd, withFileTypes: true, nodir: true, dot: options.hidden, follow: false, signal,
    ignore: discoveryIgnore(excludes, false),
  })) {
    signal?.throwIfAborted();
    if (match.isFile()) appendDiscoveredFile(files, match.fullpath(), options.maxFiles);
  }
  if (files.length === 0) {
    throw inputError(
      `Input does not exist and matches no files as a glob pattern: ${value}`,
      'INPUT_NOT_FOUND',
      'Check the path and working directory. Glob characters such as ( ) [ ] { } * ? ! in a filename are read as a pattern only when no file has that exact name.',
    );
  }
  return { files, ...noExpansionSkips() };
}

export async function readStdin(
  maxBytes: number,
  signal?: AbortSignal,
  input: Readable = process.stdin,
): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  signal?.throwIfAborted();
  const onAbort = (): void => { input.destroy(abortReason(signal)); };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    for await (const chunk of input as AsyncIterable<Uint8Array | string>) {
      const bytes = Buffer.from(chunk);
      totalBytes += bytes.byteLength;
      if (totalBytes > maxBytes) {
        throw inputError(`stdin exceeds the ${(maxBytes / 1024 / 1024).toFixed(1)}MB configured input limit`);
      }
      chunks.push(bytes);
    }
  } catch (error) {
    if (signal?.aborted) throw abortReason(signal);
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
  return Buffer.concat(chunks, totalBytes);
}

// eslint-disable-next-line no-control-regex
const INVALID_INLINE_NAME_CHARS = /[\\/\u0000-\u001f\u007f]/u;

function isSafeInlineName(name: string): boolean {
  return name.length > 0 && !INVALID_INLINE_NAME_CHARS.test(name) && name !== '.' && name !== '..' && !name.startsWith('.');
}

function defaultInlineExtension(mimeType: string): string {
  return Object.entries(EXTENSION_TO_MIME).find(([, m]) => m === mimeType)?.[0] ?? '';
}

/** Convert an inline base64 input descriptor into a validated ResolvedInput. */
export function resolveBase64Input(
  input: { data: string; mimeType: string; name?: string },
  index = 0,
): ResolvedInput {
  const mimeType = detectMimeType(input.name ?? 'inline', input.mimeType);
  const rawBase64 = extractBase64Payload(input.data).replace(/\s+/gu, '');
  if (!rawBase64) throw inputError('Base64 input data cannot be empty');
  const maxBytes = FILE_CONSTRAINTS.MAX_BASE64_INPUT_BYTES;
  const maxLabel = FILE_CONSTRAINTS.MAX_BASE64_INPUT_LABEL;
  const sizeHint = `Inline base64 inputs are limited to ${maxLabel} decoded; pass a file path input for larger documents.`;
  const estimatedBytes = Math.floor((rawBase64.length * 3) / 4);
  if (estimatedBytes > maxBytes + 3) {
    throw inputError(`Inline base64 input exceeds the ${maxLabel} limit`, 'INPUT_INVALID', sizeHint);
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(rawBase64) || rawBase64.length % 4 === 1) {
    throw inputError('Inline base64 input contains invalid base64 characters');
  }
  const bytes = Buffer.from(rawBase64, 'base64');
  if (bytes.byteLength === 0) throw inputError('Inline base64 input decoded to empty bytes');
  if (bytes.byteLength > maxBytes) {
    throw inputError(`Inline base64 input exceeds the ${maxLabel} limit`, 'INPUT_INVALID', sizeHint);
  }
  const rawName = input.name?.trim();
  if (rawName !== undefined && rawName.length > 0 && !isSafeInlineName(rawName)) {
    throw inputError('Inline base64 input name must be a non-hidden filename without path separators');
  }
  const name = rawName && rawName.length > 0 ? rawName : `inline-${index + 1}${defaultInlineExtension(mimeType)}`;
  return {
    displayPath: name,
    relativePath: name,
    name,
    mimeType,
    size: bytes.byteLength,
    mtimeMs: 0,
    stdinBytes: bytes,
  };
}

/**
 * Resolve one base64 input without aborting sibling inputs in the same batch:
 * decode/size/name errors are attached as `inlineValidationError` so the job service
 * and `inspect` report a per-document failure while processing remaining inputs.
 */
export function resolveBase64InputEntry(
  input: { data: string; mimeType: string; name?: string },
  index = 0,
): ResolvedInput {
  try {
    return resolveBase64Input(input, index);
  } catch (error) {
    const ext = defaultInlineExtension(input.mimeType);
    const rawName = input.name?.trim();
    const safeName = rawName && isSafeInlineName(rawName) ? rawName : `inline-invalid-${index + 1}${ext}`;
    const rawBase64 = extractBase64Payload(input.data).replace(/\s+/gu, '');
    return {
      displayPath: rawName && rawName.length > 0 ? rawName : safeName,
      relativePath: safeName,
      name: safeName,
      mimeType: SUPPORTED_MIMES.has(input.mimeType) ? input.mimeType : 'application/octet-stream',
      size: Math.floor((rawBase64.length * 3) / 4),
      mtimeMs: 0,
      inlineValidationError: error instanceof CliExitError
        ? error
        : inputError(error instanceof Error ? error.message : String(error)),
    };
  }
}

function safeRelativePath(cwd: string, absolutePath: string): string {
  const relative = path.relative(cwd, absolutePath);
  if (!relative.startsWith('..') && !path.isAbsolute(relative)) return relative;
  const hash = createHash('sha256').update(absolutePath).digest('hex').slice(0, 8);
  const parsed = path.parse(absolutePath);
  return `${parsed.name}-${hash}${parsed.ext}`;
}

async function dedupeByRealPath(paths: string[]): Promise<{
  unique: string[];
  duplicates: Array<{ duplicate: string; kept: string }>;
}> {
  const realPaths = await mapLimited(paths, DISCOVERY_IO_CONCURRENCY, (entry) => fs.realpath(entry).catch(() => entry));
  const keptByReal = new Map<string, string>();
  const unique: string[] = [];
  const duplicates: Array<{ duplicate: string; kept: string }> = [];
  paths.forEach((entry, idx) => {
    const kept = keptByReal.get(realPaths[idx]);
    if (kept !== undefined) duplicates.push({ duplicate: entry, kept });
    else { keptByReal.set(realPaths[idx], entry); unique.push(entry); }
  });
  return { unique, duplicates };
}

export async function discoverInputSet(
  rawInputs: string[],
  options: ResolvedCliOptions,
  signal?: AbortSignal,
  confineMatches?: (absolutePaths: readonly string[]) => Promise<void>,
): Promise<InputDiscovery> {
  signal?.throwIfAborted();
  if (rawInputs.length === 0) throw inputError('Provide at least one file, directory, glob, or - for stdin');
  if (rawInputs.includes('-') && rawInputs.length !== 1) throw inputError('stdin (-) must be the only input');

  if (rawInputs[0] === '-') {
    if (process.stdin.isTTY) throw inputError('stdin input was requested, but no data is being piped');
    const discoveryLimit = Math.min(
      options.maxTotalMb * 1024 * 1024,
      Math.max(FILE_CONSTRAINTS.MAX_IMAGE_SIZE, FILE_CONSTRAINTS.MAX_PDF_SIZE),
    );
    const stdinBytes = await readStdin(discoveryLimit, signal);
    if (stdinBytes.byteLength === 0) throw inputError('<stdin> is empty');
    const mimeType = detectMimeType(options.stdinName, options.stdinType, stdinBytes);
    const { bytes: mimeLimit, label } = maxFileSizeForMime(mimeType);
    if (stdinBytes.byteLength > mimeLimit) {
      throw inputError(`<stdin> exceeds the ${label} ${mimeType === 'application/pdf' ? 'PDF' : 'image'} limit`);
    }
    return {
      inputs: [{
        displayPath: stdinDisplayPath(options.stdinName),
        relativePath: options.stdinName,
        name: options.stdinName,
        mimeType,
        size: stdinBytes.byteLength,
        mtimeMs: 0,
        stdinBytes,
      }],
      skipped: { unsupported: { count: 0, names: [] }, defaultExcluded: { count: 0, names: [] } },
    };
  }

  const excludes = new ExcludeMatcher(options.excludes, options.cwd, options.configExcludes);
  const expanded = await Promise.all([...new Set(rawInputs)].map((inp) => expandInput(inp, options, excludes, signal)));
  signal?.throwIfAborted();

  const uniqueAbsolute = (paths: string[]): string[] =>
    [...new Set(paths.map((e) => path.resolve(e)))].sort((a, b) => a.localeCompare(b));
  const { unique, duplicates } = await dedupeByRealPath(uniqueAbsolute(expanded.flatMap((e) => e.files)));
  await confineMatches?.(unique);
  signal?.throwIfAborted();
  if (unique.length > options.maxFiles) {
    throw inputError(`Matched ${unique.length} files, exceeding --max-files ${options.maxFiles}`);
  }

  const mergeNames = (samples: string[]): string[] =>
    uniqueAbsolute(samples).slice(0, MAX_REPORTED_SKIP_NAMES).map((p) => safeRelativePath(options.cwd, p));
  const skipped: InputDiscoverySkips = {
    unsupported: {
      count: expanded.reduce((s, e) => s + e.unsupportedCount, 0),
      names: mergeNames(expanded.flatMap((e) => e.unsupportedSample)),
    },
    defaultExcluded: {
      count: expanded.reduce((s, e) => s + e.defaultExcludedCount, 0),
      names: mergeNames(expanded.flatMap((e) => e.defaultExcludedSample)),
    },
    ...(duplicates.length > 0 ? {
      duplicates: {
        count: duplicates.length,
        names: duplicates.slice(0, MAX_REPORTED_SKIP_NAMES).map(({ duplicate, kept }) =>
          `${safeRelativePath(options.cwd, duplicate)} (same file as ${safeRelativePath(options.cwd, kept)})`),
      },
    } : {}),
    ...(excludes.unmatched().length > 0 ? { unmatchedExcludes: excludes.unmatched() } : {}),
  };

  if (unique.length === 0) {
    const detail = describeDiscoverySkips(skipped);
    throw inputError(`No supported documents matched the supplied inputs${detail ? ` (${detail})` : ''}`);
  }

  const inputs = await mapLimited(unique, DISCOVERY_IO_CONCURRENCY, async (absolutePath): Promise<ResolvedInput> => {
    const stat = await fs.stat(absolutePath);
    const mimeType = await detectLocalMimeType(absolutePath);
    const rel = safeRelativePath(options.cwd, absolutePath);
    return { absolutePath, displayPath: rel, relativePath: rel, name: path.basename(absolutePath), mimeType, size: stat.size, mtimeMs: stat.mtimeMs };
  });

  const totalBytes = inputs.reduce((sum, inp) => sum + inp.size, 0);
  if (totalBytes > options.maxTotalMb * 1024 * 1024) {
    throw inputError(`Matched documents total ${(totalBytes / 1024 / 1024).toFixed(1)}MB, exceeding --max-total-mb ${options.maxTotalMb}`);
  }
  return { inputs, skipped };
}

function describeSkipCategory(cat: { count: number; names: string[] }, subject: string, remedy = ''): string | undefined {
  if (cat.count === 0) return undefined;
  const more = cat.count > cat.names.length ? `, and ${cat.count - cat.names.length} more` : '';
  return `${cat.count} ${subject}: ${cat.names.join(', ')}${more}${remedy}`;
}

export function describeDiscoverySkips(skipped: InputDiscoverySkips): string | undefined {
  const clauses = [
    describeSkipCategory(skipped.unsupported, 'unsupported file(s) skipped'),
    describeSkipCategory(skipped.defaultExcluded, 'director(y/ies) skipped by default excludes', ' (use --no-default-excludes to scan them)'),
    skipped.duplicates ? describeSkipCategory(skipped.duplicates, 'duplicate input(s) skipped because they resolve to an already-listed file') : undefined,
    skipped.unmatchedExcludes?.length
      ? `--exclude pattern(s) matched nothing: ${skipped.unmatchedExcludes.join(', ')} `
        + '(patterns match relative to the working directory or to a scanned folder; explicitly named files are never excluded)'
      : undefined,
  ].filter((c): c is string => c !== undefined);
  return clauses.length > 0 ? clauses.join('; ') : undefined;
}

const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx']);
const HEIF_BRANDS = new Set(['mif1', 'msf1', 'heim', 'heis', 'hevm', 'hevs']);
const AVIF_BRANDS = new Set(['avif', 'avis']);

const fourCcAt = (bytes: Uint8Array, offset: number): string | undefined =>
  (offset >= 0 && offset + 4 <= bytes.length ? String.fromCharCode(...bytes.subarray(offset, offset + 4)) : undefined);

function sniffHeifMimeType(bytes: Uint8Array): 'image/heic' | 'image/heif' | undefined {
  if (bytes.length < 12 || fourCcAt(bytes, 4) !== 'ftyp') return undefined;
  const boxSize = bytes[0] * 0x1000000 + bytes[1] * 0x10000 + bytes[2] * 0x100 + bytes[3];
  if (boxSize === 1 || (boxSize !== 0 && boxSize < 16)) return undefined;
  const boxEnd = boxSize === 0 ? bytes.length : Math.min(boxSize, bytes.length);
  const major = fourCcAt(bytes, 8);
  if (!major) return undefined;
  const brands = [major];
  for (let off = 16; off + 4 <= boxEnd; off += 4) {
    const b = fourCcAt(bytes, off);
    if (b) brands.push(b);
  }
  if (brands.some((b) => AVIF_BRANDS.has(b))) return undefined;
  if (brands.some((b) => HEIC_BRANDS.has(b))) return 'image/heic';
  return brands.some((b) => HEIF_BRANDS.has(b)) ? 'image/heif' : undefined;
}

const startsWithAt = (bytes: Uint8Array, offset: number, sig: readonly number[]): boolean =>
  sig.every((b, idx) => bytes[offset + idx] === b);

function magicBytesMatch(bytes: Uint8Array, mimeType: string): boolean {
  switch (mimeType) {
    case 'image/png': return startsWithAt(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case 'image/jpeg': return startsWithAt(bytes, 0, [0xff, 0xd8, 0xff]);
    case 'image/webp': return startsWithAt(bytes, 0, [0x52, 0x49, 0x46, 0x46]) && startsWithAt(bytes, 8, [0x57, 0x45, 0x42, 0x50]);
    case 'image/gif': return startsWithAt(bytes, 0, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) || startsWithAt(bytes, 0, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
    case 'application/pdf': return startsWithAt(bytes, 0, [0x25, 0x50, 0x44, 0x46]);
    case 'image/heic': return sniffHeifMimeType(bytes) === 'image/heic';
    case 'image/heif': return sniffHeifMimeType(bytes) !== undefined;
    default: return false;
  }
}

export function sniffDocumentMimeType(bytes: Uint8Array): string | undefined {
  const common = ['application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
  return common.find((m) => magicBytesMatch(bytes, m)) ?? sniffHeifMimeType(bytes);
}

async function readRegularInputBytes(absolutePath: string, displayPath: string, mimeType: string): Promise<Buffer> {
  const { bytes: maxBytes, label } = maxFileSizeForMime(mimeType);
  try {
    const handle = await openRegularFile(absolutePath, displayPath);
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    try {
      if ((await handle.stat()).size > maxBytes) {
        throw inputError(`${displayPath} exceeds the ${label} ${mimeType === 'application/pdf' ? 'PDF' : 'image'} limit`);
      }
      while (totalBytes <= maxBytes) {
        const readSize = Math.min(1024 * 1024, maxBytes + 1 - totalBytes);
        const chunk = Buffer.allocUnsafe(readSize);
        const { bytesRead } = await handle.read(chunk, 0, readSize, null);
        if (bytesRead === 0) break;
        chunks.push(chunk.subarray(0, bytesRead));
        totalBytes += bytesRead;
      }
    } finally {
      await handle.close();
    }
    return Buffer.concat(chunks, totalBytes);
  } catch (error) {
    if (error instanceof CliExitError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw inputError(`Input no longer exists: ${displayPath}`, 'INPUT_NOT_FOUND');
    throw inputError(`Could not read ${displayPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function pdfPageCountOf(bytes: Uint8Array, displayPath: string): Promise<number> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const loadingTask = pdfjs.getDocument({
    data: Uint8Array.from(bytes),
    useSystemFonts: true,
    ...pdfjsDocumentAssetOptions(),
    verbosity: pdfjs.VerbosityLevel.ERRORS,
  });
  try {
    const pdf = await loadingTask.promise;
    if (pdf.numPages > FILE_CONSTRAINTS.MAX_PDF_PAGES) {
      throw inputError(`${displayPath} has ${pdf.numPages} pages; the maximum is ${FILE_CONSTRAINTS.MAX_PDF_PAGES}`);
    }
    return pdf.numPages;
  } catch (error) {
    if (error instanceof CliExitError) throw error;
    throw inputError(`${displayPath} is not a valid PDF: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    await loadingTask.destroy().catch(() => undefined);
  }
}

export async function readAndValidateInput(input: ResolvedInput): Promise<{
  bytes: Uint8Array;
  dataUrl: string;
  pageCount: number;
}> {
  if (input.inlineValidationError) throw input.inlineValidationError;
  const { bytes: maxBytes, label } = maxFileSizeForMime(input.mimeType);
  const bytes: Uint8Array = input.stdinBytes
    ?? (input.absolutePath
      ? await readRegularInputBytes(input.absolutePath, input.displayPath, input.mimeType)
      : (() => { throw inputError(`${input.displayPath} has no readable input path`); })());

  if (bytes.byteLength === 0) throw inputError(`${input.displayPath} is empty`);
  if (bytes.byteLength > maxBytes) {
    throw inputError(`${input.displayPath} exceeds the ${label} ${input.mimeType === 'application/pdf' ? 'PDF' : 'image'} limit`);
  }
  if (!magicBytesMatch(bytes.subarray(0, 256), input.mimeType)) {
    throw inputError(`${input.displayPath} does not match its declared type (${input.mimeType})`);
  }
  const pageCount = input.mimeType === 'application/pdf' ? await pdfPageCountOf(bytes, input.displayPath) : 1;
  return {
    bytes,
    dataUrl: `data:${input.mimeType};base64,${bytesToBase64(bytes)}`,
    pageCount,
  };
}

/** Local, zero-cost inspection of inputs returning dimensions, PDF page counts, and validity. */
export async function inspectResolvedInputs(
  inputs: readonly ResolvedInput[],
  warnings?: string[],
): Promise<InspectSummary> {
  const files = await mapLimited(inputs, DISCOVERY_IO_CONCURRENCY, async (input): Promise<InspectFileReport> => {
    try {
      const { bytes, pageCount } = await readAndValidateInput(input);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      if (input.mimeType === 'application/pdf') {
        return { path: input.displayPath, relativePath: input.relativePath, mimeType: input.mimeType, bytes: bytes.byteLength, valid: true, pageCount, sha256 };
      }
      const meta = await inspectImageMetadata(bytes).catch((): { width?: number; height?: number; format?: string } => ({}));
      return {
        path: input.displayPath, relativePath: input.relativePath, mimeType: input.mimeType,
        bytes: bytes.byteLength, valid: true, pageCount: 1, sha256,
        ...(meta.width !== undefined ? { width: meta.width } : {}),
        ...(meta.height !== undefined ? { height: meta.height } : {}),
        ...(meta.format !== undefined ? { format: meta.format } : {}),
      };
    } catch (error) {
      return {
        path: input.displayPath, relativePath: input.relativePath, mimeType: input.mimeType,
        bytes: input.size, valid: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });
  return {
    totalFiles: files.length,
    validFiles: files.filter((f) => f.valid).length,
    invalidFiles: files.filter((f) => !f.valid).length,
    totalBytes: files.reduce((s, f) => s + f.bytes, 0),
    totalPages: files.reduce((s, f) => s + (f.pageCount ?? 0), 0),
    files,
    ...(warnings?.length ? { warnings } : {}),
  };
}

/** Stream a regular document's bytes through SHA-256 without hanging on FIFOs/devices. */
export async function inputContentSha256(input: ResolvedInput, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256');
  if (input.stdinBytes) return hash.update(input.stdinBytes).digest('hex');
  if (!input.absolutePath) return hash.digest('hex');
  let handle: Awaited<ReturnType<typeof openRegularFile>> | undefined;
  try {
    const throwIfAborted = (): void => {
      if (!signal?.aborted) return;
      const msg = signal.reason instanceof Error ? signal.reason.message : 'Operation aborted';
      throw Object.assign(new Error(msg, { cause: signal.reason }), { name: 'AbortError', code: 'ABORT_ERR' });
    };
    throwIfAborted();
    handle = await openRegularFile(input.absolutePath, input.displayPath);
    const buf = Buffer.allocUnsafe(256 * 1024);
    for (;;) {
      throwIfAborted();
      const { bytesRead } = await handle.read(buf, 0, buf.byteLength, null);
      if (bytesRead === 0) break;
      hash.update(buf.subarray(0, bytesRead));
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'EACCES' || code === 'EISDIR' || code === 'EPERM' || code === 'ENOTREG') {
      return `unreadable:${code}`;
    }
    throw error;
  } finally {
    await handle?.close();
  }
  return hash.digest('hex');
}

/** Content-hash resume fingerprint for one input under one set of output-affecting options. */
export function inputFingerprint(input: ResolvedInput, modeKey: string, contentSha256: string): string {
  const identity = input.absolutePath ?? `<stdin:${input.relativePath}>`;
  return createHash('sha256')
    .update(`v2\0${identity}\0${input.size}\0${contentSha256}\0${modeKey}`)
    .digest('hex');
}
