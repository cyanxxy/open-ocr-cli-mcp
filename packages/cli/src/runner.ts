import { randomUUID } from 'node:crypto';
import process from 'node:process';

import { agentLoop } from '@open-ocr/engine/agentLoop';
import type { AgentMemory, AgentStep } from '@open-ocr/engine/agentTypes';
import { normalizeModelMarkdown, sectionsToMarkdown } from '@open-ocr/engine/gemini/markdown';
import type { ExtractedContent, ExtractionInstruction } from '@open-ocr/engine/gemini/types';
import {
  extractPresetWithProvider,
  extractStructuredWithProvider,
  extractTextWithProvider,
  geminiRequestApiKey,
  providerAgentLoop,
  providerDefaultBaseUrl,
  providerRequestHeaders,
  type ProviderExecutionContext,
} from '@open-ocr/engine/providers';
import type { MediaInput } from '@open-ocr/engine/shared';
import { escapeMarkdown, getExtractionPreset } from '@open-ocr/engine/templates';
import { asCliExitError } from './errors';
import { assertPagesWithinDocument, readAndValidateInput } from './inputs';
import { agentProgressMessage, modeFingerprint, normalizeAgentProgressText, OcrJobService } from './ocrJobService';
import { primaryArtifact } from './output';
import type { OcrJobEventSink } from './protocol';
import { runWithProviderRetries } from './providerRetries';
import { providerRuntimeConfig } from './providerRuntime';
import { assertCustomSchemaOutput } from './schema';
import { writeStdout as writeProcessStdout } from './stdout';
import type {
  AgenticExtractionResult,
  BatchSummary,
  OcrArtifacts,
  OcrJobResult,
  ResolvedCliOptions,
  ResolvedInput,
} from './types';

export { modeFingerprint };

export function extractedContentToMarkdown(result: ExtractedContent): string {
  return result.markdown?.trim() ? normalizeModelMarkdown(result.markdown) : sectionsToMarkdown(result);
}

const unitInterval = (value: number): number => (Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0);

export function agenticExtractionResult(memory: AgentMemory): AgenticExtractionResult {
  const fields = Object.fromEntries(
    Object.entries(memory.extractedFields).map(([name, field]) => [name, {
      value: field.value,
      confidence: unitInterval(field.confidence),
      ...(field.isValid !== undefined ? { valid: field.isValid } : {}),
      ...(field.validationMessage !== undefined ? { validationMessage: field.validationMessage } : {}),
      ...(field.validation_rule !== undefined ? { validationRule: field.validation_rule } : {}),
      ...(field.location !== undefined ? {
        location: {
          page: field.location.page,
          x: field.location.x,
          y: field.location.y,
          width: field.location.width,
          height: field.location.height,
          units: field.location.units,
        },
      } : {}),
    }]),
  );
  return {
    documentType: memory.documentAnalysis.documentType,
    pageCount: Math.max(0, Math.trunc(memory.documentAnalysis.pageCount)),
    complexity: memory.documentAnalysis.complexity,
    specialFeatures: [...memory.documentAnalysis.specialFeatures],
    confidence: unitInterval(memory.confidence),
    iterations: Math.max(0, Math.trunc(memory.currentIteration)),
    stopReason: memory.stopReason ?? 'succeeded',
    fields,
  };
}

function agenticResultToMarkdown(result: AgenticExtractionResult): string {
  const fields = Object.entries(result.fields);
  const lines = [
    '# Agentic OCR Extraction',
    '',
    `- Document type: ${result.documentType || 'unknown'}`,
    `- Confidence: ${(result.confidence * 100).toFixed(0)}%`,
    `- Iterations: ${result.iterations}`,
    `- Stop reason: ${result.stopReason}`,
    '',
    '## Fields',
    '',
    ...(fields.length === 0
      ? ['- None']
      : fields.map(([name, field]) => `- **${escapeMarkdown(name)}**: ${escapeMarkdown(String(field.value))} (${Math.round(field.confidence * 100)}%)`)),
  ];
  return lines.join('\n');
}

function appendAgentTrace(steps: AgentStep[], step: AgentStep): void {
  const prev = steps.at(-1);
  if (
    step.delta && prev?.delta && prev.type === step.type && prev.source === step.source
    && prev.id === step.id && !prev.functionCall && !step.functionCall
  ) {
    prev.content += step.content;
    return;
  }
  steps.push({ ...step });
}

