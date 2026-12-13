import { createHash } from 'node:crypto';
import path from 'node:path';

import Ajv2020, { type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';

import type { AgentStep } from '@open-ocr/engine/agentTypes';
import { FILE_CONSTRAINTS } from '@open-ocr/engine/constants';
import type { ThinkingLevel } from '@open-ocr/engine/gemini';
import {
  PROVIDER_PROFILES,
  type GatewayId,
  type ProviderCapabilities,
  type ProviderId,
  type ProviderUsageSnapshot,
} from '@open-ocr/engine/providers';
import { isRecord } from '@open-ocr/engine/shared';
import { listExtractionPresets } from '@open-ocr/engine/templates';
import capabilitiesV2Schema from '../schemas/capabilities-v2.schema.json';
import errorV2Schema from '../schemas/error-v2.schema.json';
import eventV2Schema from '../schemas/event-v2.schema.json';
import requestV2Schema from '../schemas/request-v2.schema.json';
import resultV2Schema from '../schemas/result-v2.schema.json';
import { cliThinkingLevels, defaultCliThinkingLevel } from './config';
import { CliExitError, OCR_ERROR_CODES, type OcrErrorCode, type OcrErrorPayload } from './errors';
import { OCR_REQUEST_LIMITS, type NumericRange, type OcrRequestLimitKey } from './limits';
import type { ArtifactExtension, ArtifactTarget } from './output';
import type { BatchSummary, CliFormat, CliMode, OcrJobResult } from './types';

export const OCR_PROTOCOL_VERSION = 2 as const;
export type OcrProtocolVersion = typeof OCR_PROTOCOL_VERSION;
export const OCR_PROTOCOL_SCHEMA_IDS = {
  request: requestV2Schema.$id,
  result: resultV2Schema.$id,
  event: eventV2Schema.$id,
  error: errorV2Schema.$id,
  capabilities: capabilitiesV2Schema.$id,
} as const;

export const OCR_PROTOCOL_SCHEMAS = {
  request: requestV2Schema,
  result: resultV2Schema,
  event: eventV2Schema,
  error: errorV2Schema,
  capabilities: capabilitiesV2Schema,
  'request-v2': requestV2Schema,
  'result-v2': resultV2Schema,
  'event-v2': eventV2Schema,
  'error-v2': errorV2Schema,
  'capabilities-v2': capabilitiesV2Schema,
  'https://open-ocr.dev/schemas/request-v2.schema.json': requestV2Schema,
  'https://open-ocr.dev/schemas/result-v2.schema.json': resultV2Schema,
  'https://open-ocr.dev/schemas/event-v2.schema.json': eventV2Schema,
  'https://open-ocr.dev/schemas/error-v2.schema.json': errorV2Schema,
  'https://open-ocr.dev/schemas/capabilities-v2.schema.json': capabilitiesV2Schema,
} as const;

export const OCR_PROTOCOL_SCHEMA_NAMES: readonly string[] = Object.keys(OCR_PROTOCOL_SCHEMAS)
  .filter((name) => !name.includes('://'));

export interface OcrJobRequestPathInput {
  type: 'path';
  path: string;
}

export interface OcrJobRequestStdinInput {
  type: 'stdin';
  name?: string;
  mimeType?: string;
}

export interface OcrJobRequestBase64Input {
  type: 'base64';
  data: string;
  mimeType: string;
  name?: string;
}

export interface OcrJobRequestUrlInput {
  type: 'url';
  url: string;
}

export type OcrJobRequestInput =
  | OcrJobRequestPathInput
  | OcrJobRequestStdinInput
  | OcrJobRequestBase64Input
  | OcrJobRequestUrlInput;

export function isStdinRequestInput(input: unknown): boolean {
  return isRecord(input) && (input.type === 'stdin' || (input.type === 'path' && input.path === '-'));
}

export type OcrProgressLevel = 'off' | 'standard' | 'detailed';
export type OcrDeliveryMode = 'inline' | 'reference';

export interface OcrJobRequest {
  protocolVersion: OcrProtocolVersion;
  operation: 'extract';
  inputs: OcrJobRequestInput[];
  configPath?: string;
  noConfig?: boolean;
  provider?: {
    id?: ProviderId;
    gateway?: GatewayId;
    model?: string;
  };
  extraction?: {
    mode?: CliMode;
    preset?: string;
    contentFormat?: CliFormat;
    schema?: Record<string, unknown>;
    schemaPath?: string;
    pages?: string;
    instructions?: string[];
    thinking?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
    progress?: OcrProgressLevel;
    detectImages?: boolean;
    detectMath?: boolean;
    maxTokens?: number;
    maxIterations?: number;
    confidenceThreshold?: number;
  };
  execution?: {
    concurrency?: number;
    retries?: number;
    timeoutSeconds?: number;
    maxFiles?: number;
    maxTotalMb?: number;
    maxCostUsd?: number;
    requestsPerMinute?: number;
    failFast?: boolean;
  };
  discovery?: {
    hidden?: boolean;
    exclude?: string[];
  };
  web?: {
    analysis?: 'individual' | 'combined' | 'comparison';
  };
  delivery?: {
    mode?: OcrDeliveryMode;
    outputDirectory?: string;
    resume?: boolean;
  };
  dryRun?: boolean;
}

export interface OcrArtifactReference {
  path: string;
  mediaType: string;
  kind: 'markdown' | 'json' | 'csv' | 'agent-steps';
}

export type OcrProtocolStepKind =
  | 'runtime'
  | 'thought_summary'
  | 'reasoning'
  | 'model_output'
  | 'tool_call'
  | 'tool_result'
  | 'error';

export interface OcrProtocolStep {
  kind: OcrProtocolStepKind;
  status: 'started' | 'in_progress' | 'completed' | 'failed' | 'skipped';
  stepId?: string;
  callId?: string;
  name?: string;
  text?: string;
  delta?: boolean;
  arguments?: Record<string, unknown>;
  result?: unknown;
  error?: OcrErrorPayload;
}

export interface OcrProtocolDocument {
  documentId: string;
  source: string;
  status: OcrJobResult['status'];
  mode: CliMode;
  provider: ProviderId;
  gateway: GatewayId;
  model: string;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  attempts: number;
  skipReason?: OcrJobResult['skipReason'];
  partialReason?: OcrJobResult['partialReason'];
  nextAction?: OcrJobResult['nextAction'];
  artifacts: OcrArtifactReference[];
  plannedArtifacts: OcrArtifactReference[];
  selectedPages?: number[];
  content?: {
    markdown?: string;
    json?: unknown;
    csv?: string;
    agentSteps?: OcrProtocolStep[];
  };
  warnings?: string[];
  error?: OcrErrorPayload;
}

export interface OcrRunResult {
  protocolVersion: OcrProtocolVersion;
  type: 'run.result';
  ok: boolean;
  runId: string;
  status: 'succeeded' | 'partial' | 'failed' | 'validated' | 'cancelled' | 'cost_limited';
  startedAt: string;
  completedAt: string;
  durationMs: number;
  total: number;
  succeeded: number;
  partial: number;
  failed: number;
  skipped: number;
  mode: CliMode;
  provider: ProviderId;
  gateway: GatewayId;
  model: string;
  usage: ProviderUsageSnapshot;
  costLimitUsd?: number;
  costLimitReached: boolean;
  warnings: string[];
  documents: OcrProtocolDocument[];
}

export interface OcrRunFailure {
  protocolVersion: OcrProtocolVersion;
  type: 'run.result';
  ok: false;
  runId: string;
  status: 'failed';
  warnings?: string[];
  error: OcrErrorPayload;
}

export type OcrMachineResult = OcrRunResult | OcrRunFailure;

export type OcrEventType =
  | 'run.started'
  | 'run.warning'
  | 'document.started'
  | 'document.progress'
  | 'document.completed'
  | 'document.partial'
  | 'document.failed'
  | 'document.skipped'
  | 'run.completed'
  | 'run.failed';

export interface OcrJobEvent {
  protocolVersion: OcrProtocolVersion;
  type: OcrEventType;
  runId: string;
  sequence: number;
  timestamp: string;
  message?: string;
  warnings?: string[];
  total?: number;
  provider?: ProviderId;
  gateway?: GatewayId;
  model?: string;
  mode?: CliMode;
  dryRun?: boolean;
  documentId?: string;
  index?: number;
  source?: string;
  step?: OcrProtocolStep;
  document?: OcrProtocolDocument;
  result?: OcrRunResult;
  error?: OcrErrorPayload;
}

export type OcrJobEventSink = (event: OcrJobEvent) => void | Promise<void>;

export interface OcrCapabilities {
  protocolVersion: 2;
  supportedProtocolVersions: [2];
  cliVersion: string;
  operations: ['extract'];
  inputKinds: ['path', 'stdin', 'base64', 'url'];
  modes: CliMode[];
  contentFormats: CliFormat[];
  responseFormats: ['json', 'jsonl'];
  deliveryModes: ['inline', 'reference'];
  progressLevels: ['off', 'standard', 'detailed'];
  progressStepKinds: OcrProtocolStepKind[];
  features: string[];
  errorCodes: OcrErrorCode[];
  exitCodes: { success: 0; incomplete: 1; invalid: 2; interrupted: 130; terminated: 143 };
  providers: Array<{
    id: ProviderId;
    label: string;
    defaultModel: string | null;
    models: string[];
    inputImageMimeTypes?: string[];
    capabilities: ProviderCapabilities;
    reasoning?: {
      byModel: Record<string, { levels: ThinkingLevel[]; defaultLevel: ThinkingLevel }>;
      fallbackLevels: ThinkingLevel[];
    };
  }>;
  presets: Array<{ id: string; label: string; description: string; outputShape: 'record' | 'table' }>;
  limits: {
    imageBytes: number;
    pdfBytes: number;
    pdfPages: number;
    selectedPdfPages: number;
    inlineBase64Bytes: number;
    customSchemaBytes: number;
    customSchemaDepth: number;
    request: Record<OcrRequestLimitKey, NumericRange>;
  };
  schemas: typeof OCR_PROTOCOL_SCHEMA_IDS;
  schemaAccess: { command: 'open-ocr-cli schema <name>'; packageDirectory: 'schemas'; networkFetch: false };
}

const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false, verbose: true });
addFormats(ajv);
ajv.addSchema(errorV2Schema);
ajv.addSchema(resultV2Schema);

