import type { ReadableStream } from 'node:stream/web';
import {
  extractBase64Payload,
  isLocalTransportTimeoutError,
  isRecord,
  walkErrorChain,
  type MediaInput,
} from '../shared';
import { isKimiK3Route, knownModelThinkingLevels, providerDefaultThinkingLevel, providerRequestHeaders } from './registry';
import { parseRetryAfterHeader } from './retry';
import { recordProviderUsage, waitForProviderRequestSlot } from './runtime';
import type { ProviderRuntimeConfig } from './types';

export { isLocalTransportTimeoutError };

export interface OpenAITextPart { type: 'text'; text: string }
export interface OpenAIImagePart { type: 'image_url'; image_url: { url: string; detail?: 'auto' | 'low' | 'high' } }
export interface OpenAIFilePart { type: 'file'; file: { filename: string; file_data: string } }
export type OpenAIContentPart = OpenAITextPart | OpenAIImagePart | OpenAIFilePart;

export interface OpenAIToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface OpenAIMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | OpenAIContentPart[] | null;
  name?: string;
  tool_call_id?: string;
  tool_calls?: OpenAIToolCall[];
  reasoning?: string;
  reasoning_content?: string;
  reasoning_details?: unknown[];
  providerFields?: Record<string, unknown>;
  providerMessage?: Record<string, unknown>;
}

export interface OpenAITool {
  type: 'function';
  function: {
    name: string;
    description?: string;
    parameters: Record<string, unknown>;
    strict?: boolean;
  };
}

export interface ChatCompletionDelta {
  kind: 'reasoning' | 'model_output';
  text: string;
}

export interface ChatCompletionRequest {
  messages: OpenAIMessage[];
  maxTokens: number;
  responseSchema?: Record<string, unknown>;
  schemaName?: string;
  tools?: OpenAITool[];
  toolChoice?: 'auto' | 'required' | 'none';
  signal?: AbortSignal;
  extraBody?: Record<string, unknown>;
  onDelta?: (delta: ChatCompletionDelta) => void;
}

export interface ChatCompletionResult {
  text: string;
  message: OpenAIMessage;
  finishReason?: string;
  raw: Record<string, unknown>;
}

export interface ProviderApiErrorDetails {
  type?: string;
  limitSource?: string;
}

export class ProviderApiError extends Error {
  retryAfterMs?: number;
  readonly type?: string;
  readonly limitSource?: string;

  constructor(
    message: string,
    readonly status?: number,
    readonly code?: string,
    details: ProviderApiErrorDetails = {},
  ) {
    super(message);
    this.name = 'ProviderApiError';
    if (details.type !== undefined) this.type = details.type;
    if (details.limitSource !== undefined) this.limitSource = details.limitSource;
  }
}

export const OPENROUTER_IN_FLIGHT_BUDGET = 'openrouter_in_flight_budget';

const isInFlightBudget = (status: number | undefined, limitSource: string | undefined): boolean =>
  status === 402 && limitSource === OPENROUTER_IN_FLIGHT_BUDGET;

export function isTransientBudgetProviderError(error: unknown): boolean {
  for (const current of walkErrorChain(error, 8)) {
    if (current instanceof ProviderApiError) {
      return isInFlightBudget(current.status, current.limitSource) && current.retryAfterMs !== undefined;
    }
  }
  return false;
}

export function responseRetryAfterMs(
  headers: Pick<Headers, 'get'>,
  status: number,
  limitSource?: string,
): number | undefined {
  if (status !== 429 && status !== 503 && !isInFlightBudget(status, limitSource)) return undefined;
  const ms = headers.get('retry-after-ms');
  if (ms !== null && /^\d+(?:\.\d+)?$/u.test(ms.trim())) return Math.max(0, Math.round(Number(ms.trim())));
  return parseRetryAfterHeader(headers.get('retry-after'));
}

const endpoint = (baseUrl: string, path: string): string =>
  `${baseUrl.replace(/\/$/u, '')}/${path.replace(/^\//u, '')}`;

function requestHeaders(config: ProviderRuntimeConfig, json = true): Record<string, string> {
  const headers: Record<string, string> = { Accept: 'application/json', ...providerRequestHeaders(config) };
  if (json) headers['Content-Type'] = 'application/json';
  if (config.apiKey && !config.cloudflareByok) headers.Authorization = `Bearer ${config.apiKey}`;
  return headers;
}