async function runAgentic(
  input: ResolvedInput,
  dataUrl: string,
  pageCount: number,
  pages: readonly MediaInput[] | undefined,
  options: ResolvedCliOptions,
  signal: AbortSignal,
  onStep: (step: AgentStep) => void,
  runtime: ProviderExecutionContext,
  budgetDeadline: number,
): Promise<OcrArtifacts> {
  const { nodeRegionCropper } = await import('./nodeRegionCropper');
  const config = providerRuntimeConfig(options, runtime);
  const loopConfig = {
    maxIterations: options.maxIterations,
    confidenceThreshold: options.confidenceThreshold,
    maxTokens: options.maxTokens,
    maxDurationMs: Math.max(1, budgetDeadline - Date.now()),
    throwOnFailure: true,
    pageCount: pages?.length ?? pageCount,
    ...(options.instructions.length > 0 ? { instructions: options.instructions.join('\n') } : {}),
    ...(pages?.length ? { pages } : {}),
  };
  const generator = options.provider === 'gemini'
    ? agentLoop(
        { name: input.name, type: input.mimeType },
        dataUrl,
        {
          apiKey: geminiRequestApiKey(options),
          model: options.model,
          thinkingConfig: { level: options.thinking, includeThoughts: options.includeThoughts },
          progress: options.progress,
          baseUrl: options.gateway === 'cloudflare' || options.baseUrl !== providerDefaultBaseUrl('gemini')
            ? options.baseUrl : undefined,
          headers: options.gateway === 'cloudflare' ? providerRequestHeaders(config) : undefined,
          abortSignal: signal,
          regionCropper: nodeRegionCropper,
          runtime,
        },
        loopConfig,
      )
    : providerAgentLoop({ name: input.name, type: input.mimeType }, dataUrl, config, loopConfig, nodeRegionCropper, signal);

  const steps: AgentStep[] | undefined = options.format === 'all' ? [] : undefined;
  let state = await generator.next();
  while (!state.done) {
    if (steps) appendAgentTrace(steps, state.value);
    onStep(state.value);
    state = await generator.next();
  }
  const memory = state.value;
  if (memory.stopReason === 'failed' || memory.stopReason === 'cancelled') {
    throw new Error(`Agentic OCR ${memory.stopReason}`);
  }
  if (steps) {
    for (const step of steps) if (step.delta) delete step.delta;
  }
  const result = agenticExtractionResult(memory);
  return {
    markdown: agenticResultToMarkdown(result),
    json: result,
    ...(steps ? { agentSteps: steps } : {}),
  };
}

async function extractOnce(
  input: ResolvedInput,
  options: ResolvedCliOptions,
  signal: AbortSignal,
  onStep: (step: AgentStep) => void,
  runtime: ProviderExecutionContext,
  budgetDeadline: number,
): Promise<OcrArtifacts> {
  const { bytes, dataUrl, pageCount } = await readAndValidateInput(input);
  let pages: MediaInput[] | undefined;
  if (options.selectedPages?.length) {
    assertPagesWithinDocument(options.selectedPages, pageCount, input.displayPath);
    if (input.mimeType === 'application/pdf') {
      const { renderPdfPages } = await import('./nodeRegionCropper');
      pages = await renderPdfPages(bytes, options.selectedPages, signal);
    }
  }
  const clientConfig = providerRuntimeConfig(options, runtime);
  const instructions: ExtractionInstruction[] | undefined = options.instructions.length > 0
    ? options.instructions.map((prompt) => ({ prompt }))
    : undefined;

  if (options.mode === 'template') {
    const result = await extractPresetWithProvider(
      dataUrl, input.mimeType, input.name, clientConfig, getExtractionPreset(options.preset!), signal,
      { maxTokens: options.maxTokens, instructions, pages },
    );
    return {
      markdown: result.markdown,
      json: result.json,
      csv: result.csv,
      ...(result.json.validationErrors?.length ? { validationErrors: [...result.json.validationErrors] } : {}),
      ...(result.json.validationWarnings?.length ? { warnings: [...result.json.validationWarnings] } : {}),
    };
  }
  if (options.mode === 'agentic') {
    return runAgentic(input, dataUrl, pageCount, pages, options, signal, onStep, runtime, budgetDeadline);
  }
  if (options.customSchema) {
    const result = await extractStructuredWithProvider(
      dataUrl, input.mimeType, input.name, clientConfig, options.customSchema, instructions,
      { detectImages: options.detectImages, detectMathEquations: options.detectMath, maxTokens: options.maxTokens, abortSignal: signal, pages },
    );
    assertCustomSchemaOutput(options.customSchema, result);
    return { json: result };
  }
  const result = await extractTextWithProvider(
    dataUrl, input.mimeType, input.name, clientConfig, instructions,
    {
      outputFormat: options.format === 'json' ? 'json' : 'markdown',
      structuredOutput: options.format === 'json',
      detectImages: options.detectImages,
      detectMathEquations: options.detectMath,
      maxTokens: options.maxTokens,
      abortSignal: signal,
      pages,
    },
  );
  return { markdown: extractedContentToMarkdown(result), json: result };
}