function requireValidator<T>(validator: ValidateFunction<T> | undefined, label: string): ValidateFunction<T> {
  if (!validator) throw new Error(`Could not compile the ${label} schema`);
  return validator;
}

const requestV2Validator: ValidateFunction<OcrJobRequest> = ajv.compile(requestV2Schema);
const resultV2Validator = requireValidator(ajv.getSchema<OcrMachineResult>(resultV2Schema.$id), 'OCR result v2');
const eventV2Validator: ValidateFunction<OcrJobEvent> = ajv.compile(eventV2Schema);
const capabilitiesValidator: ValidateFunction<OcrCapabilities> = ajv.compile(capabilitiesV2Schema);

const MAX_VALIDATION_CLAUSES = 4;
const MAX_LISTED_FIELDS = 6;

interface UnionDiscriminator {
  field: string;
  branchValues: string[][];
  values: string[];
}

const schemaProperties = (s: unknown): string[] => (isRecord(s) && isRecord(s.properties) ? Object.keys(s.properties) : []);
const schemaRequired = (s: unknown): string[] =>
  (isRecord(s) && Array.isArray(s.required) ? s.required.filter((n): n is string => typeof n === 'string') : []);

function schemaLiteralValues(schema: unknown): string[] | undefined {
  if (!isRecord(schema)) return undefined;
  if (typeof schema.const === 'string') return [schema.const];
  if (!Array.isArray(schema.enum) || schema.enum.length === 0) return undefined;
  const values = schema.enum.filter((v): v is string => typeof v === 'string');
  return values.length === schema.enum.length ? values : undefined;
}

