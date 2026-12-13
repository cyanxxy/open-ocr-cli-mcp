import path from 'node:path';

import type { AgentStep } from '@open-ocr/engine/agentTypes';
import {
  createProviderExecutionContext,
  type ProviderExecutionContext,
  type ProviderUsageSnapshot,
} from '@open-ocr/engine/providers';
import { abortReason } from '@open-ocr/engine/shared';
import {
  asCliExitError,
  CliExitError,
  ocrErrorPayload,
  redactSensitiveErrorText,
  type CliExitCode,
  type OcrErrorPayload,
} from './errors';
import { assertPagesWithinDocument, inputContentSha256, inputFingerprint, readAndValidateInput } from './inputs';
import { addUsageSnapshots } from './manifest';
import {
  artifactPathVariants,
  artifactTargetFromPath,
  assertArtifactFormatAvailable,
  assertArtifactTargetsAvailable,
  assertNoOutputCollisions,
  BatchOutputLock,
  defaultOutputDirectory,
  findStaleTransactionFiles,
  ManifestStore,
  plannedArtifactTargets,
  possibleArtifactTargets,
  recoverStaleTransactionFiles,
  resolvesToSingleArtifactFile,
  STDIN_MANIFEST_KEY,
  writeArtifacts,
  writeBatchSummary,
} from './output';
import {
  agentProtocolStep,
  assertOcrJobEvent,
  OCR_PROTOCOL_VERSION,
  ocrDocumentId,
  toOcrRunResult,
  toProtocolDocument,
  type OcrDeliveryMode,
  type OcrJobEvent,
  type OcrJobEventSink,
  type OcrProgressLevel,
  type OcrRunResult,
} from './protocol';
import { assertProviderMediaTypeSupported } from './providerInputs';
import type {
  AgenticExtractionResult,
  BatchSummary,
  ManifestEntry,
  OcrArtifacts,
  OcrJobResult,
  OcrNextAction,
  OcrPartialReason,
  ResolvedCliOptions,
  ResolvedInput,
} from './types';

export interface OcrExtractionResult {
  artifacts: OcrArtifacts;
  attempts: number;
}

export type OcrDocumentExtractor = (
  input: ResolvedInput,
  options: ResolvedCliOptions,
  signal: AbortSignal,
  onStep: (step: AgentStep) => void,
  providerRuntime: ProviderExecutionContext,
  budgetDeadline: number,
) => Promise<OcrExtractionResult>;

export interface OcrJobServiceDependencies {
  extractDocument: OcrDocumentExtractor;
  validateInput?: (input: ResolvedInput, options: ResolvedCliOptions) => Promise<void>;
  assertInputSupported?: (input: ResolvedInput, options: ResolvedCliOptions) => void;
}

export interface OcrJobServiceRuntime {
  runId: string;
  abortController: AbortController;
  eventSink?: OcrJobEventSink;
  onDocumentResult?: (index: number, total: number, result: OcrJobResult) => void | Promise<void>;
  onAgentStep?: (input: ResolvedInput, step: AgentStep) => void;
  onWarning?: (message: string) => void;
  enableSingleInputResume?: boolean;
  deliveryMode?: OcrDeliveryMode;
  progress?: OcrProgressLevel;
  priorWarnings?: readonly string[];
  sendOnly?: ReadonlySet<string>;
}

export interface OcrJobServiceResult {
  runId: string;
  summary: BatchSummary;
  result: OcrRunResult;
}

interface OutputPlan {
  shouldWriteFiles: boolean;
  needsManifest: boolean;
  deliveryMode: OcrDeliveryMode;
}

const AGENT_FINALIZE_MARGIN_MS = 2_000;
const MAX_PROGRESS_MESSAGE_LENGTH = 512;
const ANSI_CONTROL_SEQUENCE = new RegExp(`${String.fromCharCode(27)}\\[[0-?]*[ -/]*[@-~]`, 'gu');

const PARTIAL_RESOLUTIONS: Record<string, { partialReason: OcrPartialReason; nextAction: OcrNextAction }> = {
  partial: { partialReason: 'readiness_not_met', nextAction: 'review_partial_output' },
  max_iterations: { partialReason: 'max_iterations', nextAction: 'increase_max_iterations' },
  tool_limit_reached: { partialReason: 'tool_limit_reached', nextAction: 'retry_document' },
  budget_exhausted: { partialReason: 'time_budget_reached', nextAction: 'increase_timeout' },
  cost_limit_reached: { partialReason: 'cost_limit_reached', nextAction: 'increase_max_cost' },
};

const TOOL_LABELS: Record<string, string> = {
  analyze_document_structure: 'document structure analysis',
  extract_fields_batch: 'field extraction',
  re_ocr_region: 'region re-OCR',
};

