import type {
  AutomaticContinuationOption,
  Content,
  FunctionDeclaration,
  GoogleGenAIRequestOptions,
  Interactions,
} from '@google/genai';
import {
  recordGeminiInteractionStepUsages,
  recordGeminiUsage,
  waitForProviderRequestSlot,
  type ProviderExecutionContext,
} from '../providers/runtime';
import { isRecord } from '../shared';
import { GEMINI_PER_REQUEST_LIMIT_PHRASE, getGenAIClient, normalizeThinkingLevel } from './client';
import { withReadableProviderErrors } from './errorPayload';
import type { GeminiModel, ThinkingConfig } from './types';

type InteractionToolChoice = 'auto' | 'any' | 'none' | 'validated';

export type InteractionMediaContent =
  | { type: 'text'; text: string }
  | {
      type: 'image' | 'audio' | 'video' | 'document';
      data: string;
      mime_type?: string;
      resolution?: 'low' | 'medium' | 'high' | 'ultra_high';
    };

export type InteractionUserInputStep = { type: 'user_input'; content: InteractionMediaContent[] };
export type InteractionThoughtStep = { type: 'thought'; signature?: string; summary?: Array<{ type?: string; text?: string }> };
export type InteractionFunctionCallStep = { type: 'function_call'; id: string; name: string; arguments: Record<string, unknown> };
export type InteractionFunctionResultStep = {
  type: 'function_result';
  call_id: string;
  name: string;
  result: InteractionMediaContent[] | Record<string, unknown> | string;
  is_error?: boolean;
};
export type InteractionModelOutputStep = {
  type: 'model_output';
  content: Array<{ type: 'text'; text: string }>;
  error?: { code?: number; message?: string; details?: unknown[] };
};
export type InteractionUrlContextResultStep = {
  type: 'url_context_result';
  call_id?: string;
  is_error?: boolean;
  result?: Array<{ status?: string; url?: string }>;
  signature?: string;
};

export type InteractionStep =
  | InteractionUserInputStep
  | InteractionThoughtStep
  | InteractionFunctionCallStep
  | InteractionFunctionResultStep
  | InteractionModelOutputStep
  | InteractionUrlContextResultStep
  | { type: string; [key: string]: unknown };

export interface InteractionResult {
  id: string;
  status?: string;
  steps?: InteractionStep[];
  output_text?: string | null;
  streamedProgressKinds?: Array<'thought_summary' | 'model_output'>;
}

export interface InteractionProgressDelta {
  kind: 'thought_summary' | 'model_output';
  text: string;
  stepId: string;
}

export interface UrlContextResultSummary {
  hasToolError: boolean;
  results: Array<{ status?: string; url?: string }>;
}

interface InteractionRequest {
  apiKey: string;
  model: GeminiModel;
  baseUrl?: string;
  headers?: Record<string, string>;
  input: string | InteractionMediaContent[] | InteractionStep[];
  systemInstruction?: string;
  previousInteractionId?: string;
  tools?: Array<Record<string, unknown>>;
  generationConfig?: Record<string, unknown>;
  responseSchema?: Record<string, unknown>;
  responseMimeType?: 'application/json' | 'text/plain';
  abortSignal?: AbortSignal;
  store?: boolean;
  runtime: ProviderExecutionContext;
  onProgress?: (delta: InteractionProgressDelta) => void;
}

let nextInteractionStreamSequence = 1;

export function mediaResolutionForMime(mimeType: string): 'low' | 'medium' | 'high' {
  return mimeType === 'application/pdf' || mimeType.startsWith('application/') ? 'medium' : 'high';
}

export function createInteractionGenerationConfig(
  config: { temperature?: number; maxOutputTokens?: number; topP?: number; toolChoice?: InteractionToolChoice },
  model: GeminiModel,
  thinkingConfig?: ThinkingConfig,
): Record<string, unknown> {
  return {
    ...(config.temperature !== undefined ? { temperature: config.temperature } : {}),
    ...(config.maxOutputTokens !== undefined ? { max_output_tokens: config.maxOutputTokens } : {}),
    ...(config.toolChoice ? { tool_choice: config.toolChoice } : {}),
    thinking_level: normalizeThinkingLevel(thinkingConfig?.level, model),
    thinking_summaries: thinkingConfig?.includeThoughts ? 'auto' : 'none',
  };
}

export function createInteractionFunctionTools(functions: FunctionDeclaration[]): Array<Record<string, unknown>> {
  return functions
    .filter((fn): fn is FunctionDeclaration & { name: string } => typeof fn.name === 'string' && fn.name.length > 0)
    .map((fn) => ({
      type: 'function',
      name: fn.name,
      ...(fn.description ? { description: fn.description } : {}),
      ...(fn.parametersJsonSchema !== undefined
        ? { parameters: fn.parametersJsonSchema }
        : fn.parameters !== undefined ? { parameters: fn.parameters } : {}),
    }));
}

