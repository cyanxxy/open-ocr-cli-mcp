import { constants } from 'node:fs';
import { open, realpath, type FileHandle } from 'node:fs/promises';
import path from 'node:path';

import { Minimatch } from 'minimatch';
import { CliExitError } from './errors';

export const MCP_DEFAULT_OUTPUT_ROOT = '.open-ocr-results';
export const MCP_MAX_PATTERN_LENGTH = 1024;
export const MCP_MAX_PATTERN_BRACES = 8;
export const GLOB_SYNTAX = /[*?{}[\]()!]/u;

export type CallerPathKind = 'input' | 'configPath' | 'schemaPath' | 'outputDirectory' | 'output';

const CALLER_PATH_LABELS: Record<CallerPathKind, string> = {
  input: 'Input',
  configPath: 'configPath',
  schemaPath: 'schemaPath',
  outputDirectory: 'outputDirectory',
  output: 'configPath "output"',
};

const O_NONBLOCK: number = (constants as { O_NONBLOCK?: number }).O_NONBLOCK ?? 0;

export function jsonSyntaxLocation(error: SyntaxError): string {
  const position = /\bat position \d+(?: \(line \d+ column \d+\))?/u.exec(error.message)?.[0];
  if (position) return ` (${position})`;
  return /\bunexpected end of JSON input\b/iu.test(error.message) ? ' (unexpected end of input)' : '';
}

function fileTypeError(code: 'EISDIR' | 'ENOTREG', displayPath: string): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(code === 'EISDIR' ? `${displayPath} is a directory` : `${displayPath} is not a regular file`);
  err.code = code;
  return err;
}