const paramString = (error: ErrorObject, key: string): string | undefined => {
  const value = (error.params as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : undefined;
};

function unionDiscriminator(branches: unknown[]): UnionDiscriminator | undefined {
  if (branches.length < 2) return undefined;
  for (const field of schemaRequired(branches[0])) {
    const branchValues: string[][] = [];
    for (const branch of branches) {
      if (!schemaRequired(branch).includes(field)) break;
      const props = isRecord(branch) && isRecord(branch.properties) ? branch.properties : undefined;
      const values = schemaLiteralValues(props?.[field]);
      if (!values) break;
      branchValues.push(values);
    }
    if (branchValues.length === branches.length) {
      return { field, branchValues, values: [...new Set(branchValues.flat())] };
    }
  }
  return undefined;
}

function withInstanceLabel(instancePath: string, clause: string): string {
  if (!instancePath) return clause;
  const label = instancePath
    .split('/')
    .slice(1)
    .map((s) => s.replace(/~1/gu, '/').replace(/~0/gu, '~'))
    .reduce((acc, seg) => (/^\d+$/u.test(seg) ? `${acc}[${seg}]` : acc ? `${acc}.${seg}` : seg), '');
  return label ? `${label}: ${clause}` : clause;
}

const quoted = (fields: string[]): string => fields.map((f) => `'${f}'`).join(', ');
const fieldList = (fields: string[]): string =>
  (fields.length <= MAX_LISTED_FIELDS ? fields.join(', ') : `${fields.slice(0, MAX_LISTED_FIELDS).join(', ')}, +${fields.length - MAX_LISTED_FIELDS} more`);

function unknownFieldClause(fields: string[], allowed: string[]): string {
  const noun = fields.length === 1 ? 'unknown field' : 'unknown fields';
  return `${noun} ${quoted(fields)}${allowed.length > 0 ? ` — allowed fields: ${fieldList(allowed)}` : ''}`;
}

function keywordClause(error: ErrorObject): string {
  if (error.keyword === 'enum') {
    const allowed: unknown = (error.params as Record<string, unknown>).allowedValues;
    if (Array.isArray(allowed)) return `must be one of: ${allowed.map(String).join(', ')}`;
  }
  if (error.keyword === 'const') {
    return `must be ${JSON.stringify((error.params as Record<string, unknown>).allowedValue)}`;
  }
  return error.message ?? 'is invalid';
}

function instancePathClauses(instancePath: string, group: ErrorObject[]): string[] {
  const unknown: string[] = [];
  const missing: string[] = [];
  const other: string[] = [];
  let allowed: string[] = [];
  for (const err of group) {
    if (err.keyword === 'additionalProperties') {
      const f = paramString(err, 'additionalProperty');
      if (f && !unknown.includes(f)) unknown.push(f);
      if (allowed.length === 0) allowed = schemaProperties(err.parentSchema);
    } else if (err.keyword === 'required') {
      const f = paramString(err, 'missingProperty');
      if (f && !missing.includes(f)) missing.push(f);
    } else {
      other.push(keywordClause(err));
    }
  }
  const clauses: string[] = [];
  if (unknown.length > 0) clauses.push(unknownFieldClause(unknown, allowed));
  if (missing.length > 0) clauses.push(`${missing.length === 1 ? 'missing required field' : 'missing required fields'} ${quoted(missing)}`);
  clauses.push(...other);
  return clauses.map((c) => withInstanceLabel(instancePath, c));
}

function unionClauses(unionError: ErrorObject, branchErrors: ErrorObject[]): string[] {
  if (branchErrors.length === 0) return [];
  const branches: unknown[] = Array.isArray(unionError.schema) ? unionError.schema : [];
  const ip = unionError.instancePath;
  const disc = unionDiscriminator(branches);
  const data = isRecord(unionError.data) ? unionError.data : undefined;

  if (disc && data && typeof data[disc.field] === 'string') {
    const selector = data[disc.field] as string;
    const matched = disc.branchValues.map((vals, i) => (vals.includes(selector) ? i : -1)).filter((i) => i >= 0);
    if (matched.length === 1) {
      const prefix = `${unionError.schemaPath}/${matched[0]}/`;
      const clauses = validationClauses(branchErrors.filter((e) => e.schemaPath.startsWith(prefix)));
      if (clauses.length > 0) return clauses;
    }
    return [withInstanceLabel(ip, `${disc.field} must be one of: ${disc.values.join(', ')}`)];
  }

  const knownFields = [...new Set(branches.flatMap(schemaProperties))];
  const unknownFields = data && knownFields.length > 0 ? Object.keys(data).filter((f) => !knownFields.includes(f)) : [];
  if (unknownFields.length > 0) {
    const renamed = disc && data && data[disc.field] === undefined
      ? unknownFields.find((f) => typeof data[f] === 'string' && disc.values.includes(data[f]))
      : undefined;
    if (renamed && disc) {
      const hint = unknownFields.length === 1 ? `did you mean '${disc.field}'?` : `did you mean '${disc.field}' instead of '${renamed}'?`;
      return [withInstanceLabel(ip, `${unknownFields.length === 1 ? 'unknown field' : 'unknown fields'} ${quoted(unknownFields)} — ${hint} (${disc.field} must be one of: ${disc.values.join(', ')})`)];
    }
    return [withInstanceLabel(ip, unknownFieldClause(unknownFields, knownFields))];
  }
  if (disc) return [withInstanceLabel(ip, `missing required field '${disc.field}' — must be one of: ${disc.values.join(', ')}`)];

  const typeNames: string[] = [];
  if (branchErrors.every((e) => e.keyword === 'type' && e.instancePath === ip && paramString(e, 'type'))) {
    for (const e of branchErrors) {
      const t = paramString(e, 'type')!;
      if (!typeNames.includes(t)) typeNames.push(t);
    }
  }
  if (typeNames.length > 1) return [withInstanceLabel(ip, `must be ${typeNames.join(' or ')}`)];

  const byBranch = new Map<number, ErrorObject[]>();
  for (const e of branchErrors) {
    if (!e.schemaPath.startsWith(`${unionError.schemaPath}/`)) continue;
    const idx = Number.parseInt(e.schemaPath.slice(unionError.schemaPath.length + 1).split('/')[0], 10);
    if (Number.isInteger(idx)) {
      const list = byBranch.get(idx);
      if (list) list.push(e);
      else byBranch.set(idx, [e]);
    }
  }
  let closest: ErrorObject[] = [];
  for (const bucket of byBranch.values()) {
    if (closest.length === 0 || bucket.length < closest.length) closest = bucket;
  }
  const closestClauses = closest.length > 0 ? validationClauses(closest) : [];
  return closestClauses.length > 0 ? closestClauses : [withInstanceLabel(ip, unionError.message ?? 'is invalid')];
}

const cmp = (a: string, b: string): number => (a === b ? 0 : a < b ? -1 : 1);

function errorsWithInstancePath(sorted: readonly ErrorObject[], target: string, prefix: boolean): ErrorObject[] {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (cmp(sorted[mid].instancePath, target) < 0) lo = mid + 1;
    else hi = mid;
  }
  const matches: ErrorObject[] = [];
  for (let i = lo; i < sorted.length; i += 1) {
    const ip = sorted[i].instancePath;
    if (prefix ? !ip.startsWith(target) : ip !== target) break;
    matches.push(sorted[i]);
  }
  return matches;
}

