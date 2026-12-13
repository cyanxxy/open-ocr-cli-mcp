import { generateGeminiContent } from '../gemini/extraction';
import { parseJsonPayload } from '../gemini/structured';
import {
  OcrError,
  OcrErrorType,
  type ExtractionInstruction,
  type ExtractionPreset,
  type ExtractionRule,
  type GeminiClientConfig,
  type PresetExtractedField,
  type PresetRunResult,
  type PresetStructuredOutput,
} from '../gemini/types';
import { logger } from '../logger';
import { UNTRUSTED_DOCUMENT_GUARD, abortReason, isRecord, toGeminiInlineParts, type MediaInput } from '../shared';

export const DEFAULT_TEMPLATE_MAX_TOKENS = 16384;

const MAX_ROWS = 500;
const MAX_FIELD_VALUE_LENGTH = 20000;
const CONFIDENCE_TOLERANCE = 0.05;
const SCHEMA_ERROR_PREFIX = 'Preset extraction response did not match the expected schema';

interface TemplateGenerationOptions {
  abortSignal?: AbortSignal;
  maxTokens?: number;
  instructions?: ExtractionInstruction[];
  pages?: readonly MediaInput[];
}

type PrimitiveFieldValue = string | number | boolean | string[] | null;

interface RawPresetPayload {
  documentType?: unknown;
  summary?: unknown;
  fields?: Record<string, { value?: unknown; confidence?: unknown } | PrimitiveFieldValue>;
  rows?: unknown;
  warnings?: unknown;
}

const presetSchemaError = (path: string, problem: string): OcrError =>
  new OcrError(OcrErrorType.OUTPUT_INVALID, `${SCHEMA_ERROR_PREFIX}: ${path} ${problem}`);

function describeReceived(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  if (typeof value === 'string') return `"${value.length > 40 ? `${value.slice(0, 40)}…` : value}"`;
  if (typeof value === 'number') return String(value);
  return `a ${typeof value}`;
}

function scalarText(value: unknown, path = 'value'): string {
  if (typeof value === 'string' || typeof value === 'boolean') return String(value);
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  throw presetSchemaError(path, `must be a string, finite number, or boolean (got ${describeReceived(value)})`);
}

function readConfidence(raw: unknown, field: string): { value: number; warning?: string } | { error: string } {
  let numeric: number | undefined;
  const warnings: string[] = [];
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    numeric = raw;
  } else if (typeof raw === 'string' && /^\s*-?(?:\d+(?:\.\d*)?|\.\d+)\s*$/u.test(raw)) {
    numeric = Number(raw);
    warnings.push(`Field "${field}": confidence was the string "${raw.trim()}"; read as ${numeric}.`);
  }
  if (numeric === undefined || numeric < -CONFIDENCE_TOLERANCE || numeric > 1 + CONFIDENCE_TOLERANCE) {
    return { error: `must be a number from 0 to 1 (got ${describeReceived(raw)})` };
  }
  if (numeric < 0 || numeric > 1) {
    const clamped = Math.min(1, Math.max(0, numeric));
    warnings.push(`Field "${field}": confidence ${numeric} was outside 0-1; clamped to ${clamped}.`);
    numeric = clamped;
  }
  return { value: numeric, ...(warnings.length > 0 ? { warning: warnings.join(' ') } : {}) };
}

