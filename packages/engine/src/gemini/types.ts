/** Type definitions for the Gemini and multimodal OCR engine. */

import type { MediaInput } from '../shared';

export interface ExtractedContent {
  title?: string;
  sections: {
    heading?: string;
    level?: number;
    content: string[];
  }[];
  content?: string;
  headings?: string[];
  tables?: Array<{
    headers: string[];
    rows: string[][];
    content: string;
  }>;
  code?: string[];
  lists?: Array<{
    type: 'ordered' | 'unordered';
    items: string[];
  }>;
  markdown?: string;
}

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export interface ExtractionOptions {
  structuredOutput?: boolean;
  outputFormat?: 'markdown' | 'json';
  detectImages?: boolean;
  detectMathEquations?: boolean;
  temperature?: number;
  maxTokens?: number;
  model?: string;
  abortSignal?: AbortSignal;
  /** Optional pre-rendered page images (used when `--pages` selects specific PDF pages). */
  pages?: readonly MediaInput[];
}

export interface ExtractionInstruction {
  title?: string;
  prompt: string;
}

export interface ExtractionRule {
  id: string;
  field: string;
  description: string;
  type: 'text' | 'number' | 'date' | 'list' | 'boolean' | 'currency' | 'email' | 'url' | 'phone';
  required?: boolean;
  pattern?: string;
  example?: string;
}

export interface ExtractionPreset {
  id: string;
  label: string;
  description: string;
  rules: ExtractionRule[];
  outputShape: 'record' | 'table';
  tableColumns?: string[];
}

export interface PresetExtractedField {
  type: ExtractionRule['type'];
  value: string | number | boolean | string[] | null;
  confidence: number;
  required: boolean;
}

export interface PresetStructuredOutput {
  presetId: string;
  documentType: string;
  summary: string;
  fields: Record<string, PresetExtractedField>;
  rows?: Array<Record<string, string>>;
  warnings?: string[];
  validationErrors?: string[];
  validationWarnings?: string[];
}

export interface PresetRunResult {
  presetId: string;
  markdown: string;
  json: PresetStructuredOutput;
  csv?: string;
}

/** Curated Gemini models. The first entry is the default. */
export const GEMINI_MODELS = [
  'gemini-3.8-flash',
  'gemini-4-argon',
  'gemini-4-carbon',
  'gemini-4-hydrogen',
  'gemini-4-neon',
  'gemini-3.5-flash-lite',
] as const;

export type GeminiModel = (typeof GEMINI_MODELS)[number];

/** Provider-neutral reasoning effort (uppercase in config; lowercased at wire). */
export type ThinkingLevel = 'MINIMAL' | 'LOW' | 'MEDIUM' | 'HIGH' | 'XHIGH' | 'MAX';

export interface ThinkingConfig {
  level: ThinkingLevel;
  includeThoughts?: boolean;
}

export interface GeminiClientConfig {
  apiKey: string;
  model: GeminiModel;
  thinkingConfig?: ThinkingConfig;
  baseUrl?: string;
  headers?: Record<string, string>;
  runtime: import('../providers/runtime').ProviderExecutionContext;
}

/** Machine-readable engine error vocabulary (string union, no TS enum). */
export const OcrErrorType = {
  API_KEY_MISSING: 'API_KEY_MISSING',
  SCHEMA_INVALID: 'SCHEMA_INVALID',
  OUTPUT_INVALID: 'OUTPUT_INVALID',
} as const;

export type OcrErrorType = (typeof OcrErrorType)[keyof typeof OcrErrorType];

export class OcrError extends Error {
  constructor(
    public type: OcrErrorType,
    message: string,
    public details?: unknown,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'OcrError';
  }
}
