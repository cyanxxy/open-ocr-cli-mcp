import { fencedBlocks, stripReasoningBlocks } from './markdown';
import { OcrError, OcrErrorType } from './types';
import { isRecord } from '../shared';

const MAX_OBJECT_CANDIDATES = 256;

function parsesJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function balancedObjectEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const ch = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}' && --depth === 0) return index;
  }
  return -1;
}

function firstEmbeddedObject(text: string): string | undefined {
  let from = 0;
  for (let attempt = 0; attempt < MAX_OBJECT_CANDIDATES; attempt += 1) {
    const start = text.indexOf('{', from);
    if (start < 0) return undefined;
    const end = balancedObjectEnd(text, start);
    if (end < 0) return undefined;
    const candidate = text.slice(start, end + 1);
    try {
      if (isRecord(JSON.parse(candidate))) return candidate;
    } catch {
      // Skip malformed balanced span and scan past it.
    }
    from = end + 1;
  }
  return undefined;
}

function outputInvalid(message: string, cause?: unknown): OcrError {
  return new OcrError(OcrErrorType.OUTPUT_INVALID, message, undefined, cause === undefined ? undefined : { cause });
}

export function extractJsonPayload(rawText: string, contextLabel: string): string {
  const trimmed = stripReasoningBlocks(rawText.replace(/\r\n?/gu, '\n')).trim();
  if (!trimmed) throw outputInvalid(`${contextLabel} returned an empty response`);
  if (parsesJson(trimmed)) return trimmed;

  const fenced = fencedBlocks(trimmed)
    .filter((block) => block.language === '' || block.language === 'json' || block.language === 'jsonc')
    .map((block) => block.content.trim());
  for (let index = fenced.length - 1; index >= 0; index -= 1) {
    if (parsesJson(fenced[index])) return fenced[index];
  }

  const embedded = firstEmbeddedObject(trimmed);
  if (embedded) return embedded;
  if (fenced.length > 0) return fenced[fenced.length - 1];
  const firstBrace = trimmed.indexOf('{');
  if (firstBrace >= 0) return trimmed.slice(firstBrace);

  throw outputInvalid(`Could not locate a JSON object in the ${contextLabel.toLowerCase()} response`);
}

export function parseJsonPayload<T>(rawText: string, contextLabel: string): T {
  const payload = extractJsonPayload(rawText, contextLabel);
  try {
    return JSON.parse(payload) as T;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw outputInvalid(`${contextLabel} returned invalid JSON: ${message}`, error);
  }
}