function validationClauses(allErrors: ErrorObject[]): string[] {
  const errors = allErrors.filter((e) => e.keyword !== 'if');
  const unions = errors
    .filter((e) => e.keyword === 'oneOf' || e.keyword === 'anyOf')
    .sort((a, b) => a.schemaPath.length - b.schemaPath.length);
  const consumed = new Set<ErrorObject>();
  const branchesByUnion = new Map<ErrorObject, ErrorObject[]>();
  const byInstance = [...errors].sort((a, b) => cmp(a.instancePath, b.instancePath));
  const order = new Map(errors.map((e, i) => [e, i]));

  for (const u of unions) {
    if (consumed.has(u)) continue;
    const owned = [
      ...errorsWithInstancePath(byInstance, u.instancePath, false),
      ...errorsWithInstancePath(byInstance, `${u.instancePath}/`, true),
    ]
      .filter((e) => e !== u && !consumed.has(e) && e.schemaPath.startsWith(`${u.schemaPath}/`))
      .sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
    for (const e of owned) consumed.add(e);
    branchesByUnion.set(u, owned);
  }

  const renderers: Array<() => string[]> = [];
  const groups = new Map<string, ErrorObject[]>();
  for (const e of errors) {
    if (consumed.has(e)) continue;
    const owned = branchesByUnion.get(e);
    if (owned) {
      renderers.push(() => unionClauses(e, owned));
      continue;
    }
    const g = groups.get(e.instancePath);
    if (g) g.push(e);
    else {
      const started = [e];
      groups.set(e.instancePath, started);
      renderers.push(() => instancePathClauses(e.instancePath, started));
    }
  }
  return [...new Set(renderers.flatMap((render) => render()))];
}

