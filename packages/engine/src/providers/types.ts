import type { ThinkingConfig } from '../gemini/types';
import type { ProviderExecutionContext } from './runtime';

export const PROVIDER_IDS = [
  'gemini',
  'kimi',
  'muse',
  'openrouter',
  'openai-compatible',
] as const;

export type ProviderId = (typeof PROVIDER_IDS)[number];

export const GATEWAY_IDS = ['direct', 'cloudflare'] as const;
export type GatewayId = (typeof GATEWAY_IDS)[number];

export type ProviderCapabilityState = boolean | 'model-dependent' | 'unknown';

export interface ProviderCapabilities {
  images: ProviderCapabilityState;
  pdfs: ProviderCapabilityState;
  structuredOutput: ProviderCapabilityState;
  toolCalling: ProviderCapabilityState;
  reasoning: ProviderCapabilityState;
  webUrls: ProviderCapabilityState;
}

export type AgentProgressLevel = 'off' | 'standard' | 'detailed';

export interface ProviderTokenPrice {
  inputPerMillionUsd: number;
  cachedInputPerMillionUsd?: number;
  outputPerMillionUsd: number;
}

export interface ProviderThinkingConfig extends ThinkingConfig {
  /** True when explicitly chosen by user/env/config rather than defaulted. */
  explicit?: boolean;
}

export interface ProviderRuntimeConfig {
  provider: ProviderId;
  gateway: GatewayId;
  apiKey: string;
  apiKeyEnv: string;
  model: string;
  baseUrl: string;
  thinkingConfig?: ProviderThinkingConfig;
  progress?: AgentProgressLevel;
  gatewayToken?: string;
  gatewayTokenEnv?: string;
  cloudflareAccountId?: string;
  cloudflareGatewayId?: string;
  cloudflareByok?: boolean;
  cloudflareByokAlias?: string;
  cloudflareProvider?: string;
  inputPricePerMillionUsd?: number;
  outputPricePerMillionUsd?: number;
  runtime: ProviderExecutionContext;
}

export interface ProviderProfile {
  id: ProviderId;
  label: string;
  defaultModel?: string;
  defaultBaseUrl: string;
  defaultApiKeyEnv: string;
  models: readonly string[];
  inputImageMimeTypes?: readonly string[];
  capabilities: ProviderCapabilities;
}

export interface ProviderUsageSnapshot {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  toolTokens: number;
  cachedTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  unreportedUsageRequests?: number;
  unmeteredPaidRequests?: number;
}
