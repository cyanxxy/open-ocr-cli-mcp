import { GoogleGenAI, ThinkingLevel as GoogleThinkingLevel } from '@google/genai';
import { logger } from '../logger';
import {
  knownModelThinkingLevels,
  providerDefaultBaseUrl,
  providerDefaultThinkingLevel,
} from '../providers/registry';
import { isLocalTransportTimeoutError, isRecord, parseJsonErrorBody, walkErrorChain } from '../shared';
import {
  OcrError,
  OcrErrorType,
  type GeminiModel,
  type ThinkingLevel,
} from './types';

const clientCache = new Map<string, GoogleGenAI>();

export interface GeminiTransportOptions {
  baseUrl?: string;
  headers?: Record<string, string>;
}

export function getGenAIClient(apiKey: string, transport: GeminiTransportOptions = {}): GoogleGenAI {
  if (!apiKey) throw new OcrError(OcrErrorType.API_KEY_MISSING, 'API key is required for Gemini AI');

  const cacheKey = JSON.stringify([apiKey, transport.baseUrl ?? '', transport.headers ?? {}]);
  const cached = clientCache.get(cacheKey);
  if (cached) return cached;

  // Keep only one cached client so rotated API keys do not linger in memory.
  clientCache.clear();
  try {
    const genAI = new GoogleGenAI({
      apiKey,
      vertexai: false,
      apiVersion: 'v1beta',
      httpOptions: {
        baseUrl: transport.baseUrl || providerDefaultBaseUrl('gemini'),
        ...(transport.headers ? { headers: transport.headers } : {}),
      },
    });
    clientCache.set(cacheKey, genAI);
    logger.info('Created new GoogleGenAI client');
    return genAI;
  } catch (error) {
    logger.error('Failed to create Gemini client:', error);
    throw new OcrError(OcrErrorType.API_KEY_MISSING, 'Failed to initialize Gemini AI client', error);
  }
}

export interface GeminiResponseStatus {
  candidates?: Array<{ finishReason?: string }>;
  promptFeedback?: { blockReason?: string };
}

export const GEMINI_PER_REQUEST_LIMIT_PHRASE = 'per-request output limit';

export function assertCompleteGeminiResponse(
  response: GeminiResponseStatus,
  operation = 'Gemini request',
): void {
  const blockReason = response.promptFeedback?.blockReason;
  if (blockReason) throw new Error(`${operation} was blocked by safety filters (${blockReason})`);
  const candidate = response.candidates?.[0];
  if (!candidate) throw new Error(`${operation} returned no candidate and cannot be treated as complete`);
  const { finishReason } = candidate;
  if (!finishReason) {
    throw new Error(`${operation} returned a candidate without a terminal finish reason and may be incomplete`);
  }
  if (finishReason === 'STOP') return;
  if (finishReason === 'MAX_TOKENS') {
    throw new Error(
      `${operation} reached the output token limit and returned incomplete output. `
      + 'Increase the output-token limit or lower the thinking level and retry.',
    );
  }
  if (finishReason === 'CONTINUATION') {
    throw new Error(
      `${operation} stopped at the model's ${GEMINI_PER_REQUEST_LIMIT_PHRASE} (finishReason CONTINUATION) `
      + 'and returned incomplete output. A larger output budget cannot help; '
      + 'lower the thinking level or split the document (for example by page ranges) and retry.',
    );
  }
  throw new Error(`${operation} did not complete normally (finishReason: ${finishReason})`);
}

export function generateContentMediaResolution(
  mimeType: string,
): 'MEDIA_RESOLUTION_HIGH' | 'MEDIA_RESOLUTION_MEDIUM' {
  return mimeType === 'application/pdf' || mimeType.startsWith('application/')
    ? 'MEDIA_RESOLUTION_MEDIUM'
    : 'MEDIA_RESOLUTION_HIGH';
}