function providerErrorFromRecord(
  error: Record<string, unknown> | undefined,
  fallbackMessage: string,
  fallbackStatus?: number,
): ProviderApiError {
  const metadata = isRecord(error?.metadata) ? error.metadata : undefined;
  const numericCode = typeof error?.code === 'number'
    ? error.code
    : typeof error?.code === 'string' && /^\d{3}$/u.test(error.code) ? Number(error.code) : undefined;
  const status = typeof error?.status === 'number' ? error.status : numericCode ?? fallbackStatus;
  const message = typeof error?.message === 'string' && error.message.trim() ? error.message : fallbackMessage;
  const type = typeof error?.type === 'string' && error.type ? error.type : undefined;
  const code = typeof error?.code === 'string' && !/^\d{3}$/u.test(error.code)
    ? error.code
    : type ?? (typeof metadata?.error_type === 'string' ? metadata.error_type : undefined);
  const limitSource = typeof metadata?.limit_source === 'string' && metadata.limit_source ? metadata.limit_source : undefined;
  return new ProviderApiError(message, status, code, {
    ...(type !== undefined && type !== code ? { type } : {}),
    ...(limitSource !== undefined ? { limitSource } : {}),
  });
}

async function responseError(response: Response): Promise<ProviderApiError> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  const err = isRecord(body) && isRecord(body.error) ? body.error : undefined;
  const apiError = providerErrorFromRecord(err, `Provider request failed with HTTP ${response.status}`, response.status);
  const retryAfterMs = responseRetryAfterMs(response.headers, response.status, apiError.limitSource);
  if (retryAfterMs !== undefined) apiError.retryAfterMs = retryAfterMs;
  return apiError;
}

const RETRYABLE_NET_CODES = new Set([
  'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH',
  'ENOTFOUND', 'EPIPE', 'ETIMEDOUT', 'UND_ERR_CLOSED', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET',
]);

function isRetryableNetworkError(error: unknown): boolean {
  if (isLocalTransportTimeoutError(error)) return false;
  for (const current of walkErrorChain(error, 8)) {
    if (isRecord(current) && typeof current.code === 'string' && RETRYABLE_NET_CODES.has(current.code.toUpperCase())) {
      return true;
    }
  }
  return error instanceof TypeError
    && /\b(?:fetch|network(?: request)?) failed\b|\bfailed to fetch\b|\bnetworkerror\b|\bsocket (?:closed|hang up)\b/iu.test(error.message);
}

const QUOTA_EXHAUSTED_CODES = new Set([
  'INSUFFICIENT_QUOTA', 'CREDIT_BALANCE_EXHAUSTED', 'ORGANIZATION_SPEND_LIMIT_EXCEEDED',
  'PROJECT_SPEND_LIMIT_EXCEEDED', 'ORGANIZATION_USAGE_LIMIT_EXCEEDED', 'EXCEEDED_CURRENT_QUOTA_ERROR',
  'BILLING_HARD_LIMIT_REACHED', 'BILLING_NOT_ACTIVE', 'INSUFFICIENT_BALANCE', 'INSUFFICIENT_CREDITS',
  'INSUFFICIENT_FUNDS', 'PAYMENT_REQUIRED', 'CREDIT_LIMIT_EXCEEDED', 'ACCOUNT_DEACTIVATED',
]);

const RETRYABLE_PROVIDER_CODES = new Set([
  'RESOURCE_EXHAUSTED', 'RATE_LIMITED', 'RATE_LIMIT_EXCEEDED', 'ENGINE_OVERLOADED_ERROR',
  'RATE_LIMIT_REACHED_ERROR', 'PROVIDER_OVERLOADED', 'DEADLINE_EXCEEDED', 'TIMEOUT',
  'UNAVAILABLE', 'PROVIDER_UNAVAILABLE', 'INTERNAL', 'SERVER_ERROR', 'SERVER',
  'SERVER_UNAVAILABLE', 'UNEXPECTED_OUTPUT', 'CLIENT_CLOSED_REQUEST', 'UNMAPPED',
]);