export function contentToInteractionInput(content: Pick<Content, 'parts'>): InteractionMediaContent[] {
  const input: InteractionMediaContent[] = [];
  for (const part of content.parts ?? []) {
    if ('text' in part && typeof part.text === 'string' && part.text.trim().length > 0) {
      input.push({ type: 'text', text: part.text });
    }
    if ('inlineData' in part && part.inlineData && typeof part.inlineData.data === 'string') {
      const mimeType = part.inlineData.mimeType || 'application/octet-stream';
      const base = { data: part.inlineData.data, mime_type: mimeType };
      if (mimeType.startsWith('image/')) {
        input.push({ type: 'image', ...base, resolution: mediaResolutionForMime(mimeType) });
      } else if (mimeType.startsWith('audio/')) {
        input.push({ type: 'audio', ...base });
      } else if (mimeType.startsWith('video/')) {
        input.push({ type: 'video', ...base });
      } else {
        input.push({ type: 'document', ...base });
      }
    }
  }
  return input;
}

export function createUserInputStep(content: InteractionMediaContent[]): InteractionUserInputStep {
  return { type: 'user_input', content };
}

export function interactionCallId(step: { id?: string }): string {
  if (typeof step.id !== 'string' || !step.id) {
    throw new Error('Gemini interaction returned a function call without an ID');
  }
  return step.id;
}

function toArgsObject(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error('Gemini interaction returned non-object function-call arguments');
  return value;
}

export function getInteractionSteps(interaction: InteractionResult | null | undefined): InteractionStep[] {
  return Array.isArray(interaction?.steps) ? interaction.steps : [];
}

export function selectModelStepsForReplay(steps?: InteractionStep[]): InteractionStep[] {
  return (steps ?? []).filter((step): step is InteractionStep => isRecord(step) && typeof step.type === 'string');
}

export function extractInteractionText(steps?: InteractionStep[], fallbackOutputText?: string | null): string {
  const parts: string[] = [];
  for (const step of steps ?? []) {
    if (!isRecord(step) || step.type !== 'model_output') continue;
    for (const block of (step as InteractionModelOutputStep).content ?? []) {
      if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
        parts.push(block.text.trim());
      }
    }
  }
  if (parts.length > 0) return parts.join('\n').trim();
  return typeof fallbackOutputText === 'string' ? fallbackOutputText.trim() : '';
}

export function extractInteractionModelErrors(steps?: InteractionStep[]): string[] {
  return (steps ?? []).flatMap((step) => {
    if (step?.type !== 'model_output') return [];
    const err = (step as InteractionModelOutputStep).error;
    if (!err) return [];
    if (typeof err.message === 'string' && err.message.trim()) return [err.message.trim()];
    if (typeof err.code === 'number') return [`model output error ${err.code}`];
    return ['unknown model output error'];
  });
}

export function extractInteractionThoughtSummaries(steps?: InteractionStep[]): string[] {
  return (steps ?? [])
    .filter((step): step is InteractionThoughtStep => step?.type === 'thought' && Array.isArray((step as InteractionThoughtStep).summary))
    .map((step) => (step.summary ?? []).map((p) => (typeof p.text === 'string' ? p.text.trim() : '')).filter(Boolean).join('\n').trim())
    .filter(Boolean);
}

export function extractInteractionFunctionCalls(steps?: InteractionStep[]): Array<{
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}> {
  const calls = (steps ?? []).flatMap((step) => {
    if (step?.type !== 'function_call') return [];
    const fc = step as InteractionFunctionCallStep & { name?: string; arguments?: unknown };
    if (typeof fc.name !== 'string' || !fc.name) {
      throw new Error('Gemini interaction returned a function call without a name');
    }
    return [{ id: interactionCallId(fc), name: fc.name, arguments: toArgsObject(fc.arguments) }];
  });
  const seen = new Set<string>();
  for (const call of calls) {
    if (seen.has(call.id)) throw new Error(`Gemini interaction returned duplicate function-call ID ${call.id}`);
    seen.add(call.id);
  }
  return calls;
}

export function summarizeUrlContextResults(steps?: InteractionStep[]): UrlContextResultSummary {
  const summary: UrlContextResultSummary = { hasToolError: false, results: [] };
  for (const step of steps ?? []) {
    if (step?.type !== 'url_context_result') continue;
    const urlStep = step as InteractionUrlContextResultStep;
    if (urlStep.is_error) summary.hasToolError = true;
    if (Array.isArray(urlStep.result)) {
      for (const entry of urlStep.result) {
        if (isRecord(entry)) {
          summary.results.push({
            status: typeof entry.status === 'string' ? entry.status : undefined,
            url: typeof entry.url === 'string' ? entry.url : undefined,
          });
        }
      }
    }
  }
  return summary;
}