function validationMessage(errors: ErrorObject[] | null | undefined): string {
  const reported = errors ?? [];
  const collapsed = validationClauses(reported);
  const clauses = collapsed.length > 0
    ? collapsed
    : [...new Set(reported.map((e) => withInstanceLabel(e.instancePath, e.message ?? 'is invalid')))];
  if (clauses.length === 0) return 'is invalid';
  const shown = clauses.slice(0, MAX_VALIDATION_CLAUSES);
  const rem = clauses.length - shown.length;
  const text = rem > 0 ? `${shown.join('; ')}; (+${rem} more ${rem === 1 ? 'issue' : 'issues'})` : shown.join('; ');
  return text.replace(/\s+/gu, ' ').trim();
}

function assertValid<T>(
  validator: ValidateFunction<T>,
  value: unknown,
  label: string,
  schemaName: 'request' | 'result' | 'event' | 'capabilities',
): asserts value is T {
  if (validator(value)) return;
  if (schemaName !== 'request') {
    throw new CliExitError(`${label}: ${validationMessage(validator.errors)}`, 1, {
      code: 'INTERNAL', category: 'internal', retryable: false,
    });
  }
  throw new CliExitError(`${label}: ${validationMessage(validator.errors)}`, 2, {
    code: 'CONFIG_INVALID',
    category: 'configuration',
    retryable: false,
    hint: `Compare the payload with the bundled schema: open-ocr-cli schema ${schemaName}.`,
  });
}

export interface OcrExtractionSemantics {
  mode?: string;
  preset?: string;
  hasSchema: boolean;
  contentFormat?: string;
}

const PRESET_OUTPUT_SHAPES: ReadonlyMap<string, 'record' | 'table'> = new Map(
  listExtractionPresets().map((p) => [p.id, p.outputShape]),
);
const TABLE_PRESET_IDS: readonly string[] = [...PRESET_OUTPUT_SHAPES].filter(([, s]) => s === 'table').map(([id]) => id);

export function ocrExtractionSemanticError(extraction: OcrExtractionSemantics): string | undefined {
  const { mode, preset, hasSchema, contentFormat } = extraction;
  const hasPreset = preset !== undefined;
  if (hasPreset && hasSchema) return 'OCR extraction.preset cannot be combined with extraction.schema or extraction.schemaPath.';
  if (mode === 'template' && !hasPreset) return 'OCR extraction.preset is required when extraction.mode is template.';
  if (hasPreset && mode !== undefined && mode !== 'template') return 'OCR extraction.preset requires extraction.mode to be template or omitted.';
  if (hasSchema && mode !== undefined && mode !== 'simple') return 'OCR custom schemas require extraction.mode to be simple or omitted.';
  if (hasSchema && contentFormat !== undefined && contentFormat !== 'json') {
    return 'OCR custom schemas require extraction.contentFormat to be json or omitted.';
  }
  if (contentFormat === 'csv' && mode !== 'template' && !(mode === undefined && hasPreset)) {
    return 'OCR extraction.contentFormat csv requires template mode and a preset.';
  }
  if (contentFormat === 'csv' && preset !== undefined && PRESET_OUTPUT_SHAPES.get(preset) === 'record') {
    return `OCR extraction.preset ${preset} extracts a single record per document, so it cannot produce CSV rows. `
      + `Use extraction.contentFormat json or markdown, or a table preset: ${TABLE_PRESET_IDS.join(', ')}.`;
  }
  return undefined;
}

export function ocrUrlExtractionSemanticError(extraction: {
  mode?: unknown;
  preset?: unknown;
  hasSchema?: boolean;
  contentFormat?: unknown;
  pages?: unknown;
}): string | undefined {
  if (extraction.pages !== undefined) return 'OCR extraction.pages is not supported for URL inputs.';
  const unsupportedMode = extraction.mode !== undefined && extraction.mode !== 'simple';
  const unsupportedFormat = extraction.contentFormat !== undefined
    && extraction.contentFormat !== 'markdown'
    && extraction.contentFormat !== 'json';
  if (unsupportedMode || extraction.preset !== undefined || unsupportedFormat) {
    return 'OCR URL inputs support simple mode with markdown or JSON output only.';
  }
  return undefined;
}

function deliverySemanticError(delivery: unknown): string | undefined {
  if (!isRecord(delivery) || delivery.mode !== 'inline') return undefined;
  const conflicting = ['outputDirectory', 'resume'].filter((f) => delivery[f] !== undefined);
  if (conflicting.length === 0) return undefined;
  const fields = conflicting.map((f) => `delivery.${f}`).join(' and ');
  return `OCR ${fields} cannot be combined with delivery.mode inline: inline delivery returns content in the `
    + `response and writes no artifact files. Set delivery.mode to reference to write artifacts to outputDirectory, or drop ${fields}.`;
}