export function agentBudgetDeadline(startedAtMs: number, timeoutMs: number): number {
  return startedAtMs + timeoutMs - Math.min(AGENT_FINALIZE_MARGIN_MS, Math.floor(timeoutMs / 10));
}

function isAgenticExtractionResult(value: unknown): value is AgenticExtractionResult {
  return typeof value === 'object' && value !== null
    && typeof (value as { stopReason?: unknown }).stopReason === 'string'
    && typeof (value as { fields?: unknown }).fields === 'object';
}

const runUsage = (usage: ProviderUsageSnapshot): ProviderUsageSnapshot => {
  const { unmeteredPaidRequests: _unmetered, ...reported } = usage;
  return reported;
};

const persistedJobResult = (result: OcrJobResult): OcrJobResult => ({
  ...result,
  input: { ...result.input, stdinBytes: undefined },
  artifacts: undefined,
});

const errorMessage = (error: unknown): string =>
  (error instanceof Error ? error.message : typeof error === 'string' ? error : 'Unknown error');

function documentFailure(error: unknown, fallbackExitCode: CliExitCode = 2): { error: string; errorDetails: OcrErrorPayload } {
  const errorDetails = ocrErrorPayload(error, fallbackExitCode);
  return { error: errorDetails.message, errorDetails };
}

const errorAttempts = (error: unknown): number =>
  (error instanceof Error && 'attempts' in error && typeof error.attempts === 'number' ? error.attempts : 1);

const terminalEventType = (result: OcrJobResult): OcrJobEvent['type'] =>
  (result.status === 'failed' ? 'document.failed' : result.status === 'partial' ? 'document.partial' : result.status === 'skipped' ? 'document.skipped' : 'document.completed');

const manifestKeyFor = (input: ResolvedInput, totalInputs: number): string =>
  input.absolutePath ?? (totalInputs === 1 ? STDIN_MANIFEST_KEY : `<inline:${input.relativePath}>`);

function isSafeProgressChar(char: string): boolean {
  const cp = char.codePointAt(0);
  if (cp === undefined) return false;
  const badCtrl = cp <= 8 || (cp >= 11 && cp <= 12) || (cp >= 14 && cp <= 31) || (cp >= 127 && cp <= 159);
  const bidi = (cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069);
  return !badCtrl && !bidi;
}

export function normalizeAgentProgressText(content: string): string | undefined {
  const normalized = Array.from(content.replace(ANSI_CONTROL_SEQUENCE, ''))
    .filter(isSafeProgressChar)
    .join('')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!normalized) return undefined;
  const chars = Array.from(normalized);
  return chars.length <= MAX_PROGRESS_MESSAGE_LENGTH
    ? normalized
    : `${chars.slice(0, MAX_PROGRESS_MESSAGE_LENGTH - 1).join('').trimEnd()}…`;
}

export function agentProgressMessage(step: AgentStep): string {
  if (step.type === 'thinking') return normalizeAgentProgressText(step.content) ?? 'Agent is analyzing the document.';
  if (step.type === 'function_call') return `Agent requested ${TOOL_LABELS[step.functionCall?.name ?? ''] ?? 'an agent tool'}.`;
  if (step.type === 'error') return normalizeAgentProgressText(step.content) ?? 'An agent step reported an error.';
  if (step.functionCall?.name) return `Agent completed ${TOOL_LABELS[step.functionCall.name] ?? 'an agent tool'}.`;
  return normalizeAgentProgressText(step.content) ?? 'Agent processing step completed.';
}

export function modeFingerprint(options: ResolvedCliOptions): string {
  return JSON.stringify({
    provider: options.provider,
    gateway: options.gateway,
    baseUrl: options.baseUrl,
    cloudflareProvider: options.cloudflareProvider,
    cloudflareByok: options.cloudflareByok,
    cloudflareByokAlias: options.cloudflareByokAlias,
    mode: options.mode,
    preset: options.preset,
    model: options.model,
    thinking: options.thinking,
    traceProgress: options.format === 'all' ? options.progress : undefined,
    traceThoughtSummaries: options.format === 'all' ? options.includeThoughts : undefined,
    format: options.format,
    selectedPages: options.selectedPages,
    instructions: options.instructions,
    detectImages: options.detectImages,
    detectMath: options.detectMath,
    maxTokens: options.maxTokens,
    maxIterations: options.maxIterations,
    confidenceThreshold: options.confidenceThreshold,
    customSchema: options.customSchema,
  });
}

type EventPayload = Omit<OcrJobEvent, 'protocolVersion' | 'runId' | 'sequence' | 'timestamp'>;

class EventDispatcher {
  private sequence = 0;
  private pending: Promise<void> = Promise.resolve();
  private failure: unknown;

  constructor(private readonly runId: string, private readonly sink?: OcrJobEventSink) {}

