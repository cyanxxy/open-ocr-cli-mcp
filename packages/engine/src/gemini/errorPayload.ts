/** Parsing, rendering, classifying, and redacting provider JSON error bodies. */

import { isRecord, parseJsonErrorBody } from '../shared';

export { isRecord };

export interface ProviderErrorPayload {
  message?: string;
  status?: string;
  code?: number;
  reasons: readonly string[];
  fields: readonly string[];
}

export type ProviderErrorSubject = 'input-media' | 'response-schema' | 'request-field' | 'model';

function detailSignals(details: unknown): { reasons: string[]; fields: string[] } {
  const reasons: string[] = [];
  const fields: string[] = [];
  if (!Array.isArray(details)) return { reasons, fields };
  for (const detail of details) {
    if (!isRecord(detail)) continue;
    if (typeof detail.reason === 'string' && detail.reason) reasons.push(detail.reason);
    if (!Array.isArray(detail.fieldViolations)) continue;
    for (const violation of detail.fieldViolations) {
      if (isRecord(violation) && typeof violation.field === 'string' && violation.field) {
        fields.push(violation.field);
      }
    }
  }
  return { reasons, fields };
}

function payloadFromBody(parsed: unknown): ProviderErrorPayload | undefined {
  if (!isRecord(parsed)) return undefined;
  const body = isRecord(parsed.error) ? parsed.error : parsed;
  const { reasons, fields } = detailSignals(body.details);
  const message = typeof body.message === 'string' ? body.message.trim() : undefined;
  const status = typeof body.status === 'string' ? body.status.trim() : undefined;
  const code = typeof body.code === 'number' ? body.code : undefined;
  if (!message && !status && code === undefined && reasons.length === 0 && fields.length === 0) {
    return undefined;
  }
  return {
    ...(message ? { message } : {}),
    ...(status ? { status } : {}),
    ...(code !== undefined ? { code } : {}),
    reasons,
    fields,
  };
}

export function parseProviderErrorPayload(text: string): ProviderErrorPayload | undefined {
  const parsed = parseJsonErrorBody(text);
  if (Array.isArray(parsed)) {
    for (const entry of parsed) {
      const payload = payloadFromBody(entry);
      if (payload) return payload;
    }
    return undefined;
  }
  return payloadFromBody(parsed);
}

const BODY_PROPERTIES = ['message', 'body'] as const;

export function providerErrorPayloadOf(error: unknown): ProviderErrorPayload | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const record = error as Record<string, unknown>;
  for (const property of BODY_PROPERTIES) {
    const value = record[property];
    if (typeof value !== 'string' || !value) continue;
    const payload = parseProviderErrorPayload(value);
    if (payload?.message) return payload;
  }
  return undefined;
}

const MIN_REGISTERED_SECRET_LENGTH = 8;
const MAX_REGISTERED_SECRETS = 64;
const REDACTED_SECRET = '[REDACTED_KEY]';
const registeredSecrets = new Set<string>();

export function registerSecretForRedaction(value: string | undefined): void {
  if (typeof value !== 'string') return;
  for (const candidate of new Set([value, value.trim()])) {
    if (candidate.length < MIN_REGISTERED_SECRET_LENGTH || candidate.includes(REDACTED_SECRET)) continue;
    registeredSecrets.delete(candidate);
    registeredSecrets.add(candidate);
  }
  while (registeredSecrets.size > MAX_REGISTERED_SECRETS) {
    const oldest = registeredSecrets.values().next().value;
    if (oldest === undefined) break;
    registeredSecrets.delete(oldest);
  }
}

export function clearRegisteredSecretsForRedaction(): void {
  registeredSecrets.clear();
}

function redactRegisteredSecrets(message: string): string {
  if (registeredSecrets.size === 0) return message;
  let result = message;
  const secrets = [...registeredSecrets].sort((left, right) => right.length - left.length);
  for (const secret of secrets) {
    for (const spelling of new Set([secret, encodeURIComponent(secret)])) {
      if (result.includes(spelling)) result = result.split(spelling).join(REDACTED_SECRET);
    }
  }
  return result;
}

export function redactSensitiveErrorText(message: string): string {
  return redactRegisteredSecrets(message)
    .replace(/\bBearer\s+[A-Za-z0-9._+=/-]+/giu, 'Bearer [REDACTED]')
    .replace(/\b(?:sk|rk)-[A-Za-z0-9_-]{8,}/gu, '[REDACTED_KEY]')
    .replace(/\bAIza[0-9A-Za-z_-]{10,}/gu, '[REDACTED_KEY]')
    .replace(/\b((?:api[_-]?key|token|authorization))\s*[:=]\s*["']?[^\s"',;]+/giu, '$1=[REDACTED]');
}

export function renderProviderErrorPayload(payload: ProviderErrorPayload): string | undefined {
  const message = payload.message;
  if (!message) return undefined;
  const tokens = [...new Set([payload.status, ...payload.reasons, ...payload.fields])]
    .filter((token): token is string => typeof token === 'string' && token.length > 0 && !message.includes(token));
  return redactSensitiveErrorText(tokens.length > 0 ? `${message} [${tokens.join('; ')}]` : message);
}

export function providerErrorMessage(text: string): string {
  const payload = parseProviderErrorPayload(text);
  return (payload && renderProviderErrorPayload(payload)) ?? text;
}

export function readableProviderError(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const payload = providerErrorPayloadOf(error);
  const readable = redactSensitiveErrorText(
    (payload ? renderProviderErrorPayload(payload) : undefined) ?? error.message,
  );
  if (!readable || readable === error.message) return error;
  const restated = new Error(readable, { cause: error });
  restated.name = error.name;
  if (error.stack) restated.stack = error.stack;
  const status = (error as { status?: unknown }).status;
  if (status !== undefined) {
    Object.defineProperty(restated, 'status', { value: status, enumerable: true, writable: true, configurable: true });
  }
  return restated;
}

export async function withReadableProviderErrors<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw readableProviderError(error);
  }
}

const INPUT_MEDIA_PATTERNS: readonly RegExp[] = [
  /\bunable to process input (?:image|images|document|file|pdf|audio|video)\b/iu,
  /\bunsupported mime type\b/iu,
];
const RESPONSE_SCHEMA_PATTERN = /\bresponse_(?:json_)?schema\b/iu;
const REQUEST_FIELD_PATTERN = /\bGenerateContentRequest\.[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*\s*:/u;
const UNKNOWN_MODEL_PATTERN = /\bmodels\/\S+ is not found for API version\b/iu;

export function providerErrorSubject(payload: ProviderErrorPayload): ProviderErrorSubject | undefined {
  const message = payload.message ?? '';
  if (payload.fields.some((field) => RESPONSE_SCHEMA_PATTERN.test(field)) || RESPONSE_SCHEMA_PATTERN.test(message)) {
    return 'response-schema';
  }
  if (INPUT_MEDIA_PATTERNS.some((pattern) => pattern.test(message))) return 'input-media';
  if (UNKNOWN_MODEL_PATTERN.test(message)) return 'model';
  if (payload.fields.length > 0 || REQUEST_FIELD_PATTERN.test(message)) return 'request-field';
  return undefined;
}