export function isQuotaExhaustedProviderError(error: unknown): boolean {
  for (const current of walkErrorChain(error, 8)) {
    if (current instanceof ProviderApiError && isInFlightBudget(current.status, current.limitSource)) {
      return current.retryAfterMs === undefined;
    }
    if (isRecord(current)) {
      for (const key of ['code', 'type'] as const) {
        const candidate = current[key];
        if (typeof candidate === 'string' && QUOTA_EXHAUSTED_CODES.has(candidate.trim().toUpperCase())) return true;
      }
    }
    if (current instanceof ProviderApiError && current.status === 402) return true;
  }
  return false;
}

export function isRetryableProviderError(error: unknown): boolean {
  if (error instanceof ProviderApiError) {
    if (isTransientBudgetProviderError(error)) return true;
    if (isQuotaExhaustedProviderError(error)) return false;
    const code = error.code?.toUpperCase();
    return error.status === 408 || error.status === 409 || error.status === 429
      || Boolean(error.status && error.status >= 500)
      || Boolean(code && RETRYABLE_PROVIDER_CODES.has(code));
  }
  return isRetryableNetworkError(error);
}

function reasoningBody(config: ProviderRuntimeConfig): Record<string, unknown> {
  const level = config.thinkingConfig?.level ?? providerDefaultThinkingLevel(config.provider, config.model);
  const allowed = knownModelThinkingLevels(config.provider, config.model);
  const isK3 = isKimiK3Route(config.provider, config.model);
  if (allowed && !allowed.includes(level) && !isK3) {
    throw new ProviderApiError(`${config.model} supports reasoning effort ${allowed.map((e) => e.toLowerCase()).join(', ')}; received ${level.toLowerCase()}`);
  }
  const kimiEffort = (): 'low' | 'high' | 'max' => {
    if (level === 'MINIMAL' || level === 'LOW') return 'low';
    if (level === 'HIGH') return 'high';
    if (level === 'MAX') return 'max';
    throw new ProviderApiError(`Kimi K3 reasoning effort must be low, high, or max; received ${level.toLowerCase()}`);
  };
  if (config.provider === 'kimi') return isK3 ? { reasoning_effort: kimiEffort() } : {};
  if (config.provider === 'muse') return { reasoning_effort: level.toLowerCase() };
  if (config.provider === 'openrouter') {
    if (!allowed && !isK3 && config.thinkingConfig?.explicit !== true) return {};
    return { reasoning: { effort: isK3 ? kimiEffort() : level.toLowerCase(), exclude: false } };
  }
  return {};
}

type StrictSchemaDialect = 'openai' | 'meta' | 'conservative';

const OPENAI_FORBIDDEN = ['allOf', 'oneOf', 'not', 'dependentRequired', 'dependentSchemas', 'if', 'then', 'else'];
const META_FORBIDDEN = ['allOf', 'oneOf'];
const STRICT_RULES: Record<StrictSchemaDialect, { forbidden: readonly string[]; rootForbidden: readonly string[]; allowRecursion: boolean }> = {
  openai: { forbidden: OPENAI_FORBIDDEN, rootForbidden: ['anyOf', 'enum', '$ref'], allowRecursion: true },
  meta: { forbidden: META_FORBIDDEN, rootForbidden: ['anyOf', 'enum', 'not', '$ref'], allowRecursion: false },
  conservative: {
    forbidden: [...new Set([...OPENAI_FORBIDDEN, ...META_FORBIDDEN])],
    rootForbidden: ['anyOf', 'enum', 'not', '$ref'],
    allowRecursion: false,
  },
};

const SUBSCHEMA_RECORDS = ['items', 'additionalProperties', 'not', 'if', 'then', 'else', 'contains'];
const SUBSCHEMA_ARRAYS = ['anyOf', 'oneOf', 'allOf', 'prefixItems', 'items'];
const SUBSCHEMA_MAPS = ['properties', '$defs', 'definitions', 'dependentSchemas', 'patternProperties'];

const isObjectSchema = (value: Record<string, unknown>): boolean =>
  value.type === 'object' || (Array.isArray(value.type) && value.type.includes('object')) || isRecord(value.properties);

