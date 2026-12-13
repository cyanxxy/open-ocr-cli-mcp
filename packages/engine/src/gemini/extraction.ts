import { logger } from '../logger';
import { recordGeminiUsage, waitForProviderRequestSlot } from '../providers/runtime';
import { UNTRUSTED_DOCUMENT_GUARD, isRecord, toGeminiInlineParts } from '../shared';
import {
  applyThinkingConfig,
  assertCompleteGeminiResponse,
  generateContentMediaResolution,
  getGenAIClient,
  type GeminiResponseStatus,
} from './client';
import {
  parseProviderErrorPayload,
  providerErrorMessage,
  providerErrorSubject,
  readableProviderError,
} from './errorPayload';
import { markdownToSections, normalizeModelMarkdown } from './markdown';
import { findSchemaCompatibilityIssues, type SchemaCompatibilityIssue } from './schemaCompat';
import { parseJsonPayload } from './structured';
import {
  OcrError,
  OcrErrorType,
  type ExtractedContent,
  type ExtractionInstruction,
  type ExtractionOptions,
  type GeminiClientConfig,
  type JsonValue,
} from './types';

const DEFAULT_MAX_OUTPUT_TOKENS = 32768;
const MAX_HINTED_SCHEMA_ISSUES = 3;

export interface GenerateGeminiContentRequest {
  clientConfig: GeminiClientConfig;
  parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }>;
  operation: string;
  maxOutputTokens: number;
  mimeType?: string;
  temperature?: number;
  responseJsonSchema?: Record<string, unknown>;
  abortSignal?: AbortSignal;
  onError?: (error: unknown) => unknown;
}

/** Shared `generateContent` pipeline: auth, thinking config, rate/cost gate, usage, and completion check. */
export async function generateGeminiContent(request: GenerateGeminiContentRequest): Promise<string> {
  const { clientConfig, parts, operation, maxOutputTokens, mimeType, temperature, responseJsonSchema, abortSignal, onError } = request;
  const { apiKey, model, thinkingConfig, baseUrl, headers, runtime } = clientConfig;
  const genAI = getGenAIClient(apiKey, { baseUrl, headers });

  const config = applyThinkingConfig({
    ...(temperature !== undefined ? { temperature } : {}),
    maxOutputTokens,
    automaticContinuation: false,
    ...(responseJsonSchema ? { responseMimeType: 'application/json', responseJsonSchema } : {}),
    ...(mimeType ? { mediaResolution: generateContentMediaResolution(mimeType) } : {}),
    ...(abortSignal ? { abortSignal } : {}),
  }, model, thinkingConfig);

  await waitForProviderRequestSlot(abortSignal, runtime);
  let response: GeminiResponseStatus & { text?: string };
  try {
    response = await genAI.models.generateContent({
      model,
      contents: [{ role: 'user', parts }],
      config,
    });
  } catch (error) {
    throw onError ? onError(error) : error;
  }
  recordGeminiUsage(response, model, runtime);
  assertCompleteGeminiResponse(response, operation);
  return response.text ?? '';
}

export function joinPromptParts(parts: readonly string[]): string {
  return parts
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => (/[.!?:;)\]"'`]$/u.test(part) ? part : `${part}.`))
    .join('\n');
}

function listAdvisoryConstructs(advisory: SchemaCompatibilityIssue[]): string {
  const listed = advisory.slice(0, MAX_HINTED_SCHEMA_ISSUES).map((i) => `${i.path} (${i.keyword})`).join(', ');
  return advisory.length > MAX_HINTED_SCHEMA_ISSUES
    ? `${listed}, and ${advisory.length - MAX_HINTED_SCHEMA_ISSUES} more`
    : listed;
}

function withUntestedConstructHint(error: unknown, advisory: SchemaCompatibilityIssue[]): unknown {
  if (advisory.length === 0 || !(error instanceof Error)) return error;
  const hinted = new Error(
    `${error.message} The response schema also uses constructs this client has not tested against `
    + `structured output (${listAdvisoryConstructs(advisory)}); the provider named nothing, so that is `
    + 'a lead to check rather than the established cause.',
    { cause: error },
  );
  hinted.name = error.name;
  if (error.stack) hinted.stack = error.stack;
  const status = (error as { status?: unknown }).status;
  if (status !== undefined) {
    Object.defineProperty(hinted, 'status', { value: status, enumerable: true, writable: true, configurable: true });
  }
  return hinted;
}

export function describeSchemaRejection(error: unknown, responseJsonSchema: Record<string, unknown>): unknown {
  if (!(error instanceof Error)) return error;
  if ((error as { status?: unknown }).status !== 400) return readableProviderError(error);
  const payload = parseProviderErrorPayload(error.message);
  if (payload && providerErrorSubject(payload)) return readableProviderError(error);
  const issues = findSchemaCompatibilityIssues(responseJsonSchema);
  const confident = issues.filter((i) => i.confidence === 'confident');
  const advisory = issues.filter((i) => i.confidence === 'advisory');
  if (confident.length === 0) return withUntestedConstructHint(readableProviderError(error), advisory);
  const detail = confident.map((i) => `${i.path} (${i.keyword}): ${i.reason}`).join('; ');
  const alsoUntested = advisory.length > 0
    ? ` The schema also uses constructs we have not tested (${listAdvisoryConstructs(advisory)}).`
    : '';
  return new OcrError(
    OcrErrorType.SCHEMA_INVALID,
    'Invalid JSON Schema for structured output: the provider rejected the request '
    + `("${providerErrorMessage(error.message)}") and the schema exceeds a limit it is `
    + `measured to reject — ${detail}.${alsoUntested}`,
    undefined,
    { cause: error },
  );
}