function structuredErrorMetadata(error: unknown): { status?: number; code?: string } {
  let firstCode: string | undefined;
  for (const current of walkErrorChain(error, 8)) {
    if (typeof current !== 'object' || current === null) break;
    const record = current as Record<string, unknown>;
    const status = record.status ?? record.statusCode;
    const code = record.code;
    const numericStatus = typeof status === 'number'
      ? status
      : typeof code === 'number'
        ? code
        : typeof code === 'string' && /^\d{3}$/u.test(code) ? Number(code) : undefined;
    if (typeof code === 'string') firstCode ??= code.toUpperCase();
    if (numericStatus !== undefined) {
      return { status: numericStatus, ...(firstCode ? { code: firstCode } : {}) };
    }
  }
  return firstCode ? { code: firstCode } : {};
}

function engineErrorVerdict(error: unknown): { fatal: boolean; retryable: boolean } | undefined {
  if (structuredErrorMetadata(error).status !== undefined) return undefined;
  for (const current of walkErrorChain(error, 8)) {
    if (current instanceof OcrError || (isRecord(current) && current.name === 'OcrError' && typeof current.type === 'string')) {
      return { fatal: current.type === OcrErrorType.API_KEY_MISSING, retryable: false };
    }
  }
  return undefined;
}

const CREDENTIAL_STATUS_TEXT = /^\s*(?:401|403)\b|\[(?:401|403)\b|\b(?:status|http|code|error)\D{0,3}(?:401|403)\b/u;
const TRANSIENT_STATUS_TEXT = /^\s*(?:429|50[0234])\b|\[(?:429|50[0234])\b|\b(?:status|http|code|error)\D{0,3}(?:429|50[0234])\b/u;
const FATAL_CODES = new Set(['API_KEY_INVALID', 'UNAUTHENTICATED', 'PERMISSION_DENIED']);
const RETRYABLE_CODES = new Set([
  'ABORTED', 'API_ERROR', 'DEADLINE_EXCEEDED', 'EAI_AGAIN', 'ECONNRESET', 'ETIMEDOUT',
  'INTERNAL', 'RATE_LIMIT_EXCEEDED', 'RESOURCE_EXHAUSTED', 'SERVICE_UNAVAILABLE',
  'TOO_MANY_REQUESTS', 'UNAVAILABLE',
]);

export function isFatalGeminiError(error: unknown): boolean {
  const typed = engineErrorVerdict(error);
  if (typed) return typed.fatal;
  const { status, code } = structuredErrorMetadata(error);
  if (code && FATAL_CODES.has(code)) return true;
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
  const credentialFailure =
    message.includes('api key')
    || message.includes('api_key_invalid')
    || message.includes('permission_denied')
    || message.includes('permission denied')
    || message.includes('unauthorized')
    || CREDENTIAL_STATUS_TEXT.test(message);
  if (status !== undefined) {
    return status === 401 || status === 403 || (status === 400 && credentialFailure);
  }
  return credentialFailure;
}

const GOOGLE_RPC_QUOTA_FAILURE = 'type.googleapis.com/google.rpc.QuotaFailure';
const GOOGLE_RPC_RETRY_INFO = 'type.googleapis.com/google.rpc.RetryInfo';
const MAX_RETRYABLE_QUOTA_DELAY_SECONDS = 300;
const BILLING_NOT_ENABLED_PATTERN = /\bbilling (?:is not enabled|has not been enabled|is disabled|to be enabled)\b|\benable billing\b|\bBILLING_DISABLED\b/iu;
const SPENDING_CAP_PATTERN = /\b(?:spending|spend)\s+cap\b/iu;
const DAILY_QUOTA_ID_PATTERN = /\w(?:PerDay|Daily)\w*/u;

interface GoogleQuotaEvidence {
  status?: number;
  codes: Set<string>;
  texts: string[];
  details: Array<Record<string, unknown>>;
}

function absorbErrorBody(body: unknown, evidence: GoogleQuotaEvidence, depth = 0): void {
  if (depth > 3) return;
  if (Array.isArray(body)) {
    for (const entry of body) absorbErrorBody(entry, evidence, depth + 1);
    return;
  }
  if (!isRecord(body)) return;
  const err = isRecord(body.error) ? body.error : body;
  if (typeof err.code === 'number') evidence.status ??= err.code;
  if (typeof err.code === 'string' && err.code) evidence.codes.add(err.code.toUpperCase());
  if (typeof err.status === 'string' && err.status) evidence.codes.add(err.status.toUpperCase());
  if (typeof err.message === 'string' && err.message) evidence.texts.push(err.message);
  if (Array.isArray(err.details)) {
    for (const detail of err.details) if (isRecord(detail)) evidence.details.push(detail);
  }
}

function collectGoogleQuotaEvidence(error: unknown): GoogleQuotaEvidence {
  const evidence: GoogleQuotaEvidence = { codes: new Set(), texts: [], details: [] };
  for (const current of walkErrorChain(error, 8)) {
    if (typeof current === 'string') {
      evidence.texts.push(current);
      absorbErrorBody(parseJsonErrorBody(current), evidence);
      break;
    }
    if (typeof current !== 'object' || current === null) break;
    const record = current as Record<string, unknown>;
    const status = record.status ?? record.statusCode;
    if (typeof status === 'number') evidence.status ??= status;
    if (typeof record.code === 'number') evidence.status ??= record.code;
    if (typeof record.code === 'string' && record.code) {
      if (/^\d{3}$/u.test(record.code)) evidence.status ??= Number(record.code);
      else evidence.codes.add(record.code.toUpperCase());
    }
    for (const key of ['message', 'body'] as const) {
      const value = record[key];
      if (typeof value === 'string' && value) {
        evidence.texts.push(value);
        absorbErrorBody(parseJsonErrorBody(value), evidence);
      }
    }
    if (isRecord(record.error)) absorbErrorBody(record.error, evidence);
  }
  return evidence;
}

export function parseDurationSeconds(duration: string): number | undefined {
  const match = /^\s*(\d+(?:\.\d+)?)(ms|s)\s*$/u.exec(duration);
  if (!match) return undefined;
  const value = Number(match[1]);
  return Number.isFinite(value) ? (match[2] === 'ms' ? value / 1000 : value) : undefined;
}

export type GeminiQuotaVerdict = 'terminal' | 'retryable';

export function classifyGeminiQuotaError(error: unknown): GeminiQuotaVerdict | undefined {
  const evidence = collectGoogleQuotaEvidence(error);
  const text = evidence.texts.join('\n');
  const { codes, status } = evidence;
  if (codes.has('QUOTA_EXCEEDED') || codes.has('PAYMENT_REQUIRED')) return 'terminal';
  const throttled = status === 429
    || codes.has('RESOURCE_EXHAUSTED')
    || codes.has('RATE_LIMIT_EXCEEDED')
    || codes.has('TOO_MANY_REQUESTS')
    || /\bRESOURCE_EXHAUSTED\b/u.test(text);
  if ((throttled || status === 400) && SPENDING_CAP_PATTERN.test(text)) return 'terminal';
  if (!throttled) return BILLING_NOT_ENABLED_PATTERN.test(text) ? 'terminal' : undefined;
  if (/limit:\s*0(?!\d|\.\d)/u.test(text.toLowerCase())) return 'terminal';

  const violations = evidence.details
    .filter((detail) => detail['@type'] === GOOGLE_RPC_QUOTA_FAILURE)
    .flatMap((detail) => (Array.isArray(detail.violations) ? detail.violations as unknown[] : []))
    .filter(isRecord);
  if (violations.some((v) => typeof v.quotaId === 'string' && (v.quotaId.includes('PerDay') || v.quotaId.includes('Daily')))) {
    return 'terminal';
  }
  if (violations.length === 0 && DAILY_QUOTA_ID_PATTERN.test(text)) return 'terminal';

  const retryInfo = evidence.details.find((detail) => detail['@type'] === GOOGLE_RPC_RETRY_INFO);
  const delayRaw = typeof retryInfo?.retryDelay === 'string'
    ? retryInfo.retryDelay
    : /Please retry in ([0-9.]+(?:ms|s))/u.exec(text)?.[1];
  const retryDelaySeconds = delayRaw ? parseDurationSeconds(delayRaw) : undefined;
  if (retryDelaySeconds !== undefined && retryDelaySeconds > MAX_RETRYABLE_QUOTA_DELAY_SECONDS) {
    return 'terminal';
  }
  return 'retryable';
}

export function isGeminiQuotaExhaustedError(error: unknown): boolean {
  return classifyGeminiQuotaError(error) === 'terminal';
}

export function isRetryableGeminiError(error: unknown): boolean {
  const typed = engineErrorVerdict(error);
  if (typed) return typed.retryable;
  if (isFatalGeminiError(error) || isLocalTransportTimeoutError(error)) return false;
  const quota = classifyGeminiQuotaError(error);
  if (quota) return quota === 'retryable';
  const { status, code } = structuredErrorMetadata(error);
  if (status !== undefined) return status === 408 || status === 409 || status === 429 || status >= 500;
  if (code && RETRYABLE_CODES.has(code)) return true;
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
  return (
    message.includes('resource_exhausted')
    || message.includes('rate limit')
    || message.includes('rate-limit')
    || message.includes('quota')
    || TRANSIENT_STATUS_TEXT.test(message)
    || message.includes('unavailable')
    || message.includes('overloaded')
    || message.includes('internal error')
    || message.includes('network')
    || message.includes('timeout')
    || message.includes('econnreset')
    || message.includes('fetch failed')
  );
}

export function defaultThinkingLevelForModel(modelName: GeminiModel): ThinkingLevel {
  return providerDefaultThinkingLevel('gemini', modelName);
}

export function normalizeThinkingLevel(
  level: ThinkingLevel | undefined,
  modelName: GeminiModel,
): 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' {
  const raw = level ?? defaultThinkingLevelForModel(modelName);
  const normalized = typeof raw === 'string' ? raw.toUpperCase() : raw;
  const allowed = knownModelThinkingLevels('gemini', modelName) ?? [];
  if (!(allowed as readonly string[]).includes(normalized)) {
    throw new Error(
      `${modelName} supports thinking levels ${allowed.map((entry) => entry.toLowerCase()).join(', ')}; `
      + `${String(raw).toLowerCase()} is not supported`,
    );
  }
  return normalized.toLowerCase() as 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
}

const THINKING_LEVEL_WIRE: Record<'minimal' | 'low' | 'medium' | 'high' | 'xhigh', GoogleThinkingLevel> = {
  minimal: GoogleThinkingLevel.MINIMAL,
  low: GoogleThinkingLevel.LOW,
  medium: GoogleThinkingLevel.MEDIUM,
  high: GoogleThinkingLevel.HIGH,
  xhigh: 'XHIGH' as GoogleThinkingLevel,
};

export function applyThinkingConfig(
  generationConfig: Record<string, unknown>,
  modelName: GeminiModel,
  thinkingConfig?: { level: ThinkingLevel; includeThoughts?: boolean },
): Record<string, unknown> & { thinkingConfig: { thinkingLevel: GoogleThinkingLevel; includeThoughts?: boolean } } {
  return {
    ...generationConfig,
    thinkingConfig: {
      thinkingLevel: THINKING_LEVEL_WIRE[normalizeThinkingLevel(thinkingConfig?.level, modelName)],
      ...(thinkingConfig?.includeThoughts && { includeThoughts: true }),
    },
  };
}
