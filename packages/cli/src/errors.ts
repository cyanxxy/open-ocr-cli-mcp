import { GEMINI_PER_REQUEST_LIMIT_PHRASE } from '@open-ocr/engine/gemini/client';
import {
  providerErrorMessage,
  providerErrorPayloadOf,
  providerErrorSubject,
  redactSensitiveErrorText,
  renderProviderErrorPayload,
  type ProviderErrorPayload,
  type ProviderErrorSubject,
} from '@open-ocr/engine/gemini/errorPayload';
import { isTransientBudgetProviderError } from '@open-ocr/engine/providers/openaiCompatible';
import { isQuotaExhaustedError } from '@open-ocr/engine/providers/retry';
import { walkErrorChain } from '@open-ocr/engine/shared';

export { redactSensitiveErrorText };

export type CliExitCode = 1 | 2 | 130 | 141 | 143;
export type CliInterruptSignal = 'SIGINT' | 'SIGPIPE' | 'SIGTERM';

export const OCR_ERROR_CODES = [
  'INPUT_NOT_FOUND', 'INPUT_INVALID', 'CONFIG_INVALID', 'AUTH_MISSING',
  'AUTH_INVALID', 'PERMISSION_DENIED', 'SCHEMA_INVALID', 'OUTPUT_CONFLICT',
  'OUTPUT_INVALID', 'RATE_LIMITED', 'TIMEOUT', 'COST_LIMIT',
  'CANCELLED', 'NOT_RUN', 'PROVIDER_FAILURE', 'INTERNAL',
] as const;

export type OcrErrorCode = (typeof OCR_ERROR_CODES)[number];

export type OcrErrorCategory =
  | 'input' | 'configuration' | 'authentication' | 'authorization'
  | 'schema' | 'output' | 'provider' | 'limit' | 'cancelled' | 'execution' | 'internal';

export interface OcrErrorDetails {
  code: OcrErrorCode;
  category: OcrErrorCategory;
  retryable: boolean;
  hint?: string;
}

export interface OcrErrorPayload extends OcrErrorDetails {
  message: string;
}

interface CliExitErrorOptions extends ErrorOptions, Partial<OcrErrorDetails> {}

const DEFAULT_ERROR_HINTS: Record<OcrErrorCode, string> = {
  INPUT_NOT_FOUND: 'Check the input path and working directory.',
  INPUT_INVALID: 'Use a supported, non-empty image or PDF within the documented limits.',
  CONFIG_INVALID: 'Check the request, command flags, and configuration.',
  AUTH_MISSING: 'Configure the named credential environment variable; never pass a raw key as an argument.',
  AUTH_INVALID: 'Verify the configured provider credential.',
  PERMISSION_DENIED: 'Verify that the credential and project are allowed to use this model or operation.',
  SCHEMA_INVALID: 'Validate the JSON Schema against the supported structured-output subset.',
  OUTPUT_CONFLICT: 'Choose a new output path or resume a matching job.',
  OUTPUT_INVALID: 'The model answered, but not in the requested shape; retry (--retries), simplify the schema or instructions, or use a more capable model.',
  RATE_LIMITED: 'Retry later or lower request concurrency/rate.',
  TIMEOUT: 'Retry with a longer timeout or a smaller document.',
  COST_LIMIT: 'Review partial output or explicitly raise the cost ceiling.',
  CANCELLED: 'Resume or rerun the interrupted job when ready.',
  NOT_RUN: 'Rerun the skipped documents after addressing the failure that stopped the batch.',
  PROVIDER_FAILURE: 'Review the reported provider message and adjust the request before retrying.',
  INTERNAL: 'Report the failure with non-secret diagnostics; rerunning the identical command is unlikely to help.',
};

const detail = (
  code: OcrErrorCode,
  category: OcrErrorCategory,
  retryable: boolean,
  hint = DEFAULT_ERROR_HINTS[code],
): OcrErrorDetails => ({ code, category, retryable, hint });

const OUTPUT_TRUNCATED_DETAILS = detail(
  'PROVIDER_FAILURE', 'provider', false,
  'The response hit the output-token limit and is incomplete; rerun with a higher --max-tokens '
    + '(maxTokens in a run request), a lower --thinking level, or a smaller document.',
);