function requestSemanticError(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  if (value.noConfig === true && typeof value.configPath === 'string') {
    return 'OCR request noConfig and configPath are mutually exclusive.';
  }
  const deliveryError = deliverySemanticError(value.delivery);
  if (deliveryError) return deliveryError;
  if (Array.isArray(value.inputs)) {
    const stdinInputs = value.inputs.filter(isStdinRequestInput);
    if (stdinInputs.length > 0 && value.inputs.length !== 1) {
      return 'An OCR stdin document must be the request\'s only input.';
    }
    const urlInputs = value.inputs.filter((input) => isRecord(input) && input.type === 'url');
    if (urlInputs.length > 0 && urlInputs.length !== value.inputs.length) {
      return 'OCR URL inputs cannot be mixed with path, base64, or stdin inputs.';
    }
    if (urlInputs.length > OCR_REQUEST_LIMITS.urlInputs.max) {
      return `Web OCR supports at most ${OCR_REQUEST_LIMITS.urlInputs.max} URLs per request; received ${urlInputs.length}.`;
    }
    if (urlInputs.length === 0 && isRecord(value.web)) return 'OCR request web options require URL inputs.';
    if (urlInputs.length > 0 && isRecord(value.extraction)) {
      const urlError = ocrUrlExtractionSemanticError({
        mode: value.extraction.mode,
        preset: value.extraction.preset,
        hasSchema: isRecord(value.extraction.schema) || typeof value.extraction.schemaPath === 'string',
        contentFormat: value.extraction.contentFormat,
        pages: value.extraction.pages,
      });
      if (urlError) return urlError;
    }
  }
  if (!isRecord(value.extraction)) return undefined;
  const ext = value.extraction;
  if (isRecord(ext.schema) && typeof ext.schemaPath === 'string') {
    return 'OCR request extraction.schema and extraction.schemaPath are mutually exclusive.';
  }
  return ocrExtractionSemanticError({
    mode: typeof ext.mode === 'string' ? ext.mode : undefined,
    preset: typeof ext.preset === 'string' ? ext.preset : undefined,
    hasSchema: isRecord(ext.schema) || typeof ext.schemaPath === 'string',
    contentFormat: typeof ext.contentFormat === 'string' ? ext.contentFormat : undefined,
  });
}

export function parseOcrJobRequest(value: unknown): OcrJobRequest {
  const version = isRecord(value) ? value.protocolVersion : undefined;
  if (version !== OCR_PROTOCOL_VERSION) {
    throw new CliExitError(`Unsupported OCR protocol version: ${String(version)}`, 2, {
      code: 'CONFIG_INVALID',
      category: 'configuration',
      retryable: false,
      hint: `Use protocolVersion ${OCR_PROTOCOL_VERSION} and inspect the bundled request schema.`,
    });
  }
  const semanticError = requestSemanticError(value);
  if (semanticError) {
    throw new CliExitError(semanticError, 2, {
      code: 'CONFIG_INVALID',
      category: 'configuration',
      retryable: false,
      hint: 'Adjust the extraction fields and validate the request again before running OCR.',
    });
  }
  assertValid(requestV2Validator, value, 'Invalid OCR request', 'request');
  return value;
}

export function assertOcrMachineResult(value: unknown): asserts value is OcrMachineResult {
  assertValid(resultV2Validator, value, 'Invalid OCR result', 'result');
}

export function assertOcrJobEvent(value: unknown): asserts value is OcrJobEvent {
  assertValid(eventV2Validator, value, 'Invalid OCR event', 'event');
}

export function assertOcrCapabilities(value: unknown): asserts value is OcrCapabilities {
  assertValid(capabilitiesValidator, value, 'Invalid OCR capabilities', 'capabilities');
}

const ARTIFACT_MEDIA_TYPES: Record<ArtifactExtension, Pick<OcrArtifactReference, 'mediaType' | 'kind'>> = {
  md: { mediaType: 'text/markdown', kind: 'markdown' },
  json: { mediaType: 'application/json', kind: 'json' },
  csv: { mediaType: 'text/csv', kind: 'csv' },
  'steps.json': { mediaType: 'application/json', kind: 'agent-steps' },
};

const artifactReference = (target: ArtifactTarget): OcrArtifactReference => ({
  path: target.path,
  ...ARTIFACT_MEDIA_TYPES[target.extension],
});