function assertInteractionNotTruncated(status: string | undefined): void {
  if (status === 'requires_continuation') {
    throw new Error(
      `Gemini interaction stopped at the model's ${GEMINI_PER_REQUEST_LIMIT_PHRASE} (status requires_continuation) `
      + 'and returned incomplete output. A larger output budget cannot help; '
      + 'lower the thinking level or split the document (for example by page ranges) and retry.',
    );
  }
}

function interactionRequestOptions(abortSignal?: AbortSignal): GoogleGenAIRequestOptions {
  return {
    retries: { strategy: 'none' },
    ...(abortSignal ? { fetchOptions: { signal: abortSignal } } : {}),
  };
}

export async function runModelInteraction({
  apiKey,
  model,
  baseUrl,
  headers,
  input,
  systemInstruction,
  previousInteractionId,
  tools,
  generationConfig,
  responseSchema,
  responseMimeType,
  abortSignal,
  store,
  runtime,
  onProgress,
}: InteractionRequest): Promise<InteractionResult> {
  const genAI = getGenAIClient(apiKey, { baseUrl, headers });
  const responseFormat = responseSchema || responseMimeType
    ? {
        type: 'text',
        ...(responseMimeType ? { mime_type: responseMimeType } : {}),
        ...(responseSchema ? { schema: responseSchema } : {}),
      }
    : undefined;
  const common = {
    model,
    input: input as Interactions.CreateModelInteractionParamsNonStreaming['input'],
    ...(store !== undefined ? { store } : {}),
    ...(systemInstruction ? { system_instruction: systemInstruction } : {}),
    ...(previousInteractionId ? { previous_interaction_id: previousInteractionId } : {}),
    ...(tools?.length ? { tools: tools as Interactions.Tool[] } : {}),
    ...(generationConfig ? { generation_config: generationConfig as Interactions.GenerationConfig } : {}),
    ...(responseFormat ? { response_format: responseFormat as Interactions.CreateModelInteractionParamsNonStreaming['response_format'] } : {}),
  };

  await waitForProviderRequestSlot(abortSignal, runtime);
  if (!onProgress) {
    const params: Interactions.CreateModelInteractionParamsNonStreaming & AutomaticContinuationOption = {
      ...common,
      stream: false,
      automatic_continuation: false,
    };
    const interaction = await withReadableProviderErrors(() => genAI.interactions.create(
      params,
      interactionRequestOptions(abortSignal),
    )) as Interactions.Interaction;
    recordGeminiUsage(interaction, model, runtime);
    assertInteractionNotTruncated(interaction.status);
    return {
      id: interaction.id,
      status: interaction.status,
      steps: interaction.steps as InteractionStep[] | undefined,
      output_text: interaction.output_text,
    };
  }

  const params: Interactions.CreateModelInteractionParamsStreaming & AutomaticContinuationOption = {
    ...common,
    stream: true,
    automatic_continuation: false,
  };
  const stream = await withReadableProviderErrors(() => genAI.interactions.create(
    params,
    interactionRequestOptions(abortSignal),
  )) as AsyncIterable<Interactions.InteractionSSEEvent>;

  const steps = new Map<number, InteractionStep>();
  const argumentDeltas = new Map<number, string>();
  const streamedKinds = new Set<'thought_summary' | 'model_output'>();
  const progressStepIds = new Map<number, string>();
  const localStreamId = `interaction-stream-${nextInteractionStreamSequence++}`;
  const stepUsages: unknown[] = [];

  let interactionId = '';
  let status: string | undefined;
  let outputText = '';
  let completedOutputText: string | undefined;
  let completedSteps: InteractionStep[] | undefined;
  let receivedCompletion = false;
  let generationStarted = false;
  let usageRecorded = false;
  let usagePayload: unknown;
  let latestInteractionUsage: unknown;

  const progressStepId = (index: number): string => {
    const existing = progressStepIds.get(index);
    if (existing) return existing;
    const created = `${interactionId || localStreamId}:${index}`;
    progressStepIds.set(index, created);
    return created;
  };

  const recordStreamUsage = (): void => {
    if (usageRecorded) return;
    if (usagePayload) {
      usageRecorded = true;
      recordGeminiUsage(usagePayload, model, runtime);
    } else if (latestInteractionUsage) {
      usageRecorded = true;
      recordGeminiUsage({ usage: latestInteractionUsage }, model, runtime);
    } else if (stepUsages.length > 0) {
      usageRecorded = true;
      recordGeminiInteractionStepUsages(stepUsages, model, runtime);
    } else if (generationStarted) {
      // Fail closed under --max-cost if a paid stream started generating and aborted without usage.
      usageRecorded = true;
      runtime.recordUnreportedUsage({ provider: 'gemini', model });
    }
  };

  try {
    for await (const event of stream) {
      if ('metadata' in event && event.metadata?.total_usage) latestInteractionUsage = event.metadata.total_usage;
      if (event.event_type === 'step.stop') {
        if (event.usage) latestInteractionUsage = event.usage;
        else if (event.step_usage) stepUsages.push({ usage: event.step_usage });
      }
      if (event.event_type === 'interaction.created') {
        interactionId = event.interaction.id;
        status = event.interaction.status;
        continue;
      }
      if (event.event_type === 'interaction.status_update') {
        interactionId ||= event.interaction_id;
        status = event.status;
        continue;
      }
      if (event.event_type === 'interaction.completed') {
        receivedCompletion = true;
        generationStarted = true;
        interactionId = event.interaction.id;
        status = event.interaction.status;
        if (event.interaction.usage) usagePayload = event.interaction;
        const terminalOutput = (event.interaction as { output_text?: unknown }).output_text;
        if (typeof terminalOutput === 'string') completedOutputText = terminalOutput;
        if (Array.isArray(event.interaction.steps)) completedSteps = event.interaction.steps;
        continue;
      }
      if (event.event_type === 'error') {
        const message = event.error?.message ?? event.error?.code ?? 'Gemini interaction stream failed';
        const error = new Error(message);
        if (event.error?.code) Object.assign(error, { code: event.error.code });
        throw error;
      }
      if (event.event_type === 'step.start') {
        generationStarted = true;
        const step = structuredClone(event.step) as InteractionStep;
        if (step.type === 'model_output') (step as InteractionModelOutputStep).content ??= [];
        else if (step.type === 'thought') (step as InteractionThoughtStep).summary ??= [];
        steps.set(event.index, step);
        continue;
      }
      if (event.event_type === 'step.delta') {
        generationStarted = true;
        const delta = event.delta;
        const step = steps.get(event.index);
        if (delta.type === 'text' && delta.text) {
          if (step?.type === 'model_output') {
            const mo = step as InteractionModelOutputStep;
            const last = mo.content.at(-1);
            if (last?.type === 'text') last.text += delta.text;
            else mo.content.push({ type: 'text', text: delta.text });
            outputText += delta.text;
          }
          streamedKinds.add('model_output');
          onProgress({ kind: 'model_output', text: delta.text, stepId: progressStepId(event.index) });
        } else if (delta.type === 'thought_summary') {
          const deltaContent: unknown = delta.content;
          const text = isRecord(deltaContent) && typeof deltaContent.text === 'string' ? deltaContent.text : '';
          if (text && step?.type === 'thought') {
            const thought = step as InteractionThoughtStep;
            thought.summary ??= [];
            const last = thought.summary.at(-1);
            if (last && typeof last.text === 'string') last.text += text;
            else thought.summary.push({ type: 'text', text });
            streamedKinds.add('thought_summary');
            onProgress({ kind: 'thought_summary', text, stepId: progressStepId(event.index) });
          }
        } else if (delta.type === 'thought_signature' && step?.type === 'thought' && delta.signature) {
          (step as InteractionThoughtStep).signature = delta.signature;
        } else if (delta.type === 'arguments_delta' && delta.arguments) {
          argumentDeltas.set(event.index, (argumentDeltas.get(event.index) ?? '') + delta.arguments);
        }
        continue;
      }
      if (event.event_type === 'step.stop') {
        const argsText = argumentDeltas.get(event.index);
        const step = steps.get(event.index);
        if (argsText && step?.type === 'function_call') {
          try {
            (step as InteractionFunctionCallStep).arguments = toArgsObject(JSON.parse(argsText) as unknown);
          } catch (error) {
            throw new Error(
              `Gemini interaction streamed invalid function-call arguments: ${error instanceof Error ? error.message : String(error)}`,
              { cause: error },
            );
          }
        }
      }
    }
  } catch (error) {
    recordStreamUsage();
    throw error;
  }

  recordStreamUsage();
  if (!receivedCompletion) throw new Error('Gemini interaction stream ended without a terminal interaction.completed event');
  if (!interactionId) throw new Error('Gemini interaction stream returned no interaction ID');
  assertInteractionNotTruncated(status);
  const finalSteps = completedSteps
    ?? [...steps.entries()].sort(([l], [r]) => l - r).map(([, step]) => step);
  return {
    id: interactionId,
    status,
    steps: finalSteps,
    output_text: completedOutputText || outputText || extractInteractionText(finalSteps) || null,
    streamedProgressKinds: [...streamedKinds],
  };
}
