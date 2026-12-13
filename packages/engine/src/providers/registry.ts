import type {
  GatewayId,
  ProviderId,
  ProviderProfile,
  ProviderRuntimeConfig,
  ProviderTokenPrice,
} from './types';
import { GEMINI_MODELS, type GeminiModel, type ThinkingLevel } from '../gemini/types';

export { GEMINI_MODELS };

const ALL_TRUE = {
  images: true, pdfs: true, structuredOutput: true, toolCalling: true, reasoning: true, webUrls: true,
} as const;

export const PROVIDER_PROFILES: Record<ProviderId, ProviderProfile> = {
  gemini: {
    id: 'gemini',
    label: 'Google Gemini',
    defaultModel: 'gemini-3.8-flash',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com',
    defaultApiKeyEnv: 'GEMINI_API_KEY',
    models: GEMINI_MODELS,
    inputImageMimeTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/heic', 'image/heif'],
    capabilities: ALL_TRUE,
  },
  kimi: {
    id: 'kimi',
    label: 'Moonshot Kimi',
    defaultModel: 'kimi-k3.1-pro',
    defaultBaseUrl: 'https://api.moonshot.ai/v1',
    defaultApiKeyEnv: 'MOONSHOT_API_KEY',
    models: ['kimi-k3.1-pro', 'kimi-k3.1-pro-highspeed', 'kimi-k3'],
    inputImageMimeTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/heic', 'image/heif'],
    capabilities: ALL_TRUE,
  },
  muse: {
    id: 'muse',
    label: 'Meta Muse',
    defaultModel: 'muse-spark-1.3',
    defaultBaseUrl: 'https://api.meta.ai/v1',
    defaultApiKeyEnv: 'META_API_KEY',
    models: ['muse-spark-1.3', 'muse-wonder-1.0'],
    inputImageMimeTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
    capabilities: ALL_TRUE,
  },
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter',
    defaultModel: 'google/gemini-3.8-flash',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    defaultApiKeyEnv: 'OPENROUTER_API_KEY',
    models: [
      ...GEMINI_MODELS.map((model) => `google/${model}`),
      'meta/muse-spark-1.3',
      'meta/muse-wonder',
      'openai/gpt-6.1-sol',
      'openai/gpt-6.1-terra',
      'openai/gpt-6-luna',
      'openai/gpt-6-astra',
      'anthropic/claude-opus-5.5',
      'anthropic/claude-sonnet-5.5',
      'anthropic/claude-haiku-5.5',
      'anthropic/claude-fable-5.2',
      'anthropic/claude-fable-5.1',
      'x-ai/grok-4.7',
      'mistralai/mistral-medium-3-5',
    ],
    inputImageMimeTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
    capabilities: {
      images: 'model-dependent',
      pdfs: 'model-dependent',
      structuredOutput: 'model-dependent',
      toolCalling: 'model-dependent',
      reasoning: 'model-dependent',
      webUrls: 'model-dependent',
    },
  },
  'openai-compatible': {
    id: 'openai-compatible',
    label: 'OpenAI-compatible API',
    defaultBaseUrl: 'http://localhost:11434/v1',
    defaultApiKeyEnv: 'OPEN_OCR_API_KEY',
    models: [],
    capabilities: {
      images: 'unknown',
      pdfs: false,
      structuredOutput: 'unknown',
      toolCalling: 'unknown',
      reasoning: 'unknown',
      webUrls: 'unknown',
    },
  },
};

export const providerProfile = (provider: ProviderId): ProviderProfile => PROVIDER_PROFILES[provider];
export const providerDefaultModel = (provider: ProviderId): string | undefined => PROVIDER_PROFILES[provider].defaultModel;
export const providerDefaultApiKeyEnv = (provider: ProviderId): string => PROVIDER_PROFILES[provider].defaultApiKeyEnv;
export const providerDefaultBaseUrl = (provider: ProviderId): string => PROVIDER_PROFILES[provider].defaultBaseUrl;

export function isKimiK3Route(provider: ProviderId, model: string): boolean {
  if (provider === 'kimi') return /^kimi-k3(?:$|[-.])/u.test(model);
  return provider === 'openrouter' && /^moonshotai\/kimi-k3(?:$|[-.:])/u.test(model);
}

interface ThinkingContract {
  levels: readonly ThinkingLevel[];
  defaultLevel: ThinkingLevel;
}