const OUTPUT_TRUNCATED_PER_REQUEST_DETAILS = detail(
  'PROVIDER_FAILURE', 'provider', false,
  'The response stopped at the model\'s per-request output limit and is incomplete; lower the --thinking level '
    + '(extraction.thinking in a run request) or split the document, for example by page ranges, then retry.',
);

const OUTPUT_INVALID_DETAILS = detail('OUTPUT_INVALID', 'output', true);

const PROVIDER_SUBJECT_DETAILS: Record<ProviderErrorSubject, OcrErrorDetails> = {
  'input-media': detail('INPUT_INVALID', 'input', false, 'The provider could not read this document; convert or re-export it before retrying.'),
  'response-schema': detail('SCHEMA_INVALID', 'schema', false, 'Simplify the response schema to the supported structured-output subset before retrying.'),
  model: detail('CONFIG_INVALID', 'configuration', false, 'Select a model this provider supports for this operation.'),
  'request-field': detail('CONFIG_INVALID', 'configuration', false, 'Correct the request field named in the provider message, then retry.'),
};

const REFUSAL_CODES = new Set(['MODEL_REFUSAL', 'REFUSAL', 'CONTENT_POLICY_VIOLATION']);
const AUTH_INVALID_CODES = new Set(['API_KEY_INVALID', 'UNAUTHENTICATED', 'INVALID_AUTHENTICATION_ERROR', 'INCORRECT_API_KEY_ERROR']);
const PERMISSION_CODES = new Set(['PERMISSION_DENIED', 'PERMISSION_DENIED_ERROR']);
const RATE_LIMIT_CODES = new Set([
  'RESOURCE_EXHAUSTED', 'RATE_LIMITED', 'RATE_LIMIT_EXCEEDED', 'ENGINE_OVERLOADED_ERROR',
  'RATE_LIMIT_REACHED_ERROR', 'PROVIDER_OVERLOADED', 'TOO_MANY_REQUESTS',
]);
const TRANSIENT_SERVER_CODES = new Set([
  'UNAVAILABLE', 'PROVIDER_UNAVAILABLE', 'INTERNAL', 'SERVER_ERROR', 'SERVER',
  'SERVER_UNAVAILABLE', 'SERVICE_UNAVAILABLE', 'API_ERROR', 'UNEXPECTED_OUTPUT',
  'CLIENT_CLOSED_REQUEST', 'UNMAPPED',
]);
const BAD_IMAGE_CODES = new Set(['INVALID_IMAGE', 'IMAGE_TOO_LARGE', 'IMAGE_TOO_SMALL', 'INVALID_IMAGE_FORMAT', 'IMAGE_PARSE_ERROR']);

const isSignalExitCode = (exitCode: CliExitCode): boolean => exitCode === 130 || exitCode === 141 || exitCode === 143;

function defaultErrorDetails(exitCode: CliExitCode): OcrErrorDetails {
  if (isSignalExitCode(exitCode)) return detail('CANCELLED', 'cancelled', true);
  return exitCode === 1
    ? detail('PROVIDER_FAILURE', 'provider', false)
    : detail('CONFIG_INVALID', 'configuration', false);
}

const recordValue = (value: unknown, key: string): unknown =>
  (typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined);

export const isBrokenPipeError = (error: unknown): boolean => recordValue(error, 'code') === 'EPIPE';

function numericStatus(value: unknown): number | undefined {
  for (const key of ['status', 'statusCode'] as const) {
    const s = recordValue(value, key);
    if (typeof s === 'number' && Number.isInteger(s)) return s;
  }
  const code = recordValue(value, 'code');
  if (typeof code === 'number' && Number.isInteger(code)) return code;
  return typeof code === 'string' && /^\d{3}$/u.test(code) ? Number(code) : undefined;
}

function normalizedErrorCode(value: unknown): string | undefined {
  const code = recordValue(value, 'code');
  return typeof code === 'string' && !/^\d{3}$/u.test(code) ? code.trim().toUpperCase() : undefined;
}

