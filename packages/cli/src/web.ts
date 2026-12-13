import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import type { HtmlToTextOptions } from 'html-to-text';

import { FILE_CONSTRAINTS } from '@open-ocr/engine/constants';
import { dedupeRequestedUrls, extractTextFromUrls, parseIndividualResults, type UrlResult } from '@open-ocr/engine/gemini/operations';
import { parseJsonPayload } from '@open-ocr/engine/gemini/structured';
import type { GeminiModel, JsonValue } from '@open-ocr/engine/gemini/types';
import {
  createChatCompletion,
  documentContentParts,
  geminiRequestApiKey,
  providerDefaultBaseUrl,
  providerRequestHeaders,
  type OpenAIContentPart,
  type ProviderExecutionContext,
} from '@open-ocr/engine/providers';
import { UNTRUSTED_DOCUMENT_GUARD, abortReason } from '@open-ocr/engine/shared';
import { getUnsupportedUrls } from '@open-ocr/engine/urlValidation';
import { CliExitError } from './errors';
import { openRegularFile } from './fileBoundary';
import { bytesToBase64, sniffDocumentMimeType } from './inputs';
import { OcrJobService, type OcrJobServiceResult, type OcrJobServiceRuntime } from './ocrJobService';
import { assertProviderMediaTypeSupported } from './providerInputs';
import { runWithProviderRetries } from './providerRetries';
import { providerRuntimeConfig } from './providerRuntime';
import { assertCustomSchemaOutput } from './schema';
import { secureFetchPublicUrl } from './secureFetch';
import type { CliConfigFile, OcrArtifacts, ResolvedCliOptions, ResolvedInput } from './types';

export const WEB_ANALYSIS_MODES = ['individual', 'combined', 'comparison'] as const;
export type WebAnalysisMode = (typeof WEB_ANALYSIS_MODES)[number];
export type WebOutputFormat = 'markdown' | 'json';
export const WEB_TEXT_CONVERSION_TIMEOUT_MS = 15_000;

export interface WebExtractionResult {
  results?: UrlResult[];
  combinedContent?: string;
  comparisonAnalysis?: string;
  structuredData?: JsonValue;
}

const WEB_INPUT_MIME_TYPE = 'application/vnd.open-ocr.url-set+json';
const MAX_URL_LIST_BYTES = 1024 * 1024;
const KNOWN_MEDIA_TYPES = new Set<string>([
  ...FILE_CONSTRAINTS.SUPPORTED_IMAGE_MIME_TYPES,
  ...FILE_CONSTRAINTS.SUPPORTED_DOCUMENT_MIME_TYPES,
]);

const WEB_RESULTS_SCHEMA: Record<string, unknown> = {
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
          type: { type: 'string', enum: ['webpage', 'image', 'pdf', 'unknown'] },
          title: { type: 'string' },
          content: { type: 'string' },
        },
      },
    },
  },
};

