import type { FunctionDeclaration } from '@google/genai';
import { mergeField, shouldReplaceField } from './agentMemory';
import {
  getAgentDocumentSchema,
  getAgentReadiness,
  normalizeAgentDocumentType,
  normalizeAgentFieldName,
} from './agentSchema';
import type { AgentClientConfig, AgentFunctionResult, AgentMemory, AgentMemoryUpdate } from './agentTypes';
import { isFatalGeminiError, isRetryableGeminiError } from './gemini/client';
import { generateGeminiContent } from './gemini/extraction';
import { parseJsonPayload } from './gemini/structured';
import type { GeminiModel } from './gemini/types';
import { assertNormalizedRegion } from './normalizedRegion';
import { isProviderCostLimitError } from './providers/runtime';
import { extractBase64Payload, isRecord, isValidEmailValue } from './shared';

type ExtractedField = AgentMemory['extractedFields'][string];

function describeArgument(value: unknown): string {
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'string') return JSON.stringify(value.length > 40 ? `${value.slice(0, 40)}…` : value);
  if (value === null) return 'null';
  return Array.isArray(value) ? 'array' : typeof value;
}

function assertString(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  if (typeof v !== 'string' || !v) throw new TypeError(`Expected non-empty string for "${key}", got ${typeof v}`);
  return v;
}

function assertConfidence(args: Record<string, unknown>, key: string): number {
  const v = args[key];
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) {
    throw new TypeError(`Expected a finite confidence between 0 and 1 for "${key}", got ${describeArgument(v)}`);
  }
  return v;
}

function assertObject(args: Record<string, unknown>, key: string): Record<string, unknown> {
  const v = args[key];
  if (!isRecord(v)) throw new TypeError(`Expected object for "${key}", got ${typeof v}`);
  return v;
}

function assertArray(args: Record<string, unknown>, key: string): Record<string, unknown>[] {
  const v = args[key];
  if (!Array.isArray(v) || v.length === 0) throw new TypeError(`Expected non-empty array for "${key}", got ${typeof v}`);
  return v.map((entry, idx) => {
    if (!isRecord(entry)) throw new TypeError(`Expected object at "${key}[${idx}]", got ${typeof entry}`);
    return entry;
  });
}

const REGION_SCHEMA_PROPERTIES = {
  page: { type: 'number', description: '1-based page number that contains the region.' },
  x: { type: 'number', description: 'Left edge in normalized page coordinates (0-1).' },
  y: { type: 'number', description: 'Top edge in normalized page coordinates (0-1).' },
  width: { type: 'number', description: 'Region width in normalized page coordinates (0-1).' },
  height: { type: 'number', description: 'Region height in normalized page coordinates (0-1).' },
  units: { type: 'string', enum: ['normalized'], description: 'Must always be "normalized".' },
};
const REGION_REQUIRED = ['page', 'x', 'y', 'width', 'height', 'units'];

