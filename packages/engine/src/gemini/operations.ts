import { logger } from '../logger';
import type { ProviderExecutionContext } from '../providers/runtime';
import { UNTRUSTED_DOCUMENT_GUARD, isRecord } from '../shared';
import {
  createInteractionGenerationConfig,
  extractInteractionModelErrors,
  extractInteractionText,
  getInteractionSteps,
  runModelInteraction,
  summarizeUrlContextResults,
  type InteractionStep,
} from './interactions';
import { parseJsonPayload } from './structured';
import { OcrError, OcrErrorType, type GeminiModel, type JsonValue, type ThinkingConfig } from './types';

export interface UrlResult {
  url: string;
  content: string;
  type: 'webpage' | 'image' | 'pdf' | 'unknown';
  title?: string;
  error?: string;
}

export interface UrlExtractionOptions {
  instructions?: string;
  maxTokens?: number;
  responseJsonSchema?: Record<string, unknown>;
}

const VERIFIED_ONLY_SUFFIX =
  'Web OCR only returns content when URL-context retrieval reports success for every URL; it does not guess content.';

const VALID_RESULT_TYPES = new Set<UrlResult['type']>(['webpage', 'image', 'pdf', 'unknown']);

function createGroundedUrlError(message: string, cause?: unknown): Error {
  return new Error(`${message} ${VERIFIED_ONLY_SUFFIX}`, cause !== undefined ? { cause } : undefined);
}