async function extractWithRetries(
  input: ResolvedInput,
  options: ResolvedCliOptions,
  signal: AbortSignal,
  onStep: (step: AgentStep) => void,
  runtime: ProviderExecutionContext,
  budgetDeadline: number,
): Promise<{ artifacts: OcrArtifacts; attempts: number }> {
  const result = await runWithProviderRetries(
    options,
    signal,
    async (attemptSignal) => {
      try {
        return await extractOnce(input, options, attemptSignal, onStep, runtime, budgetDeadline);
      } catch (error) {
        if (typeof error === 'object' && error !== null && (error as { name?: unknown; type?: unknown }).name === 'OcrError'
          && (error as { type?: unknown }).type === 'OUTPUT_INVALID') {
          throw asCliExitError(error, 1);
        }
        throw error;
      }
    },
    { deadlineMs: budgetDeadline },
  );
  return { artifacts: result.value, attempts: result.attempts };
}

function statusLine(index: number, total: number, result: OcrJobResult): string {
  const seconds = (result.durationMs / 1000).toFixed(1);
  const icon = result.status === 'succeeded' ? '✓' : result.status === 'partial' ? '~' : result.status === 'skipped' ? '↷' : '✗';
  const destinations = result.outputFiles ?? result.plannedOutputFiles;
  const destination = destinations?.length ? ` → ${destinations.join(', ')}` : result.skipReason === 'validated' ? ' → stdout' : '';
  const reason = result.skipReason === 'validated' ? ' — validated (dry run)' : result.skipReason === 'resumed' ? ' — unchanged (resume)' : '';
  const code = result.errorDetails?.code ? ` [${result.errorDetails.code}]` : '';
  const error = result.error ? ` —${code} ${result.error}` : '';
  const partial = result.partialReason ? ` — partial: ${result.partialReason}${result.nextAction ? `; next: ${result.nextAction}` : ''}` : '';
  const hint = result.errorDetails?.hint ? `\n    hint: ${result.errorDetails.hint}` : '';
  const warnings = (result.warnings ?? [])
    .map((w) => normalizeAgentProgressText(w))
    .filter((w): w is string => w !== undefined)
    .map((w) => `\n    warning: ${w}`)
    .join('');
  return `[${index}/${total}] ${icon} ${result.input.displayPath}${destination} (${seconds}s)${reason}${partial}${error}${hint}${warnings}`;
}

interface BatchRuntime {
  runId?: string;
  abortController: AbortController;
  eventSink?: OcrJobEventSink;
  priorWarnings?: readonly string[];
  writeStdout?: (text: string) => void | Promise<void>;
  writeStderr?: (text: string) => void;
}

export function createOcrJobService(): OcrJobService {
  return new OcrJobService({ extractDocument: extractWithRetries });
}

export async function runBatch(
  inputs: ResolvedInput[],
  options: ResolvedCliOptions,
  runtime: BatchRuntime,
): Promise<BatchSummary> {
  const writeStdout = runtime.writeStdout ?? writeProcessStdout;
  const writeStderr = runtime.writeStderr ?? ((text: string) => process.stderr.write(text));
  const { summary } = await createOcrJobService().run(inputs, options, {
    runId: runtime.runId ?? randomUUID(),
    abortController: runtime.abortController,
    eventSink: runtime.eventSink,
    priorWarnings: runtime.priorWarnings,
    onWarning: (message) => writeStderr(`${message}\n`),
    onAgentStep: (input, step) => {
      if (options.verbose && !options.quiet) {
        writeStderr(`  ${input.displayPath}: ${step.type}: ${agentProgressMessage(step)}\n`);
      }
    },
    onDocumentResult: (index, total, result): void => {
      const needsAttention = result.status === 'failed' || result.status === 'partial';
      if (!options.quiet || (needsAttention && !options.jsonl)) {
        writeStderr(`${statusLine(index, total, result)}\n`);
      }
    },
  });
  const shouldWriteFiles = inputs.length > 1 || Boolean(options.output) || options.format === 'all';
  if (inputs.length === 1 && !shouldWriteFiles && !options.jsonl && summary.results[0]?.artifacts) {
    await writeStdout(primaryArtifact(summary.results[0].artifacts, options.format));
  }
  return summary;
}
