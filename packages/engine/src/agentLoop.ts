import type { Content } from '@google/genai';
import {
  createAgentSystemPrompt,
  createFollowUpPrompt,
  createUserPrompt,
  executeAgentTurn,
} from './agentGemini';
import { agentProgressFingerprint, createInitialMemory } from './agentMemory';
import { evaluateAgentCompletion } from './agentSchema';
import { createAgentDeadline, streamAgentOperation, waitForAbortableAgentDelay } from './agentStepStream';
import { AGENT_FUNCTIONS } from './agentTools';
import type {
  AgentClientConfig,
  AgentDocumentInput,
  AgentInteractionState,
  AgentLoopConfig,
  AgentMemory,
  AgentStep,
  AgentStopReason,
  AgentTurnResult,
  ProgressCallback,
  RegionCropper,
  StepCallback,
} from './agentTypes';
import { isFatalGeminiError, isRetryableGeminiError } from './gemini/client';
import type { InteractionStep } from './gemini/interactions';
import { providerRetryDelayMs } from './providers/retry';
import { isProviderCostLimitError } from './providers/runtime';
import { extractBase64Payload, isAbortError, toGeminiInlineParts, type MediaInput } from './shared';

const DEFAULT_AGENT_CONFIG: AgentLoopConfig = {
  maxIterations: 5,
  confidenceThreshold: 0.8,
  maxTokens: 16384,
  maxDurationMs: 120_000,
};

const MAX_TRANSIENT_RETRIES = 3;
const RETRY_BASE_DELAY_MS = 750;

function wasAborted(error: unknown, signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted) || isAbortError(error);
}

/** Resolve region crops against selected pre-rendered pages when `--pages` is active. */
export function pageAwareRegionCropper(
  cropper: RegionCropper | undefined,
  pages?: readonly MediaInput[],
): RegionCropper | undefined {
  if (!cropper || !pages?.length) return cropper;
  const hasExplicitNumbers = pages.some((p) => p.pageNumber !== undefined);
  return async (_fileData, _mimeType, region, signal) => {
    const matched = hasExplicitNumbers
      ? pages.find((p) => p.pageNumber === region.page)
      : pages[region.page - 1];
    if (matched) return cropper(matched.dataUrl, matched.mimeType, { ...region, page: 1 }, signal);
    const available = hasExplicitNumbers
      ? pages.map((p) => p.pageNumber).filter((n): n is number => n !== undefined).join(', ')
      : `1-${pages.length}`;
    throw new RangeError(`Requested region page ${region.page} is not in the selected pages (${available})`);
  };
}

function describeStopReason(reason: AgentStopReason, memory: AgentMemory): string {
  const fields = Object.keys(memory.extractedFields).length;
  const confidence = (memory.confidence || 0).toFixed(2);
  switch (reason) {
    case 'succeeded':
      return `Extraction complete: ${fields} field(s) at ${confidence} confidence met the readiness criteria.`;
    case 'partial':
      return `Stopped with partial results: ${fields} field(s) at ${confidence} confidence (below the readiness threshold or missing required fields).`;
    case 'max_iterations':
      return `Reached the maximum iterations: ${fields} field(s) at ${confidence} confidence, not yet meeting the readiness threshold.`;
    case 'tool_limit_reached':
      return `Reached the per-document tool-call limit: finalizing with ${fields} field(s) at ${confidence} confidence.`;
    case 'budget_exhausted':
      return `Reached the time budget for this document: finalizing with ${fields} field(s) at ${confidence} confidence.`;
    case 'cost_limit_reached':
      return `Reached the estimated cost limit: finalizing with ${fields} field(s) at ${confidence} confidence.`;
    case 'failed':
      return `Stopped after repeated errors with ${fields} field(s) at ${confidence} confidence.`;
    case 'cancelled':
      return 'Processing cancelled.';
  }
}

export interface AgentLoopDriver {
  providerLabel?: string;
  emitInitSteps?: boolean;
  prepare: (memory: AgentMemory, signal: AbortSignal) => void | Promise<void>;
  runTurn: (iteration: number, memory: AgentMemory, signal: AbortSignal, onStep: StepCallback) => Promise<AgentTurnResult>;
  isFatalError?: (error: unknown) => boolean;
  isRetryableError?: (error: unknown) => boolean;
  pauseBetweenIterations?: boolean;
}