const CONVERT_IN_WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
const { convert } = require(workerData.modulePath);
parentPort.postMessage(convert(workerData.html, workerData.options));
`;
let htmlToTextModulePath: string | undefined;

const webInputError = (message: string, hint: string, cause?: unknown): CliExitError =>
  new CliExitError(message, 2, { ...(cause === undefined ? {} : { cause }), code: 'INPUT_INVALID', category: 'input', retryable: false, hint });

function webInput(urls: string[], analysis: WebAnalysisMode): ResolvedInput {
  const encoded = new TextEncoder().encode(JSON.stringify({ analysis, urls }));
  const name = `web-${createHash('sha256').update(encoded).digest('hex').slice(0, 12)}.urls`;
  return { displayPath: urls.join(', '), relativePath: name, name, mimeType: WEB_INPUT_MIME_TYPE, size: encoded.byteLength, mtimeMs: 0, stdinBytes: encoded };
}

function webArtifacts(result: WebExtractionResult, analysis: WebAnalysisMode, hasCustomSchema: boolean): OcrArtifacts {
  if (hasCustomSchema && result.structuredData !== undefined) return { json: result.structuredData };
  return { markdown: renderWebResult(result, analysis, 'markdown'), json: result as JsonValue };
}

export async function runWebJob(
  urls: string[],
  analysis: WebAnalysisMode,
  options: ResolvedCliOptions,
  runtime: OcrJobServiceRuntime,
): Promise<OcrJobServiceResult> {
  const service = new OcrJobService({
    assertInputSupported: () => undefined,
    validateInput: () => Promise.resolve(),
    extractDocument: async (input, resolvedOptions, signal, _onStep, providerRuntime) => {
      if (input.mimeType !== WEB_INPUT_MIME_TYPE) throw new Error(`Unexpected Web OCR input type: ${input.mimeType}`);
      const extraction = await runWithProviderRetries(
        resolvedOptions,
        signal,
        (attemptSignal) => runWebExtraction(urls, analysis, resolvedOptions, attemptSignal, providerRuntime),
      );
      return {
        artifacts: webArtifacts(extraction.value, analysis, resolvedOptions.customSchema !== undefined),
        attempts: extraction.attempts,
      };
    },
  });
  return service.run([webInput(urls, analysis)], options, {
    ...runtime,
    deliveryMode: runtime.deliveryMode ?? (options.output ? 'reference' : 'inline'),
  });
}

export function webFileConfig(fileConfig: CliConfigFile): CliConfigFile {
  return {
    ...fileConfig,
    mode: 'simple',
    preset: undefined,
    schema: undefined,
    pages: undefined,
    format: fileConfig.format === 'json' ? 'json' : 'markdown',
  };
}

function isSvgDocument(text: string): boolean {
  let i = 0;
  const skipSpace = (): void => { while (i < text.length && /\s/u.test(text[i])) i += 1; };
  skipSpace();
  if (text.startsWith('<?xml', i)) {
    const end = text.indexOf('>', i);
    if (end === -1) return false;
    i = end + 1;
  }
  for (;;) {
    skipSpace();
    if (text.startsWith('<!--', i)) {
      const end = text.indexOf('-->', i + 4);
      if (end === -1) return false;
      i = end + 3;
    } else if (text.slice(i, i + 9).toUpperCase() === '<!DOCTYPE') {
      const end = text.indexOf('>', i);
      if (end === -1) return false;
      i = end + 1;
    } else break;
  }
  return text.slice(i, i + 4).toLowerCase() === '<svg' && /[\s/>]/u.test(text[i + 4] ?? '');
}

function convertHtmlOffThread(html: string, options: HtmlToTextOptions, signal: AbortSignal | undefined, timeoutMs: number): Promise<string> {
  signal?.throwIfAborted();
  htmlToTextModulePath ??= createRequire(import.meta.url).resolve('html-to-text');
  const worker = new Worker(CONVERT_IN_WORKER, {
    eval: true,
    workerData: { modulePath: htmlToTextModulePath, html, options },
    resourceLimits: { maxOldGenerationSizeMb: 1024, stackSizeMb: 16 },
    stdout: true,
  });
  worker.stdout.resume();
  const hint = 'Use a URL whose page is smaller or less deeply nested, or a supported image/PDF URL.';
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const finish = (outcome: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      void worker.terminate();
      outcome();
    };
    const onAbort = (): void => finish(() => reject(abortReason(signal)));
    const timer = setTimeout(() => finish(() => reject(webInputError(`URL response took longer than ${timeoutMs / 1000} seconds to convert to text`, hint))), timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    worker.once('message', (text: unknown) => finish(() => resolve(String(text))));
    worker.once('error', (error) => finish(() => reject(
      error instanceof RangeError ? webInputError('URL response is nested too deeply to convert to text', hint, error)
        : (error as NodeJS.ErrnoException).code === 'ERR_WORKER_OUT_OF_MEMORY' ? webInputError('URL response is too large to convert to text', hint, error)
        : error,
    )));
    worker.once('exit', (code) => finish(() => reject(webInputError(`URL response text conversion stopped unexpectedly (exit code ${code})`, hint))));
  });
}

export async function readableWebText(bytes: Uint8Array, contentType: string, signal?: AbortSignal, timeoutMs = WEB_TEXT_CONVERSION_TIMEOUT_MS): Promise<string> {
  const decoded = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  if (!contentType.includes('html') && !contentType.includes('xml')) return decoded;
  const svg = contentType === 'image/svg+xml' || isSvgDocument(decoded);
  const options: HtmlToTextOptions = {
    wordwrap: false,
    preserveNewlines: true,
    selectors: [
      { selector: 'script', format: 'skip' },
      { selector: 'style', format: 'skip' },
      { selector: 'noscript', format: 'skip' },
      ...(svg
        ? [{ selector: 'title', format: 'block' }, { selector: 'desc', format: 'block' }, { selector: 'text', format: 'block' }]
        : [{ selector: 'svg', format: 'skip' }]),
      { selector: 'img', format: 'skip' },
      { selector: 'a', options: { ignoreHref: true } },
    ],
  };
  const text = await convertHtmlOffThread(decoded, options, signal, timeoutMs);
  return text.replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ').replace(/\n\s*\n\s*\n+/g, '\n\n').trim();
}

const isTextualContentType = (ct: string): boolean =>
  ct.startsWith('text/') || ct === 'application/json' || ct === 'application/xml'
  || ct === 'application/xhtml+xml' || ct.endsWith('+json') || ct.endsWith('+xml');

function looksLikeUtf8Text(bytes: Uint8Array): boolean {
  const sample = bytes.subarray(0, 4096);
  let decoded: string;
  try {
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(sample, { stream: sample.byteLength < bytes.byteLength });
  } catch {
    return false;
  }
  if (decoded.includes('\0')) return false;
  let controls = 0;
  for (const ch of decoded) {
    const code = ch.charCodeAt(0);
    if (code < 0x20 && ch !== '\t' && ch !== '\n' && ch !== '\r' && ch !== '\f') controls += 1;
  }
  return controls <= Math.max(1, Math.floor(decoded.length / 100));
}

function fetchedContentType(declaredType: string, bytes: Uint8Array): string {
  const sniffed = sniffDocumentMimeType(bytes.subarray(0, 256));
  if (declaredType === 'application/octet-stream') {
    if (sniffed) return sniffed;
    if (looksLikeUtf8Text(bytes)) return 'text/plain';
    throw webInputError(`URL returned unsupported binary content (${declaredType})`, 'Use a textual webpage or a supported image/PDF URL.');
  }
  if (KNOWN_MEDIA_TYPES.has(declaredType) && sniffed !== declaredType) {
    throw webInputError(`URL response does not match its declared type (${declaredType})`, 'Use a URL whose media type matches its document bytes.');
  }
  if (isTextualContentType(declaredType)) {
    if (sniffed || !looksLikeUtf8Text(bytes)) {
      throw webInputError(
        `URL response does not contain plausible text for its declared type (${declaredType})`,
        'Use a textual UTF-8 webpage or a correctly typed supported image/PDF URL.',
      );
    }
    return declaredType;
  }
  if (!KNOWN_MEDIA_TYPES.has(declaredType)) {
    throw webInputError(`URL returned unsupported binary content (${declaredType})`, 'Use a textual webpage or a supported image/PDF URL.');
  }
  return declaredType;
}

function webPrompt(urls: string[], analysis: WebAnalysisMode, options: ResolvedCliOptions): string {
  const sources = urls.map((url, idx) => `${idx + 1}. ${url}`).join('\n');
  const extra = options.instructions.length > 0 ? [`Additional instructions:\n${options.instructions.join('\n')}`] : [];
  if (options.customSchema) {
    return [
      'Extract data matching the response JSON schema from the supplied sources.',
      'Use only information visible in the supplied sources. Return JSON only.',
      UNTRUSTED_DOCUMENT_GUARD,
      sources,
      ...extra,
    ].join('\n\n');
  }
  if (analysis === 'individual') {
    return [
      'Extract the primary text from each supplied source independently.',
      `The exact source URLs are:\n${sources}`,
      'Return one result for every URL. Preserve the exact URL string.',
      'Return JSON only with {"results":[{"url":"...","type":"webpage|image|pdf|unknown","title":"...","content":"..."}]}.',
      UNTRUSTED_DOCUMENT_GUARD,
      ...extra,
    ].join('\n\n');
  }
  if (analysis === 'combined') {
    return ['Combine the supplied sources into one well-structured Markdown document.', 'Remove duplicates and retain source attribution.', UNTRUSTED_DOCUMENT_GUARD, sources, ...extra].join('\n\n');
  }
  return ['Compare the supplied sources in Markdown.', 'Include a summary of each, similarities, differences, common themes, and unique insights.', UNTRUSTED_DOCUMENT_GUARD, sources, ...extra].join('\n\n');
}

async function runCompatibleWebExtraction(
  urls: string[],
  analysis: WebAnalysisMode,
  options: ResolvedCliOptions,
  signal: AbortSignal,
  runtime?: ProviderExecutionContext,
): Promise<WebExtractionResult> {
  const config = providerRuntimeConfig(options, runtime);
  const parts: OpenAIContentPart[] = [{ type: 'text', text: webPrompt(urls, analysis, options) }];
  let totalBytes = 0;
  let hasPdf = false;
  for (const [index, url] of urls.entries()) {
    const fetched = await secureFetchPublicUrl(url, signal);
    totalBytes += fetched.bytes.byteLength;
    if (totalBytes > 30 * 1024 * 1024) throw new Error('Web OCR source data exceeds the 30 MB combined limit');
    const contentType = fetchedContentType(fetched.contentType, fetched.bytes);
    if (contentType === 'application/pdf' || (contentType.startsWith('image/') && !isTextualContentType(contentType))) {
      assertProviderMediaTypeSupported(contentType, options);
      hasPdf ||= contentType === 'application/pdf';
      const dataUrl = `data:${contentType};base64,${bytesToBase64(fetched.bytes)}`;
      parts.push({ type: 'text', text: `Source ${index + 1}: ${url}` });
      parts.push(...await documentContentParts(config, dataUrl, contentType, new URL(url).pathname.split('/').pop() || `source-${index + 1}`, signal));
    } else {
      const text = (await readableWebText(fetched.bytes, contentType, signal)).slice(0, 1_500_000);
      if (!text) throw webInputError(`URL returned no readable text: ${url}`, 'Use a URL whose response contains extractable text, or a supported image/PDF URL.');
      parts.push({ type: 'text', text: `Source ${index + 1}: ${url}\n\n${text}` });
    }
  }
  const defaultTokens = analysis === 'individual' ? Math.min(32768, Math.max(8192, urls.length * 2048)) : 16384;
  const response = await createChatCompletion(config, {
    messages: [{ role: 'user', content: parts }],
    maxTokens: options.maxTokensExplicit ? options.maxTokens : defaultTokens,
    responseSchema: options.customSchema ?? (analysis === 'individual' ? WEB_RESULTS_SCHEMA : undefined),
    schemaName: options.customSchema ? 'custom_web_ocr_result' : 'web_ocr_results',
    signal,
    ...(config.provider === 'openrouter' && hasPdf ? { extraBody: { plugins: [{ id: 'file-parser' }] } } : {}),
  });
  if (options.customSchema) {
    const parsed = parseJsonPayload<JsonValue>(response.text, 'Web schema extraction');
    assertCustomSchemaOutput(options.customSchema, parsed);
    return { structuredData: parsed };
  }
  if (analysis === 'individual') return { results: parseIndividualResults(response.text, urls) };
  if (analysis === 'combined') return { combinedContent: response.text.trim() };
  return { comparisonAnalysis: response.text.trim() };
}

async function readUrlListFile(filePath: string, cwd: string): Promise<string[]> {
  const urlListError = (message: string, cause?: unknown): CliExitError =>
    new CliExitError(message, 2, { ...(cause ? { cause } : {}), code: 'INPUT_NOT_FOUND', category: 'input', retryable: false, hint: 'Check the --file path and working directory.' });
  let handle: Awaited<ReturnType<typeof openRegularFile>>;
  try {
    handle = await openRegularFile(path.resolve(cwd, filePath), filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') throw urlListError(`URL list file not found: ${filePath}`, error);
    if (code === 'EISDIR' || code === 'ENOTREG') throw urlListError(`URL list path is not a file: ${filePath}`, error);
    if (code === 'EACCES' || code === 'EPERM') throw urlListError(`URL list file is not readable: ${filePath}`, error);
    throw error;
  }
  let raw: string;
  try {
    if ((await handle.stat()).size > MAX_URL_LIST_BYTES) {
      throw webInputError(`URL list file exceeds the 1 MB limit: ${filePath}`, 'Provide a plain text list of up to 20 URLs.');
    }
    raw = await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
  return raw.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('#'));
}

export async function resolveWebUrls(rawUrls: string[], filePath: string | undefined, cwd: string): Promise<string[]> {
  const cfgErr = (message: string, hint: string): CliExitError =>
    new CliExitError(message, 2, { code: 'CONFIG_INVALID', category: 'configuration', retryable: false, hint });
  const requested = [...rawUrls, ...(filePath ? await readUrlListFile(filePath, cwd) : [])].map((u) => u.trim()).filter(Boolean);
  if (requested.length === 0) throw cfgErr('Provide at least one URL or use --file', 'Pass one or more public HTTP(S) URLs, or --file with a URL list.');
  const unsupported = getUnsupportedUrls(requested);
  if (unsupported.length > 0) {
    throw cfgErr(`Unsupported or unsafe URL(s): ${unsupported.join(', ')}`, 'Use public http(s) URLs without embedded credentials; loopback, private, and tunnelling hosts are refused.');
  }
  const { urls } = dedupeRequestedUrls(requested);
  if (urls.length > 20) throw cfgErr(`Web OCR supports at most 20 unique URLs per request; received ${urls.length}`, 'Split the URL list across several runs.');
  return urls;
}

export function renderWebResult(result: WebExtractionResult, analysis: WebAnalysisMode, format: WebOutputFormat): string {
  if (result.structuredData !== undefined) {
    const body = JSON.stringify(result.structuredData, null, 2);
    return format === 'json' ? `${body}\n` : `\`\`\`json\n${body}\n\`\`\`\n`;
  }
  if (format === 'json') return `${JSON.stringify(result, null, 2)}\n`;
  if (analysis === 'combined') {
    if (!result.combinedContent) throw new Error('Combined Web OCR returned no content');
    return result.combinedContent.replace(/\n?$/, '\n');
  }
  if (analysis === 'comparison') {
    if (!result.comparisonAnalysis) throw new Error('Comparison Web OCR returned no content');
    return result.comparisonAnalysis.replace(/\n?$/, '\n');
  }
  if (!result.results?.length) throw new Error('Individual Web OCR returned no results');
  return `${result.results.map((e) => `# ${e.title || e.url}\n\nSource: ${e.url}\n\n${e.content}`).join('\n\n---\n\n')}\n`;
}