function invalidCredentialMessage(value: unknown): boolean {
  const raw = recordValue(value, 'message');
  if (typeof raw !== 'string') return false;
  const msg = raw.toLowerCase();
  return msg.includes('api key not valid') || msg.includes('api key is invalid')
    || msg.includes('invalid api key') || msg.includes('api_key_invalid');
}

function providerPayloadOf(value: unknown): ProviderErrorPayload | undefined {
  const structured = providerErrorPayloadOf(value);
  if (structured) return structured;
  const msg = recordValue(value, 'message');
  return typeof msg === 'string' && msg ? { message: msg, reasons: [], fields: [] } : undefined;
}

const PAGE_LIMIT_PATTERN = /\bhas \d+ pages?; the maximum is \d+/u;

function classifyErrorMessage(message: string, exitCode: CliExitCode): OcrErrorDetails | undefined {
  const n = message.toLowerCase();
  if (
    n.startsWith('invalid json schema') || n.startsWith('invalid json in schema')
    || n.startsWith('custom schema') || n.startsWith('schema path is not a file')
    || n.startsWith('schema exceeds') || n.startsWith('schema nesting exceeds')
    || n.includes('json schema keyword') || n.includes('"$ref" must reference this schema document')
  ) return detail('SCHEMA_INVALID', 'schema', false);
  if (n.includes(GEMINI_PER_REQUEST_LIMIT_PHRASE)) return OUTPUT_TRUNCATED_PER_REQUEST_DETAILS;
  if (n.includes('reached the output token limit')) return OUTPUT_TRUNCATED_DETAILS;
  if (n.includes('input does not exist')) return detail('INPUT_NOT_FOUND', 'input', false);
  if (
    n.includes('unsupported document') || n.includes('unsupported mime')
    || n.includes('does not match its declared type') || n.includes('is empty')
    || n.includes('no supported documents') || n.includes('exceeding --max-files')
    || n.includes('exceeding --max-total-mb') || PAGE_LIMIT_PATTERN.test(n)
  ) return detail('INPUT_INVALID', 'input', false);
  if (n.includes('api key is missing') || (n.includes('requires') && n.includes('gateway authentication'))) {
    return detail('AUTH_MISSING', 'authentication', false);
  }
  if (n.includes('output already exists') || n.includes('output path collision') || n.includes('batch output directory is already in use')) {
    return detail('OUTPUT_CONFLICT', 'output', false);
  }
  if (n.includes('timed out') || n.includes('timeout')) return detail('TIMEOUT', 'limit', true);
  if (n.includes('cost') && n.includes('limit')) return detail('COST_LIMIT', 'limit', false);
  if (n.includes('rate limit') || n.includes('429')) return detail('RATE_LIMITED', 'provider', true);
  if (n.includes('interrupted') || n.includes('cancelled') || isSignalExitCode(exitCode)) return detail('CANCELLED', 'cancelled', true);
  return undefined;
}