  emit(payload: EventPayload): Promise<void> {
    if (!this.sink) return Promise.resolve();
    const { error, ...common } = payload;
    const event: OcrJobEvent = {
      protocolVersion: OCR_PROTOCOL_VERSION,
      runId: this.runId,
      sequence: this.sequence,
      timestamp: new Date().toISOString(),
      ...common,
      ...(error ? { error } : {}),
    };
    assertOcrJobEvent(event);
    this.sequence += 1;
    const delivery = this.pending.then(async () => this.sink?.(event));
    this.pending = delivery.catch((err: unknown) => { this.failure ??= err; });
    return delivery;
  }

  async flush(): Promise<void> {
    await this.pending;
    if (this.failure !== undefined) {
      const failure = this.failure;
      this.failure = undefined;
      throw failure instanceof Error ? failure : new Error(errorMessage(failure));
    }
  }
}

async function forEachLimited<T>(
  items: readonly T[],
  limit: number,
  task: (item: T, index: number) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length && !signal?.aborted) {
      const idx = next++;
      await task(items[idx], idx);
    }
  }));
}

export class OcrJobService {
  constructor(private readonly dependencies: OcrJobServiceDependencies) {}

  private async validateInput(input: ResolvedInput, options: ResolvedCliOptions): Promise<void> {
    if (this.dependencies.validateInput) {
      await this.dependencies.validateInput(input, options);
      return;
    }
    const { pageCount } = await readAndValidateInput(input);
    if (options.selectedPages?.length) assertPagesWithinDocument(options.selectedPages, pageCount, input.displayPath);
  }

  private assertInputSupported(input: ResolvedInput, options: ResolvedCliOptions): void {
    if (this.dependencies.assertInputSupported) this.dependencies.assertInputSupported(input, options);
    else assertProviderMediaTypeSupported(input.mimeType, options);
  }

  private async planOutput(inputs: ResolvedInput[], options: ResolvedCliOptions, runtime: OcrJobServiceRuntime): Promise<OutputPlan> {
    const explicit = runtime.deliveryMode;
    const shouldWriteFiles = explicit === 'reference'
      || (explicit === undefined && (inputs.length > 1 || Boolean(options.output) || options.format === 'all'));
    const singleFile = await resolvesToSingleArtifactFile(options, inputs.length);
    const keyedByPath = inputs.every((i) => i.absolutePath !== undefined);
    const needsManifest = shouldWriteFiles && !singleFile && (inputs.length > 1 || keyedByPath || runtime.enableSingleInputResume === true);
    return { shouldWriteFiles, needsManifest, deliveryMode: explicit ?? (shouldWriteFiles ? 'reference' : 'inline') };
  }

  async run(inputs: ResolvedInput[], options: ResolvedCliOptions, runtime: OcrJobServiceRuntime): Promise<OcrJobServiceResult> {
    const events = new EventDispatcher(runtime.runId, runtime.eventSink);
    const providerRuntime = createProviderExecutionContext({
      requestsPerMinute: options.requestsPerMinute,
      maxCostUsd: options.maxCostUsd,
    });
    const warnings: string[] = [...(runtime.priorWarnings ?? [])];
    const warn = (message: string): void => {
      warnings.push(message);
      runtime.onWarning?.(message);
      void events.emit({ type: 'run.warning', message }).catch(() => undefined);
    };

    let batchLock: BatchOutputLock | undefined;
    let plan: OutputPlan | undefined;
    let summary: BatchSummary | undefined;
    let failure: unknown;

    await events.emit({
      type: 'run.started',
      total: inputs.length,
      provider: options.provider,
      gateway: options.gateway,
      model: options.model,
      mode: options.mode,
      dryRun: options.dryRun,
    });
    for (const message of runtime.priorWarnings ?? []) await events.emit({ type: 'run.warning', message });

    try {
      plan = await this.planOutput(inputs, options, runtime);
      if (plan.needsManifest && !options.dryRun) {
        try {
          batchLock = await BatchOutputLock.acquire(defaultOutputDirectory(options), { onWarning: warn });
        } catch (error) {
          throw asCliExitError(error, 2);
        }
      }
      summary = await this.runBatchInternal(inputs, options, runtime, events, providerRuntime, plan, warn, batchLock?.acquiredAtMs);
    } catch (error) {
      failure = error;
    }

    try {
      await batchLock?.release();
    } catch (lockError) {
      failure = failure === undefined ? lockError : new Error(`${errorMessage(failure)}; batch lock cleanup also failed: ${errorMessage(lockError)}`, { cause: failure });
    }

    if (failure !== undefined) {
      const typedFailure = failure instanceof CliExitError
        ? failure
        : new CliExitError(redactSensitiveErrorText(errorMessage(failure)), 1, {
            cause: failure, code: 'INTERNAL', category: 'internal', retryable: false,
          });
      await events.emit({ type: 'run.failed', error: ocrErrorPayload(typedFailure), ...(warnings.length > 0 ? { warnings } : {}) });
      await events.flush();
      throw typedFailure;
    }
    if (!summary || !plan) throw new Error('Internal error: batch completed without a summary or output plan');

    const result = toOcrRunResult(runtime.runId, summary, plan.deliveryMode, options.format, runtime.progress ?? options.progress, warnings);
    await events.emit({ type: 'run.completed', result });
    await events.flush();
    return { runId: runtime.runId, summary, result };
  }

