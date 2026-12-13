import type { InteractionStep } from './gemini/interactions';
import type { ThinkingConfig } from './gemini/types';
import type { ProviderExecutionContext } from './providers/runtime';
import type { MediaInput } from './shared';

export interface AgentFunctionCall {
  id?: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface AgentMemoryUpdate {
  extractedFields?: Record<string, AgentMemory['extractedFields'][string]>;
  fieldReviews?: Record<string, { value: string; isValid: boolean; validationMessage?: string }>;
  documentAnalysis?: Partial<AgentMemory['documentAnalysis']>;
  confidence?: number;
  lastUpdated?: number;
  processingHistoryItem?: AgentStep;
}

export interface AgentFunctionResult {
  success: boolean;
  data?: unknown;
  error?: string;
  memoryUpdate?: AgentMemoryUpdate;
}

export interface NormalizedRegion {
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
  units: 'normalized';
}

export interface RegionCropResult {
  dataUrl: string;
  mimeType: string;
  width: number;
  height: number;
}

export type RegionCropper = (
  fileData: string,
  mimeType: string,
  region: NormalizedRegion,
  signal?: AbortSignal,
) => Promise<RegionCropResult>;

export type RegionStructuredExtractor = (
  dataUrl: string,
  mimeType: string,
  responseSchema: Record<string, unknown>,
  prompt: string,
  abortSignal?: AbortSignal,
) => Promise<unknown>;

export interface AgentDocumentInput {
  name: string;
  type: string;
}

export interface AgentStep {
  type: 'thinking' | 'function_call' | 'result' | 'error';
  source?: 'runtime' | 'thought_summary' | 'reasoning' | 'model_output' | 'tool_call' | 'tool_result';
  id?: string;
  delta?: boolean;
  content: string;
  functionCall?: AgentFunctionCall;
  functionResult?: AgentFunctionResult;
  timestamp: number;
}

export interface AgentClientConfig {
  apiKey: string;
  model: string;
  thinkingConfig?: ThinkingConfig;
  progress?: 'off' | 'standard' | 'detailed';
  baseUrl?: string;
  headers?: Record<string, string>;
  runtime: ProviderExecutionContext;
  abortSignal?: AbortSignal;
  regionCropper?: RegionCropper;
  regionStructuredExtractor?: RegionStructuredExtractor;
}

export interface AgentLoopConfig {
  maxIterations: number;
  confidenceThreshold: number;
  maxTokens: number;
  maxDurationMs?: number;
  retryBaseDelayMs?: number;
  iterationPauseMs?: number;
  throwOnFailure?: boolean;
  pageCount?: number;
  /** Optional user instructions to steer agentic extraction. */
  instructions?: string;
  /** Optional pre-rendered page images (when `--pages` selects specific PDF pages). */
  pages?: readonly MediaInput[];
}

export type AgentStopReason =
  | 'succeeded'
  | 'partial'
  | 'max_iterations'
  | 'tool_limit_reached'
  | 'budget_exhausted'
  | 'cost_limit_reached'
  | 'cancelled'
  | 'failed';

export interface AgentMemory {
  sessionId: string;
  documentName: string;
  currentIteration: number;
  extractedFields: Record<string, {
    value: string;
    confidence: number;
    validation_rule?: string;
    location?: NormalizedRegion;
    isValid?: boolean;
    validationMessage?: string;
    extractedAt?: number;
  }>;
  processingHistory: AgentStep[];
  documentAnalysis: {
    pageCount: number;
    documentType: string;
    complexity: 'low' | 'medium' | 'high';
    specialFeatures: string[];
  };
  confidence: number;
  lastUpdated: number;
  stopReason?: AgentStopReason;
}

export type ProgressCallback = (progress: number, message: string) => void;
export type StepCallback = (step: AgentStep) => void;

export interface AgentTurnResult {
  finished: boolean;
  steps: AgentStep[];
}

export interface AgentInteractionState {
  previousInteractionId?: string;
  pendingInput?: InteractionStep[];
}