function classifyKnownError(error: unknown, exitCode: CliExitCode): OcrErrorDetails | undefined {
  for (const current of walkErrorChain(error, 8)) {
    if (current instanceof CliExitError) {
      return { code: current.code, category: current.category, retryable: current.retryable, hint: current.hint };
    }
    const name = recordValue(current, 'name');
    const providerError = name === 'ProviderApiError';
    const status = numericStatus(current);
    const code = normalizedErrorCode(current);

    if (name === 'ProviderCostLimitError') return detail('COST_LIMIT', 'limit', false);
    if (name === 'TimeoutError') return detail('TIMEOUT', 'limit', true);
    if (name === 'AbortError') return detail('CANCELLED', 'cancelled', true);
    if (current instanceof TypeError && /\b(?:fetch|network(?: request)?) failed\b|\bsocket (?:closed|hang up)\b/iu.test(current.message)) {
      return detail('PROVIDER_FAILURE', 'provider', true, 'Retry with backoff after the transient network failure.');
    }

    if (name === 'OcrError') {
      const ocrType = recordValue(current, 'type');
      if (ocrType === 'API_KEY_MISSING') return detail('AUTH_MISSING', 'authentication', false);
      if (ocrType === 'SCHEMA_INVALID') return PROVIDER_SUBJECT_DETAILS['response-schema'];
      if (ocrType === 'OUTPUT_INVALID') return OUTPUT_INVALID_DETAILS;
    }

    if (code && REFUSAL_CODES.has(code)) {
      return detail('PROVIDER_FAILURE', 'provider', false, 'The model declined to process this document; review its refusal message, then adjust the instructions or use a different model.');
    }
    if (code && AUTH_INVALID_CODES.has(code)) return detail('AUTH_INVALID', 'authentication', false);
    if (code && PERMISSION_CODES.has(code)) return detail('PERMISSION_DENIED', 'authorization', false);
    if (isTransientBudgetProviderError(current)) {
      return detail('RATE_LIMITED', 'provider', true, 'Retry after the provider\'s Retry-After delay, once in-flight requests settle, or lower request concurrency.');
    }
    if (isQuotaExhaustedError(current) || code === 'EXCEEDED_CURRENT_QUOTA_ERROR') {
      return detail('RATE_LIMITED', 'provider', false, 'Check the provider account balance and quota before retrying.');
    }
    if (code && RATE_LIMIT_CODES.has(code)) return detail('RATE_LIMITED', 'provider', true);
    if (code === 'DEADLINE_EXCEEDED' || code === 'TIMEOUT') return detail('TIMEOUT', 'limit', true);
    if (code === 'CANCELLED') return detail('CANCELLED', 'cancelled', true);
    if (code && TRANSIENT_SERVER_CODES.has(code)) {
      return detail('PROVIDER_FAILURE', 'provider', true, 'Retry with backoff; the provider reported a transient server failure.');
    }
    if (code && BAD_IMAGE_CODES.has(code)) {
      return detail('INPUT_INVALID', 'input', false, 'Use a supported image format and size for the selected provider.');
    }

    if (providerError || status !== undefined) {
      if (status === 401 || (status === 400 && invalidCredentialMessage(current))) return detail('AUTH_INVALID', 'authentication', false);
      if (status === 403) return detail('PERMISSION_DENIED', 'authorization', false);
      if (status === 408 || status === 504) return detail('TIMEOUT', 'limit', true);
      if (status === 429) return detail('RATE_LIMITED', 'provider', true);
      if (status !== undefined && status >= 500) {
        return detail('PROVIDER_FAILURE', 'provider', true, 'Retry with backoff; the provider reported a transient server failure.');
      }
      if (status === 409) return detail('PROVIDER_FAILURE', 'provider', true, 'Retry with backoff after the provider conflict.');
      const payload = providerPayloadOf(current);
      const subject = payload ? providerErrorSubject(payload) : undefined;
      if (subject) return PROVIDER_SUBJECT_DETAILS[subject];
      if (providerError && recordValue(current, 'message') !== undefined) {
        const msg = String(recordValue(current, 'message')).toLowerCase();
        if (msg.includes(GEMINI_PER_REQUEST_LIMIT_PHRASE)) return OUTPUT_TRUNCATED_PER_REQUEST_DETAILS;
        if (msg.includes('reached the output token limit')) return OUTPUT_TRUNCATED_DETAILS;
      }
      if (providerError) {
        return detail('PROVIDER_FAILURE', 'provider', false, 'The provider rejected this request; fix what its message names before retrying the same call.');
      }
    }

    const sys = recordValue(current, 'code');
    if (sys === 'EEXIST') return detail('OUTPUT_CONFLICT', 'output', false);
    if (sys === 'ETIMEDOUT') return detail('TIMEOUT', 'limit', true);
    if (sys === 'ECONNRESET' || sys === 'EAI_AGAIN') {
      return detail('PROVIDER_FAILURE', 'provider', true, 'Retry with backoff after the transient network failure.');
    }
    if (sys === 'ENOENT') return detail('INPUT_NOT_FOUND', 'input', false, 'Check the referenced path and working directory.');
    if (sys === 'EISDIR') return detail('INPUT_INVALID', 'input', false, 'Point the option at a file rather than a directory.');
    if (sys === 'EACCES' || sys === 'EPERM') {
      return detail('PERMISSION_DENIED', 'authorization', false, 'Check filesystem permissions for the referenced path.');
    }
  }
  return isSignalExitCode(exitCode) ? defaultErrorDetails(exitCode) : undefined;
}

