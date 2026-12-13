import {
  createAgentSystemPrompt,
  createFollowUpPrompt,
  createUserPrompt,
  executeFunctionCall,
} from '../agentGemini';
import { pageAwareRegionCropper, runUnifiedAgentLoop } from '../agentLoop';
import { applyMemoryUpdate } from '../agentMemory';
import { waitForAbortableAgentDelay } from '../agentStepStream';
import { AGENT_FUNCTIONS } from '../agentTools';
import type {
  AgentDocumentInput,
  AgentFunctionResult,
  AgentLoopConfig,
  AgentMemory,
  AgentStep,
  AgentTurnResult,
  RegionCropper,
  StepCallback,
} from '../agentTypes';
import { parseJsonPayload } from '../gemini/structured';
import { isRecord } from '../shared';
import {
  createChatCompletion,
  documentContentParts,
  isRetryableProviderError,
  type OpenAIMessage,
  type OpenAITool,
} from './openaiCompatible';
import { providerRetryDelayMs } from './retry';
import type { ProviderRuntimeConfig } from './types';

const MAX_INNER_ROUNDS = 10;
const MAX_TRANSIENT_RETRIES = 3;

function agentTools(): OpenAITool[] {
  return AGENT_FUNCTIONS.map((declaration) => {
    const value = declaration as unknown as Record<string, unknown>;
    return {
      type: 'function',
      function: {
        name: typeof value.name === 'string' ? value.name : '',
        ...(typeof value.description === 'string' ? { description: value.description } : {}),
        parameters: (value.parametersJsonSchema ?? value.parameters ?? { type: 'object' }) as Record<string, unknown>,
      },
    };
  });
}

function parseToolArguments(value: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(value);
    if (isRecord(parsed)) return parsed;
  } catch {
    // Allow tool validation to return a corrective error result.
  }
  return {};
}

async function completionWithRetries(
  config: ProviderRuntimeConfig,
  messages: OpenAIMessage[],
  maxTokens: number,
  retryBaseDelayMs: number | undefined,
  onStep: StepCallback,
  stepIdPrefix: string,
  promptCacheKey: string,
  signal?: AbortSignal,
): ReturnType<typeof createChatCompletion> {
  for (let attempt = 0; ; attempt += 1) {
    let emittedDelta = false;
    try {
      return await createChatCompletion(config, {
        messages,
        maxTokens,
        tools: agentTools(),
        toolChoice: 'auto',
        signal,
        ...(config.provider === 'kimi' ? { extraBody: { prompt_cache_key: promptCacheKey } } : {}),
        ...(config.progress === 'off' ? {} : {
          onDelta: (delta): void => {
            if (delta.kind === 'reasoning' && config.progress !== 'detailed') return;
            emittedDelta = true;
            onStep({
              type: 'thinking',
              source: delta.kind,
              id: `${stepIdPrefix}:${delta.kind}`,
              delta: true,
              content: delta.text,
              timestamp: Date.now(),
            });
          },
        }),
      });
    } catch (error) {
      if (emittedDelta || signal?.aborted || !isRetryableProviderError(error) || attempt >= MAX_TRANSIENT_RETRIES) {
        throw error;
      }
      await waitForAbortableAgentDelay(providerRetryDelayMs(attempt, error, retryBaseDelayMs), signal);
    }
  }
}