const FULL_EFFORTS: readonly ThinkingLevel[] = ['LOW', 'MEDIUM', 'HIGH', 'XHIGH', 'MAX'];
const MUSE_EFFORTS: readonly ThinkingLevel[] = ['MINIMAL', 'LOW', 'MEDIUM', 'HIGH', 'XHIGH', 'MAX'];
const GEMINI_STD: readonly ThinkingLevel[] = ['LOW', 'MEDIUM', 'HIGH'];
const GEMINI_XHIGH: readonly ThinkingLevel[] = ['LOW', 'MEDIUM', 'HIGH', 'XHIGH'];

const GEMINI_THINKING: Record<GeminiModel, ThinkingContract> = {
  'gemini-3.8-flash': { levels: GEMINI_STD, defaultLevel: 'MEDIUM' },
  'gemini-4-argon': { levels: GEMINI_STD, defaultLevel: 'MEDIUM' },
  'gemini-4-carbon': { levels: GEMINI_STD, defaultLevel: 'MEDIUM' },
  'gemini-4-hydrogen': { levels: GEMINI_XHIGH, defaultLevel: 'HIGH' },
  'gemini-4-neon': { levels: GEMINI_XHIGH, defaultLevel: 'HIGH' },
  'gemini-3.5-flash-lite': { levels: ['MINIMAL', 'LOW', 'MEDIUM', 'HIGH'], defaultLevel: 'MINIMAL' },
};

const OPENROUTER_REASONING: Record<string, ThinkingContract> = {
  'openai/gpt-6.1-sol': { levels: FULL_EFFORTS, defaultLevel: 'MEDIUM' },
  'openai/gpt-6.1-terra': { levels: FULL_EFFORTS, defaultLevel: 'MEDIUM' },
  'openai/gpt-6-luna': { levels: FULL_EFFORTS, defaultLevel: 'MEDIUM' },
  'openai/gpt-6-astra': { levels: FULL_EFFORTS, defaultLevel: 'MEDIUM' },
  'anthropic/claude-opus-5.5': { levels: FULL_EFFORTS, defaultLevel: 'HIGH' },
  'anthropic/claude-sonnet-5.5': { levels: FULL_EFFORTS, defaultLevel: 'HIGH' },
  'anthropic/claude-haiku-5.5': { levels: FULL_EFFORTS, defaultLevel: 'MEDIUM' },
  'anthropic/claude-fable-5.2': { levels: FULL_EFFORTS, defaultLevel: 'HIGH' },
  'anthropic/claude-fable-5.1': { levels: FULL_EFFORTS, defaultLevel: 'HIGH' },
  'x-ai/grok-4.7': { levels: GEMINI_XHIGH, defaultLevel: 'HIGH' },
  'mistralai/mistral-medium-3-5': { levels: ['HIGH'], defaultLevel: 'HIGH' },
};

function geminiThinkingContract(provider: ProviderId, routedModel: string): ThinkingContract | undefined {
  const geminiModel = provider === 'gemini'
    ? routedModel
    : provider === 'openrouter' && routedModel.startsWith('google/') ? routedModel.slice(7) : undefined;
  return geminiModel !== undefined && (GEMINI_MODELS as readonly string[]).includes(geminiModel)
    ? GEMINI_THINKING[geminiModel as GeminiModel]
    : undefined;
}

export function knownModelThinkingLevels(provider: ProviderId, model: string): readonly ThinkingLevel[] | undefined {
  if (isKimiK3Route(provider, model)) return ['LOW', 'HIGH', 'MAX'];
  const routedModel = provider === 'openrouter' ? model.split(':')[0] : model;
  const gemini = geminiThinkingContract(provider, routedModel);
  if (gemini) return gemini.levels;
  const museModel = provider === 'muse'
    ? model
    : provider === 'openrouter' && routedModel.startsWith('meta/') ? routedModel.slice(5) : undefined;
  if (museModel === 'muse-spark-1.3-contributor') return MUSE_EFFORTS.filter((level) => level !== 'MAX');
  if (museModel && ['muse-spark-1.3', 'muse-wonder-1.0', 'muse-wonder'].includes(museModel)) return MUSE_EFFORTS;
  const openrouterContract = provider === 'openrouter' && Object.hasOwn(OPENROUTER_REASONING, routedModel)
    ? OPENROUTER_REASONING[routedModel]
    : undefined;
  return openrouterContract?.levels;
}

