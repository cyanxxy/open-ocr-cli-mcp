import {
  createProviderExecutionContext,
  type ProviderExecutionContext,
  type ProviderRuntimeConfig,
} from '@open-ocr/engine/providers';
import { Agent, setGlobalDispatcher } from 'undici';

import type { ResolvedCliOptions } from './types';

export const FETCH_DISPATCHER_OPTIONS = { headersTimeout: 0, bodyTimeout: 0 } as const;

export function installFetchDispatcher(): void {
  setGlobalDispatcher(new Agent(FETCH_DISPATCHER_OPTIONS));
}

export function providerRuntimeConfig(
  options: ResolvedCliOptions,
  runtime?: ProviderExecutionContext,
): ProviderRuntimeConfig {
  const context = runtime ?? createProviderExecutionContext({
    requestsPerMinute: options.requestsPerMinute,
    maxCostUsd: options.maxCostUsd,
  });
  context.configureUsagePricing(options);
  return {
    provider: options.provider,
    gateway: options.gateway,
    apiKey: options.apiKey,
    apiKeyEnv: options.apiKeyEnv,
    model: options.model,
    baseUrl: options.baseUrl,
    thinkingConfig: {
      level: options.thinking,
      includeThoughts: options.includeThoughts,
      explicit: options.thinkingExplicit === true,
    },
    progress: options.progress,
    gatewayToken: options.gatewayToken,
    gatewayTokenEnv: options.gatewayTokenEnv,
    cloudflareAccountId: options.cloudflareAccountId,
    cloudflareGatewayId: options.cloudflareGatewayId,
    cloudflareByok: options.cloudflareByok,
    cloudflareByokAlias: options.cloudflareByokAlias,
    cloudflareProvider: options.cloudflareProvider,
    inputPricePerMillionUsd: options.inputPricePerMillionUsd,
    outputPricePerMillionUsd: options.outputPricePerMillionUsd,
    runtime: context,
  };
}