/** Open a file non-blocking and verify via the opened descriptor that it is a regular file (prevents FIFO/device hangs). */
export async function openRegularFile(absolutePath: string, displayPath = absolutePath): Promise<FileHandle> {
  const handle = await open(absolutePath, constants.O_RDONLY | O_NONBLOCK);
  try {
    const metadata = await handle.stat();
    if (metadata.isDirectory()) throw fileTypeError('EISDIR', displayPath);
    if (!metadata.isFile()) throw fileTypeError('ENOTREG', displayPath);
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function realpathOfNearestAncestor(target: string): Promise<string> {
  const missing: string[] = [];
  let current = target;
  for (;;) {
    try {
      return path.join(await realpath(current), ...missing.reverse());
    } catch (error) {
      const parent = path.dirname(current);
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === current) throw error;
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

export const escapesRoot = (relative: string): boolean =>
  relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);

export function callerBoundaryError(kind: CallerPathKind, message: string, cwd: string): CliExitError {
  const isInput = kind === 'input';
  return new CliExitError(message, 2, {
    code: isInput ? 'INPUT_INVALID' : 'CONFIG_INVALID',
    category: isInput ? 'input' : 'configuration',
    retryable: false,
    hint: `Over MCP, every path must stay inside the server working directory (${cwd}), with symbolic links resolved`
      + (kind === 'outputDirectory' || kind === 'output'
        ? `, and output may not go into a hidden directory other than ${MCP_DEFAULT_OUTPUT_ROOT}. `
        : '. ')
      + 'Move the files into that directory, or ask the operator to start the server where they are.',
  });
}

export function isForeignNetworkPath(value: string, cwd: string, platformPath: path.PlatformPath = path): boolean {
  if (platformPath.sep !== '\\') return false;
  const absolute = platformPath.resolve(cwd, value);
  if (!/^[\\/]{2}/u.test(absolute)) return false;
  return platformPath.parse(absolute).root.toLowerCase()
    !== platformPath.parse(platformPath.resolve(cwd)).root.toLowerCase();
}

export function assertNotForeignNetworkPath(cwd: string, value: string, kind: CallerPathKind): void {
  if (isForeignNetworkPath(value, cwd)) {
    throw callerBoundaryError(kind, `${CALLER_PATH_LABELS[kind]} resolves outside the MCP server working directory: ${value}`, cwd);
  }
}

export async function confineCallerPath(
  cwd: string,
  value: string,
  kind: CallerPathKind,
  use: 'read' | 'write' = 'read',
): Promise<string> {
  const label = CALLER_PATH_LABELS[kind];
  const absolute = path.resolve(cwd, value);
  assertNotForeignNetworkPath(cwd, value, kind);
  const root = await realpath(cwd);
  let resolved: string;
  try {
    resolved = await realpathOfNearestAncestor(absolute);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === undefined) throw error;
    resolved = path.resolve(root, path.relative(cwd, absolute));
  }
  const relative = path.relative(root, resolved);
  if (escapesRoot(relative)) {
    throw callerBoundaryError(kind, `${label} resolves outside the MCP server working directory: ${value}`, cwd);
  }
  if (use === 'write') {
    const hidden = relative.split(path.sep).filter(Boolean).find(
      (seg, idx) => seg.startsWith('.') && !(idx === 0 && seg === MCP_DEFAULT_OUTPUT_ROOT),
    );
    if (hidden !== undefined) {
      throw callerBoundaryError(kind, `${label} may not write inside the hidden directory ${hidden}: ${value}`, cwd);
    }
  }
  return absolute;
}

function climbsToParent(pattern: string): boolean {
  const matcher = new Minimatch(pattern, { dot: true, optimizationLevel: 0 });
  return matcher.set.some((parts) => parts.some((part) => part === '..'));
}

export function assertCallerPatternBounded(cwd: string, pattern: string, kind: 'input' | 'exclude'): void {
  const label = kind === 'input' ? 'Input pattern' : 'Exclude pattern';
  if (pattern.length > MCP_MAX_PATTERN_LENGTH) {
    throw callerBoundaryError('input', `${label} exceeds ${MCP_MAX_PATTERN_LENGTH} characters`, cwd);
  }
  if ((pattern.match(/\{/gu) ?? []).length > MCP_MAX_PATTERN_BRACES) {
    throw callerBoundaryError('input', `${label} has more than ${MCP_MAX_PATTERN_BRACES} brace groups`, cwd);
  }
  if (kind === 'exclude') return;
  if (path.isAbsolute(pattern) || /^[A-Za-z]:/u.test(pattern) || pattern.startsWith('~')) {
    throw callerBoundaryError('input', `${label} must be relative to the MCP server working directory: ${pattern}`, cwd);
  }
  if (/(?:^|[\\/{,])\.\.(?:$|[\\/},])/u.test(pattern) || climbsToParent(pattern)) {
    throw callerBoundaryError('input', `${label} may not contain ".." segments: ${pattern}`, cwd);
  }
}

function patternBelowDirectory(directory: string, pattern: string): string | undefined {
  for (const spelling of new Set([directory, directory.split(path.sep).join('/')])) {
    for (const sep of new Set([path.sep, '/'])) {
      const prefix = spelling.endsWith(sep) ? spelling : `${spelling}${sep}`;
      if (pattern.startsWith(prefix) && pattern.length > prefix.length) return pattern.slice(prefix.length);
    }
  }
  return undefined;
}

export async function confineCallerPattern(cwd: string, pattern: string): Promise<string> {
  if (!path.isAbsolute(pattern)) {
    assertCallerPatternBounded(cwd, pattern, 'input');
    return pattern;
  }
  const root = await realpath(cwd);
  for (const dir of new Set([path.resolve(cwd), root])) {
    const relative = patternBelowDirectory(dir, pattern);
    if (relative !== undefined) {
      assertCallerPatternBounded(cwd, relative, 'input');
      return relative;
    }
  }
  assertCallerPatternBounded(cwd, pattern.replace(/^(?:[A-Za-z]:)?[\\/]+/u, ''), 'input');
  const literal = pattern.slice(0, pattern.search(GLOB_SYNTAX));
  const literalDir = /[\\/]$/u.test(literal) ? literal : path.dirname(literal);
  if (isForeignNetworkPath(literalDir, cwd)) {
    throw callerBoundaryError('input', `Input pattern resolves outside the MCP server working directory: ${pattern}`, cwd);
  }
  const resolved = await realpathOfNearestAncestor(literalDir).catch(() => path.resolve(literalDir));
  if (escapesRoot(path.relative(root, resolved))) {
    throw callerBoundaryError('input', `Input pattern resolves outside the MCP server working directory: ${pattern}`, cwd);
  }
  return pattern;
}
