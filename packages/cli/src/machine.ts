import { Buffer } from 'node:buffer';
import { open, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';

import { abortReason } from '@open-ocr/engine/shared';
import {
  applyOperatorCeilings,
  assertCredentialsAvailable,
  ignoredModeScopedOptionWarning,
  ignoredModeScopedOptions,
  loadCliConfig,
  loadMcpCallerConfig,
  localEnvironment,
  resolveCliOptions,
  type ModeScopedOptionKey,
  type OperatorCeilings,
} from './config';
import { CliExitError } from './errors';
import {
  assertCallerPatternBounded,
  assertNotForeignNetworkPath,
  callerBoundaryError,
  confineCallerPath,
  confineCallerPattern,
  escapesRoot,
  GLOB_SYNTAX,
} from './fileBoundary';
import { describeDiscoverySkips, discoverInputSet, resolveBase64InputEntry } from './inputs';
import type { OcrJobServiceResult } from './ocrJobService';
import {
  defaultAgentOutputDirectory,
  isStdinRequestInput,
  ocrExtractionSemanticError,
  ocrUrlExtractionSemanticError,
  parseOcrJobRequest,
  type OcrJobEventSink,
  type OcrJobRequest,
} from './protocol';
import { createOcrJobService } from './runner';
import { customSchemaCompatibilityWarning, loadCustomSchema, validateCustomSchema } from './schema';
import type { CliConfigFile, ExtractCommandFlags, ResolvedCliOptions, ResolvedInput } from './types';
import { resolveWebUrls, runWebJob, webFileConfig } from './web';

export interface ExecuteOcrJobOptions {
  cwd: string;
  runId: string;
  abortController: AbortController;
  eventSink?: OcrJobEventSink;
  onWarning?: (message: string) => void;
  noConfig?: boolean;
  boundary?: 'mcp';
  onResolvedOptions?: (options: ResolvedCliOptions) => void;
  sendOnly?: ReadonlySet<string>;
}

const MAX_REQUEST_BYTES = 8 * 1024 * 1024;

const configError = (message: string, hint = 'Adjust the request or referenced configuration, then run a dry-run validation.'): CliExitError =>
  new CliExitError(message, 2, { code: 'CONFIG_INVALID', category: 'configuration', retryable: false, hint });

const requestTooLarge = (): CliExitError =>
  configError(
    'OCR request JSON exceeds the 8 MB limit',
    'Use path or stdin inputs for larger documents, and store large schemas in extraction.schemaPath.',
  );

function requestPathError(error: unknown, requestPath: string): CliExitError | undefined {
  const code = (error as NodeJS.ErrnoException).code;
  const msg = code === 'ENOENT' ? `OCR request file not found: ${requestPath}`
    : code === 'EISDIR' ? `OCR request path is not a file: ${requestPath}`
    : code === 'EACCES' || code === 'EPERM' ? `OCR request file is not readable: ${requestPath}`
    : undefined;
  return msg
    ? new CliExitError(msg, 2, { cause: error, code: 'INPUT_NOT_FOUND', category: 'input', retryable: false, hint: 'Check the request path and working directory.' })
    : undefined;
}

export async function readStandardInput(signal?: AbortSignal, input: Readable = process.stdin): Promise<string> {
  let value = '';
  let bytes = 0;
  signal?.throwIfAborted();
  const onAbort = (): void => { input.destroy(abortReason(signal)); };
  signal?.addEventListener('abort', onAbort, { once: true });
  input.setEncoding('utf8');
  try {
    for await (const chunk of input as AsyncIterable<string>) {
      bytes += Buffer.byteLength(chunk);
      if (bytes > MAX_REQUEST_BYTES) throw requestTooLarge();
      value += chunk;
    }
  } catch (error) {
    if (signal?.aborted) throw abortReason(signal);
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
  return value;
}

export async function readOcrJobRequest(requestPath: string, cwd: string, signal?: AbortSignal): Promise<OcrJobRequest> {
  let raw: string;
  if (requestPath === '-') {
    raw = await readStandardInput(signal);
  } else {
    let handle;
    try {
      handle = await open(path.resolve(cwd, requestPath), 'r');
    } catch (error) {
      throw requestPathError(error, requestPath) ?? error;
    }
    try {
      if ((await handle.stat()).size > MAX_REQUEST_BYTES) throw requestTooLarge();
      raw = await handle.readFile('utf8');
    } catch (error) {
      if (error instanceof CliExitError) throw error;
      throw requestPathError(error, requestPath) ?? error;
    } finally {
      await handle.close();
    }
    if (Buffer.byteLength(raw) > MAX_REQUEST_BYTES) throw requestTooLarge();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    throw configError(
      `OCR request JSON is invalid: ${error instanceof Error ? error.message : String(error)}`,
      'Fix the request JSON syntax, then validate it again.',
    );
  }
  return parseOcrJobRequest(parsed);
}

function requestFlags(request: OcrJobRequest, outputDirectory?: string): ExtractCommandFlags {
  const ext = request.extraction;
  const exec = request.execution;
  return {
    config: request.configPath,
    provider: request.provider?.id,
    gateway: request.provider?.gateway,
    model: request.provider?.model,
    mode: ext?.mode,
    preset: ext?.preset,
    format: ext?.schema || ext?.schemaPath ? 'json' : ext?.contentFormat,
    schema: ext?.schemaPath,
    customSchema: ext?.schema !== undefined,
    pages: ext?.pages,
    instruction: ext?.instructions,
    thinking: ext?.thinking,
    progress: ext?.progress,
    detectImages: ext?.detectImages,
    detectMath: ext?.detectMath,
    maxTokens: ext?.maxTokens,
    maxIterations: ext?.maxIterations,
    confidenceThreshold: ext?.confidenceThreshold,
    concurrency: exec?.concurrency,
    retries: exec?.retries,
    timeout: exec?.timeoutSeconds,
    maxFiles: exec?.maxFiles,
    maxTotalMb: exec?.maxTotalMb,
    maxCost: exec?.maxCostUsd,
    requestsPerMinute: exec?.requestsPerMinute,
    failFast: exec?.failFast,
    hidden: request.discovery?.hidden,
    exclude: request.discovery?.exclude,
    output: outputDirectory,
    outputPathKind: outputDirectory === undefined ? 'auto' : 'directory',
    resume: request.delivery?.resume ?? request.delivery?.outputDirectory !== undefined,
    overwrite: false,
    jsonl: false,
    quiet: true,
    verbose: false,
    dryRun: request.dryRun,
  };
}

function suppliedModeScopedFields(request: OcrJobRequest): ModeScopedOptionKey[] {
  const supplied: ModeScopedOptionKey[] = [];
  if (request.execution?.retries !== undefined) supplied.push('retries');
  const ext = request.extraction;
  if (!ext) return supplied;
  if (ext.detectImages !== undefined) supplied.push('detectImages');
  if (ext.detectMath !== undefined) supplied.push('detectMath');
  if (ext.instructions !== undefined && ext.instructions.length > 0) supplied.push('instructions');
  if (ext.maxTokens !== undefined) supplied.push('maxTokens');
  if (ext.maxIterations !== undefined) supplied.push('maxIterations');
  if (ext.confidenceThreshold !== undefined) supplied.push('confidenceThreshold');
  if (ext.progress !== undefined) supplied.push('progress');
  return supplied;
}

function machineConfigurationError(request: OcrJobRequest, fileConfig: CliConfigFile): string | undefined {
  const ext = request.extraction;
  const hasSchema = ext?.schema !== undefined || ext?.schemaPath !== undefined || fileConfig.schema !== undefined;
  const preset = ext?.preset ?? fileConfig.preset;
  const mode = ext?.mode ?? fileConfig.mode ?? (preset ? 'template' : 'simple');
  const format = ext?.contentFormat ?? fileConfig.format ?? (hasSchema ? 'json' : 'markdown');
  const extractionError = ocrExtractionSemanticError({ mode, preset, hasSchema, contentFormat: format });
  if (extractionError) return extractionError;
  if (request.inputs.some((input) => input.type === 'url')) {
    return ocrUrlExtractionSemanticError({ mode, preset, hasSchema, contentFormat: format, pages: ext?.pages ?? fileConfig.pages });
  }
  return undefined;
}

async function existsAsLiteralPath(cwd: string, value: string): Promise<boolean> {
  try {
    await stat(path.resolve(cwd, value));
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

export async function confineMcpInputs(
  inputs: readonly OcrJobRequest['inputs'][number][],
  excludePatterns: readonly string[],
  cwd: string,
): Promise<OcrJobRequest['inputs']> {
  for (const pattern of excludePatterns) {
    assertCallerPatternBounded(cwd, pattern, 'exclude');
  }
  const confined: OcrJobRequest['inputs'] = [];
  for (const input of inputs) {
    if (input.type !== 'path') {
      confined.push(input);
      continue;
    }
    assertNotForeignNetworkPath(cwd, input.path, 'input');
    const value = GLOB_SYNTAX.test(input.path) && !(await existsAsLiteralPath(cwd, input.path))
      ? await confineCallerPattern(cwd, input.path)
      : input.path;
    await confineCallerPath(cwd, value, 'input');
    confined.push(value === input.path ? input : { ...input, path: value });
  }
  return confined;
}

export async function assertMcpMatchesInside(absolutePaths: readonly string[], cwd: string): Promise<void> {
  const root = await realpath(cwd);
  for (const absolutePath of absolutePaths) {
    const resolved = await realpath(absolutePath).catch(() => undefined);
    const outside = resolved === undefined
      ? escapesRoot(path.relative(path.resolve(cwd), absolutePath)) && escapesRoot(path.relative(root, absolutePath))
      : escapesRoot(path.relative(root, resolved));
    if (outside) {
      throw callerBoundaryError('input', 'An input matched a file that resolves outside the MCP server working directory', cwd);
    }
  }
}

export async function resolveNonUrlInputs(
  discoveryInputs: readonly OcrJobRequest['inputs'][number][],
  options: ResolvedCliOptions,
  signal: AbortSignal,
  mcp: boolean,
  cwd: string,
  warn: (message: string) => void,
): Promise<ResolvedInput[]> {
  const base64Inputs = discoveryInputs.filter((i) => i.type === 'base64');
  const otherInputs = discoveryInputs.filter((i) => i.type !== 'base64');
  const resolvedInline = base64Inputs.map((input, idx) => resolveBase64InputEntry(input, idx));

  let resolvedDiscovered: ResolvedInput[] = [];
  if (otherInputs.length > 0) {
    const discovery = await discoverInputSet(
      otherInputs.map((input) => (input.type === 'stdin' ? '-' : input.type === 'path' ? input.path : input.url)),
      options,
      signal,
      mcp ? (paths) => assertMcpMatchesInside(paths, cwd) : undefined,
    );
    const skipSummary = describeDiscoverySkips(discovery.skipped);
    if (skipSummary) warn(`Discovery: ${skipSummary}`);
    resolvedDiscovered = discovery.inputs;
  }

  const allInputs = [...resolvedDiscovered, ...resolvedInline];
  if (allInputs.length > options.maxFiles) {
    throw new CliExitError(`Matched ${allInputs.length} files, exceeding execution.maxFiles ${options.maxFiles}`, 2, {
      code: 'INPUT_INVALID', category: 'input', retryable: false,
    });
  }
  const totalBytes = allInputs.reduce((sum, inp) => sum + inp.size, 0);
  if (totalBytes > options.maxTotalMb * 1024 * 1024) {
    throw new CliExitError(
      `Matched documents total ${(totalBytes / 1024 / 1024).toFixed(1)}MB, exceeding execution.maxTotalMb ${options.maxTotalMb}`,
      2,
      { code: 'INPUT_INVALID', category: 'input', retryable: false },
    );
  }
  return allInputs;
}

export async function executeOcrJobRequest(
  request: OcrJobRequest,
  execution: ExecuteOcrJobOptions,
): Promise<OcrJobServiceResult> {
  const priorWarnings: string[] = [];
  const warn = (message: string): void => {
    priorWarnings.push(message);
    execution.onWarning?.(message);
  };

  const stdinInputs = request.inputs.filter(isStdinRequestInput);
  if (stdinInputs.length > 0 && request.inputs.length !== 1) {
    throw configError('An OCR stdin document must be the request\'s only input.');
  }
  const urlInputs = request.inputs.filter((input) => input.type === 'url');
  if (urlInputs.length > 0 && urlInputs.length !== request.inputs.length) {
    throw configError('OCR URL inputs cannot be mixed with path, base64, or stdin inputs.');
  }
  if (execution.noConfig === true && request.configPath !== undefined) {
    throw configError('--no-config cannot be combined with the request configPath.');
  }

  const hermetic = execution.noConfig === true || request.noConfig === true;
  const mcp = execution.boundary === 'mcp';
  const env = localEnvironment(execution.cwd, hermetic);
  let fileConfig: CliConfigFile;
  let ceilings: OperatorCeilings = {};
  let operatorSchema = false;
  let discoveryInputs = request.inputs;

  if (mcp) {
    ({ fileConfig, ceilings, operatorSchema } = await loadMcpCallerConfig(execution.cwd, request.configPath, hermetic));
    discoveryInputs = await confineMcpInputs(
      request.inputs,
      [...(request.discovery?.exclude ?? []), ...(fileConfig.exclude ?? [])],
      execution.cwd,
    );
  } else {
    fileConfig = await loadCliConfig(execution.cwd, request.configPath, hermetic);
  }

  if (urlInputs.length > 0) fileConfig = webFileConfig(fileConfig);
  const invalidConfig = machineConfigurationError(request, fileConfig);
  if (invalidConfig) throw configError(invalidConfig);

  const schemaFile = request.extraction?.schema ? undefined : request.extraction?.schemaPath ?? fileConfig.schema;
  if (mcp && schemaFile !== undefined && !(request.extraction?.schemaPath === undefined && operatorSchema)) {
    await confineCallerPath(execution.cwd, schemaFile, 'schemaPath');
  }
  let customSchema: Record<string, unknown> | undefined;
  try {
    customSchema = request.extraction?.schema
      ? validateCustomSchema(request.extraction.schema)
      : schemaFile !== undefined ? await loadCustomSchema(schemaFile, execution.cwd) : undefined;
  } catch (error) {
    throw new CliExitError(error instanceof Error ? error.message : String(error), 2, {
      cause: error,
      code: 'SCHEMA_INVALID',
      category: 'schema',
      retryable: false,
      hint: 'Validate the custom schema against the supported structured-output subset.',
    });
  }
  if (customSchema) {
    const schemaWarning = customSchemaCompatibilityWarning(
      customSchema,
      request.extraction?.schema ? 'extraction.schema' : 'extraction.schemaPath',
    );
    if (schemaWarning) warn(schemaWarning);
  }

  const deliveryMode = request.delivery?.mode ?? 'reference';
  const requestedOutput = deliveryMode === 'reference' ? request.delivery?.outputDirectory : undefined;
  const outputDirectory = deliveryMode === 'reference'
    ? requestedOutput
      ? mcp ? await confineCallerPath(execution.cwd, requestedOutput, 'outputDirectory', 'write') : path.resolve(execution.cwd, requestedOutput)
      : defaultAgentOutputDirectory(execution.cwd, execution.runId)
    : undefined;

  if (deliveryMode === 'reference' && request.delivery?.resume === true && request.delivery.outputDirectory === undefined) {
    warn(
      'delivery.resume was requested without delivery.outputDirectory, so this run wrote to a new '
      + `per-run directory (${outputDirectory}) that no earlier run can match. `
      + 'Pass the same delivery.outputDirectory on every run for resume to skip unchanged documents.',
    );
  }

  const effectiveFileConfig = request.extraction?.schema !== undefined ? { ...fileConfig, schema: undefined } : fileConfig;
  const stdinInput = stdinInputs[0]?.type === 'stdin' ? stdinInputs[0] : undefined;
  let flags = requestFlags(request, outputDirectory);
  if (mcp) {
    const capped = applyOperatorCeilings(flags, effectiveFileConfig, ceilings);
    flags = capped.flags;
    for (const message of capped.warnings) warn(message);
  }
  const options: ResolvedCliOptions = {
    ...resolveCliOptions(flags, effectiveFileConfig, execution.cwd, 'field', env),
    customSchema,
    ...(stdinInput?.name ? { stdinName: stdinInput.name } : {}),
    ...(stdinInput?.mimeType ? { stdinType: stdinInput.mimeType } : {}),
  };
  const ignoredWarning = ignoredModeScopedOptionWarning(
    ignoredModeScopedOptions(suppliedModeScopedFields(request), options.mode),
    options.mode,
    'field',
  );
  if (ignoredWarning) warn(ignoredWarning);
  execution.onResolvedOptions?.(options);

  const runOptions = {
    runId: execution.runId,
    abortController: execution.abortController,
    eventSink: execution.eventSink,
    onWarning: execution.onWarning,
    priorWarnings,
    deliveryMode,
    progress: options.progress,
    enableSingleInputResume: deliveryMode === 'reference',
    sendOnly: execution.sendOnly,
  };

  if (urlInputs.length > 0) {
    const urls = await resolveWebUrls(urlInputs.map((input) => input.url), undefined, execution.cwd);
    assertCredentialsAvailable(options);
    return runWebJob(urls, request.web?.analysis ?? 'individual', options, runOptions);
  }

  const inputs = await resolveNonUrlInputs(discoveryInputs, options, execution.abortController.signal, mcp, execution.cwd, warn);
  assertCredentialsAvailable(options);
  return createOcrJobService().run(inputs, options, runOptions);
}