function resolveLocalRef(root: Record<string, unknown>, ref: string): unknown {
  if (ref === '#') return root;
  if (!ref.startsWith('#/')) return undefined;
  let current: unknown = root;
  for (const raw of ref.slice(2).split('/')) {
    const seg = decodeURIComponent(raw).replace(/~1/gu, '/').replace(/~0/gu, '~');
    if (!isRecord(current) && !Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[seg];
  }
  return current;
}

function subschemasOf(value: Record<string, unknown>): unknown[] {
  const children: unknown[] = [];
  for (const key of SUBSCHEMA_RECORDS) if (isRecord(value[key])) children.push(value[key]);
  for (const key of SUBSCHEMA_ARRAYS) if (Array.isArray(value[key])) children.push(...(value[key] as unknown[]));
  for (const key of SUBSCHEMA_MAPS) if (isRecord(value[key])) children.push(...Object.values(value[key]));
  return children;
}

function hasRecursiveRef(root: Record<string, unknown>): boolean {
  const onPath = new Set<unknown>();
  const done = new Set<unknown>();
  const visit = (value: unknown): boolean => {
    if (!isRecord(value) || done.has(value)) return false;
    if (onPath.has(value)) return true;
    onPath.add(value);
    const target = typeof value.$ref === 'string' ? resolveLocalRef(root, value.$ref) : undefined;
    const recursive = (target !== undefined && visit(target)) || subschemasOf(value).some(visit);
    onPath.delete(value);
    done.add(value);
    return recursive;
  };
  return visit(root);
}

function isStrictSchema(schema: Record<string, unknown>, dialect: StrictSchemaDialect): boolean {
  const rules = STRICT_RULES[dialect];
  if (!isObjectSchema(schema) || rules.rootForbidden.some((key) => key in schema)) return false;
  const seen = new Set<object>();
  const visit = (value: unknown): boolean => {
    if (Array.isArray(value)) return value.every(visit);
    if (!isRecord(value) || seen.has(value)) return true;
    seen.add(value);
    if (rules.forbidden.some((key) => key in value)) return false;
    if (typeof value.$ref === 'string' && resolveLocalRef(schema, value.$ref) === undefined) return false;
    if (isObjectSchema(value)) {
      if (value.additionalProperties !== false) return false;
      const props = isRecord(value.properties) ? value.properties : {};
      const required = new Set(Array.isArray(value.required) ? value.required.filter((e): e is string => typeof e === 'string') : []);
      if (Object.keys(props).some((k) => !required.has(k))) return false;
    }
    return subschemasOf(value).every(visit);
  };
  return visit(schema) && (rules.allowRecursion || !hasRecursiveRef(schema));
}

function strictSchemaSupport(config: ProviderRuntimeConfig, schema: Record<string, unknown>): true | undefined {
  if (config.provider === 'kimi') return true;
  const dialect: StrictSchemaDialect | undefined = config.provider === 'muse'
    ? 'meta'
    : config.provider === 'openrouter'
      ? (config.model.split(':')[0]?.startsWith('openai/') ? 'openai'
        : config.model.split(':')[0]?.startsWith('meta/') ? 'meta' : 'conservative')
      : undefined;
  return dialect && isStrictSchema(schema, dialect) ? true : undefined;
}

function parseRefusal(message: Record<string, unknown>): string | undefined {
  if (typeof message.refusal === 'string' && message.refusal.trim()) return message.refusal.trim();
  if (!Array.isArray(message.content)) return undefined;
  const parts = message.content
    .filter((p): p is Record<string, unknown> => isRecord(p) && p.type === 'refusal' && typeof p.refusal === 'string')
    .map((p) => String(p.refusal).trim())
    .filter(Boolean);
  return parts.length > 0 ? parts.join(' ') : undefined;
}

const refusalError = (refusal: string): ProviderApiError =>
  new ProviderApiError(`Provider model refused the request: ${refusal}`, undefined, 'MODEL_REFUSAL');

function parseContent(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value.map((part) => (isRecord(part) && typeof part.text === 'string' ? part.text : '')).join('');
}

const KNOWN_MESSAGE_KEYS = new Set([
  'role', 'content', 'name', 'tool_call_id', 'tool_calls',
  'reasoning', 'reasoning_content', 'reasoning_details',
]);

function parseToolCalls(value: unknown): OpenAIToolCall[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const calls: OpenAIToolCall[] = [];
  const seenIds = new Set<string>();
  for (const entry of value) {
    if (!isRecord(entry)) throw new ProviderApiError('Provider returned a malformed tool call');
    const fn = isRecord(entry.function) ? entry.function : {};
    if (typeof entry.id !== 'string' || !entry.id) throw new ProviderApiError('Provider returned a tool call without an ID');
    if (seenIds.has(entry.id)) throw new ProviderApiError(`Provider returned duplicate tool-call ID ${entry.id}`);
    seenIds.add(entry.id);
    if (typeof fn.name !== 'string' || !fn.name) throw new ProviderApiError('Provider returned a tool call without a function name');
    if (typeof fn.arguments !== 'string') throw new ProviderApiError('Provider returned non-string tool-call arguments');
    calls.push({ id: entry.id, type: 'function', function: { name: fn.name, arguments: fn.arguments } });
  }
  return calls.length > 0 ? calls : undefined;
}

function parseAssistantMessage(raw: Record<string, unknown>): OpenAIMessage {
  const text = parseContent(raw.content);
  const toolCalls = parseToolCalls(raw.tool_calls);
  const extra = Object.fromEntries(Object.entries(raw).filter(([k]) => !KNOWN_MESSAGE_KEYS.has(k)));
  return {
    role: 'assistant',
    content: text || null,
    ...(toolCalls ? { tool_calls: toolCalls } : {}),
    ...(typeof raw.reasoning_content === 'string' ? { reasoning_content: raw.reasoning_content } : {}),
    ...(typeof raw.reasoning === 'string' ? { reasoning: raw.reasoning } : {}),
    ...(Array.isArray(raw.reasoning_details) ? { reasoning_details: raw.reasoning_details } : {}),
    ...(Object.keys(extra).length > 0 ? { providerFields: extra } : {}),
    providerMessage: raw,
  };
}

function messageForWire(message: OpenAIMessage): Record<string, unknown> {
  if (message.role === 'assistant' && message.providerMessage) return message.providerMessage;
  return {
    ...(message.providerFields ?? {}),
    role: message.role,
    content: message.content,
    ...(message.name ? { name: message.name } : {}),
    ...(message.tool_call_id ? { tool_call_id: message.tool_call_id } : {}),
    ...(message.tool_calls ? { tool_calls: message.tool_calls } : {}),
    ...(message.reasoning !== undefined ? { reasoning: message.reasoning } : {}),
    ...(message.reasoning_content !== undefined ? { reasoning_content: message.reasoning_content } : {}),
    ...(message.reasoning_details !== undefined ? { reasoning_details: message.reasoning_details } : {}),
  };
}

function completionRequestBody(
  config: ProviderRuntimeConfig,
  request: ChatCompletionRequest,
  stream: boolean,
): Record<string, unknown> {
  const strict = request.responseSchema ? strictSchemaSupport(config, request.responseSchema) : undefined;
  const extraBody = { ...(request.extraBody ?? {}) };
  if (config.provider === 'openrouter' && (request.responseSchema || request.tools?.length)) {
    extraBody.provider = { ...(isRecord(extraBody.provider) ? extraBody.provider : {}), require_parameters: true };
  }
  const isKimiOrMuse = config.provider === 'kimi' || config.provider === 'muse';
  return {
    ...extraBody,
    model: config.model,
    messages: request.messages.map(messageForWire),
    ...(isKimiOrMuse ? { max_completion_tokens: request.maxTokens } : { max_tokens: request.maxTokens }),
    stream,
    ...(stream && isKimiOrMuse ? { stream_options: { include_usage: true } } : {}),
    ...reasoningBody(config),
    ...(request.responseSchema ? {
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: request.schemaName ?? 'ocr_result',
          ...(strict !== undefined ? { strict } : {}),
          schema: request.responseSchema,
        },
      },
    } : {}),
    ...(request.tools?.length ? {
      tools: request.tools.map((tool) => {
        const toolStrict = strictSchemaSupport(config, tool.function.parameters);
        return { ...tool, function: { ...tool.function, ...(toolStrict !== undefined ? { strict: toolStrict } : {}) } };
      }),
      tool_choice: request.toolChoice ?? 'auto',
      ...(config.provider === 'muse' || config.provider === 'openai-compatible' ? { parallel_tool_calls: false } : {}),
    } : {}),
  };
}