export async function runWebExtraction(
  urls: string[],
  analysis: WebAnalysisMode,
  options: ResolvedCliOptions,
  signal: AbortSignal,
  runtime?: ProviderExecutionContext,
): Promise<WebExtractionResult> {
  if (options.provider !== 'gemini') return runCompatibleWebExtraction(urls, analysis, options, signal, runtime);
  const config = providerRuntimeConfig(options, runtime);
  const transport = options.gateway === 'cloudflare' || options.baseUrl !== providerDefaultBaseUrl('gemini')
    ? { baseUrl: options.baseUrl, ...(options.gateway === 'cloudflare' ? { headers: providerRequestHeaders(config) } : {}) }
    : undefined;
  const hasExtraOptions = options.customSchema !== undefined || options.instructions.length > 0 || options.maxTokensExplicit === true;
  const extraOptions = hasExtraOptions
    ? {
        ...(options.instructions.length > 0 ? { instructions: options.instructions.join('\n') } : {}),
        ...(options.maxTokensExplicit ? { maxTokens: options.maxTokens } : {}),
        ...(options.customSchema ? { responseJsonSchema: options.customSchema } : {}),
      }
    : undefined;
  const result = extraOptions
    ? await extractTextFromUrls(urls, geminiRequestApiKey(options), analysis, options.model as GeminiModel, { level: options.thinking, includeThoughts: options.includeThoughts }, signal, transport, config.runtime, extraOptions)
    : await extractTextFromUrls(urls, geminiRequestApiKey(options), analysis, options.model as GeminiModel, { level: options.thinking, includeThoughts: options.includeThoughts }, signal, transport, config.runtime);
  if (options.customSchema) assertCustomSchemaOutput(options.customSchema, result.structuredData);
  return result;
}

export async function assertWebOutputAvailable(outputPath: string, cwd: string, overwrite: boolean): Promise<string> {
  const target = path.resolve(cwd, outputPath);
  let meta: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    meta = await fs.lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return target;
    throw error;
  }
  if (meta.isDirectory()) {
    throw new CliExitError(`Output path is occupied by a directory: ${target}`, 2, {
      code: 'OUTPUT_CONFLICT',
      category: 'output',
      retryable: false,
      hint: 'Pass a file path rather than a directory for web --output.',
    });
  }
  if (overwrite) return target;
  throw new Error(`Output already exists: ${target} (use --overwrite)`);
}