export function providerDefaultThinkingLevel(provider: ProviderId, model: string): ThinkingLevel {
  if (isKimiK3Route(provider, model)) return 'MAX';
  const routedModel = provider === 'openrouter' ? model.split(':')[0] : model;
  const gemini = geminiThinkingContract(provider, routedModel);
  if (gemini) return gemini.defaultLevel;
  return provider === 'openrouter' && Object.hasOwn(OPENROUTER_REASONING, routedModel)
    ? OPENROUTER_REASONING[routedModel].defaultLevel
    : 'MEDIUM';
}

export function isLocalBaseUrl(baseUrl: string): boolean {
  try {
    const hostname = new URL(baseUrl).hostname.toLowerCase();
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
  } catch {
    return false;
  }
}

export function resolveProviderBaseUrl(input: {
  provider: ProviderId;
  gateway: GatewayId;
  baseUrl?: string;
  cloudflareAccountId?: string;
  cloudflareGatewayId?: string;
  cloudflareProvider?: string;
}): string {
  if (input.baseUrl) return input.baseUrl.replace(/\/$/u, '');
  if (input.gateway === 'direct') return providerDefaultBaseUrl(input.provider);
  if (!input.cloudflareAccountId || !input.cloudflareGatewayId) {
    throw new Error('Cloudflare AI Gateway requires cloudflareAccountId and cloudflareGatewayId');
  }
  const root = `https://gateway.ai.cloudflare.com/v1/${encodeURIComponent(input.cloudflareAccountId)}/${encodeURIComponent(input.cloudflareGatewayId)}`;
  if (input.provider === 'gemini') return `${root}/google-ai-studio`;
  if (input.provider === 'openrouter') return `${root}/openrouter`;
  if (!input.cloudflareProvider) {
    throw new Error(
      `Cloudflare AI Gateway for ${input.provider} requires cloudflareProvider, the configured custom-provider slug`,
    );
  }
  return `${root}/custom-${encodeURIComponent(input.cloudflareProvider)}/v1`;
}

export function geminiRequestApiKey(
  config: Pick<ProviderRuntimeConfig, 'apiKey' | 'cloudflareByok' | 'gatewayToken'>,
): string {
  return config.cloudflareByok ? config.gatewayToken ?? '' : config.apiKey;
}

export function providerRequestHeaders(config: ProviderRuntimeConfig): Record<string, string> {
  const headers: Record<string, string> = {};
  if (config.gatewayToken) headers['cf-aig-authorization'] = `Bearer ${config.gatewayToken}`;
  if (config.cloudflareByokAlias) headers['cf-aig-byok-alias'] = config.cloudflareByokAlias;
  if (config.provider === 'openrouter') {
    headers['HTTP-Referer'] = 'https://github.com/cyanxxy/open-ocr-cli-mcp';
    headers['X-OpenRouter-Title'] = 'Open OCR CLI & MCP';
  }
  return headers;
}

type PriceResolver = ProviderTokenPrice | ((inputTokens: number, now: number) => ProviderTokenPrice);

const p = (inputPerMillionUsd: number, outputPerMillionUsd: number, cachedInputPerMillionUsd?: number): ProviderTokenPrice => ({
  inputPerMillionUsd,
  ...(cachedInputPerMillionUsd !== undefined ? { cachedInputPerMillionUsd } : {}),
  outputPerMillionUsd,
});

const tiered = (threshold: number, low: ProviderTokenPrice, high: ProviderTokenPrice): PriceResolver =>
  (tokens) => (tokens >= threshold ? high : low);

const scheduled = (cutoffUtc: number, before: ProviderTokenPrice, after: ProviderTokenPrice): PriceResolver =>
  (_tokens, now) => (now < cutoffUtc ? before : after);

const DEC_2026 = Date.UTC(2026, 11, 1);
const JAN_2027 = Date.UTC(2027, 0, 1);