/** Unified outer agent control loop shared by Gemini Interactions and OpenAI-compatible transports. */
export async function* runUnifiedAgentLoop(
  file: AgentDocumentInput,
  config: Partial<AgentLoopConfig>,
  driver: AgentLoopDriver,
  signal?: AbortSignal,
  onProgress?: ProgressCallback,
): AsyncGenerator<AgentStep, AgentMemory, unknown> {
  const agentConfig = { ...DEFAULT_AGENT_CONFIG, ...config };
  const memory = createInitialMemory(crypto.randomUUID(), file.name, agentConfig.pageCount);
  const deadline = createAgentDeadline(agentConfig.maxDurationMs ?? DEFAULT_AGENT_CONFIG.maxDurationMs!, signal);
  const runSignal = deadline.signal;

  let iteration = 0;
  let stopReason: AgentStopReason | null = null;
  let transientRetries = 0;

  try {
    if (driver.emitInitSteps) {
      yield { type: 'thinking', source: 'runtime', content: 'Initializing autonomous document processing agent...', timestamp: Date.now() };
      onProgress?.(10, 'Agent initialized');
    }

    await driver.prepare(memory, runSignal);

    while (iteration < agentConfig.maxIterations) {
      if (runSignal.aborted || deadline.hasExpired()) {
        stopReason = deadline.hasExpired() ? 'budget_exhausted' : 'cancelled';
        break;
      }

      iteration += 1;
      memory.currentIteration = iteration;

      if (driver.emitInitSteps) {
        yield { type: 'thinking', source: 'runtime', content: `Starting iteration ${iteration}/${agentConfig.maxIterations}`, timestamp: Date.now() };
        onProgress?.(20 + (iteration - 1) * (60 / agentConfig.maxIterations), `Processing iteration ${iteration}`);
        yield { type: 'thinking', source: 'runtime', content: `Analyzing document with ${driver.providerLabel ?? 'Gemini AI'} (iteration ${iteration})...`, timestamp: Date.now() };
      }

      try {
        const progressBefore = agentProgressFingerprint(memory);
        const streamedTurn = streamAgentOperation((onStep) => driver.runTurn(iteration, memory, runSignal, onStep));
        let streamed = await streamedTurn.next();
        while (!streamed.done) {
          yield streamed.value;
          streamed = await streamedTurn.next();
        }
        const turnResult = streamed.value;
        if (deadline.hasExpired()) { stopReason = 'budget_exhausted'; break; }

        transientRetries = 0;
        const completion = evaluateAgentCompletion(memory, memory.confidence, agentConfig.confidenceThreshold);
        if (completion.complete) { stopReason = 'succeeded'; break; }
        if (!turnResult.finished) { stopReason = 'tool_limit_reached'; break; }
        if (agentProgressFingerprint(memory) === progressBefore) { stopReason = 'partial'; break; }
      } catch (error) {
        if (wasAborted(error, runSignal)) {
          stopReason = deadline.hasExpired() ? 'budget_exhausted' : 'cancelled';
          break;
        }
        if (isProviderCostLimitError(error)) {
          stopReason = 'cost_limit_reached';
          break;
        }

        const msg = error instanceof Error ? error.message : 'Iteration failed';
        yield { type: 'error', source: 'runtime', content: `Error in iteration ${iteration}: ${msg}`, timestamp: Date.now() };

        if (driver.isFatalError?.(error)) {
          stopReason = 'failed';
          if (agentConfig.throwOnFailure) throw error;
          break;
        }

        if (driver.isRetryableError?.(error) && transientRetries < MAX_TRANSIENT_RETRIES) {
          transientRetries += 1;
          const backoff = providerRetryDelayMs(transientRetries - 1, error, agentConfig.retryBaseDelayMs ?? RETRY_BASE_DELAY_MS);
          yield {
            type: 'thinking',
            source: 'runtime',
            content: `Transient error; retrying in ${(backoff / 1000).toFixed(1)}s (attempt ${transientRetries}/${MAX_TRANSIENT_RETRIES}).`,
            timestamp: Date.now(),
          };
          iteration -= 1;
          await waitForAbortableAgentDelay(backoff, runSignal);
          continue;
        }

        stopReason = 'failed';
        if (agentConfig.throwOnFailure) throw error;
        break;
      }

      if (driver.pauseBetweenIterations) {
        if (runSignal.aborted || deadline.hasExpired()) {
          stopReason = deadline.hasExpired() ? 'budget_exhausted' : 'cancelled';
          break;
        }
        await waitForAbortableAgentDelay(agentConfig.iterationPauseMs ?? 500, runSignal);
      }
    }

    stopReason ??= evaluateAgentCompletion(memory, memory.confidence, agentConfig.confidenceThreshold).complete
      ? 'succeeded'
      : 'max_iterations';
    memory.stopReason = stopReason;
    if (stopReason !== 'cancelled') {
      yield { type: 'result', source: 'runtime', content: describeStopReason(stopReason, memory), timestamp: Date.now() };
      onProgress?.(100, stopReason === 'succeeded' ? 'Processing completed' : 'Processing finished');
    }
    return memory;
  } catch (error) {
    if (deadline.hasExpired()) {
      memory.stopReason = 'budget_exhausted';
      yield { type: 'result', source: 'runtime', content: describeStopReason('budget_exhausted', memory), timestamp: Date.now() };
      onProgress?.(100, 'Processing finished');
      return memory;
    }
    if (wasAborted(error, runSignal)) {
      memory.stopReason = 'cancelled';
      return memory;
    }
    memory.stopReason = 'failed';
    if (agentConfig.throwOnFailure) throw error;
    const msg = error instanceof Error ? error.message : 'Agent processing failed';
    yield { type: 'error', source: 'runtime', content: `Agent processing failed: ${msg}`, timestamp: Date.now() };
    onProgress?.(100, 'Processing failed');
    return memory;
  } finally {
    deadline.dispose();
  }
}