function assertValidPresetPayload(value: unknown, definedFields: ReadonlySet<string>): RawPresetPayload {
  if (!isRecord(value)) throw presetSchemaError('the response', `must be a JSON object (got ${describeReceived(value)})`);
  if (!isRecord(value.fields)) throw presetSchemaError('fields', `must be an object keyed by field name (got ${describeReceived(value.fields)})`);
  if (value.documentType !== undefined && typeof value.documentType !== 'string') {
    throw presetSchemaError('documentType', `must be a string (got ${describeReceived(value.documentType)})`);
  }
  if (value.summary !== undefined && typeof value.summary !== 'string') {
    throw presetSchemaError('summary', `must be a string (got ${describeReceived(value.summary)})`);
  }
  if (value.rows !== undefined) {
    if (!Array.isArray(value.rows)) throw presetSchemaError('rows', `must be an array of objects (got ${describeReceived(value.rows)})`);
    value.rows.forEach((row: unknown, idx: number) => {
      if (!isRecord(row)) throw presetSchemaError(`rows[${idx}]`, `must be an object (got ${describeReceived(row)})`);
      for (const [col, cell] of Object.entries(row)) if (cell !== null) scalarText(cell, `rows[${idx}].${col}`);
    });
  }
  if (value.warnings !== undefined) {
    if (!Array.isArray(value.warnings)) throw presetSchemaError('warnings', `must be an array of strings (got ${describeReceived(value.warnings)})`);
    const bad = value.warnings.findIndex((e: unknown) => typeof e !== 'string');
    if (bad >= 0) throw presetSchemaError(`warnings[${bad}]`, `must be a string (got ${describeReceived(value.warnings[bad])})`);
  }
  for (const [name, field] of Object.entries(value.fields)) {
    if (!definedFields.has(name)) continue;
    const p = `fields.${name}`;
    if (!isRecord(field) || !('value' in field)) {
      throw presetSchemaError(p, `must be an object with "value" and "confidence" (got ${describeReceived(field)})`);
    }
    const conf = readConfidence(field.confidence, name);
    if ('error' in conf) throw presetSchemaError(`${p}.confidence`, conf.error);
    if (Array.isArray(field.value)) {
      const bad = field.value.findIndex((e: unknown) => typeof e !== 'string');
      if (bad >= 0) throw presetSchemaError(`${p}.value[${bad}]`, `must be a string (got ${describeReceived(field.value[bad])})`);
    } else if (field.value !== null) {
      scalarText(field.value, `${p}.value`);
    }
  }
  return value;
}

