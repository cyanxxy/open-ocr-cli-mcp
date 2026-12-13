import type { AgentStep, AgentStopReason, NormalizedRegion } from '@open-ocr/engine/agentTypes';
import type {
  ExtractedContent,
  JsonValue,
  PresetStructuredOutput,
  ThinkingLevel,
} from '@open-ocr/engine/gemini';
import {
  GEMINI_MODELS,
  type GatewayId,
  type ProviderId,
  type ProviderUsageSnapshot,
} from '@open-ocr/engine/providers';
import type { CliExitError, OcrErrorPayload } from './errors';
import type { ArtifactTarget } from './output';

export const CLI_MODES = ['simple', 'template', 'agentic'] as const;
export type CliMode = (typeof CLI_MODES)[number];
export type OutputPathKind = 'auto' | 'file' | 'directory';

export const CLI_FORMATS = ['markdown', 'json', 'csv', 'all'] as const;
export type CliFormat = (typeof CLI_FORMATS)[number];

export const SUPPORTED_MODELS = GEMINI_MODELS;

export interface CliConfigFile {
  provider?: ProviderId;
  gateway?: GatewayId;
  model?: string;
  baseUrl?: string;
  cloudflareAccountId?: string;
  cloudflareGatewayId?: string;
  cloudflareTokenEnv?: string;
  cloudflareByok?: boolean;
  cloudflareByokAlias?: string;
  cloudflareProvider?: string;
  inputPricePerMillionUsd?: number;
  outputPricePerMillionUsd?: number;
  thinking?: ThinkingLevel;
  progress?: 'off' | 'standard' | 'detailed';
  mode?: CliMode;
  preset?: string;
  format?: CliFormat;
  output?: string;
  pages?: string;
  concurrency?: number;
  retries?: number;
  timeoutSeconds?: number;
  maxFiles?: number;
  maxTotalMb?: number;
  resume?: boolean;
  overwrite?: boolean;
  failFast?: boolean;
  hidden?: boolean;
  exclude?: string[];
  defaultExcludes?: boolean;
  instructions?: string[];
  detectImages?: boolean;
  detectMath?: boolean;
  maxTokens?: number;
  maxIterations?: number;
  confidenceThreshold?: number;
  apiKeyEnv?: string;
  schema?: string;
  maxCostUsd?: number;
  requestsPerMinute?: number;
}

export interface ExtractCommandFlags {
  config?: string | false;
  provider?: string;
  gateway?: string;
  baseUrl?: string;
  apiKeyEnv?: string;
  cloudflareAccountId?: string;
  cloudflareGatewayId?: string;
  cloudflareTokenEnv?: string;
  cloudflareByok?: boolean;
  cloudflareByokAlias?: string;
  cloudflareProvider?: string;
  inputPrice?: string;
  outputPrice?: string;
  mode?: string;
  preset?: string;
  format?: string;
  output?: string;
  outputPathKind?: OutputPathKind;
  pages?: string;
  model?: string;
  thinking?: string;
  progress?: string;
  concurrency?: string | number;
  retries?: string | number;
  timeout?: string | number;
  maxFiles?: string | number;
  maxTotalMb?: string | number;
  exclude?: string[];
  instruction?: string[];
  hidden?: boolean;
  defaultExcludes?: boolean;
  resume?: boolean;
  overwrite?: boolean;
  failFast?: boolean;
  jsonl?: boolean;
  dryRun?: boolean;
  quiet?: boolean;
  verbose?: boolean;
  stdinName?: string;
  stdinType?: string;
  detectImages?: boolean;
  detectMath?: boolean;
  maxTokens?: string | number;
  maxIterations?: string | number;
  confidenceThreshold?: string | number;
  schema?: string;
  customSchema?: boolean;
  maxCost?: string | number;
  requestsPerMinute?: string | number;
}

export interface AgenticExtractionField {
  value: string;
  confidence: number;
  valid?: boolean;
  validationMessage?: string;
  validationRule?: string;
  location?: NormalizedRegion;
}

export interface AgenticExtractionResult {
  documentType: string;
  pageCount: number;
  complexity: 'low' | 'medium' | 'high';
  specialFeatures: string[];
  confidence: number;
  iterations: number;
  stopReason: AgentStopReason;
  fields: Record<string, AgenticExtractionField>;
}