export function agentProtocolStep(step: AgentStep, progress: OcrProgressLevel): OcrProtocolStep | undefined {
  if (progress === 'off') return undefined;
  const source = step.source ?? (step.type === 'function_call' ? 'tool_call' : step.functionResult ? 'tool_result' : 'runtime');
  if (source === 'reasoning' && progress !== 'detailed') return undefined;
  if (step.delta && !step.id) throw new Error('Streaming agent progress requires a stable step ID');

  if (source === 'tool_call' || source === 'tool_result') {
    const callId = step.functionCall?.id;
    const name = step.functionCall?.name;
    if (!callId || !name) {
      throw new Error(`${source === 'tool_call' ? 'Tool-call' : 'Tool-result'} progress requires a call ID and function name`);
    }
    return source === 'tool_call'
      ? {
          kind: 'tool_call',
          status: 'started',
          ...(step.id ? { stepId: step.id } : {}),
          callId,
          name,
          ...(progress === 'detailed' && step.functionCall?.arguments ? { arguments: step.functionCall.arguments } : {}),
        }
      : {
          kind: 'tool_result',
          status: step.functionResult?.success === false ? 'failed' : 'completed',
          ...(step.id ? { stepId: step.id } : {}),
          callId,
          name,
          ...(progress === 'detailed' && step.functionResult !== undefined ? { result: step.functionResult } : {}),
        };
  }

  const kind: OcrProtocolStepKind = source === 'thought_summary' || source === 'reasoning' || source === 'model_output'
    ? source
    : step.type === 'error' ? 'error' : 'runtime';
  return {
    kind,
    status: step.type === 'error' ? 'failed' : step.delta ? 'in_progress' : 'completed',
    ...(step.id ? { stepId: step.id } : {}),
    text: step.content,
    ...(step.delta ? { delta: true } : {}),
  };
}

export function ocrDocumentId(result: Pick<OcrJobResult, 'input'>): string {
  const identity = result.input.absolutePath
    ?? `${result.input.displayPath}:${result.input.relativePath}:${result.input.size}:${result.input.mtimeMs}`;
  const hash = createHash('sha256').update(identity);
  if (result.input.stdinBytes) hash.update('\0stdin-bytes\0').update(result.input.stdinBytes);
  return hash.digest('hex').slice(0, 16);
}

function inlineContent(
  result: OcrJobResult,
  contentFormat: CliFormat,
  progress: OcrProgressLevel,
): OcrProtocolDocument['content'] | undefined {
  if (!result.artifacts) return undefined;
  const content = {
    ...((contentFormat === 'markdown' || contentFormat === 'all') && result.artifacts.markdown !== undefined
      ? { markdown: result.artifacts.markdown } : {}),
    ...((contentFormat === 'json' || contentFormat === 'all') && result.artifacts.json !== undefined
      ? { json: result.artifacts.json } : {}),
    ...((contentFormat === 'csv' || contentFormat === 'all') && result.artifacts.csv !== undefined
      ? { csv: result.artifacts.csv } : {}),
    ...(contentFormat === 'all' && result.artifacts.agentSteps !== undefined
      ? {
          agentSteps: result.artifacts.agentSteps
            .map((step) => agentProtocolStep(step, progress))
            .filter((step): step is OcrProtocolStep => step !== undefined),
        }
      : {}),
  };
  return Object.keys(content).length > 0 ? content : undefined;
}

export function toProtocolDocument(
  result: OcrJobResult,
  deliveryMode: OcrDeliveryMode = 'reference',
  contentFormat: CliFormat = 'all',
  progress: OcrProgressLevel = 'standard',
): OcrProtocolDocument {
  if (!result.provider || !result.gateway) throw new Error('Protocol documents require provider and gateway metadata');
  const content = deliveryMode === 'inline' ? inlineContent(result, contentFormat, progress) : undefined;
  return {
    documentId: ocrDocumentId(result),
    source: result.input.displayPath,
    status: result.status,
    mode: result.mode,
    provider: result.provider,
    gateway: result.gateway,
    model: result.model,
    startedAt: result.startedAt,
    completedAt: result.completedAt,
    durationMs: result.durationMs,
    attempts: result.attempts,
    ...(result.skipReason ? { skipReason: result.skipReason } : {}),
    ...(result.partialReason ? { partialReason: result.partialReason } : {}),
    ...(result.nextAction ? { nextAction: result.nextAction } : {}),
    artifacts: (result.outputArtifacts ?? []).map(artifactReference),
    plannedArtifacts: (result.plannedOutputArtifacts ?? []).map(artifactReference),
    ...(result.selectedPages?.length ? { selectedPages: [...result.selectedPages] } : {}),
    ...(content ? { content } : {}),
    ...(result.warnings?.length ? { warnings: [...result.warnings] } : {}),
    ...(result.errorDetails ? { error: result.errorDetails } : {}),
  };
}

function runStatus(summary: BatchSummary): OcrRunResult['status'] {
  if (summary.costLimitReached) return 'cost_limited';
  if (summary.results.some((r) => r.skipReason === 'cancelled')) return 'cancelled';
  if (summary.results.every((r) => r.skipReason === 'validated')) return 'validated';
  if (summary.failed > 0) {
    const hasUsable = summary.succeeded > 0
      || summary.partial > 0
      || summary.results.some((r) => r.skipReason === 'resumed' || r.skipReason === 'validated');
    return hasUsable ? 'partial' : 'failed';
  }
  return summary.partial > 0 ? 'partial' : 'succeeded';
}