const THREE_DECIMAL_CODE = /(?:^|[^A-Za-z])(BHD|IQD|JOD|KWD|LYD|OMR|TND)(?![A-Za-z])/iu;
const GROUPING_SPACE = /[\s\u00a0\u202f'\u2019]/u;
const LEADING_MINUS = /(?:^|[^\p{L}\p{N}])-(?:\s*(?:\p{Sc}|[A-Z]{3}\.?))?$/u;
const CURRENCY_THEN_MINUS = /^(?:\p{Sc}|[A-Z]{3}\.?)\s*-$/u;
const TRAILING_MINUS = /^-(?:\s|$)/u;
const ACCOUNTING_OPEN = /\((?:\s*(?:\p{Sc}|[A-Za-z]{3}))?$/u;
const ACCOUNTING_CLOSE = /^(?:(?:\p{Sc}|[A-Za-z]{3})\s*)?\)/u;
const CURRENCY_ABBREVIATIONS = new Set([
  'rs', 're', 'rp', 'fr', 'sfr', 'chf', 'bs', 'bss', 'bsf', 's/', 'b/', 'kr', 'dkr', 'skr', 'nkr', 'ikr',
  'dh', 'dhs', 'ksh', 'kshs', 'sh', 'shs', 'ush', 'tsh', 'tk', 'ft', 'gs', 'br', 'esc', 'pts', 'ptas',
  'lm', 'ls', 'lt', 'lei', 'z\u0142', 'k\u010d', 'din', 'rm',
]);

interface ParsedLocaleNumber {
  value: number;
  decimals: number;
  ambiguity?: { chosen: 'grouping' | 'decimal'; alternative: number };
  ignoredSign?: true;
}

function parseLocaleNumber(
  raw: string,
  mode: 'number' | 'currency',
  threeDecimalCurrency: boolean,
): ParsedLocaleNumber | 'separator-after-letters' | null {
  const text = raw.normalize('NFKC').replace(/[\u2212\ufe63\uff0d]/gu, '-').trim();
  const cores = text.match(/\d(?:[\d.,\s\u00a0\u202f'\u2019]*\d)?/gu);
  if (!cores || cores.length !== 1) return null;
  let core = cores[0];
  const coreStart = text.indexOf(core);
  let prefix = text.slice(0, coreStart);
  const suffix = text.slice(coreStart + core.length);

  const leadingSep = /[.,]$/u.exec(prefix);
  if (leadingSep) {
    const before = prefix.slice(0, -1);
    const word = /[\p{L}/]+$/u.exec(before)?.[0];
    if (word !== undefined) {
      if (leadingSep[0] !== '.' || !CURRENCY_ABBREVIATIONS.has(word.toLocaleLowerCase('en'))) return 'separator-after-letters';
      prefix = before;
    } else {
      prefix = before;
      core = `0${leadingSep[0]}${core}`;
    }
  }

  const nearPrefix = prefix.trimEnd();
  const nearSuffix = suffix.trimStart();
  const negative = LEADING_MINUS.test(nearPrefix)
    || CURRENCY_THEN_MINUS.test(nearPrefix.trimStart())
    || TRAILING_MINUS.test(suffix)
    || (ACCOUNTING_OPEN.test(nearPrefix) && ACCOUNTING_CLOSE.test(nearSuffix));
  const ignoredSign = !negative
    && (prefix.includes('-') || /^\s*-/u.test(suffix) || (prefix.includes('(') && suffix.includes(')')));

  if (GROUPING_SPACE.test(core)) {
    if (!/^\d{1,3}(?:[\s\u00a0\u202f'\u2019]\d{3})+(?:[.,]\d+)?$/u.test(core)) return null;
    core = core.replace(/[\s\u00a0\u202f'\u2019]/gu, '');
  }

  const commaCount = core.split(',').length - 1;
  const dotCount = core.split('.').length - 1;
  let normalized: string;
  let decimals = 0;
  let ambiguity: ParsedLocaleNumber['ambiguity'];

  if (commaCount > 0 && dotCount > 0) {
    const decimalSep = core.lastIndexOf(',') > core.lastIndexOf('.') ? ',' : '.';
    const groupSep = decimalSep === ',' ? '.' : ',';
    const [intPart, frac, ...extra] = core.split(decimalSep);
    if (extra.length > 0) return null;
    const groups = intPart.split(groupSep);
    if (groups[0].length > 3 || !groups.slice(1).every((g) => g.length === 3)) return null;
    normalized = `${groups.join('')}.${frac}`;
    decimals = frac.length;
  } else if (commaCount + dotCount === 0) {
    normalized = core;
  } else {
    const sep = commaCount > 0 ? ',' : '.';
    const parts = core.split(sep);
    if (parts.length > 2) {
      if (parts[0].length > 3 || !parts.slice(1).every((p) => p.length === 3)) return null;
      normalized = parts.join('');
    } else {
      const [intPart, frac] = parts;
      const groupingPossible = frac.length === 3 && intPart.length <= 3 && !/^0+$/u.test(intPart);
      if (!groupingPossible) {
        normalized = `${intPart}.${frac}`;
        decimals = frac.length;
      } else {
        const sign = negative ? -1 : 1;
        const chooseDecimal = mode === 'currency' ? threeDecimalCurrency : sep === '.';
        if (chooseDecimal) {
          normalized = `${intPart}.${frac}`;
          decimals = 3;
          ambiguity = { chosen: 'decimal', alternative: sign * Number(`${intPart}${frac}`) };
        } else {
          normalized = `${intPart}${frac}`;
          ambiguity = { chosen: 'grouping', alternative: sign * Number(`${intPart}.${frac}`) };
        }
      }
    }
  }

  const magnitude = Number(normalized);
  if (!Number.isFinite(magnitude)) return null;
  const value = negative && magnitude !== 0 ? -magnitude : magnitude;
  return { value, decimals, ...(ambiguity ? { ambiguity } : {}), ...(ignoredSign ? { ignoredSign: true } : {}) };
}

const decimalsOf = (value: number): number => (String(value).includes('e') ? 0 : (String(value).split('.')[1]?.length ?? 0));
const formatAmount = (value: number, sourceDecimals: number, threeDec: boolean): string =>
  value.toFixed(Math.min(10, Math.max(threeDec ? 3 : 2, sourceDecimals)));

export interface FieldNormalizationContext {
  field?: string;
  currency?: string;
  warnings?: string[];
}

export function normalizeFieldValue(
  value: unknown,
  type: PresetExtractedField['type'],
  context: FieldNormalizationContext = {},
): PrimitiveFieldValue {
  const label = context.field ? `Field "${context.field}"` : 'Value';
  const warn = (msg: string): void => { context.warnings?.push(msg); };
  if (value == null) return type === 'list' ? [] : null;
  if (type === 'list') {
    return Array.isArray(value)
      ? value.map((e: unknown) => scalarText(e).trim()).filter(Boolean)
      : scalarText(value).split(/[,\n]/u).map((e) => e.trim()).filter(Boolean);
  }
  if (type === 'boolean') {
    if (typeof value === 'boolean') return value;
    const low = scalarText(value).trim().toLowerCase();
    if (low === 'true' || low === 'yes') return true;
    if (low === 'false' || low === 'no') return false;
    return scalarText(value).trim();
  }
  if (type === 'number' || type === 'currency') {
    const text = scalarText(value).trim();
    const threeDecCode = (typeof value === 'string' ? THREE_DECIMAL_CODE.exec(value)?.[1]?.toUpperCase() : undefined)
      ?? (context.currency ? THREE_DECIMAL_CODE.exec(context.currency)?.[1]?.toUpperCase() : undefined);
    const threeDec = type === 'currency' && threeDecCode !== undefined;
    if (typeof value === 'number') {
      return type === 'number' ? value : formatAmount(value, Math.min(6, decimalsOf(value)), threeDec);
    }
    const parsed = parseLocaleNumber(text, type, threeDec);
    if (parsed === 'separator-after-letters') {
      warn(`${label}: "${text}" has a separator directly after letters, which is not read as a decimal point; kept as text.`);
      return text;
    }
    if (!parsed) {
      if (type === 'currency' && /\d/u.test(text)) warn(`${label}: "${text}" could not be read as a single amount; kept as text.`);
      return text;
    }
    const render = (n: number): string => (type === 'currency' ? formatAmount(n, parsed.decimals, threeDec) : String(n));
    if (parsed.ambiguity) {
      const chosen = parsed.ambiguity.chosen === 'grouping'
        ? `read as ${render(parsed.value)} (thousands separator)`
        : `read as ${render(parsed.value)} (decimal separator${threeDec ? `; ${threeDecCode} uses three decimals` : ''})`;
      const alt = parsed.ambiguity.chosen === 'grouping'
        ? `if it is a decimal separator the value is ${parsed.ambiguity.alternative}`
        : `if it is a thousands separator the value is ${parsed.ambiguity.alternative}`;
      warn(`${label}: "${text}" has one separator followed by exactly three digits, which is ambiguous; ${chosen}; ${alt}.`);
    }
    if (parsed.ignoredSign) {
      warn(`${label}: "${text}" has a "-" or "(" that is not next to the amount, so it is not read as a minus sign; read as ${render(parsed.value)}.`);
    }
    return type === 'number' ? parsed.value : render(parsed.value);
  }
  return scalarText(value).trim();
}

const clampLen = (value: string): string =>
  (value.length > MAX_FIELD_VALUE_LENGTH ? value.slice(0, MAX_FIELD_VALUE_LENGTH) : value);

function normalizeRows(rows: unknown): { rows: Array<Record<string, string>> | undefined; truncatedRowCount: number } {
  if (!Array.isArray(rows)) return { rows: undefined, truncatedRowCount: 0 };
  const normalized = rows
    .filter(isRecord)
    .map((entry) => Object.fromEntries(
      Object.entries(entry).map(([k, v]) => [k, v == null ? '' : clampLen(scalarText(v).trim())]),
    ))
    .filter((entry) => Object.values(entry).some(Boolean));
  const truncatedRowCount = Math.max(0, normalized.length - MAX_ROWS);
  const capped = truncatedRowCount > 0 ? normalized.slice(0, MAX_ROWS) : normalized;
  return { rows: capped.length > 0 ? capped : undefined, truncatedRowCount };
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/u;
const EMAIL = /^[^\s@<>()[\]\\,;:"]+@[^\s@<>()[\]\\,;:"]+\.[^\s@<>()[\]\\,;:"]{2,}$/u;
const URL_SCHEME_PREFIX = /^([^:/?#]*):(.*)$/su;
const DNS_LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/iu;
const DOTTED_QUAD = /^\d{1,3}(?:\.\d{1,3}){3}$/u;

function isRealHostname(hostname: string, written: string): boolean {
  if (hostname === 'localhost' || /^\[[0-9a-f:.]+\]$/iu.test(hostname)) return true;
  if (DOTTED_QUAD.test(hostname)) return written.startsWith(hostname);
  const labels = hostname.split('.');
  if (labels.length < 2 || !labels.every((l) => DNS_LABEL.test(l))) return false;
  const tld = labels[labels.length - 1];
  return /^[a-z]{2,63}$/iu.test(tld) || /^xn--[a-z0-9-]+$/iu.test(tld);
}

function judgeUrl(value: string): { ok: true } | { ok: false; scheme?: string } {
  const trimmed = value.trim();
  // eslint-disable-next-line no-control-regex
  const compact = trimmed.replace(/[\u0000- \u007f]/gu, '');
  // eslint-disable-next-line no-control-regex
  const hasControl = /[\u0000-\u001f\u007f-\u009f]/u.test(trimmed);
  const prefix = URL_SCHEME_PREFIX.exec(compact);
  const scheme = prefix && /^[a-z][a-z0-9+-]*$/iu.test(prefix[1]) ? prefix[1].toLowerCase() : undefined;

  if (prefix && /^https?$/iu.test(prefix[1])) {
    if (hasControl || !/^https?:\/\//iu.test(trimmed)) return { ok: false };
    try {
      const url = new URL(trimmed);
      if (url.username !== '' || url.password !== '') return { ok: false };
      return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname !== '' ? { ok: true } : { ok: false };
    } catch {
      return { ok: false };
    }
  }
  if (hasControl || /\s/u.test(trimmed) || !/^[\p{L}\p{N}[]/u.test(trimmed)) return { ok: false, ...(scheme ? { scheme } : {}) };
  if (prefix && !/^\d{1,5}(?:[/?#]|$)/u.test(prefix[2])) return { ok: false, ...(scheme ? { scheme } : {}) };
  try {
    const url = new URL(`http://${trimmed}`);
    if (url.username !== '' || url.password !== '' || !isRealHostname(url.hostname, trimmed.toLowerCase())) {
      return { ok: false, ...(scheme ? { scheme } : {}) };
    }
    return { ok: true };
  } catch {
    return { ok: false, ...(scheme ? { scheme } : {}) };
  }
}

function checkTypedValue(rule: ExtractionRule, value: PrimitiveFieldValue, warnings: string[]): PrimitiveFieldValue {
  if (typeof value !== 'string' || !value.trim()) return value;
  const label = `Field "${rule.field}"`;
  if (rule.type === 'date') {
    const m = ISO_DATE.exec(value);
    const validCal = m !== null && Number(m[2]) >= 1 && Number(m[2]) <= 12 && Number(m[3]) >= 1
      && Number(m[3]) <= new Date(Date.UTC(Number(m[1]), Number(m[2]), 0)).getUTCDate();
    if (!validCal) {
      warnings.push(`${label}: "${value}" is not an ISO 8601 date (YYYY-MM-DD); its day/month order or year may be ambiguous.`);
    }
    return value;
  }
  if (rule.type === 'email') {
    if (!EMAIL.test(value.replace(/^mailto:/iu, ''))) warnings.push(`${label}: "${value}" does not look like an email address.`);
    return value;
  }
  if (rule.type === 'url') {
    const verdict = judgeUrl(value);
    if (verdict.ok) return value;
    warnings.push(verdict.scheme
      ? `${label}: "${value}" uses the "${verdict.scheme}:" scheme; only http and https URLs are kept, so the value was set to null.`
      : `${label}: "${value}" is not a valid http(s) URL or host name, so the value was set to null.`);
    return null;
  }
  return value;
}

function validateRule(rule: ExtractionRule, value: PrimitiveFieldValue, errors: string[]): void {
  const empty = value == null || (Array.isArray(value) ? value.length === 0 : typeof value === 'string' && !value.trim());
  if (rule.required && empty) { errors.push(`Required field "${rule.field}" is missing or empty.`); return; }
  if (empty || !rule.pattern) return;
  let matcher: RegExp;
  try { matcher = new RegExp(rule.pattern); } catch {
    errors.push(`Field "${rule.field}" has an invalid validation pattern.`);
    return;
  }
  for (const candidate of Array.isArray(value) ? value : [String(value)]) {
    if (!matcher.test(candidate)) errors.push(`Field "${rule.field}" value "${candidate}" does not match the expected format.`);
  }
}

export function normalizePresetPayload(rawPayload: RawPresetPayload, preset: ExtractionPreset): PresetStructuredOutput {
  const validationErrors: string[] = [];
  const validationWarnings: string[] = [];
  const seenFieldKeys = new Set<string>();

  const rawEntry = (key: string): { value: unknown; confidence: unknown } => {
    const raw = rawPayload.fields && Object.hasOwn(rawPayload.fields, key) ? rawPayload.fields[key] : undefined;
    return isRecord(raw) ? { value: raw.value, confidence: raw.confidence } : { value: raw, confidence: undefined };
  };

  const currencyRule = preset.rules.find((r) => r.field === 'currency' && r.type === 'text');
  const docCurrency = currencyRule ? rawEntry(currencyRule.field).value : undefined;
  const fields: Record<string, PresetExtractedField> = {};

  for (const rule of preset.rules) {
    if (seenFieldKeys.has(rule.field)) {
      validationErrors.push(`Duplicate field key "${rule.field}" in preset "${preset.id}"; later rule ignored.`);
      continue;
    }
    seenFieldKeys.add(rule.field);
    const raw = rawEntry(rule.field);
    const normalized = normalizeFieldValue(raw.value, rule.type, {
      field: rule.field,
      currency: typeof docCurrency === 'string' ? docCurrency : undefined,
      warnings: validationWarnings,
    });
    const clamped = typeof normalized === 'string' ? clampLen(normalized) : normalized;
    const value = checkTypedValue(rule, clamped, validationWarnings);
    validateRule(rule, value, validationErrors);

    const dropped = value === null && clamped !== null;
    let confidence = 0;
    if (raw.confidence !== undefined && !dropped) {
      const reading = readConfidence(raw.confidence, rule.field);
      if ('value' in reading) {
        confidence = reading.value;
        if (reading.warning) validationWarnings.push(reading.warning);
      }
    }
    fields[rule.field] = { type: rule.type, value, confidence, required: Boolean(rule.required) };
  }

  const unknownFields = Object.keys(rawPayload.fields ?? {}).filter((k) => !seenFieldKeys.has(k));
  if (unknownFields.length > 0) {
    validationWarnings.push(
      `Ignored field(s) the "${preset.id}" preset does not define: ${unknownFields.map((k) => `"${k}"`).join(', ')}.`,
    );
  }

  const { rows, truncatedRowCount } = normalizeRows(rawPayload.rows);
  if (truncatedRowCount > 0) {
    validationErrors.push(`Row output truncated to ${MAX_ROWS} rows; ${truncatedRowCount} additional row(s) dropped.`);
  }
  const fixedCols = preset.tableColumns?.length ? preset.tableColumns : undefined;
  if (rows && fixedCols) {
    const known = new Set(fixedCols);
    const extraCols = new Map<string, number>();
    rows.forEach((row, idx) => {
      for (const k of Object.keys(row)) if (!known.has(k) && !extraCols.has(k)) extraCols.set(k, idx);
    });
    if (extraCols.size > 0) {
      const listed = [...extraCols].map(([k, i]) => `"${k}" (first in row ${i + 1})`).join(', ');
      validationWarnings.push(`Row column(s) the "${preset.id}" preset does not define are kept in JSON but omitted from CSV and Markdown: ${listed}.`);
    }
  }
  if (preset.outputShape === 'table' && !rows) {
    validationWarnings.push(fixedCols
      ? 'No line-item rows were extracted; CSV output contains only the header row.'
      : 'No line-item rows were extracted.');
  }

  return {
    presetId: preset.id,
    documentType: typeof rawPayload.documentType === 'string' && rawPayload.documentType.trim() ? rawPayload.documentType.trim() : preset.label,
    summary: typeof rawPayload.summary === 'string' && rawPayload.summary.trim() ? rawPayload.summary.trim() : `Structured extraction for ${preset.label.toLowerCase()}.`,
    fields,
    rows,
    warnings: Array.isArray(rawPayload.warnings) ? rawPayload.warnings.map((w) => String(w).trim()).filter(Boolean) : undefined,
    validationErrors: validationErrors.length > 0 ? validationErrors : undefined,
    validationWarnings: validationWarnings.length > 0 ? validationWarnings : undefined,
  };
}

export function escapeMarkdown(value: string): string {
  return value
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, '')
    .replace(/[\r\n]+/gu, ' ')
    .replace(/\\/gu, '\\\\')
    .replace(/`/gu, '\\`')
    .replace(/\|/gu, '\\|')
    .replace(/[[\]]/gu, '\\$&')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;');
}

const escapeMarkdownParagraph = (value: string): string =>
  escapeMarkdown(value).trim().replace(/^(\d+)([.)])(?=\s|$)/u, '$1\\$2').replace(/^[#+\-*=_~]/u, '\\$&');

function fieldValueToString(value: PrimitiveFieldValue): string {
  if (Array.isArray(value)) return value.join(', ');
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  return value == null ? 'Not found' : String(value);
}

export function buildPresetMarkdown(result: PresetStructuredOutput, preset: ExtractionPreset): string {
  const sections = [
    `# ${preset.label} Extraction`, '', escapeMarkdownParagraph(result.summary), '',
    '## Fields', '', '| Field | Value | Confidence |', '| --- | --- | --- |',
    ...preset.rules.map((rule) => {
      const f = result.fields[rule.field];
      return `| ${escapeMarkdown(rule.field)} | ${escapeMarkdown(fieldValueToString(f?.value ?? null))} | ${Math.round((f?.confidence ?? 0) * 100)}% |`;
    }),
  ];
  if (result.rows?.length) {
    const cols = preset.tableColumns?.length ? preset.tableColumns : Object.keys(result.rows[0]);
    sections.push('', '## Rows', '', `| ${cols.map(escapeMarkdown).join(' | ')} |`, `| ${cols.map(() => '---').join(' | ')} |`);
    for (const row of result.rows) sections.push(`| ${cols.map((c) => escapeMarkdown(row[c] ?? '')).join(' | ')} |`);
  }
  if (result.validationErrors?.length) sections.push('', '## Validation', '', ...result.validationErrors.map((e) => `- ${escapeMarkdown(e)}`));
  if (result.validationWarnings?.length) sections.push('', '## Validation warnings', '', ...result.validationWarnings.map((w) => `- ${escapeMarkdown(w)}`));
  if (result.warnings?.length) sections.push('', '## Warnings', '', ...result.warnings.map((w) => `- ${escapeMarkdown(w)}`));
  return sections.join('\n');
}

function escapeCsvCell(value: string): string {
  let normalized = value;
  const isNumericLiteral = /^[+-]?\d[\d.,]*$/u.test(normalized);
  if (/^[=@\t\r]/u.test(normalized) || (/^[+-]/u.test(normalized) && !isNumericLiteral)) {
    normalized = `'${normalized}`;
  }
  normalized = normalized.replace(/"/gu, '""');
  return /[",\n\r\t]/u.test(normalized) ? `"${normalized}"` : normalized;
}

export function buildPresetCsv(result: PresetStructuredOutput, preset: ExtractionPreset): string | undefined {
  if (preset.outputShape !== 'table') return undefined;
  const rows = result.rows ?? [];
  const columns = preset.tableColumns?.length ? preset.tableColumns : rows.length > 0 ? Object.keys(rows[0]) : undefined;
  if (!columns) return undefined;
  return [
    columns.map(escapeCsvCell).join(','),
    ...rows.map((row) => columns.map((col) => escapeCsvCell(row[col] ?? '')).join(',')),
  ].join('\n');
}

export function buildPresetPrompt(preset: ExtractionPreset, instructions?: ExtractionInstruction[]): string {
  const rulesText = preset.rules
    .map((r) => `- ${r.field} (${r.type}${r.required ? ', required' : ''}): ${r.description}${r.example ? ` Example: ${r.example}.` : ''}`)
    .join('\n');
  const rowInstructions = preset.outputShape === 'table'
    ? `Also extract line-item rows into a "rows" array of at most ${MAX_ROWS} entries. Use these columns when present: ${(preset.tableColumns || []).join(', ')}.`
    : 'Do not include a "rows" array unless the preset requires one.';
  const extra = instructions?.map((i) => i.prompt.trim()).filter(Boolean) ?? [];
  return [
    `You are extracting structured data for the preset "${preset.label}".`,
    preset.description,
    'Return valid JSON only. Do not wrap the JSON in markdown fences. Do not invent fields that are not visible in the document. Use null for missing scalar values and [] for missing list values. Confidence scores must be numbers between 0 and 1.',
    UNTRUSTED_DOCUMENT_GUARD,
    'Return this JSON shape:',
    '{"documentType":"string","summary":"string","fields":{"field_name":{"value":"string | number | boolean | string[] | null","confidence":0.0}},"rows":[{"column":"value"}],"warnings":["string"]}',
    'Rules:',
    rulesText,
    rowInstructions,
    ...(extra.length > 0 ? [`Additional instructions:\n${extra.join('\n')}`] : []),
    'Keep the original language for extracted text whenever possible.',
  ].join('\n\n');
}

function fieldValueSchema(rule: ExtractionRule): Record<string, unknown> {
  const nullSchema = { type: 'null' };
  if (rule.type === 'list') return { anyOf: [{ type: 'array', items: { type: 'string' } }, nullSchema] };
  if (rule.type === 'boolean') return { anyOf: [{ type: 'boolean' }, { type: 'string' }, nullSchema] };
  if (rule.type === 'number' || rule.type === 'currency') return { anyOf: [{ type: 'number' }, { type: 'string' }, nullSchema] };
  return { anyOf: [{ type: 'string' }, nullSchema] };
}

export function buildPresetResponseSchema(preset: ExtractionPreset): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['documentType', 'summary', 'fields', 'warnings'],
    properties: {
      documentType: { type: 'string' },
      summary: { type: 'string' },
      fields: {
        type: 'object',
        additionalProperties: false,
        required: preset.rules.map((r) => r.field),
        properties: Object.fromEntries(preset.rules.map((rule) => [rule.field, {
          type: 'object',
          additionalProperties: false,
          required: ['value', 'confidence'],
          properties: { value: fieldValueSchema(rule), confidence: { type: 'number', minimum: 0, maximum: 1 } },
        }])),
      },
      rows: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: preset.tableColumns?.length ? false : { type: 'string' },
          properties: Object.fromEntries((preset.tableColumns ?? []).map((c) => [c, { type: 'string' }])),
        },
      },
      warnings: { type: 'array', items: { type: 'string' } },
    },
  };
}

export function presetRunResultFromText(rawText: string, preset: ExtractionPreset): PresetRunResult {
  const parsed = assertValidPresetPayload(
    parseJsonPayload<unknown>(rawText, 'Preset extraction'),
    new Set(preset.rules.map((r) => r.field)),
  );
  const normalized = normalizePresetPayload(parsed, preset);
  return {
    presetId: preset.id,
    markdown: buildPresetMarkdown(normalized, preset),
    json: normalized,
    csv: buildPresetCsv(normalized, preset),
  };
}

export async function runExtractionPreset(
  fileData: string,
  mimeType: string,
  clientConfig: GeminiClientConfig,
  preset: ExtractionPreset,
  options?: TemplateGenerationOptions,
): Promise<PresetRunResult> {
  try {
    if (options?.abortSignal?.aborted) throw abortReason(options.abortSignal, 'Extraction cancelled');
    const effectiveMime = options?.pages?.length ? options.pages[0].mimeType : mimeType;
    const rawText = await generateGeminiContent({
      clientConfig,
      parts: [
        { text: buildPresetPrompt(preset, options?.instructions) },
        ...toGeminiInlineParts(fileData, mimeType, options?.pages),
      ],
      operation: 'Preset extraction',
      maxOutputTokens: options?.maxTokens ?? DEFAULT_TEMPLATE_MAX_TOKENS,
      mimeType: effectiveMime,
      responseJsonSchema: buildPresetResponseSchema(preset),
      abortSignal: options?.abortSignal,
    });
    return presetRunResultFromText(rawText, preset);
  } catch (error) {
    const normalizedError = error instanceof Error ? error : new Error(String(error));
    logger.error(`Preset extraction failed for ${preset.id}:`, normalizedError);
    throw normalizedError;
  }
}