export interface ResolvedCliOptions {
  provider: ProviderId;
  gateway: GatewayId;
  apiKey: string;
  apiKeyEnv: string;
  model: string;
  baseUrl: string;
  gatewayToken?: string;
  gatewayTokenEnv?: string;
  cloudflareAccountId?: string;
  cloudflareGatewayId?: string;
  cloudflareByok: boolean;
  cloudflareByokAlias?: string;
  cloudflareProvider?: string;
  inputPricePerMillionUsd?: number;
  outputPricePerMillionUsd?: number;
  thinking: ThinkingLevel;
  thinkingExplicit?: boolean;
  includeThoughts: boolean;
  progress: 'off' | 'standard' | 'detailed';
  mode: CliMode;
  preset?: string;
  format: CliFormat;
  output?: string;
  outputPathKind: OutputPathKind;
  pages?: string;
  selectedPages?: number[];
  concurrency: number;
  retries: number;
  timeoutSeconds: number;
  maxFiles: number;
  maxTotalMb: number;
  excludes: string[];
  configExcludes?: string[];
  instructions: string[];
  hidden: boolean;
  defaultExcludes: boolean;
  resume: boolean;
  overwrite: boolean;
  failFast: boolean;
  jsonl: boolean;
  dryRun: boolean;
  quiet: boolean;
  verbose: boolean;
  stdinName: string;
  stdinType?: string;
  detectImages: boolean;
  detectMath: boolean;
  maxTokens: number;
  maxTokensExplicit?: boolean;
  maxIterations: number;
  confidenceThreshold: number;
  schemaPath?: string;
  customSchema?: Record<string, unknown>;
  maxCostUsd?: number;
  requestsPerMinute: number;
  cwd: string;
}

export interface ResolvedInput {
  absolutePath?: string;
  displayPath: string;
  relativePath: string;
  name: string;
  mimeType: string;
  size: number;
  mtimeMs: number;
  stdinBytes?: Uint8Array;
  inlineValidationError?: CliExitError;
}

export interface InspectFileReport {
  path: string;
  relativePath: string;
  mimeType: string;
  bytes: number;
  valid: boolean;
  width?: number;
  height?: number;
  format?: string;
  pageCount?: number;
  sha256?: string;
  error?: string;
}

export interface InspectSummary {
  totalFiles: number;
  validFiles: number;
  invalidFiles: number;
  totalBytes: number;
  totalPages: number;
  files: InspectFileReport[];
  warnings?: string[];
}

export interface OcrArtifacts {
  markdown?: string;
  json?: ExtractedContent | PresetStructuredOutput | AgenticExtractionResult | JsonValue;
  csv?: string;
  agentSteps?: AgentStep[];
  validationErrors?: string[];
  warnings?: string[];
}

export type OcrPartialReason =
  | 'readiness_not_met'
  | 'max_iterations'
  | 'tool_limit_reached'
  | 'time_budget_reached'
  | 'cost_limit_reached'
  | 'validation_failed';

export type OcrNextAction =
  | 'review_partial_output'
  | 'increase_max_iterations'
  | 'retry_document'
  | 'increase_timeout'
  | 'increase_max_cost';

export interface OcrJobResult {
  status: 'succeeded' | 'partial' | 'failed' | 'skipped';
  input: ResolvedInput;
  mode: CliMode;
  provider?: ProviderId;
  gateway?: GatewayId;
  model: string;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  artifacts?: OcrArtifacts;
  outputFiles?: string[];
  plannedOutputFiles?: string[];
  outputArtifacts?: ArtifactTarget[];
  plannedOutputArtifacts?: ArtifactTarget[];
  selectedPages?: number[];
  skipReason?: 'validated' | 'resumed' | 'cancelled' | 'cost-limit' | 'fail-fast';
  plannedSkip?: 'resumed' | 'cost-limit';
  partialReason?: OcrPartialReason;
  nextAction?: OcrNextAction;
  error?: string;
  errorDetails?: OcrErrorPayload;
  warnings?: string[];
  attempts: number;
}

export interface BatchSummary {
  version: 1;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  total: number;
  succeeded: number;
  partial: number;
  failed: number;
  skipped: number;
  mode: CliMode;
  provider?: ProviderId;
  gateway?: GatewayId;
  model: string;
  usage: ProviderUsageSnapshot;
  costLimitUsd?: number;
  costLimitReached: boolean;
  cumulativeUsage?: ProviderUsageSnapshot;
  results: OcrJobResult[];
}

export interface ManifestEntry {
  fingerprint: string;
  status: 'succeeded' | 'partial' | 'failed' | 'pending';
  queued?: true;
  outputFiles: string[];
  ownedFiles?: string[];
  completedAt: string;
  error?: string;
}

export interface CliManifest {
  version: 1;
  entries: Record<string, ManifestEntry>;
  usage?: ProviderUsageSnapshot;
}