/** Autonomous Gemini Interactions agent loop with stateful `previous_interaction_id` chaining. */
export async function* agentLoop(
  file: AgentDocumentInput,
  fileData: string,
  clientConfig: AgentClientConfig,
  config: Partial<AgentLoopConfig> = {},
  onProgress?: ProgressCallback,
): AsyncGenerator<AgentStep, AgentMemory, unknown> {
  const agentConfig = { ...DEFAULT_AGENT_CONFIG, ...config };
  const transcript: InteractionStep[] = [];
  const interactionState: AgentInteractionState = {};
  let initialContent: Content;

  return yield* runUnifiedAgentLoop(
    file,
    agentConfig,
    {
      providerLabel: 'Gemini AI',
      emitInitSteps: true,
      pauseBetweenIterations: true,
      isFatalError: isFatalGeminiError,
      isRetryableError: isRetryableGeminiError,
      prepare: () => {
        if (!agentConfig.pages?.length) {
          const comma = fileData.indexOf(',');
          if (comma < 0 || !extractBase64Payload(fileData)) throw new Error('Invalid file data format');
        }
        if (!file.type) throw new Error('File MIME type is required for agent processing');
        const selectedPages = agentConfig.pages
          ?.map((p) => p.pageNumber)
          .filter((n): n is number => n !== undefined);
        initialContent = {
          role: 'user',
          parts: [
            { text: createUserPrompt(file.name, 1, selectedPages) },
            ...toGeminiInlineParts(fileData, file.type, agentConfig.pages),
          ],
        };
      },
      runTurn: (iteration, memory, signal, onStep) => {
        const content: Content = iteration === 1
          ? initialContent
          : { role: 'user', parts: [{ text: createFollowUpPrompt(iteration, memory) }] };
        return executeAgentTurn(
          createAgentSystemPrompt(memory.documentAnalysis.documentType, agentConfig.instructions),
          content,
          transcript,
          interactionState,
          AGENT_FUNCTIONS,
          fileData,
          file.type,
          memory,
          {
            ...clientConfig,
            abortSignal: signal,
            regionCropper: pageAwareRegionCropper(clientConfig.regionCropper, agentConfig.pages),
          },
          agentConfig,
          onStep,
        );
      },
    },
    clientConfig.abortSignal,
    onProgress,
  );
}