export class CliExitError extends Error {
  readonly code: OcrErrorCode;
  readonly category: OcrErrorCategory;
  readonly retryable: boolean;
  readonly hint: string;

  constructor(message: string, readonly exitCode: CliExitCode, options: CliExitErrorOptions = {}) {
    super(message, options);
    this.name = 'CliExitError';
    const fallback = defaultErrorDetails(exitCode);
    this.code = options.code ?? fallback.code;
    this.category = options.category ?? fallback.category;
    this.retryable = options.retryable ?? fallback.retryable;
    this.hint = options.hint ?? DEFAULT_ERROR_HINTS[this.code];
  }
}

export function batchMetadataError(message: string): CliExitError {
  return new CliExitError(message, 2, {
    code: 'INPUT_INVALID',
    category: 'input',
    retryable: false,
    hint: 'This directory\'s batch metadata is missing fields this release requires, or was written by a different tool. '
      + 'Re-run the extraction into a fresh output directory.',
  });
}

function nonEmptyMessage(message: string, error: unknown, code: OcrErrorCode): string {
  if (message.trim()) return message;
  let status: number | undefined;
  let thrower: string | undefined;
  for (const current of walkErrorChain(error, 8)) {
    status ??= numericStatus(current);
    const name = recordValue(current, 'name');
    if (typeof name === 'string' && name) thrower = name;
  }
  return status !== undefined ? `Provider request failed with HTTP ${status}` : `${thrower ?? 'Error'} with no message (${code})`;
}

export function asCliExitError(error: unknown, exitCode: CliExitCode): CliExitError {
  if (error instanceof CliExitError) {
    const redacted = nonEmptyMessage(redactSensitiveErrorText(error.message), error, error.code);
    return redacted === error.message ? error : new CliExitError(redacted, error.exitCode, {
      cause: error, code: error.code, category: error.category, retryable: error.retryable, hint: error.hint,
    });
  }
  const rawMessage = error instanceof Error ? error.message : String(error);
  const payload = providerErrorPayloadOf(error);
  const message = redactSensitiveErrorText(
    (payload ? renderProviderErrorPayload(payload) : undefined) ?? providerErrorMessage(rawMessage),
  );
  const classified = classifyKnownError(error, exitCode)
    ?? classifyErrorMessage(message, exitCode)
    ?? defaultErrorDetails(exitCode);
  return new CliExitError(nonEmptyMessage(message, error, classified.code), exitCode, { cause: error, ...classified });
}

export interface CliBatchOutcome {
  total: number;
  succeeded: number;
  partial: number;
  failed: number;
  skipped: number;
  costLimitReached: boolean;
}

export const cliBatchExitCode = (outcome: CliBatchOutcome): 0 | 1 =>
  (outcome.costLimitReached || outcome.partial > 0 || outcome.failed > 0 ? 1 : 0);

export const cliRunStatusExitCode = (status: string): 0 | 1 =>
  (status === 'succeeded' || status === 'validated' ? 0 : 1);

export const cliExitCode = (error: unknown): CliExitCode =>
  (error instanceof CliExitError ? error.exitCode : 2);

export function ocrErrorPayload(error: unknown, fallbackExitCode: CliExitCode = 2): OcrErrorPayload {
  const typed = asCliExitError(error, fallbackExitCode);
  return { code: typed.code, category: typed.category, message: typed.message, retryable: typed.retryable, hint: typed.hint };
}

export function renderCliError(error: unknown, binaryName: string): string {
  const payload = ocrErrorPayload(error, cliExitCode(error));
  const lines = [`${binaryName}: [${payload.code}] ${payload.message}`];
  if (payload.hint) lines.push(`${binaryName}: hint: ${payload.hint}`);
  return `${lines.join('\n')}\n`;
}

export const cliSignalExitCode = (signal: CliInterruptSignal): 130 | 141 | 143 =>
  (signal === 'SIGINT' ? 130 : signal === 'SIGPIPE' ? 141 : 143);