async function executeProviderTurn(
  messages: OpenAIMessage[],
  fileData: string,
  mimeType: string,
  memory: AgentMemory,
  providerConfig: ProviderRuntimeConfig,
  loopConfig: AgentLoopConfig,
  signal: AbortSignal,
  regionCropper: RegionCropper,
  iteration: number,
  onStep: StepCallback,
): Promise<AgentTurnResult> {
  const steps: AgentStep[] = [];
  const emit = (step: AgentStep): void => { steps.push(step); onStep(step); };
  let calledTools = false;
  let nudged = false;

  const pushToolMessage = (id: string, name: string, result: AgentFunctionResult): void => {
    messages.push({
      role: 'tool',
      tool_call_id: id,
      name,
      content: JSON.stringify({ success: result.success, error: result.error ?? null, data: result.data ?? null }),
    });
  };

  for (let round = 0; round < MAX_INNER_ROUNDS; round += 1) {
    let streamedDelta = false;
    const stepIdPrefix = `${memory.sessionId}:completion-${iteration}-${round + 1}`;
    const completion = await completionWithRetries(
      providerConfig,
      messages,
      loopConfig.maxTokens,
      loopConfig.retryBaseDelayMs,
      (step) => { streamedDelta = true; onStep(step); },
      stepIdPrefix,
      memory.sessionId,
      signal,
    );
    messages.push(completion.message);

    if (providerConfig.progress !== 'off' && !streamedDelta) {
      const reasoningText = completion.message.reasoning_content ?? completion.message.reasoning;
      if (reasoningText && providerConfig.progress === 'detailed') {
        emit({ type: 'thinking', source: 'reasoning', id: `${stepIdPrefix}:reasoning`, content: reasoningText, timestamp: Date.now() });
      }
      if (completion.text) {
        emit({ type: 'thinking', source: 'model_output', id: `${stepIdPrefix}:model_output`, content: completion.text, timestamp: Date.now() });
      }
    }

    const calls = completion.message.tool_calls ?? [];
    if (calls.length === 0) {
      if (!calledTools && Object.keys(memory.extractedFields).length === 0 && !nudged && round < MAX_INNER_ROUNDS - 1) {
        nudged = true;
        messages.push({
          role: 'user',
          content: 'Begin now by calling analyze_document_structure, then extract_fields_batch. Respond with a tool call.',
        });
        continue;
      }
      return { finished: true, steps };
    }
    calledTools = true;

    const parsedCalls = calls.map((call) => ({ call, args: parseToolArguments(call.function.arguments) }));
    for (let idx = 0; idx < parsedCalls.length; idx += 1) {
      const { call, args } = parsedCalls[idx];
      emit({
        type: 'function_call',
        source: 'tool_call',
        id: call.id,
        content: idx === 0 ? `Calling ${call.function.name}` : `Skipping parallel call ${call.function.name}; tools run sequentially`,
        functionCall: { id: call.id, name: call.function.name, arguments: args },
        timestamp: Date.now(),
      });
    }

    const [first, ...rest] = parsedCalls;
    const firstName = first.call.function.name;
    let firstResult: AgentFunctionResult;
    try {
      firstResult = await executeFunctionCall(
        { id: first.call.id, name: firstName, arguments: first.args },
        fileData,
        mimeType,
        memory,
        {
          apiKey: providerConfig.apiKey,
          model: providerConfig.model,
          thinkingConfig: providerConfig.thinkingConfig,
          runtime: providerConfig.runtime,
          abortSignal: signal,
          regionCropper: pageAwareRegionCropper(regionCropper, loopConfig.pages),
          regionStructuredExtractor: async (croppedDataUrl, croppedMimeType, responseSchema, prompt, abortSignal): Promise<unknown> => {
            const croppedMedia = await documentContentParts(providerConfig, croppedDataUrl, croppedMimeType, 'region.png', abortSignal);
            const response = await createChatCompletion(providerConfig, {
              messages: [{ role: 'user', content: [{ type: 'text', text: prompt }, ...croppedMedia] }],
              maxTokens: 8192,
              responseSchema,
              schemaName: 'region_ocr_fields',
              signal: abortSignal,
            });
            return parseJsonPayload<unknown>(response.text, 'Region re-OCR');
          },
        },
      );
    } catch (error) {
      const failureMsg = `Tool ${firstName} failed: ${error instanceof Error ? error.message : String(error)}`;
      const failureResult: AgentFunctionResult = { success: false, error: failureMsg };
      emit({
        type: 'error', source: 'tool_result', id: first.call.id, content: failureMsg,
        functionCall: { id: first.call.id, name: firstName, arguments: first.args },
        functionResult: failureResult, timestamp: Date.now(),
      });
      pushToolMessage(first.call.id, firstName, failureResult);
      const skipMsg = 'Not executed because an earlier parallel tool call failed.';
      for (const skipped of rest) {
        const skippedName = skipped.call.function.name;
        const skipResult: AgentFunctionResult = { success: false, error: skipMsg };
        emit({
          type: 'error', source: 'tool_result', id: skipped.call.id, content: skipMsg,
          functionCall: { id: skipped.call.id, name: skippedName, arguments: skipped.args },
          functionResult: skipResult, timestamp: Date.now(),
        });
        pushToolMessage(skipped.call.id, skippedName, skipResult);
      }
      throw error;
    }

    applyMemoryUpdate(memory, firstResult.memoryUpdate);
    emit({
      type: firstResult.success ? 'result' : 'error',
      source: 'tool_result',
      id: first.call.id,
      content: firstResult.success ? `${firstName} completed` : (firstResult.error ?? `${firstName} failed`),
      functionCall: { id: first.call.id, name: firstName, arguments: first.args },
      functionResult: firstResult,
      timestamp: Date.now(),
    });
    pushToolMessage(first.call.id, firstName, firstResult);

    const parallelSkip: AgentFunctionResult = { success: false, error: 'Skipped because this runtime executes tools sequentially' };
    for (const skipped of rest) {
      const skippedName = skipped.call.function.name;
      emit({
        type: 'error',
        source: 'tool_result',
        id: skipped.call.id,
        content: parallelSkip.error!,
        functionCall: { id: skipped.call.id, name: skippedName, arguments: skipped.args },
        functionResult: parallelSkip,
        timestamp: Date.now(),
      });
      pushToolMessage(skipped.call.id, skippedName, parallelSkip);
    }
  }

  return { finished: false, steps };
}

export async function* providerAgentLoop(
  file: AgentDocumentInput,
  fileData: string,
  providerConfig: ProviderRuntimeConfig,
  config: AgentLoopConfig,
  regionCropper: RegionCropper,
  signal?: AbortSignal,
): AsyncGenerator<AgentStep, AgentMemory, unknown> {
  let messages: OpenAIMessage[] = [];

  return yield* runUnifiedAgentLoop(
    file,
    config,
    {
      providerLabel: providerConfig.provider,
      emitInitSteps: false,
      pauseBetweenIterations: false,
      prepare: async (memory, runSignal) => {
        const media = await documentContentParts(providerConfig, fileData, file.type, file.name, runSignal, config.pages);
        const selectedPages = config.pages?.map((p) => p.pageNumber).filter((n): n is number => n !== undefined);
        messages = [
          { role: 'system', content: createAgentSystemPrompt(memory.documentAnalysis.documentType, config.instructions) },
          { role: 'user', content: [{ type: 'text', text: createUserPrompt(file.name, 1, selectedPages) }, ...media] },
        ];
      },
      runTurn: (iteration, memory, runSignal, onStep) => {
        if (iteration > 1) messages.push({ role: 'user', content: createFollowUpPrompt(iteration, memory) });
        messages[0] = { role: 'system', content: createAgentSystemPrompt(memory.documentAnalysis.documentType, config.instructions) };
        return executeProviderTurn(
          messages, fileData, file.type, memory, providerConfig, config, runSignal, regionCropper, iteration, onStep,
        );
      },
    },
    signal,
  );
}