export const AGENT_FUNCTIONS: FunctionDeclaration[] = [
  {
    name: 're_ocr_region',
    description: 'Re-process a specific region of the document with higher focus to improve accuracy.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        region: {
          type: 'object',
          description: 'Normalized region box for true region refinement.',
          properties: REGION_SCHEMA_PROPERTIES,
          required: REGION_REQUIRED,
        },
        focus: { type: 'string', description: 'Specific text or type of content to focus on within the region.' },
        target_fields: { type: 'array', description: 'Optional canonical field names to recover.', items: { type: 'string' } },
        confidence_threshold: { type: 'number', description: 'Confidence threshold to aim for (0.0 to 1.0).' },
      },
      required: ['region', 'focus'],
    },
  },
  {
    name: 'extract_fields_batch',
    description: 'Extract all currently visible structured fields in one batch using canonical field names.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        fields: {
          type: 'array',
          description: 'The structured fields extracted from the document in this pass.',
          items: {
            type: 'object',
            properties: {
              field_name: { type: 'string', description: 'Canonical field name (e.g., "invoice_number", "customer_name").' },
              field_value: { type: 'string', description: 'The extracted value of the field.' },
              confidence: { type: 'number', description: 'Confidence score (0.0 to 1.0).' },
              validation_rule: { type: 'string', description: 'Optional validation rule: email, phone, date, currency, number.' },
              location: { type: 'object', description: 'Optional normalized page region.', properties: REGION_SCHEMA_PROPERTIES, required: REGION_REQUIRED },
            },
            required: ['field_name', 'field_value', 'confidence'],
          },
        },
      },
      required: ['fields'],
    },
  },
  {
    name: 'analyze_document_structure',
    description: 'Analyze the overall structure and layout of the document.',
    parametersJsonSchema: {
      type: 'object',
      properties: {
        document_type: { type: 'string', description: 'Document type (e.g., "invoice", "resume", "receipt", "form").' },
        layout_analysis: {
          type: 'object',
          description: 'Document layout description.',
          properties: {
            features: { type: 'array', description: 'Notable layout features.', items: { type: 'string' } },
            specialFeatures: { type: 'array', description: 'Content needing special care (handwriting, stamps, etc.).', items: { type: 'string' } },
          },
        },
        extraction_strategy: { type: 'string', description: 'Recommended strategy (form-based, table-based, full-text).' },
        confidence: { type: 'number', description: 'Confidence in the analysis (0.0 to 1.0).' },
      },
      required: ['document_type', 'layout_analysis', 'extraction_strategy', 'confidence'],
    },
  },
];

const RE_OCR_RESPONSE_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['fields'],
  properties: {
    fields: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['field_name', 'field_value', 'confidence'],
        properties: {
          field_name: { type: 'string' },
          field_value: { type: 'string' },
          confidence: { type: 'number', minimum: 0, maximum: 1 },
          validation_rule: { type: 'string' },
          location: {
            type: 'object',
            additionalProperties: false,
            required: REGION_REQUIRED,
            properties: {
              page: { type: 'integer', minimum: 1 },
              x: { type: 'number', minimum: 0, maximum: 1 },
              y: { type: 'number', minimum: 0, maximum: 1 },
              width: { type: 'number', minimum: 0, maximum: 1 },
              height: { type: 'number', minimum: 0, maximum: 1 },
              units: { type: 'string', enum: ['normalized'] },
            },
          },
        },
      },
    },
  },
};

function parseRegionFieldPayload(rawText: string): Record<string, unknown>[] {
  const parsed = parseJsonPayload<{ fields?: unknown }>(rawText, 'Re-OCR');
  if (!Array.isArray(parsed.fields)) throw new Error('Re-OCR response must include a "fields" array');
  return parsed.fields.map((entry, idx) => {
    if (!isRecord(entry)) throw new Error(`Re-OCR response field at index ${idx} is not an object`);
    return entry;
  });
}

function parseNumeric(value: string): number | null {
  let cleaned = String(value).replace(/[^\d.,-]/gu, '');
  if (!cleaned || !/\d/u.test(cleaned)) return null;
  if (cleaned.endsWith('-') && !cleaned.startsWith('-')) cleaned = `-${cleaned.slice(0, -1)}`;
  const hasDot = cleaned.includes('.');
  const hasComma = cleaned.includes(',');
  const normalized = hasDot && hasComma
    ? (cleaned.lastIndexOf(',') > cleaned.lastIndexOf('.') ? cleaned.replace(/\./gu, '').replace(',', '.') : cleaned.replace(/,/gu, ''))
    : hasComma
      ? (/,\d{3}\b/u.test(cleaned) ? cleaned.replace(/,/gu, '') : cleaned.replace(',', '.'))
      : (/^-?\d{1,3}(?:\.\d{3}){2,}$/u.test(cleaned) ? cleaned.replace(/\./gu, '') : cleaned);
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

const MONTH_NUMBERS: Readonly<Record<string, number>> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5,
  jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9,
  oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};