function assertFinishReason(finishReason: string | undefined): void {
  if (finishReason === undefined) throw new ProviderApiError('Provider response omitted its terminal finish reason');
  if (finishReason === 'length' || finishReason === 'max_tokens') {
    throw new ProviderApiError('Provider response reached the output token limit and is incomplete');
  }
  if (finishReason === 'content_filter') throw new ProviderApiError('Provider response was blocked by a content filter');
  if (finishReason !== 'stop' && finishReason !== 'tool_calls') {
    throw new ProviderApiError(`Provider response ended with finish reason ${finishReason}`);
  }
}

async function streamedChatCompletion(
  response: Response,
  config: ProviderRuntimeConfig,
  request: ChatCompletionRequest,
): Promise<ChatCompletionResult> {
  if (!response.body) throw new ProviderApiError('Provider returned an empty streaming response');
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let text = '';
  let refusal = '';
  let reasoning = '';
  let reasoningContent = '';
  const reasoningDetails: unknown[] = [];
  const annotations: unknown[] = [];
  const toolCalls = new Map<number, { id: string; name: string; arguments: string }>();
  let finishReason: string | undefined;
  let usage: unknown;
  let lastChunk: Record<string, unknown> = {};
  let receivedDone = false;
  let generationStarted = false;
  let usageRecorded = false;
  let eventDataLines: string[] = [];

  const recordStreamUsage = (): void => {
    if (usageRecorded || (!generationStarted && usage === undefined)) return;
    usageRecorded = true;
    recordProviderUsage(usage !== undefined ? { usage } : {}, config, config.runtime);
  };

  const consume = (data: string): void => {
    if (!data) return;
    if (data === '[DONE]') { receivedDone = true; return; }
    let parsed: unknown;
    try {
      parsed = JSON.parse(data) as unknown;
    } catch (error) {
      throw new ProviderApiError(`Provider returned invalid streaming JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!isRecord(parsed)) return;
    lastChunk = parsed;
    if (parsed.usage !== undefined) usage = parsed.usage;
    const choice = Array.isArray(parsed.choices) ? parsed.choices.find(isRecord) : undefined;
    if (choice) generationStarted = true;
    if (isRecord(parsed.error)) throw providerErrorFromRecord(parsed.error, 'Provider reported a streaming error');
    if (!choice) return;
    if (choice.usage !== undefined) usage = choice.usage;
    if (isRecord(choice.error)) throw providerErrorFromRecord(choice.error, 'Provider reported a streaming completion error');
    if (typeof choice.finish_reason === 'string') finishReason = choice.finish_reason;
    if (!isRecord(choice.delta)) return;
    const delta = choice.delta;
    if (typeof delta.refusal === 'string') refusal += delta.refusal;
    const contentDelta = parseContent(delta.content);
    if (contentDelta) {
      text += contentDelta;
      request.onDelta?.({ kind: 'model_output', text: contentDelta });
    }
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
      reasoningContent += delta.reasoning_content;
      request.onDelta?.({ kind: 'reasoning', text: delta.reasoning_content });
    } else if (typeof delta.reasoning === 'string' && delta.reasoning) {
      reasoning += delta.reasoning;
      request.onDelta?.({ kind: 'reasoning', text: delta.reasoning });
    }
    if (Array.isArray(delta.reasoning_details)) reasoningDetails.push(...(delta.reasoning_details as unknown[]));
    if (Array.isArray(delta.annotations)) annotations.push(...(delta.annotations as unknown[]));
    if (Array.isArray(delta.tool_calls)) {
      for (const entry of delta.tool_calls) {
        if (!isRecord(entry)) continue;
        const idx = typeof entry.index === 'number' ? entry.index : 0;
        const cur = toolCalls.get(idx) ?? { id: '', name: '', arguments: '' };
        if (typeof entry.id === 'string' && !cur.id) cur.id = entry.id;
        if (isRecord(entry.function)) {
          if (typeof entry.function.name === 'string' && !cur.name) cur.name = entry.function.name;
          if (typeof entry.function.arguments === 'string') cur.arguments += entry.function.arguments;
        }
        toolCalls.set(idx, cur);
      }
    }
  };

  const dispatchEvent = (): void => {
    if (eventDataLines.length === 0) return;
    const data = eventDataLines.join('\n');
    eventDataLines = [];
    consume(data);
  };
  const consumeLine = (line: string): void => {
    if (line === '') { dispatchEvent(); return; }
    if (line.startsWith(':') || /^(?:event|id|retry):/u.test(line)) return;
    if (line.startsWith('data:')) { eventDataLines.push(line.slice(5).trimStart()); return; }
    if (eventDataLines.length > 0) eventDataLines.push(line);
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      const lines = buffer.split(/\r?\n/u);
      buffer = lines.pop() ?? '';
      for (const line of lines) consumeLine(line);
      if (done) {
        if (buffer) consumeLine(buffer.replace(/\r$/u, ''));
        dispatchEvent();
        break;
      }
    }
  } catch (error) {
    await reader.cancel(error).catch(() => undefined);
    recordStreamUsage();
    throw error;
  }

  recordStreamUsage();
  if (config.provider === 'kimi' && !receivedDone) {
    throw new ProviderApiError('Kimi stream ended without the terminal [DONE] marker and may be incomplete');
  }
  if (finishReason === undefined) {
    throw new ProviderApiError('Provider stream ended without a terminal finish reason and may be incomplete');
  }

  const ordered = [...toolCalls.entries()].sort(([l], [r]) => l - r);
  const seenIds = new Set<string>();
  const completedToolCalls: OpenAIToolCall[] = ordered.map(([, call]) => {
    if (!call.id) throw new ProviderApiError('Provider streamed a tool call without an ID');
    if (seenIds.has(call.id)) throw new ProviderApiError(`Provider streamed duplicate tool-call ID ${call.id}`);
    seenIds.add(call.id);
    if (!call.name) throw new ProviderApiError('Provider streamed a tool call without a function name');
    return { id: call.id, type: 'function', function: { name: call.name, arguments: call.arguments || '{}' } };
  });

  if (!text && completedToolCalls.length === 0 && refusal.trim()) throw refusalError(refusal.trim());
  assertFinishReason(finishReason);
  if (finishReason === 'tool_calls' && completedToolCalls.length === 0) {
    throw new ProviderApiError('Provider ended with tool_calls but returned no tool calls');
  }
  if (!text && completedToolCalls.length === 0) throw new ProviderApiError('Provider returned an empty response');

  const rawMessage: Record<string, unknown> = {
    role: 'assistant',
    content: text || null,
    ...(completedToolCalls.length ? { tool_calls: completedToolCalls } : {}),
    ...(reasoningContent ? { reasoning_content: reasoningContent } : {}),
    ...(reasoning ? { reasoning } : {}),
    ...(reasoningDetails.length ? { reasoning_details: reasoningDetails } : {}),
    ...(annotations.length ? { annotations } : {}),
  };
  return {
    text,
    message: parseAssistantMessage(rawMessage),
    finishReason,
    raw: { ...lastChunk, choices: [{ message: rawMessage, finish_reason: finishReason ?? null }], ...(usage !== undefined ? { usage } : {}) },
  };
}

export async function createChatCompletion(
  config: ProviderRuntimeConfig,
  request: ChatCompletionRequest,
): Promise<ChatCompletionResult> {
  await waitForProviderRequestSlot(request.signal, config.runtime);
  const stream = request.onDelta !== undefined;
  const response = await fetch(endpoint(config.baseUrl, 'chat/completions'), {
    method: 'POST',
    headers: { ...requestHeaders(config), ...(stream ? { Accept: 'text/event-stream' } : {}) },
    body: JSON.stringify(completionRequestBody(config, request, stream)),
    signal: request.signal,
  });
  if (!response.ok) throw await responseError(response);
  if (stream && response.headers.get('content-type')?.includes('text/event-stream')) {
    return streamedChatCompletion(response, config, request);
  }
  const parsed = await response.json();
  if (!isRecord(parsed)) throw new ProviderApiError('Provider returned a non-object response');
  recordProviderUsage(parsed, config, config.runtime);
  if (isRecord(parsed.error)) throw providerErrorFromRecord(parsed.error, 'Provider reported a completion error');
  const choice: unknown = Array.isArray(parsed.choices) ? parsed.choices[0] : undefined;
  if (!isRecord(choice)) throw new ProviderApiError('Provider returned no assistant message');
  if (isRecord(choice.error)) throw providerErrorFromRecord(choice.error, 'Provider reported a completion error');
  if (!isRecord(choice.message)) throw new ProviderApiError('Provider returned no assistant message');

  const finishReason = typeof choice.finish_reason === 'string' ? choice.finish_reason : undefined;
  assertFinishReason(finishReason);
  const rawMessage = choice.message;
  const text = parseContent(rawMessage.content);
  const message = parseAssistantMessage(rawMessage);
  if (finishReason === 'tool_calls' && !message.tool_calls?.length) {
    throw new ProviderApiError('Provider ended with tool_calls but returned no tool calls');
  }
  if (!text && !message.tool_calls?.length) {
    const refusal = parseRefusal(rawMessage);
    if (refusal) throw refusalError(refusal);
    throw new ProviderApiError('Provider returned an empty response');
  }
  return { text, message, finishReason, raw: parsed };
}

async function parseFileContentResponse(response: Response): Promise<string> {
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.includes('application/json')) return response.text();
  const value = await response.json();
  if (typeof value === 'string') return value;
  if (isRecord(value)) {
    for (const key of ['content', 'text', 'file_content'] as const) {
      if (typeof value[key] === 'string') return value[key];
    }
  }
  throw new ProviderApiError('Kimi file extraction returned no text content');
}

export async function extractKimiFileContent(
  config: ProviderRuntimeConfig,
  dataUrl: string,
  filename: string,
  signal?: AbortSignal,
): Promise<string> {
  const bytes = Buffer.from(extractBase64Payload(dataUrl), 'base64');
  const form = new FormData();
  form.append('purpose', 'file-extract');
  form.append('file', new Blob([bytes], { type: 'application/pdf' }), filename);
  await waitForProviderRequestSlot(signal, config.runtime);
  const upload = await fetch(endpoint(config.baseUrl, 'files'), {
    method: 'POST',
    headers: requestHeaders(config, false),
    body: form,
    signal,
  });
  if (!upload.ok) throw await responseError(upload);
  const uploaded = await upload.json();
  if (!isRecord(uploaded) || typeof uploaded.id !== 'string') {
    throw new ProviderApiError('Kimi file upload returned no file ID');
  }
  const fileId = uploaded.id;
  try {
    await waitForProviderRequestSlot(signal, config.runtime);
    const content = await fetch(endpoint(config.baseUrl, `files/${encodeURIComponent(fileId)}/content`), {
      headers: requestHeaders(config, false),
      signal,
    });
    if (!content.ok) throw await responseError(content);
    return await parseFileContentResponse(content);
  } finally {
    try {
      await waitForProviderRequestSlot(undefined, config.runtime, { ignoreCostLimit: true });
      await fetch(endpoint(config.baseUrl, `files/${encodeURIComponent(fileId)}`), {
        method: 'DELETE',
        headers: requestHeaders(config, false),
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      // Best-effort remote cleanup.
    }
  }
}

export async function documentContentParts(
  config: ProviderRuntimeConfig,
  dataUrl: string,
  mimeType: string,
  filename: string,
  signal?: AbortSignal,
  pages?: readonly MediaInput[],
): Promise<OpenAIContentPart[]> {
  const highDetail = config.provider === 'openrouter' || config.provider === 'muse';
  if (pages && pages.length > 0) {
    const parts: OpenAIContentPart[] = [];
    for (const page of pages) {
      if (page.pageNumber !== undefined) parts.push({ type: 'text', text: `Page ${page.pageNumber}:` });
      parts.push({
        type: 'image_url',
        image_url: { url: page.dataUrl, ...(highDetail ? { detail: 'high' as const } : {}) },
      });
    }
    return parts;
  }
  if (mimeType.startsWith('image/')) {
    return [{ type: 'image_url', image_url: { url: dataUrl, ...(highDetail ? { detail: 'high' as const } : {}) } }];
  }
  if (mimeType === 'application/pdf') {
    if (config.provider === 'kimi') {
      const text = await extractKimiFileContent(config, dataUrl, filename, signal);
      return [{ type: 'text', text: `Extracted PDF content:\n\n${text}` }];
    }
    if (config.provider === 'openrouter' || config.provider === 'muse') {
      return [{ type: 'file', file: { filename, file_data: dataUrl } }];
    }
    throw new ProviderApiError(
      'This generic OpenAI-compatible profile cannot assume PDF support; use an image, --pages to rasterize PDF pages, OpenRouter, Kimi, Muse, or Gemini',
    );
  }
  throw new ProviderApiError(`Unsupported document MIME type for ${config.provider}: ${mimeType}`);
}