const MODEL_PRICES: Record<string, PriceResolver> = {
  'kimi-k3': p(3, 15, 0.3),
  'kimi-k3.1-pro': p(2, 10, 0.2),
  'kimi-k3.1-pro-highspeed': p(4, 20, 0.2),
  'gemini-3.8-flash': scheduled(JAN_2027, p(0.75, 3.75, 0.075), p(1.5, 7.5, 0.15)),
  'gemini-4-argon': scheduled(DEC_2026, p(2, 10, 0.1), p(4, 20, 0.2)),
  'gemini-4-carbon': scheduled(DEC_2026, p(2, 10, 0.1), p(4, 20, 0.2)),
  'gemini-4-hydrogen': p(1.5, 7.5, 0.075),
  'gemini-4-neon': p(3, 15, 0.15),
  'gemini-3.5-flash-lite': p(0.3, 2.5, 0.03),
  'muse-spark-1.3': p(1.25, 4.25, 0.15),
  'muse-spark-1.3-contributor': p(0.1, 0.2, 0.002),
  'muse-wonder-1.0': p(4, 20, 0.2),
  'muse-wonder': p(4, 20, 0.2),
  'openai/gpt-6.1-sol': tiered(272_000, p(2, 10, 0.1), p(4, 15, 0.2)),
  'openai/gpt-6.1-terra': tiered(272_000, p(1, 5, 0.05), p(2, 7.5, 0.1)),
  'openai/gpt-6-astra': tiered(272_000, p(10, 50, 1), p(20, 75, 2)),
  'openai/gpt-6-luna': tiered(272_000, p(0.1, 0.5, 0.01), p(0.2, 0.75, 0.02)),
  'anthropic/claude-opus-5.5': p(4, 20, 0.2),
  'anthropic/claude-sonnet-5.5': p(2, 10, 0.1),
  'anthropic/claude-haiku-5.5': tiered(100_000, p(0.1, 0.5, 0.01), p(0.5, 2.5, 0.05)),
  'anthropic/claude-fable-5.1': p(10, 50, 0.25),
  'anthropic/claude-fable-5.2': p(8, 40, 0.2),
  'x-ai/grok-4.7': tiered(200_000, p(2, 6, 0.5), p(4, 12, 1)),
  'mistralai/mistral-medium-3-5': p(1.5, 7.5),
};

export function providerTokenPrice(
  config: Pick<ProviderRuntimeConfig, 'provider' | 'model' | 'inputPricePerMillionUsd' | 'outputPricePerMillionUsd'>,
  inputTokens: number,
  now = Date.now(),
): ProviderTokenPrice | undefined {
  if (config.inputPricePerMillionUsd !== undefined && config.outputPricePerMillionUsd !== undefined) {
    return {
      inputPerMillionUsd: config.inputPricePerMillionUsd,
      outputPerMillionUsd: config.outputPricePerMillionUsd,
    };
  }
  if (config.provider === 'openai-compatible') return undefined;
  const explicitMuseContributor = config.provider === 'muse' && config.model === 'muse-spark-1.3-contributor';
  if (config.provider !== 'openrouter' && !explicitMuseContributor && !PROVIDER_PROFILES[config.provider].models.includes(config.model)) {
    return undefined;
  }
  const model = config.provider === 'openrouter'
    ? config.model.replace(/^(?:google|moonshotai|meta)\//u, '')
    : config.model;
  if (config.provider === 'openrouter' && model === 'gemini-3.8-flash') {
    return now < JAN_2027 ? p(0.825, 4.125, 0.0825) : p(1.65, 8.25, 0.165);
  }
  if (!Object.hasOwn(MODEL_PRICES, model)) return undefined;
  const entry = MODEL_PRICES[model];
  return typeof entry === 'function' ? entry(inputTokens, now) : entry;
}

export function estimateProviderRequestCostUsd(
  config: Pick<ProviderRuntimeConfig, 'provider' | 'model' | 'inputPricePerMillionUsd' | 'outputPricePerMillionUsd'>,
  inputTokens: number,
  outputTokens: number,
  thoughtTokens: number,
  cachedTokens = 0,
): number {
  const price = providerTokenPrice(config, inputTokens);
  if (!price) return 0;
  const billedCached = Math.min(Math.max(cachedTokens, 0), inputTokens);
  const uncachedInput = inputTokens - billedCached;
  return (
    uncachedInput * price.inputPerMillionUsd
    + billedCached * (price.cachedInputPerMillionUsd ?? price.inputPerMillionUsd)
    + (outputTokens + thoughtTokens) * price.outputPerMillionUsd
  ) / 1_000_000;
}