export function toOcrRunResult(
  runId: string,
  summary: BatchSummary,
  deliveryMode: OcrDeliveryMode = 'reference',
  contentFormat: CliFormat = 'all',
  progress: OcrProgressLevel = 'standard',
  warnings: readonly string[] = [],
): OcrRunResult {
  if (!summary.provider || !summary.gateway) throw new Error('Protocol results require provider and gateway metadata');
  const status = runStatus(summary);
  const result: OcrRunResult = {
    protocolVersion: OCR_PROTOCOL_VERSION,
    type: 'run.result',
    ok: status === 'succeeded' || status === 'validated',
    runId,
    status,
    startedAt: summary.startedAt,
    completedAt: summary.completedAt,
    durationMs: summary.durationMs,
    total: summary.total,
    succeeded: summary.succeeded,
    partial: summary.partial,
    failed: summary.failed,
    skipped: summary.skipped,
    mode: summary.mode,
    provider: summary.provider,
    gateway: summary.gateway,
    model: summary.model,
    usage: summary.usage,
    ...(summary.costLimitUsd !== undefined ? { costLimitUsd: summary.costLimitUsd } : {}),
    costLimitReached: summary.costLimitReached,
    warnings: [...warnings],
    documents: summary.results.map((doc) => toProtocolDocument(doc, deliveryMode, contentFormat, progress)),
  };
  assertOcrMachineResult(result);
  return result;
}

export function toOcrRunFailure(
  runId: string,
  error: OcrErrorPayload,
  warnings: readonly string[] = [],
): OcrRunFailure {
  const result: OcrRunFailure = {
    protocolVersion: OCR_PROTOCOL_VERSION,
    type: 'run.result',
    ok: false,
    runId,
    status: 'failed',
    ...(warnings.length > 0 ? { warnings: [...warnings] } : {}),
    error,
  };
  assertOcrMachineResult(result);
  return result;
}

export function createOcrCapabilities(cliVersion: string): OcrCapabilities {
  const capabilities: OcrCapabilities = {
    protocolVersion: OCR_PROTOCOL_VERSION,
    supportedProtocolVersions: [OCR_PROTOCOL_VERSION],
    cliVersion,
    operations: ['extract'],
    inputKinds: ['path', 'stdin', 'base64', 'url'],
    modes: ['simple', 'template', 'agentic'],
    contentFormats: ['markdown', 'json', 'csv', 'all'],
    responseFormats: ['json', 'jsonl'],
    deliveryModes: ['inline', 'reference'],
    progressLevels: ['off', 'standard', 'detailed'],
    progressStepKinds: ['runtime', 'thought_summary', 'reasoning', 'model_output', 'tool_call', 'tool_result', 'error'],
    features: [
      'custom-json-schema',
      'credential-free-dry-run',
      'ordered-jsonl-events',
      'typed-streaming-agent-progress',
      'provider-reasoning-continuity',
      'inline-or-reference-delivery',
      'reference-first-artifacts',
      'resume',
      'request-rate-limit',
      'cost-limit',
      'typed-errors',
      'stdin-input',
      'base64-input',
      'url-input',
      'pdf-page-selection',
      'structured-url-extraction',
      'inspect',
      'batch-status',
      'hermetic-config',
      'mcp-stdio',
      'result-warnings',
      'document-warnings',
    ],
    errorCodes: [...OCR_ERROR_CODES],
    exitCodes: { success: 0, incomplete: 1, invalid: 2, interrupted: 130, terminated: 143 },
    providers: Object.values(PROVIDER_PROFILES).map((profile) => ({
      id: profile.id,
      label: profile.label,
      defaultModel: profile.defaultModel ?? null,
      models: [...profile.models],
      ...(profile.inputImageMimeTypes ? { inputImageMimeTypes: [...profile.inputImageMimeTypes] } : {}),
      capabilities: profile.capabilities,
      ...(profile.capabilities.reasoning === false || profile.capabilities.reasoning === 'unknown'
        ? {}
        : {
            reasoning: {
              byModel: Object.fromEntries(profile.models.map((model) => [model, {
                levels: [...cliThinkingLevels(profile.id, model)],
                defaultLevel: defaultCliThinkingLevel(profile.id, model),
              }])),
              fallbackLevels: [...cliThinkingLevels(profile.id, '')],
            },
          }),
    })),
    presets: listExtractionPresets().map(({ id, label, description, outputShape }) => ({ id, label, description, outputShape })),
    limits: {
      imageBytes: FILE_CONSTRAINTS.MAX_IMAGE_SIZE,
      pdfBytes: FILE_CONSTRAINTS.MAX_PDF_SIZE,
      pdfPages: FILE_CONSTRAINTS.MAX_PDF_PAGES,
      selectedPdfPages: FILE_CONSTRAINTS.MAX_SELECTED_PDF_PAGES,
      inlineBase64Bytes: FILE_CONSTRAINTS.MAX_BASE64_INPUT_BYTES,
      customSchemaBytes: 1024 * 1024,
      customSchemaDepth: 32,
      request: Object.fromEntries(
        Object.entries(OCR_REQUEST_LIMITS).map(([key, range]) => [key, { ...range }]),
      ) as Record<OcrRequestLimitKey, NumericRange>,
    },
    schemas: OCR_PROTOCOL_SCHEMA_IDS,
    schemaAccess: { command: 'open-ocr-cli schema <name>', packageDirectory: 'schemas', networkFetch: false },
  };
  assertOcrCapabilities(capabilities);
  return capabilities;
}

export function defaultAgentOutputDirectory(cwd: string, runId: string): string {
  return path.join(cwd, '.open-ocr-results', runId);
}