  private async runBatchInternal(
    inputs: ResolvedInput[],
    options: ResolvedCliOptions,
    runtime: OcrJobServiceRuntime,
    events: EventDispatcher,
    providerRuntime: ProviderExecutionContext,
    plan: OutputPlan,
    warn: (message: string) => void,
    lockAcquiredAtMs?: number,
  ): Promise<BatchSummary> {
    const started = performance.now();
    const startedAt = new Date().toISOString();
    const documentIds = inputs.map((input) => ocrDocumentId({ input }));
    const { shouldWriteFiles, needsManifest, deliveryMode } = plan;
    if (shouldWriteFiles) {
      try { await assertNoOutputCollisions(inputs, options, needsManifest); } catch (error) { throw asCliExitError(error, 2); }
    }

    const outputDirectory = defaultOutputDirectory(options);
    const manifest = needsManifest ? new ManifestStore(outputDirectory) : undefined;
    try {
      const loaded = await manifest?.load(options.overwrite ? { unreadable: options.dryRun ? 'ignore' : 'set-aside' } : {});
      if (manifest && loaded?.setAsidePath) {
        warn(`${manifest.path} was not valid JSON; moved it to ${loaded.setAsidePath}. --overwrite starts this directory's resume state and cumulative --max-cost total afresh.`);
      } else if (manifest && loaded?.unreadable) {
        warn(`${manifest.path} is not valid JSON; a live --overwrite run would move it aside and start afresh.`);
      }
    } catch (error) {
      throw asCliExitError(error, 2);
    }

    const fingerprintMode = modeFingerprint(options);
    const resumableEntries = new Map<number, ManifestEntry>();
    const staleArtifacts = new Map<number, ReadonlySet<string>>();
    const resumeActive = Boolean(options.resume) && manifest !== undefined;
    const abortSignal = runtime.abortController.signal;
    const fingerprints = new Array<string>(inputs.length);
    const possibleTargets = new Array<string[]>(inputs.length);

    if (manifest) {
      await forEachLimited(inputs, 8, async (input, index) => {
        try {
          const sha = await inputContentSha256(input, abortSignal);
          fingerprints[index] = inputFingerprint(input, fingerprintMode, sha);
        } catch (error) {
          if (!abortSignal.aborted) throw error;
        }
      }, abortSignal);
    }

    const cancelledBeforeWork = abortSignal.aborted;
    if (manifest && !cancelledBeforeWork) {
      const txTargets = new Set<string>([
        manifest.path,
        path.join(outputDirectory, 'batch-summary.json'),
        path.join(outputDirectory, '.open-ocr.lock'),
        ...[...manifest.allOwnedArtifactPaths()].flatMap(artifactPathVariants),
      ]);
      for (const [index, input] of inputs.entries()) {
        const targets = (await possibleArtifactTargets(input, options, inputs.length)).map((t) => t.path);
        possibleTargets[index] = targets;
        for (const t of targets) txTargets.add(t);
      }
      try {
        if (options.dryRun) {
          const leftovers = await findStaleTransactionFiles(txTargets);
          if (leftovers.length > 0) {
            warn(`${leftovers.length} leftover staging/backup file(s) from an interrupted run in ${outputDirectory} would be cleaned up by a live run.`);
          }
        } else {
          const recovered = await recoverStaleTransactionFiles(txTargets, { lockAcquiredAtMs });
          if (recovered.removed.length > 0 || recovered.restored.length > 0) {
            warn(`Recovered an interrupted run in ${outputDirectory}: removed ${recovered.removed.length} stale staging file(s), restored ${recovered.restored.length} artifact backup(s).`);
          }
        }
      } catch (error) {
        throw asCliExitError(error, 2);
      }
    }

    const priorUsage = resumeActive && !options.overwrite ? manifest?.recordedUsage() : undefined;
    if (priorUsage) providerRuntime.setPriorCostUsd(priorUsage.estimatedCostUsd);
    const priorUnmetered = options.maxCostUsd !== undefined ? priorUsage?.unmeteredPaidRequests ?? 0 : 0;
    if (priorUnmetered > 0 && !options.dryRun) providerRuntime.setPriorUsageUnknown();
    const cumulativeUsage = (): ProviderUsageSnapshot => addUsageSnapshots(priorUsage, providerRuntime.getUsage());
    manifest?.setUsageSource(cumulativeUsage);

    const priorCostLimitHit = priorUsage !== undefined && options.maxCostUsd !== undefined
      && (priorUnmetered > 0 || priorUsage.estimatedCostUsd >= options.maxCostUsd);
    if (priorUnmetered > 0) {
      warn(`Earlier runs of ${outputDirectory} sent ${priorUnmetered} paid request(s) whose provider reported no token usage, so this job's spend is unknown and cannot be checked against --max-cost $${options.maxCostUsd!.toFixed(6)}; no new documents will be extracted (fail closed). Rerun with --overwrite to start a new total, or without --max-cost to accept unmetered spend.`);
    } else if (priorCostLimitHit) {
      warn(`Estimated spend already recorded for ${outputDirectory} ($${priorUsage.estimatedCostUsd.toFixed(6)} across earlier runs) reaches --max-cost $${options.maxCostUsd!.toFixed(6)}; no new documents will be extracted. Raise --max-cost to continue this job.`);
    }

    try {
      await Promise.all((cancelledBeforeWork ? [] : inputs).map(async (input, index) => {
        const key = manifestKeyFor(input, inputs.length);
        const completed = resumeActive && !options.overwrite
          ? await manifest?.completedEntry(key, fingerprints[index], input.relativePath)
          : undefined;
        if (completed) { resumableEntries.set(index, completed); return; }
        const reclaimable = resumeActive ? manifest?.recordedArtifactPaths(key) ?? new Set<string>() : new Set<string>();
        if (reclaimable.size > 0) staleArtifacts.set(index, reclaimable);
        if (shouldWriteFiles) {
          await assertArtifactTargetsAvailable(input, options, inputs.length, {
            reclaimable, resumeActive, resumeDisabled: manifest !== undefined && !options.resume,
          });
        }
      }));
    } catch (error) {
      throw asCliExitError(error, 2);
    }

    const unstartedClaims = new Map<number, ManifestEntry | undefined>();
    if (manifest && shouldWriteFiles && !options.dryRun && !priorCostLimitHit && !abortSignal.aborted) {
      const claims: Array<[string, ManifestEntry]> = [];
      for (const [index, input] of inputs.entries()) {
        if (resumableEntries.has(index)) continue;
        const key = manifestKeyFor(input, inputs.length);
        const previous = manifest.entry(key);
        unstartedClaims.set(index, previous);
        claims.push([key, {
          fingerprint: fingerprints[index] ?? '',
          status: 'pending',
          queued: true,
          ...(previous?.error !== undefined ? { error: previous.error } : {}),
          outputFiles: previous?.outputFiles ?? [],
          ownedFiles: possibleTargets[index] ?? [],
          completedAt: new Date().toISOString(),
        }]);
      }
      if (claims.length > 0) {
        try { await manifest.updateMany(claims); } catch (error) { throw asCliExitError(error, 2); }
      }
    }

    const deferPaidUpdates = options.maxCostUsd === undefined;
    if (manifest && options.maxCostUsd !== undefined && !options.dryRun) {
      providerRuntime.setUsageListener(() => manifest.scheduleUsageWrite());
    }
    const settleManifest = async (): Promise<void> => {
      if (!manifest) return;
      providerRuntime.setUsageListener(undefined);
      for (const [index, previous] of unstartedClaims) manifest.restore(manifestKeyFor(inputs[index], inputs.length), previous);
      unstartedClaims.clear();
      if (!options.dryRun) await manifest.flush();
    };

    try {
      const results = new Array<OcrJobResult | undefined>(inputs.length);
      let cursor = 0;
      let completed = 0;
      let failFastTriggered = false;
      let costLimitReached = false;
      let usageGapReported = false;

      const reportUsageGaps = (): void => {
        if (usageGapReported) return;
        const unreported = providerRuntime.getUsage().unreportedUsageRequests ?? 0;
        if (unreported === 0) return;
        usageGapReported = true;
        if (providerRuntime.wasUsageUnknownUnderCostLimit()) {
          costLimitReached = true;
          warn(`The provider returned no token usage for ${unreported} request(s), so spend cannot be checked against --max-cost $${options.maxCostUsd?.toFixed(6)}. No further paid documents will be started (fail closed).`);
        } else {
          warn(`The provider returned no token usage for ${unreported} request(s); token and estimated cost totals undercount this run.`);
        }
      };

      const selectedPagesFor = (input: ResolvedInput): { selectedPages?: number[] } =>
        (options.selectedPages?.length && input.mimeType === 'application/pdf' ? { selectedPages: [...options.selectedPages] } : {});

      const resumedResult = (index: number, jobStartedAt: string, jobStart: number): OcrJobResult => {
        const entry = resumableEntries.get(index)!;
        return {
          status: 'skipped', input: inputs[index], provider: options.provider, gateway: options.gateway,
          mode: options.mode, model: options.model, startedAt: jobStartedAt,
          completedAt: new Date().toISOString(), durationMs: performance.now() - jobStart,
          attempts: 0, outputFiles: entry.outputFiles,
          outputArtifacts: entry.outputFiles.map(artifactTargetFromPath), skipReason: 'resumed',
        };
      };

      const publishResult = async (index: number, result: OcrJobResult): Promise<void> => {
        completed += 1;
        await runtime.onDocumentResult?.(completed, inputs.length, result);
        await events.emit({
          type: terminalEventType(result),
          document: toProtocolDocument(result, deliveryMode, options.format, runtime.progress ?? options.progress),
        });
        results[index] = shouldWriteFiles && inputs.length > 1 && result.artifacts ? { ...result, artifacts: undefined } : result;
      };

      const worker = async (): Promise<void> => {
        while (!abortSignal.aborted && !failFastTriggered && !costLimitReached) {
          const index = cursor;
          if (index >= inputs.length) return;
          if (!options.dryRun && !resumableEntries.has(index) && providerRuntime.hasReachedCostLimit()) {
            costLimitReached = true;
            return;
          }
          cursor += 1;
          const claimed = unstartedClaims.delete(index);
          const input = inputs[index];
          const jobStart = performance.now();
          const jobStartedAt = new Date().toISOString();
          const key = manifestKeyFor(input, inputs.length);
          const claim = claimed ? manifest?.entry(key) : undefined;
          if (claim?.queued) {
            const { queued: _q, error: _e, ...startedClaim } = claim;
            await manifest?.update(key, startedClaim, { defer: true });
          }
          const fingerprint = fingerprints[index] ?? '';
          await events.emit({ type: 'document.started', documentId: documentIds[index], index, total: inputs.length, source: input.displayPath });

          let result: OcrJobResult;
          const completedEntry = resumableEntries.get(index);
          if (options.dryRun) {
            try {
              this.assertInputSupported(input, options);
              await this.validateInput(input, options);
              const plannedOutputArtifacts = shouldWriteFiles ? await plannedArtifactTargets(input, options, inputs.length) : [];
              const plannedSkip = completedEntry ? 'resumed' as const : priorCostLimitHit ? 'cost-limit' as const : undefined;
              result = {
                status: 'skipped', input, provider: options.provider, gateway: options.gateway,
                mode: options.mode, model: options.model, startedAt: jobStartedAt,
                completedAt: new Date().toISOString(), durationMs: performance.now() - jobStart,
                attempts: 0, plannedOutputArtifacts, plannedOutputFiles: plannedOutputArtifacts.map((t) => t.path),
                ...selectedPagesFor(input), skipReason: 'validated', ...(plannedSkip ? { plannedSkip } : {}),
              };
            } catch (error) {
              result = {
                status: 'failed', input, provider: options.provider, gateway: options.gateway,
                mode: options.mode, model: options.model, startedAt: jobStartedAt,
                completedAt: new Date().toISOString(), durationMs: performance.now() - jobStart,
                attempts: 0, ...documentFailure(error),
              };
              if (options.failFast) failFastTriggered = true;
            }
          } else if (completedEntry) {
            result = resumedResult(index, jobStartedAt, jobStart);
          } else if (runtime.sendOnly && !runtime.sendOnly.has(input.displayPath)) {
            result = {
              status: 'failed', input, provider: options.provider, gateway: options.gateway,
              mode: options.mode, model: options.model, startedAt: jobStartedAt,
              completedAt: new Date().toISOString(), durationMs: performance.now() - jobStart, attempts: 0,
              ...documentFailure(new CliExitError(`${input.displayPath} was not part of the confirmed plan and was not sent`, 1, {
                code: 'CANCELLED', category: 'cancelled', retryable: true, hint: 'Re-run the tool to confirm the documents now in the folder.',
              })),
            };
          } else {
            const timeoutController = new AbortController();
            const relayAbort = (): void => timeoutController.abort(abortSignal.reason);
            abortSignal.addEventListener('abort', relayAbort, { once: true });
            if (abortSignal.aborted) relayAbort();
            let timedOut = false;
            const budgetDeadline = agentBudgetDeadline(Date.now(), options.timeoutSeconds * 1000);
            const timeout = setTimeout(() => {
              timedOut = true;
              timeoutController.abort(new Error(`Timed out after ${options.timeoutSeconds}s`));
            }, options.timeoutSeconds * 1000);
            let progressFailure: unknown;

            try {
              timeoutController.signal.throwIfAborted();
              this.assertInputSupported(input, options);
              const { artifacts, attempts } = await this.dependencies.extractDocument(
                input, options, timeoutController.signal,
                (step) => {
                  try {
                    runtime.onAgentStep?.(input, step);
                    const protocolStep = agentProtocolStep(step, runtime.progress ?? options.progress);
                    if (!protocolStep) return;
                    void events.emit({
                      type: 'document.progress', documentId: documentIds[index], index, total: inputs.length,
                      source: input.displayPath, step: protocolStep,
                    }).catch((err: unknown) => { progressFailure ??= err; });
                  } catch (err) {
                    progressFailure ??= err;
                  }
                },
                providerRuntime,
                budgetDeadline,
              );
              if (timeoutController.signal.aborted) throw abortReason(timeoutController.signal);
              await events.flush();
              if (progressFailure !== undefined) {
                throw progressFailure instanceof Error ? progressFailure : new Error(errorMessage(progressFailure));
              }
              if (deliveryMode === 'inline') assertArtifactFormatAvailable(artifacts, options.format);
              const outputArtifacts = shouldWriteFiles
                ? await writeArtifacts(input, artifacts, options, inputs.length, staleArtifacts.get(index))
                : undefined;
              const outputFiles = outputArtifacts?.map((t) => t.path);
              const agentResult = options.mode === 'agentic' && isAgenticExtractionResult(artifacts.json) ? artifacts.json : undefined;
              const validationFailed = (artifacts.validationErrors?.length ?? 0) > 0;
              const agentPartial = Boolean(agentResult && agentResult.stopReason !== 'succeeded');
              const jobStatus: OcrJobResult['status'] = agentPartial || validationFailed ? 'partial' : 'succeeded';
              if (agentResult?.stopReason === 'cost_limit_reached') costLimitReached = true;
              const partialResolution = agentPartial
                ? (() => {
                    const resolved = PARTIAL_RESOLUTIONS[agentResult!.stopReason];
                    if (!resolved) throw new Error(`Agentic OCR returned unsupported partial stop reason: ${agentResult!.stopReason}`);
                    return resolved;
                  })()
                : validationFailed
                  ? { partialReason: 'validation_failed' as const, nextAction: 'review_partial_output' as const }
                  : undefined;
              const docWarnings = [...(artifacts.validationErrors ?? []), ...(artifacts.warnings ?? [])];
              result = {
                status: jobStatus, input, provider: options.provider, gateway: options.gateway,
                mode: options.mode, model: options.model, startedAt: jobStartedAt,
                completedAt: new Date().toISOString(), durationMs: performance.now() - jobStart,
                artifacts, outputFiles, outputArtifacts, ...selectedPagesFor(input), attempts, ...partialResolution,
                ...(docWarnings.length > 0 ? { warnings: docWarnings } : {}),
              };
              await manifest?.update(key, {
                fingerprint, status: jobStatus, outputFiles: outputFiles ?? [], completedAt: result.completedAt,
              }, { defer: deferPaidUpdates });
            } catch (error) {
              if (progressFailure !== undefined && error === progressFailure) throw error;
              const cancelled = abortSignal.aborted && !timedOut;
              const typedError = timedOut
                ? new CliExitError(`Timed out after ${options.timeoutSeconds}s`, 1, {
                    code: 'TIMEOUT', category: 'limit', retryable: true, hint: 'Retry with a longer --timeout or a smaller document.',
                  })
                : cancelled
                  ? new CliExitError(errorMessage(abortSignal.reason ?? error), 130, { cause: error })
                  : error;
              const fail = documentFailure(typedError, 1);
              if (fail.errorDetails.code === 'COST_LIMIT') costLimitReached = true;
              result = {
                status: cancelled ? 'skipped' : 'failed', input, provider: options.provider, gateway: options.gateway,
                mode: options.mode, model: options.model, startedAt: jobStartedAt,
                completedAt: new Date().toISOString(), durationMs: performance.now() - jobStart,
                ...(cancelled ? { skipReason: 'cancelled' as const } : {}), ...fail, attempts: errorAttempts(error),
              };
              await manifest?.update(key, {
                fingerprint, status: 'failed', outputFiles: manifest?.entry(key)?.outputFiles ?? [],
                completedAt: result.completedAt, error: fail.error,
              }, { defer: deferPaidUpdates });
              if (options.failFast && !cancelled) failFastTriggered = true;
            } finally {
              clearTimeout(timeout);
              abortSignal.removeEventListener('abort', relayAbort);
            }
            reportUsageGaps();
          }
          await publishResult(index, result);
        }
      };

      const workers = await Promise.allSettled(Array.from({ length: Math.min(options.concurrency, inputs.length) }, async () => {
        try { await worker(); } catch (error) { runtime.abortController.abort(error); throw error; }
      }));
      const rejected = workers.find((r) => r.status === 'rejected');
      if (rejected?.status === 'rejected') {
        throw rejected.reason instanceof Error ? rejected.reason : new Error(errorMessage(rejected.reason));
      }

      const costLimitReason = priorUnmetered > 0
        ? `Not started because earlier runs of this output directory sent paid requests that reported no token usage, so spend cannot be checked against --max-cost $${options.maxCostUsd?.toFixed(4)}`
        : providerRuntime.wasUsageUnknownUnderCostLimit()
          ? `Not started because the provider reported no token usage, so spend could not be checked against --max-cost $${options.maxCostUsd?.toFixed(4)}`
          : (priorUsage?.estimatedCostUsd ?? 0) > 0
            ? `Not started because the estimated cost recorded for this output directory across resumed runs reached --max-cost $${options.maxCostUsd?.toFixed(4)}`
            : `Not started because the estimated cost reached --max-cost $${options.maxCostUsd?.toFixed(4)}`;
      const costLimitHint = priorUnmetered > 0
        ? 'Earlier runs of this output directory sent paid requests whose spend is unknown, so raising --max-cost cannot help. Rerun with --overwrite to start a new total, or without --max-cost to accept unmetered spend.'
        : providerRuntime.wasUsageUnknownUnderCostLimit()
          ? 'This route returns no token usage, so --max-cost cannot bound its spend. Use a provider or model that reports usage, or rerun without --max-cost to accept unmetered spend.'
          : (priorUsage?.estimatedCostUsd ?? 0) > 0
            ? 'The cap covers every resumed run of this output directory (see `status`); rerun with a higher --max-cost to continue, or accept the partial batch.'
            : 'Rerun the remaining documents with a higher --max-cost, or accept the partial batch.';
      const skipReason: OcrJobResult['skipReason'] = abortSignal.aborted ? 'cancelled' : costLimitReached ? 'cost-limit' : 'fail-fast';
      const skipMsg = skipReason === 'cancelled' ? 'Not started because the batch was cancelled'
        : skipReason === 'cost-limit' ? costLimitReason : 'Not started because --fail-fast stopped the batch';

      for (let index = 0; index < inputs.length; index += 1) {
        if (results[index]) continue;
        await events.emit({ type: 'document.started', documentId: documentIds[index], index, total: inputs.length, source: inputs[index].displayPath });
        if (skipReason === 'cost-limit' && resumableEntries.has(index)) {
          await publishResult(index, resumedResult(index, new Date().toISOString(), performance.now()));
          continue;
        }
        const ts = new Date().toISOString();
        const fail = skipReason === 'cancelled'
          ? documentFailure(new CliExitError(skipMsg, 130))
          : skipReason === 'cost-limit'
            ? documentFailure(new CliExitError(skipMsg, 1, { code: 'COST_LIMIT', category: 'limit', retryable: false, hint: costLimitHint }))
            : documentFailure(new CliExitError(skipMsg, 1, { code: 'NOT_RUN', category: 'execution', retryable: true, hint: 'Rerun the skipped documents without --fail-fast after addressing the first failure.' }));
        await publishResult(index, {
          status: 'skipped', input: inputs[index], provider: options.provider, gateway: options.gateway,
          mode: options.mode, model: options.model, startedAt: ts, completedAt: ts,
          durationMs: 0, attempts: 0, skipReason, ...fail,
        });
      }

      const finished = results.map((r, i): OcrJobResult => {
        if (!r) throw new Error(`Internal error: missing result for input ${i + 1}`);
        return r;
      });
      const summary: BatchSummary = {
        version: 1,
        startedAt,
        completedAt: new Date().toISOString(),
        durationMs: performance.now() - started,
        total: inputs.length,
        succeeded: finished.filter((r) => r.status === 'succeeded').length,
        partial: finished.filter((r) => r.status === 'partial').length,
        failed: finished.filter((r) => r.status === 'failed').length,
        skipped: finished.filter((r) => r.status === 'skipped').length,
        mode: options.mode,
        provider: options.provider,
        gateway: options.gateway,
        model: options.model,
        usage: runUsage(providerRuntime.getUsage()),
        costLimitUsd: options.maxCostUsd,
        costLimitReached: costLimitReached
          || providerRuntime.wasCostLimitDenied()
          || (priorUnmetered === 0 && providerRuntime.wasUsageUnknownUnderCostLimit()),
        ...(manifest ? { cumulativeUsage: cumulativeUsage() } : {}),
        results: finished,
      };
      if (needsManifest && !options.dryRun) {
        await settleManifest();
        await writeBatchSummary({ ...summary, results: summary.results.map(persistedJobResult) }, outputDirectory);
      }
      return summary;
    } catch (error) {
      await settleManifest().catch(() => undefined);
      throw error;
    }
  }
}