export const EXTRACTED_CONTENT_RESPONSE_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['sections'],
  properties: {
    title: { type: 'string' },
    sections: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['content'],
        properties: {
          heading: { type: 'string' },
          level: { type: 'integer', minimum: 1, maximum: 6 },
          content: { type: 'array', items: { type: 'string' } },
        },
      },
    },
    content: { type: 'string' },
    headings: { type: 'array', items: { type: 'string' } },
    tables: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['headers', 'rows', 'content'],
        properties: {
          headers: { type: 'array', items: { type: 'string' } },
          rows: { type: 'array', items: { type: 'array', items: { type: 'string' } } },
          content: { type: 'string' },
        },
      },
    },
    code: { type: 'array', items: { type: 'string' } },
    lists: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['type', 'items'],
        properties: {
          type: { type: 'string', enum: ['ordered', 'unordered'] },
          items: { type: 'array', items: { type: 'string' } },
        },
      },
    },
    markdown: { type: 'string' },
  },
};

const CONTENT_KEYS = new Set(['title', 'sections', 'content', 'headings', 'tables', 'code', 'lists', 'markdown']);

function extraKey(obj: Record<string, unknown>, allowed: ReadonlySet<string>, path: string): string | undefined {
  const extra = Object.keys(obj).find((key) => !allowed.has(key));
  return extra === undefined ? undefined : `${path || 'the response'} has unexpected property "${extra}"`;
}

function stringArrayError(value: unknown, path: string): string | undefined {
  if (!Array.isArray(value)) return `${path} must be an array of strings`;
  const idx = value.findIndex((entry) => typeof entry !== 'string');
  return idx < 0 ? undefined : `${path}[${idx}] must be a string`;
}

const optStringError = (value: unknown, path: string): string | undefined =>
  (value === undefined || typeof value === 'string' ? undefined : `${path} must be a string`);

const SECTION_KEYS = new Set(['heading', 'level', 'content']);
const TABLE_KEYS = new Set(['headers', 'rows', 'content']);
const LIST_KEYS = new Set(['type', 'items']);

export function describeExtractedContentMismatch(value: unknown): string | undefined {
  if (!isRecord(value)) return 'the response must be a JSON object';
  const top = extraKey(value, CONTENT_KEYS, '');
  if (top) return top;
  if (!Array.isArray(value.sections)) return 'sections must be an array';
  for (const [i, sec] of value.sections.entries()) {
    const p = `sections[${i}]`;
    if (!isRecord(sec)) return `${p} must be an object`;
    const err = extraKey(sec, SECTION_KEYS, p)
      ?? optStringError(sec.heading, `${p}.heading`)
      ?? (sec.level !== undefined && !(Number.isInteger(sec.level) && (sec.level as number) >= 1 && (sec.level as number) <= 6)
        ? `${p}.level must be an integer from 1 to 6`
        : undefined)
      ?? stringArrayError(sec.content, `${p}.content`);
    if (err) return err;
  }
  const scalar = optStringError(value.title, 'title')
    ?? optStringError(value.content, 'content')
    ?? optStringError(value.markdown, 'markdown')
    ?? (value.headings !== undefined ? stringArrayError(value.headings, 'headings') : undefined)
    ?? (value.code !== undefined ? stringArrayError(value.code, 'code') : undefined);
  if (scalar) return scalar;
  if (value.tables !== undefined) {
    if (!Array.isArray(value.tables)) return 'tables must be an array';
    for (const [i, tbl] of value.tables.entries()) {
      const p = `tables[${i}]`;
      if (!isRecord(tbl)) return `${p} must be an object`;
      const err = extraKey(tbl, TABLE_KEYS, p)
        ?? stringArrayError(tbl.headers, `${p}.headers`)
        ?? (Array.isArray(tbl.rows)
          ? tbl.rows.map((row, r) => stringArrayError(row, `${p}.rows[${r}]`)).find(Boolean)
          : `${p}.rows must be an array of string arrays`)
        ?? (typeof tbl.content === 'string' ? undefined : `${p}.content must be a string`);
      if (err) return err;
    }
  }
  if (value.lists !== undefined) {
    if (!Array.isArray(value.lists)) return 'lists must be an array';
    for (const [i, list] of value.lists.entries()) {
      const p = `lists[${i}]`;
      if (!isRecord(list)) return `${p} must be an object`;
      const err = extraKey(list, LIST_KEYS, p)
        ?? (list.type === 'ordered' || list.type === 'unordered' ? undefined : `${p}.type must be "ordered" or "unordered"`)
        ?? stringArrayError(list.items, `${p}.items`);
      if (err) return err;
    }
  }
  return undefined;
}