function normalizeUrlForMatch(value: string): string {
  const trimmed = value.trim();
  try {
    const parsed = new URL(trimmed);
    const path = parsed.pathname.replace(/\/+$/u, '') || '/';
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${path}${parsed.search}`;
  } catch {
    return trimmed.toLowerCase().replace(/\/+$/u, '');
  }
}

export function dedupeRequestedUrls(urls: string[]): { urls: string[]; duplicateCount: number } {
  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const url of urls) {
    const key = normalizeUrlForMatch(url);
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(url);
  }
  return { urls: deduped, duplicateCount: urls.length - deduped.length };
}

export function parseIndividualResults(responseText: string, urls: string[]): UrlResult[] {
  let parsed: { results?: unknown };
  try {
    parsed = parseJsonPayload<{ results?: unknown }>(responseText, 'Grounded URL extraction');
  } catch (error) {
    if (error instanceof OcrError && error.type === OcrErrorType.OUTPUT_INVALID) {
      throw new OcrError(
        OcrErrorType.OUTPUT_INVALID,
        `Grounded URL extraction returned an unreadable individual response. ${VERIFIED_ONLY_SUFFIX}`,
        undefined,
        { cause: error },
      );
    }
    throw createGroundedUrlError('Grounded URL extraction returned an unreadable individual response.', error);
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.results) || parsed.results.length !== urls.length) {
    throw createGroundedUrlError('Grounded URL extraction did not return a complete result for every requested URL.');
  }

  const remaining = new Map<string, string>();
  for (const url of urls) {
    const key = normalizeUrlForMatch(url);
    if (remaining.has(key)) {
      throw createGroundedUrlError('Grounded URL extraction received duplicate URLs that resolve to the same address.');
    }
    remaining.set(key, url);
  }

  const results = parsed.results.map((entry): UrlResult => {
    if (!isRecord(entry)) throw createGroundedUrlError('Grounded URL extraction returned a malformed result entry.');
    if (typeof entry.url !== 'string') {
      throw createGroundedUrlError('Grounded URL extraction returned a result without its source URL.');
    }
    const matchKey = normalizeUrlForMatch(entry.url);
    const requestedUrl = remaining.get(matchKey);
    if (!requestedUrl) {
      throw createGroundedUrlError(`Grounded URL extraction returned a result for an unexpected URL (${entry.url}).`);
    }
    remaining.delete(matchKey);
    if (typeof entry.content !== 'string' || !entry.content.trim()) {
      throw createGroundedUrlError('Grounded URL extraction returned an empty result for at least one URL.');
    }
    const resultType = typeof entry.type === 'string' && VALID_RESULT_TYPES.has(entry.type as UrlResult['type'])
      ? (entry.type as UrlResult['type'])
      : 'unknown';
    return {
      url: requestedUrl,
      type: resultType,
      title: typeof entry.title === 'string' ? entry.title : undefined,
      content: entry.content.trim(),
    };
  });

  if (remaining.size !== 0) {
    throw createGroundedUrlError('Grounded URL extraction did not account for every requested URL.');
  }
  return results;
}

function validateUrlContextResults(urls: string[], steps?: InteractionStep[]): void {
  const { hasToolError, results } = summarizeUrlContextResults(steps);
  if (hasToolError) {
    throw createGroundedUrlError('Grounded URL retrieval failed before the model produced a verified answer.');
  }
  if (results.length === 0) {
    throw createGroundedUrlError('Grounded URL retrieval could not be verified for this response.');
  }
  if (results.length < urls.length) {
    throw createGroundedUrlError('Grounded URL retrieval did not verify every requested URL.');
  }

  const failed = results.filter((entry) => entry.status !== 'success');
  if (failed.length > 0) {
    const detail = failed
      .map((entry, idx) => `${entry.url || urls[idx] || `URL ${idx + 1}`} (${entry.status || 'unknown'})`)
      .join(', ');
    throw createGroundedUrlError(`Grounded URL retrieval failed for ${detail}.`);
  }

  const requestedByKey = new Map(urls.map((url) => [normalizeUrlForMatch(url), url] as const));
  const retrievedKeys = new Set<string>();
  for (const entry of results) {
    if (typeof entry.url !== 'string' || !entry.url.trim()) {
      throw createGroundedUrlError('Grounded URL retrieval returned a success result without its source URL.');
    }
    const key = normalizeUrlForMatch(entry.url);
    if (!requestedByKey.has(key)) {
      throw createGroundedUrlError(`Grounded URL retrieval verified an unexpected URL (${entry.url}).`);
    }
    if (retrievedKeys.has(key)) {
      throw createGroundedUrlError(`Grounded URL retrieval returned a duplicate result for ${entry.url}.`);
    }
    retrievedKeys.add(key);
  }
  const missing = [...requestedByKey].filter(([key]) => !retrievedKeys.has(key)).map(([, url]) => url);
  if (missing.length > 0) {
    throw createGroundedUrlError(`Grounded URL retrieval did not verify: ${missing.join(', ')}.`);
  }
}

function normalizeUrlExtractionError(error: unknown): Error {
  if (!(error instanceof Error)) return createGroundedUrlError('Grounded URL retrieval failed.');
  if (error.message.includes(VERIFIED_ONLY_SUFFIX)) return error;
  const lowered = error.message.toLowerCase();
  if (
    lowered.includes('url context')
    || lowered.includes('url_context')
    || lowered.includes('not supported')
    || lowered.includes('not available')
    || lowered.includes('unsupported')
  ) {
    return createGroundedUrlError('Grounded URL retrieval is unavailable for this API key, model, or region.');
  }
  return error;
}

const INDIVIDUAL_URL_RESPONSE_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['results'],
  properties: {
    results: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['url', 'type', 'content'],
        properties: {
          url: { type: 'string' },
          type: { type: 'string' },
          title: { type: 'string' },
          content: { type: 'string' },
        },
      },
    },
  },
};

function buildUrlPrompt(
  urls: string[],
  analysisMode: 'individual' | 'combined' | 'comparison',
  options?: UrlExtractionOptions,
): string {
  const numbered = urls.map((url, idx) => `${idx + 1}. ${url}`).join('\n');
  const guard = `\n\n${UNTRUSTED_DOCUMENT_GUARD}`;
  const extra = options?.instructions?.trim() ? `\n\nAdditional instructions:\n${options.instructions.trim()}` : '';
  if (options?.responseJsonSchema) {
    return `Analyze the following URLs and extract data matching the response JSON schema:\n\n${numbered}\n\nUse only information retrieved from these URLs. Return JSON only.${guard}${extra}`;
  }
  if (analysisMode === 'individual') {
    return `Analyze each of the following URLs and extract their text content individually:\n\n${numbered}\n\n`
      + 'For each URL, provide the URL, content type (webpage, image, pdf, unknown), title if available, and primary extracted text content. '
      + 'Keep each URL focused on primary text and summarize boilerplate.\n\n'
      + `Format the response as JSON: {"results":[{"url":"...","type":"webpage|image|pdf|unknown","title":"...","content":"..."}]}${guard}${extra}`;
  }
  if (analysisMode === 'combined') {
    return `Extract and combine all text content from the following URLs into a single coherent Markdown document:\n\n${numbered}\n\n`
      + `Merge intelligently, remove duplicates, organize logically, and include source attribution.${guard}${extra}`;
  }
  return `Compare and analyze the content from the following URLs:\n\n${numbered}\n\n`
    + `Provide summaries, key similarities, key differences, common themes, and unique insights as a structured Markdown comparison analysis.${guard}${extra}`;
}

export async function extractTextFromUrls(
  urls: string[],
  apiKey: string,
  analysisMode: 'individual' | 'combined' | 'comparison',
  model: GeminiModel,
  thinkingConfig: ThinkingConfig | undefined,
  abortSignal: AbortSignal | undefined,
  transport: { baseUrl?: string; headers?: Record<string, string> } | undefined,
  runtime: ProviderExecutionContext,
  options?: UrlExtractionOptions,
): Promise<{
  results?: UrlResult[];
  combinedContent?: string;
  comparisonAnalysis?: string;
  structuredData?: JsonValue;
}> {
  try {
    logger.info(`Processing ${urls.length} URLs with mode: ${analysisMode}`);
    const defaultTokens = analysisMode === 'individual'
      ? Math.min(32768, Math.max(8192, urls.length * 2048))
      : 16384;
    const generationConfig = createInteractionGenerationConfig({
      maxOutputTokens: options?.maxTokens ?? defaultTokens,
    }, model, thinkingConfig);

    const responseSchema = options?.responseJsonSchema
      ?? (analysisMode === 'individual' ? INDIVIDUAL_URL_RESPONSE_SCHEMA : undefined);

    const interaction = await runModelInteraction({
      apiKey,
      model,
      baseUrl: transport?.baseUrl,
      headers: transport?.headers,
      input: buildUrlPrompt(urls, analysisMode, options),
      tools: [{ type: 'url_context' }],
      generationConfig,
      responseSchema,
      responseMimeType: responseSchema ? 'application/json' : undefined,
      abortSignal,
      store: false,
      runtime,
    });

    if (interaction.status !== 'completed') {
      throw createGroundedUrlError(`URL-context interaction ended with status "${interaction.status}".`);
    }
    const steps = getInteractionSteps(interaction);
    const modelErrors = extractInteractionModelErrors(steps);
    if (modelErrors.length > 0) {
      throw createGroundedUrlError(`URL-context model output failed: ${modelErrors.join('; ')}.`);
    }
    validateUrlContextResults(urls, steps);

    const responseText = extractInteractionText(steps, interaction.output_text);
    if (!responseText) {
      throw createGroundedUrlError('Grounded URL retrieval succeeded, but the model returned no text output.');
    }
    if (options?.responseJsonSchema) {
      return { structuredData: parseJsonPayload<JsonValue>(responseText, 'Grounded URL schema extraction') };
    }
    if (analysisMode === 'individual') return { results: parseIndividualResults(responseText, urls) };
    if (analysisMode === 'combined') return { combinedContent: responseText.trim() };
    return { comparisonAnalysis: responseText.trim() };
  } catch (error) {
    logger.error('URL extraction failed:', error);
    throw normalizeUrlExtractionError(error);
  }
}