const YEAR_FIRST_DATE = /^(\d{4})([-/.])(\d{1,2})\2(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-]\d{2}(?::?\d{2})?)?)?$/iu;
const NUMERIC_DATE = /^(\d{1,2})([/.-])(\d{1,2})\2(\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/u;
const MONTH_FIRST_NAMED = /^([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/iu;
const DAY_FIRST_NAMED = /^(\d{1,2})(?:st|nd|rd|th)?(?:\s+(?:of\s+)?|-)([a-z]{3,9})\.?(?:,?\s+|-)(\d{4})$/iu;
const UTC_OFFSET = /^(?:Z|[+-](?:0\d|1[0-4])(?::?[0-5]\d)?)$/iu;

function dateCandidates(value: string): number[] {
  const text = value.trim();
  let readings: Array<{ year: number; month: number; day: number }> | undefined;
  let time: Array<string | undefined> = [];
  let zone: string | undefined;

  let m = YEAR_FIRST_DATE.exec(text);
  if (m) {
    readings = [{ year: Number(m[1]), month: Number(m[3]), day: Number(m[4]) }];
    time = m.slice(5, 8);
    zone = m[8];
  } else if ((m = NUMERIC_DATE.exec(text))) {
    const year = Number(m[4]);
    const first = Number(m[1]);
    const second = Number(m[3]);
    readings = m[2] === '.' ? [{ year, month: second, day: first }] : [{ year, month: first, day: second }, { year, month: second, day: first }];
    time = m.slice(5, 8);
  } else if ((m = MONTH_FIRST_NAMED.exec(text)) && Object.hasOwn(MONTH_NUMBERS, m[1].toLowerCase())) {
    readings = [{ year: Number(m[3]), month: MONTH_NUMBERS[m[1].toLowerCase()], day: Number(m[2]) }];
  } else if ((m = DAY_FIRST_NAMED.exec(text)) && Object.hasOwn(MONTH_NUMBERS, m[2].toLowerCase())) {
    readings = [{ year: Number(m[3]), month: MONTH_NUMBERS[m[2].toLowerCase()], day: Number(m[1]) }];
  }
  if (!readings) return [];

  const [hour = 0, minute = 0, seconds = 0] = time.map((part) => Number(part ?? 0));
  if (hour > 23 || minute > 59 || seconds > 59) return [];
  if (zone !== undefined && !UTC_OFFSET.test(zone)) return [];

  const out: number[] = [];
  for (const { year, month, day } of readings) {
    if (month < 1 || month > 12 || day < 1 || day > 31) continue;
    const date = new Date(0);
    date.setUTCFullYear(year, month - 1, day);
    date.setUTCHours(hour, minute, seconds, 0);
    if (date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day) {
      out.push(date.getTime());
    }
  }
  return [...new Set(out)];
}

const RECOGNIZED_RULES = new Set(['email', 'phone', 'date', 'currency', 'number']);
const AMOUNT_TOKENS = new Set(['amount', 'total', 'subtotal', 'tax']);
const NON_AMOUNT_TOKENS = new Set(['id', 'number', 'name', 'exempt', 'payer', 'rate']);
const PHONE_REGEX = /^\+?[\d\s\-()]+$/u;

const fieldTokens = (name: string): string[] => name.toLowerCase().split('_').filter(Boolean);
const isDateField = (name: string): boolean => { const t = fieldTokens(name); return t.includes('date') || t.includes('dob'); };

function inferValidationRule(fieldName: string): string | undefined {
  const tokens = fieldTokens(fieldName);
  if (tokens.includes('email')) return 'email';
  if (tokens.some((t) => t === 'phone' || t === 'mobile' || t === 'telephone') && !tokens.includes('type')) return 'phone';
  if (tokens.includes('date') || tokens.includes('dob')) return 'date';
  if (tokens.some((t) => AMOUNT_TOKENS.has(t)) && !tokens.some((t) => NON_AMOUNT_TOKENS.has(t))) return 'currency';
  return undefined;
}

function validateFieldValue(value: string, rule: string): { isValid: boolean; message: string } {
  switch (rule) {
    case 'email': {
      const ok = isValidEmailValue(value);
      return { isValid: ok, message: ok ? 'Valid email format' : 'Invalid email format' };
    }
    case 'phone': {
      const ok = PHONE_REGEX.test(value) && value.replace(/\D/gu, '').length >= 10;
      return { isValid: ok, message: ok ? 'Valid phone format' : 'Invalid phone format' };
    }
    case 'date': {
      const ok = dateCandidates(value).length > 0;
      return { isValid: ok, message: ok ? 'Valid date' : 'Invalid date or time' };
    }
    case 'currency': {
      const ok = parseNumeric(value) !== null;
      return { isValid: ok, message: ok ? 'Valid currency format' : 'Invalid currency format' };
    }
    case 'number': {
      const ok = parseNumeric(value) !== null;
      return { isValid: ok, message: ok ? 'Valid number format' : 'Invalid number format' };
    }
    default:
      return { isValid: true, message: 'No validation rule applied' };
  }
}

function validateConsistency(value: string, fieldName: string, fields: Record<string, ExtractedField>): { isValid: boolean; message: string } {
  if (fieldName !== 'subtotal_amount' && fieldName !== 'subtotal') return { isValid: true, message: 'Consistency validation passed' };
  const rawCount = fields.line_item_count ?? fields.line_items_count ?? fields.item_count;
  const count = rawCount ? parseNumeric(rawCount.value) : null;
  if (count === null || !Number.isInteger(count) || count < 1 || count > 1000) {
    return { isValid: true, message: 'Item completeness is not established' };
  }
  const items = new Map<number, number>();
  for (const [name, field] of Object.entries(fields)) {
    const match = /^(?:line_)?item_(\d+)_(?:amount|total)$/u.exec(name);
    if (!match) continue;
    const idx = Number(match[1]);
    const amount = parseNumeric(field.value);
    if (amount === null || items.has(idx)) return { isValid: true, message: 'Item amounts are ambiguous' };
    items.set(idx, amount);
  }
  const subtotal = parseNumeric(value);
  if (subtotal !== null && items.size === count && Array.from({ length: count }, (_, i) => items.has(i + 1)).every(Boolean)) {
    const sum = [...items.values()].reduce((acc, amount) => acc + amount, 0);
    const ok = Math.abs(sum - subtotal) < 0.05;
    return { isValid: ok, message: ok ? 'Subtotal matches item amounts' : 'Subtotal does not match the complete item amounts' };
  }
  return { isValid: true, message: 'Consistency validation passed' };
}

function validateCrossReference(value: string, fieldName: string, fields: Record<string, ExtractedField>): { isValid: boolean; message: string } {
  if (!isDateField(fieldName)) return { isValid: true, message: 'Cross-reference validation passed' };
  const currentDates = dateCandidates(value);
  if (currentDates.length === 0) return { isValid: false, message: 'Invalid date or time' };
  if (fieldTokens(fieldName).includes('due')) {
    const invoiceField = Object.entries(fields).find(([key]) => fieldTokens(key).includes('invoice') && isDateField(key));
    if (invoiceField) {
      const invoiceDates = dateCandidates(invoiceField[1].value);
      if (invoiceDates.length > 0 && Math.max(...currentDates) < Math.min(...invoiceDates)) {
        return { isValid: false, message: 'Due date cannot be before invoice date' };
      }
    }
  }
  return { isValid: true, message: 'Cross-reference validation passed' };
}

function reviewField(fieldName: string, field: ExtractedField, fields: Record<string, ExtractedField>): { isValid: boolean; message: string } {
  const rule = field.validation_rule && RECOGNIZED_RULES.has(field.validation_rule)
    ? field.validation_rule
    : inferValidationRule(fieldName);
  const format = rule ? validateFieldValue(field.value, rule) : { isValid: true, message: 'Format validation passed' };
  if (!format.isValid) return format;
  const consistency = validateConsistency(field.value, fieldName, fields);
  if (!consistency.isValid) return consistency;
  const cross = validateCrossReference(field.value, fieldName, fields);
  return cross.isValid ? format : cross;
}

function applyCodeDrivenReviews(fields: Record<string, ExtractedField>): void {
  for (const [name, field] of Object.entries(fields)) {
    const review = reviewField(name, field, fields);
    fields[name] = { ...field, isValid: review.isValid, validationMessage: review.message };
  }
}

function toFieldReviews(fields: Record<string, ExtractedField>): NonNullable<AgentMemoryUpdate['fieldReviews']> {
  return Object.fromEntries(Object.entries(fields).map(([name, field]) => [name, {
    value: field.value,
    isValid: field.isValid !== false,
    validationMessage: field.validationMessage,
  }]));
}

const MAX_BATCH_REVIEW_ROUNDS = 8;

function normalizeStructuredFields(entries: Record<string, unknown>[], memory: Readonly<AgentMemory>) {
  const extractedAt = Date.now();
  const candidates = entries.map((entry, idx) => {
    const label = typeof entry.field_name === 'string' && entry.field_name ? `fields[${idx}] ("${entry.field_name}")` : `fields[${idx}]`;
    const checked = <T>(fn: () => T): T => {
      try { return fn(); } catch (error) {
        throw new TypeError(`Invalid field entry ${label}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
    };
    const rawFieldName = checked(() => assertString(entry, 'field_name'));
    const field_name = normalizeAgentFieldName(memory.documentAnalysis.documentType, rawFieldName);
    const field_value = checked(() => assertString(entry, 'field_value'));
    const confidence = checked(() => assertConfidence(entry, 'confidence'));
    const validation_rule = typeof entry.validation_rule === 'string' ? entry.validation_rule : inferValidationRule(field_name);
    const location = isRecord(entry.location) ? checked(() => assertNormalizedRegion(entry.location, 'location')) : undefined;
    return { field_name, rawFieldName, field: { value: field_value, confidence, validation_rule, location, extractedAt } };
  });

  const runRound = (prev: Record<string, ExtractedField>) => {
    const acceptedFields: Record<string, ExtractedField> = {};
    const reviews = candidates.map(({ field_name, field }) => {
      const review = reviewField(field_name, field, { ...memory.extractedFields, ...prev, [field_name]: field });
      const prepared: ExtractedField = { ...field, isValid: review.isValid, validationMessage: review.message };
      const current = Object.hasOwn(acceptedFields, field_name)
        ? acceptedFields[field_name]
        : Object.hasOwn(memory.extractedFields, field_name) ? memory.extractedFields[field_name] : undefined;
      if (!current || shouldReplaceField(current, prepared)) {
        acceptedFields[field_name] = current ? mergeField(current, prepared) : prepared;
      }
      return review;
    });
    return { acceptedFields, reviews };
  };

  let round = runRound({});
  for (let i = 1; i < MAX_BATCH_REVIEW_ROUNDS; i += 1) {
    const next = runRound(round.acceptedFields);
    const settled = round.reviews.every((r, idx) => r.isValid === next.reviews[idx].isValid && r.message === next.reviews[idx].message);
    round = next;
    if (settled) break;
  }

  return {
    acceptedFields: round.acceptedFields,
    extractedSummaries: candidates.map(({ field_name, rawFieldName, field }, idx) => ({
      field_name,
      original_field_name: rawFieldName,
      field_value: field.value,
      confidence: field.confidence,
      validation_rule: field.validation_rule,
      ...(field.location ? { location: field.location } : {}),
      isValid: round.reviews[idx].isValid,
      validationMessage: round.reviews[idx].message,
    })),
  };
}

export async function executeReOcrRegion(
  args: Record<string, unknown>,
  fileData: string,
  mimeType: string,
  memory: Readonly<AgentMemory>,
  clientConfig: AgentClientConfig,
): Promise<AgentFunctionResult> {
  try {
    const region = assertNormalizedRegion(args.region);
    const focus = assertString(args, 'focus');
    const explicitTargets = Array.isArray(args.target_fields)
      ? args.target_fields.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      : [];
    const confidenceThreshold = args.confidence_threshold === undefined ? 0.7 : assertConfidence(args, 'confidence_threshold');
    const targetFields = explicitTargets.length > 0 ? explicitTargets : getAgentReadiness(memory).missingRequiredFields;
    const schema = getAgentDocumentSchema(memory.documentAnalysis.documentType);
    if (!clientConfig.regionCropper) throw new Error('Region refinement is not configured for this runtime');

    const cropped = await clientConfig.regionCropper(fileData, mimeType, region, clientConfig.abortSignal);
    const base64Data = extractBase64Payload(cropped.dataUrl);
    if (!base64Data) throw new Error('Failed to generate cropped region image for refinement');

    const prompt = [
      'Return valid JSON only without markdown fences.',
      'Re-read this cropped document region and respond with {"fields":[{"field_name":"string","field_value":"string","confidence":0.0,"validation_rule":"string"}]}.',
      `Source page ${region.page}, original coordinates ${JSON.stringify(region)}. Focus: ${focus}.`,
      `Document type: ${normalizeAgentDocumentType(memory.documentAnalysis.documentType)}.`,
      schema
        ? `Canonical fields: ${[...schema.requiredFields, ...schema.optionalFields].join(', ')}.`
        : 'Use concise canonical field names.',
      targetFields.length > 0 ? `Target fields: ${targetFields.join(', ')}.` : 'Recover high-value visible structured fields.',
      `Only return fields visible in this region with confidence >= ${confidenceThreshold.toFixed(2)}, or {"fields":[]}.`,
    ].join(' ');

    let rawText: string;
    if (clientConfig.regionStructuredExtractor) {
      const val = await clientConfig.regionStructuredExtractor(
        cropped.dataUrl, cropped.mimeType, RE_OCR_RESPONSE_SCHEMA, prompt, clientConfig.abortSignal,
      );
      rawText = typeof val === 'string' ? val : JSON.stringify(val);
    } else {
      rawText = await generateGeminiContent({
        clientConfig: {
          apiKey: clientConfig.apiKey,
          model: clientConfig.model as GeminiModel,
          thinkingConfig: clientConfig.thinkingConfig,
          baseUrl: clientConfig.baseUrl,
          headers: clientConfig.headers,
          runtime: clientConfig.runtime,
        },
        parts: [{ text: prompt }, { inlineData: { mimeType: cropped.mimeType, data: base64Data } }],
        operation: 'Region re-OCR',
        maxOutputTokens: 8192,
        mimeType: cropped.mimeType,
        responseJsonSchema: RE_OCR_RESPONSE_SCHEMA,
        abortSignal: clientConfig.abortSignal,
      });
    }

    const filtered = parseRegionFieldPayload(rawText).filter(
      (entry) => (typeof entry.confidence === 'number' ? entry.confidence : 0) >= confidenceThreshold,
    );
    const { acceptedFields, extractedSummaries } = normalizeStructuredFields(
      filtered.map(({ location: _drop, ...entry }) => entry),
      memory,
    );
    for (const field of Object.values(acceptedFields)) field.location = region;

    const simulated = { ...memory.extractedFields, ...acceptedFields };
    applyCodeDrivenReviews(simulated);
    const readiness = getAgentReadiness({ documentAnalysis: memory.documentAnalysis, extractedFields: simulated });
    const count = Object.keys(acceptedFields).length;

    return {
      success: true,
      data: {
        region, focus, targetFields,
        fieldCandidates: extractedSummaries.map((s) => ({ ...s, location: region })),
        fieldCount: count,
        confidenceThreshold,
        crop: { mimeType: cropped.mimeType, width: cropped.width, height: cropped.height },
      },
      memoryUpdate: {
        extractedFields: acceptedFields,
        fieldReviews: toFieldReviews(simulated),
        confidence: readiness.averageConfidence,
        processingHistoryItem: {
          type: 'function_call',
          content: `Re-OCR recovered ${count} fields from page ${region.page}, region ${JSON.stringify(region)}`,
          functionCall: { name: 're_ocr_region', arguments: args },
          functionResult: {
            success: true,
            data: { fieldCount: count, recoveredFields: Object.keys(acceptedFields), missingRequiredFields: readiness.missingRequiredFields },
          },
          timestamp: Date.now(),
        },
      },
    };
  } catch (error) {
    if (
      clientConfig.abortSignal?.aborted
      || isProviderCostLimitError(error)
      || isFatalGeminiError(error)
      || isRetryableGeminiError(error)
      || (error instanceof Error && (error.name === 'AbortError' || error.name === 'ProviderApiError'))
    ) {
      throw error;
    }
    return { success: false, error: error instanceof Error ? error.message : 'Re-OCR failed' };
  }
}

export function executeExtractFieldsBatch(
  args: Record<string, unknown>,
  _fileData: string,
  _mimeType: string,
  memory: Readonly<AgentMemory>,
): Promise<AgentFunctionResult> {
  try {
    const { acceptedFields, extractedSummaries } = normalizeStructuredFields(assertArray(args, 'fields'), memory);
    const simulated = { ...memory.extractedFields, ...acceptedFields };
    applyCodeDrivenReviews(simulated);
    const readiness = getAgentReadiness({ documentAnalysis: memory.documentAnalysis, extractedFields: simulated });
    const count = Object.keys(acceptedFields).length;

    return Promise.resolve({
      success: true,
      data: {
        fieldCount: count,
        fields: extractedSummaries,
        requiredCoverage: readiness.requiredCoverage,
        missingRequiredFields: readiness.missingRequiredFields,
      },
      memoryUpdate: {
        extractedFields: acceptedFields,
        fieldReviews: toFieldReviews(simulated),
        confidence: readiness.averageConfidence,
        processingHistoryItem: {
          type: 'function_call',
          content: `Batch extracted ${count} fields`,
          functionCall: { name: 'extract_fields_batch', arguments: args },
          functionResult: {
            success: true,
            data: { fieldCount: count, requiredCoverage: readiness.requiredCoverage, missingRequiredFields: readiness.missingRequiredFields },
          },
          timestamp: Date.now(),
        },
      },
    });
  } catch (error) {
    return Promise.resolve({ success: false, error: error instanceof Error ? error.message : 'Batch field extraction failed' });
  }
}

export function executeAnalyzeDocumentStructure(
  args: Record<string, unknown>,
  _fileData: string,
  _mimeType: string,
  memory: Readonly<AgentMemory>,
): Promise<AgentFunctionResult> {
  try {
    const document_type = normalizeAgentDocumentType(assertString(args, 'document_type'));
    const layout_analysis = assertObject(args, 'layout_analysis');
    const extraction_strategy = assertString(args, 'extraction_strategy');
    const confidence = assertConfidence(args, 'confidence');
    const schema = getAgentDocumentSchema(document_type);
    const featureCount = Array.isArray(layout_analysis.features) ? layout_analysis.features.length : 0;
    const complexity: 'low' | 'medium' | 'high' = featureCount > 10 ? 'high' : featureCount > 5 ? 'medium' : 'low';
    const specialFeatures = Array.isArray(layout_analysis.specialFeatures)
      ? layout_analysis.specialFeatures.filter((f): f is string => typeof f === 'string')
      : [];
    const analysis = { pageCount: memory.documentAnalysis.pageCount, documentType: document_type, complexity, specialFeatures };

    return Promise.resolve({
      success: true,
      data: {
        document_type, layout_analysis, extraction_strategy, confidence,
        required_fields: schema?.requiredFields ?? [],
        optional_fields: schema?.optionalFields ?? [],
        complexity, specialFeatures,
      },
      memoryUpdate: {
        documentAnalysis: analysis,
        processingHistoryItem: {
          type: 'function_call',
          content: `Document structure analyzed: ${document_type}`,
          functionCall: { name: 'analyze_document_structure', arguments: args },
          functionResult: { success: true, data: { document_type, extraction_strategy, confidence } },
          timestamp: Date.now(),
        },
      },
    });
  } catch (error) {
    return Promise.resolve({ success: false, error: error instanceof Error ? error.message : 'Document analysis failed' });
  }
}