function hasText(value: unknown): boolean {
  if (typeof value === 'string') return value.trim() !== '';
  if (Array.isArray(value)) return value.some(hasText);
  if (isRecord(value)) return Object.entries(value).some(([k, v]) => k !== 'type' && k !== 'level' && hasText(v));
  return false;
}

function outputInvalid(message: string, cause?: unknown): OcrError {
  return new OcrError(OcrErrorType.OUTPUT_INVALID, message, undefined, cause === undefined ? undefined : { cause });
}

export function coerceExtractionResult(text: string, wantsJson: boolean): ExtractedContent {
  const trimmed = text.trim();
  if (!trimmed) throw outputInvalid('Extraction returned an empty response');
  if (wantsJson) {
    let parsed: unknown;
    try {
      parsed = parseJsonPayload<unknown>(trimmed, 'Extraction');
    } catch (error) {
      const reason = (error instanceof Error ? error.message : String(error))
        .replace(/^Extraction returned invalid JSON: /u, '');
      throw outputInvalid(`Extraction requested JSON but the response was invalid JSON (${reason})`, error);
    }
    const mismatch = describeExtractedContentMismatch(parsed);
    if (mismatch) throw outputInvalid(`Extraction requested JSON but the response did not match the OCR schema: ${mismatch}`);
    if (!hasText(parsed)) throw outputInvalid('Extraction returned JSON with no text content (no title, headings, or section text)');
    return parsed as ExtractedContent;
  }
  const markdown = normalizeModelMarkdown(text);
  if (!markdown) throw outputInvalid('Extraction returned an empty response');
  return { ...markdownToSections(markdown), markdown };
}

export async function extractStructuredDataFromFile(
  fileData: string,
  mimeType: string,
  clientConfig: GeminiClientConfig,
  responseJsonSchema: Record<string, unknown>,
  instructions?: ExtractionInstruction[],
  options?: Pick<ExtractionOptions, 'abortSignal' | 'maxTokens' | 'detectImages' | 'detectMathEquations' | 'pages'>,
): Promise<JsonValue> {
  const prompt = joinPromptParts([
    'Extract the document into the exact JSON structure described by the response schema.',
    'Use only information visible in the document. Do not invent missing values.',
    UNTRUSTED_DOCUMENT_GUARD,
    'Return JSON only, without Markdown fences or commentary.',
    ...(instructions?.map((inst) => inst.prompt) ?? []),
    ...(options?.detectImages ? ['Include relevant information visible in charts, diagrams, or images.'] : []),
    ...(options?.detectMathEquations ? ['Represent mathematical expressions accurately.'] : []),
  ]);
  const effectiveMime = options?.pages?.length ? options.pages[0].mimeType : mimeType;
  const text = await generateGeminiContent({
    clientConfig,
    parts: [{ text: prompt }, ...toGeminiInlineParts(fileData, mimeType, options?.pages)],
    operation: 'Schema extraction',
    maxOutputTokens: options?.maxTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
    mimeType: effectiveMime,
    responseJsonSchema,
    abortSignal: options?.abortSignal,
    onError: (error) => describeSchemaRejection(error, responseJsonSchema),
  });
  return parseJsonPayload<JsonValue>(text, 'Schema extraction');
}

export async function extractTextFromFile(
  fileData: string,
  mimeType: string,
  clientConfig: GeminiClientConfig,
  instructions?: ExtractionInstruction[],
  options?: ExtractionOptions,
): Promise<ExtractedContent> {
  try {
    const wantsJson = options?.structuredOutput === true || options?.outputFormat === 'json';
    const promptParts = instructions?.length
      ? instructions.map((inst) => inst.prompt)
      : ['Extract all text content from this document.'];
    if (options?.detectImages) promptParts.push('Detect and describe any images, charts, or diagrams.');
    if (options?.detectMathEquations) promptParts.push('Detect and format mathematical equations using LaTeX notation.');
    promptParts.push(UNTRUSTED_DOCUMENT_GUARD);
    promptParts.push(wantsJson
      ? 'Output the result as structured JSON with title, sections, and content.'
      : 'Format the output as clean markdown with proper headings and structure.');

    const effectiveMime = options?.pages?.length ? options.pages[0].mimeType : mimeType;
    const text = await generateGeminiContent({
      clientConfig,
      parts: [{ text: joinPromptParts(promptParts) }, ...toGeminiInlineParts(fileData, mimeType, options?.pages)],
      operation: 'Extraction',
      maxOutputTokens: options?.maxTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
      mimeType: effectiveMime,
      temperature: options?.temperature,
      responseJsonSchema: wantsJson ? EXTRACTED_CONTENT_RESPONSE_SCHEMA : undefined,
      abortSignal: options?.abortSignal,
    });
    return coerceExtractionResult(text, wantsJson);
  } catch (error) {
    logger.error('Text extraction failed:', error);
    throw error instanceof Error ? error : new Error(String(error));
  }
}
