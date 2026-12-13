import type { GeminiModel } from '../gemini/types';
import { abortReason, isRecord, waitAbortable } from '../shared';
import { estimateProviderRequestCostUsd } from './registry';
import type { ProviderRuntimeConfig, ProviderUsageSnapshot } from './types';

export interface ProviderRequestPolicy {
  requestsPerMinute?: number;
  maxCostUsd?: number;
}

export interface ProviderRequestSlotOptions {
  ignoreCostLimit?: boolean;
}

export type UsagePricingConfig = Pick<
  ProviderRuntimeConfig,
  'provider' | 'model' | 'inputPricePerMillionUsd' | 'outputPricePerMillionUsd'
>;

interface UsageMeasurement {
  inputTokens: number;
  outputTokens: number;
  thoughtTokens: number;
  toolTokens: number;
  cachedTokens: number;
  totalTokens: number;
  exactCost?: number;
  exactCostExcludesUpstream?: boolean;
  usesOpenAITokenAccounting: boolean;
}

interface MutableUsage extends ProviderUsageSnapshot {
  unreportedUsageRequests: number;
  unmeteredPaidRequests: number;
}

const emptyUsage = (): MutableUsage => ({
  requests: 0,
  inputTokens: 0,
  outputTokens: 0,
  thoughtTokens: 0,
  toolTokens: 0,
  cachedTokens: 0,
  totalTokens: 0,
  estimatedCostUsd: 0,
  unreportedUsageRequests: 0,
  unmeteredPaidRequests: 0,
});

function numberAt(record: Record<string, unknown>, ...keys: string[]): number {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, Math.trunc(value));
  }
  return 0;
}

function optionalNumberAt(record: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, value);
  }
  return undefined;
}

function nestedNumber(record: Record<string, unknown>, key: string, ...nestedKeys: string[]): number {
  const nested = record[key];
  return isRecord(nested) ? numberAt(nested, ...nestedKeys) : 0;
}

function upstreamInferenceCost(candidate: Record<string, unknown>): number | undefined {
  const details = candidate.cost_details;
  if (!isRecord(details)) return undefined;
  const total = optionalNumberAt(details, 'upstream_inference_cost');
  if (total !== undefined) return total;
  const input = optionalNumberAt(details, 'upstream_inference_input_cost');
  const output = optionalNumberAt(details, 'upstream_inference_output_cost');
  return input === undefined && output === undefined ? undefined : (input ?? 0) + (output ?? 0);
}

function usageMeasurement(response: unknown): UsageMeasurement | undefined {
  if (!isRecord(response)) return undefined;
  const candidate = response.usageMetadata ?? response.usage_metadata ?? response.usage;
  if (!isRecord(candidate)) return undefined;

  const inputTokens = numberAt(
    candidate,
    'promptTokenCount', 'prompt_token_count', 'totalInputTokens', 'total_input_tokens',
    'prompt_tokens', 'input_tokens',
  );
  const outputTokens = numberAt(
    candidate,
    'responseTokenCount', 'response_token_count', 'candidatesTokenCount', 'candidates_token_count',
    'totalOutputTokens', 'total_output_tokens', 'completion_tokens', 'output_tokens',
  );
  const thoughtTokens = numberAt(
    candidate,
    'thoughtsTokenCount', 'thoughts_token_count', 'totalThoughtTokens', 'total_thought_tokens',
  ) || nestedNumber(candidate, 'completion_tokens_details', 'reasoning_tokens');
  const toolTokens = numberAt(
    candidate,
    'toolUsePromptTokenCount', 'tool_use_prompt_token_count', 'totalToolUseTokens', 'total_tool_use_tokens',
  );
  const cachedTokens = numberAt(
    candidate,
    'cachedContentTokenCount', 'cached_content_token_count', 'totalCachedTokens', 'total_cached_tokens',
  ) || nestedNumber(candidate, 'prompt_tokens_details', 'cached_tokens');
  const reportedTotal = numberAt(
    candidate,
    'totalTokenCount', 'total_token_count', 'totalTokens', 'total_tokens',
  );
  const usesOpenAITokenAccounting = 'completion_tokens' in candidate || 'output_tokens' in candidate;
  const reportedCost = optionalNumberAt(candidate, 'cost', 'estimated_cost', 'estimated_cost_usd');
  const upstreamCost = upstreamInferenceCost(candidate);
  const hasUpstreamCost = upstreamCost !== undefined && upstreamCost > 0;
  const exactCostExcludesUpstream = candidate.is_byok === true && !hasUpstreamCost;
  return {
    inputTokens,
    outputTokens,
    thoughtTokens,
    toolTokens,
    cachedTokens,
    totalTokens: reportedTotal
      || inputTokens + outputTokens + (usesOpenAITokenAccounting ? 0 : thoughtTokens + toolTokens),
    exactCost: hasUpstreamCost ? (reportedCost ?? 0) + upstreamCost : reportedCost,
    ...(exactCostExcludesUpstream ? { exactCostExcludesUpstream } : {}),
    usesOpenAITokenAccounting,
  };
}

function combineUsageMeasurements(responses: readonly unknown[]): UsageMeasurement | undefined {
  const measurements = responses
    .map(usageMeasurement)
    .filter((entry): entry is UsageMeasurement => entry !== undefined);
  if (measurements.length === 0) return undefined;
  const allHaveExactCost = measurements.every((entry) => entry.exactCost !== undefined);
  return measurements.reduce<UsageMeasurement>((sum, entry) => ({
    inputTokens: sum.inputTokens + entry.inputTokens,
    outputTokens: sum.outputTokens + entry.outputTokens,
    thoughtTokens: sum.thoughtTokens + entry.thoughtTokens,
    toolTokens: sum.toolTokens + entry.toolTokens,
    cachedTokens: sum.cachedTokens + entry.cachedTokens,
    totalTokens: sum.totalTokens + entry.totalTokens,
    ...(allHaveExactCost ? { exactCost: (sum.exactCost ?? 0) + (entry.exactCost ?? 0) } : {}),
    ...(sum.exactCostExcludesUpstream || entry.exactCostExcludesUpstream ? { exactCostExcludesUpstream: true } : {}),
    usesOpenAITokenAccounting: sum.usesOpenAITokenAccounting || entry.usesOpenAITokenAccounting,
  }), {
    inputTokens: 0, outputTokens: 0, thoughtTokens: 0, toolTokens: 0, cachedTokens: 0, totalTokens: 0,
    ...(allHaveExactCost ? { exactCost: 0 } : {}),
    usesOpenAITokenAccounting: false,
  });
}

function awaitWithAbort(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      cleanup();
      reject(abortReason(signal));
    };
    const cleanup = (): void => signal.removeEventListener('abort', onAbort);
    signal.addEventListener('abort', onAbort, { once: true });
    void promise.then(
      () => { cleanup(); resolve(); },
      (error: unknown) => { cleanup(); reject(error instanceof Error ? error : new Error(String(error))); },
    );
  });
}

export class ProviderCostLimitError extends Error {
  constructor(
    readonly limitUsd: number,
    readonly usageUnknown = false,
  ) {
    super(usageUnknown
      ? `A paid provider response reported no token usage, so spend against --max-cost $${limitUsd.toFixed(6)} cannot be verified; no further paid requests will be sent`
      : `Estimated provider cost reached the configured limit of $${limitUsd.toFixed(6)}`);
    this.name = 'ProviderCostLimitError';
  }
}

function isPaidPricing(pricing: UsagePricingConfig | undefined): boolean {
  if (!pricing) return false;
  try {
    return estimateProviderRequestCostUsd(pricing, 1_000_000, 1_000_000, 0, 0) > 0;
  } catch {
    return false;
  }
}

/** Per-job provider accounting, cost ceiling, and evenly-spaced RPM request gate. */
export class ProviderExecutionContext {
  private usage = emptyUsage();
  private attempts = 0;
  private measuredRequests = 0;
  private priorCostUsd = 0;
  private usageUnknownUnderCap = false;
  private priorUsageUnknown = false;
  private usageListener: (() => void) | undefined;
  private intervalMs = 0;
  private maxCostUsd: number | undefined;
  private previousRequestAt = 0;
  private queue: Promise<void> = Promise.resolve();
  private costLimitDenied = false;
  private usagePricing: UsagePricingConfig | undefined;

  constructor(policy: ProviderRequestPolicy = {}) {
    this.configure(policy);
  }

  configure(policy: ProviderRequestPolicy): void {
    const rpm = policy.requestsPerMinute ?? 0;
    this.intervalMs = rpm > 0 ? 60_000 / rpm : 0;
    this.maxCostUsd = policy.maxCostUsd;
    this.previousRequestAt = 0;
    this.queue = Promise.resolve();
    this.costLimitDenied = false;
    this.usagePricing = undefined;
    this.priorCostUsd = 0;
    this.usageUnknownUnderCap = false;
    this.priorUsageUnknown = false;
  }

  setPriorCostUsd(costUsd: number): void {
    this.priorCostUsd = Number.isFinite(costUsd) && costUsd > 0 ? costUsd : 0;
  }

  setPriorUsageUnknown(): void {
    this.priorUsageUnknown = this.maxCostUsd !== undefined;
  }

  setUsageListener(listener: (() => void) | undefined): void {
    this.usageListener = listener;
  }

  private notifyUsageListener(): void {
    if (!this.usageListener) return;
    try {
      this.usageListener();
    } catch {
      // Persistence hook errors must not fail an OCR request.
    }
  }

  configureUsagePricing(config: UsagePricingConfig): void {
    this.usagePricing = {
      provider: config.provider,
      model: config.model,
      inputPricePerMillionUsd: config.inputPricePerMillionUsd,
      outputPricePerMillionUsd: config.outputPricePerMillionUsd,
    };
  }

  resetUsage(): void {
    this.usage = emptyUsage();
    this.attempts = 0;
    this.measuredRequests = 0;
    this.usageUnknownUnderCap = false;
  }

  getUsage(): ProviderUsageSnapshot {
    const { unreportedUsageRequests, unmeteredPaidRequests, ...usage } = this.usage;
    return {
      ...usage,
      requests: Math.max(this.attempts, this.measuredRequests),
      estimatedCostUsd: Number(this.usage.estimatedCostUsd.toFixed(8)),
      ...(unreportedUsageRequests > 0 ? { unreportedUsageRequests } : {}),
      ...(unmeteredPaidRequests > 0 ? { unmeteredPaidRequests } : {}),
    };
  }

  wasCostLimitDenied(): boolean {
    return this.costLimitDenied;
  }

  wasUsageUnknownUnderCostLimit(): boolean {
    return this.usageUnknownUnderCap || this.priorUsageUnknown;
  }

  hasReachedCostLimit(): boolean {
    return this.maxCostUsd !== undefined
      && (this.wasUsageUnknownUnderCostLimit()
        || this.priorCostUsd + this.usage.estimatedCostUsd >= this.maxCostUsd);
  }

  recordUsage(response: unknown, config?: UsagePricingConfig): void {
    const measurement = usageMeasurement(response);
    if (!measurement) {
      this.recordUnreportedUsage(config);
      return;
    }
    this.accumulateUsage(measurement, config);
  }

  recordUsageParts(responses: readonly unknown[], config?: UsagePricingConfig): void {
    const combined = combineUsageMeasurements(responses);
    if (!combined) {
      this.recordUnreportedUsage(config);
      return;
    }
    this.accumulateUsage(combined, config);
  }

  /** Record a completed or started-then-failed request that emitted no usage payload. */
  recordUnreportedUsage(config?: UsagePricingConfig): void {
    this.usage.unreportedUsageRequests += 1;
    if (isPaidPricing(this.effectivePricing(config))) {
      this.usage.unmeteredPaidRequests += 1;
      if (this.maxCostUsd !== undefined) this.usageUnknownUnderCap = true;
    }
    this.notifyUsageListener();
  }

  private effectivePricing(config?: UsagePricingConfig): UsagePricingConfig | undefined {
    const ctx = this.usagePricing;
    return config && ctx && config.provider === ctx.provider && config.model === ctx.model
      ? {
          ...config,
          inputPricePerMillionUsd: config.inputPricePerMillionUsd ?? ctx.inputPricePerMillionUsd,
          outputPricePerMillionUsd: config.outputPricePerMillionUsd ?? ctx.outputPricePerMillionUsd,
        }
      : config ?? ctx;
  }

  private accumulateUsage(measurement: UsageMeasurement, config?: UsagePricingConfig): void {
    this.measuredRequests += 1;
    this.usage.inputTokens += measurement.inputTokens;
    this.usage.outputTokens += measurement.outputTokens;
    this.usage.thoughtTokens += measurement.thoughtTokens;
    this.usage.toolTokens += measurement.toolTokens;
    this.usage.cachedTokens += measurement.cachedTokens;
    this.usage.totalTokens += measurement.totalTokens;

    const pricing = this.effectivePricing(config);
    const localEstimate = pricing
      ? estimateProviderRequestCostUsd(
          pricing,
          measurement.inputTokens + (measurement.usesOpenAITokenAccounting ? 0 : measurement.toolTokens),
          measurement.outputTokens,
          measurement.usesOpenAITokenAccounting ? 0 : measurement.thoughtTokens,
          measurement.cachedTokens,
        )
      : 0;
    const tokenActivity = measurement.inputTokens + measurement.outputTokens + measurement.thoughtTokens + measurement.totalTokens;

    if (measurement.exactCostExcludesUpstream) {
      this.usage.estimatedCostUsd += (measurement.exactCost ?? 0) + localEstimate;
    } else if (measurement.exactCost !== undefined && measurement.exactCost > 0) {
      this.usage.estimatedCostUsd += measurement.exactCost;
    } else if (measurement.exactCost === 0 && tokenActivity > 0 && localEstimate > 0) {
      this.usage.estimatedCostUsd += localEstimate;
    } else if (measurement.exactCost !== undefined) {
      this.usage.estimatedCostUsd += measurement.exactCost;
    } else if (pricing) {
      this.usage.estimatedCostUsd += localEstimate;
    }
    this.notifyUsageListener();
  }

  private assertRequestAllowed(signal?: AbortSignal, options: ProviderRequestSlotOptions = {}): void {
    if (signal?.aborted) throw abortReason(signal);
    if (!options.ignoreCostLimit && this.maxCostUsd !== undefined && this.hasReachedCostLimit()) {
      this.costLimitDenied = true;
      throw new ProviderCostLimitError(this.maxCostUsd, this.wasUsageUnknownUnderCostLimit());
    }
  }

  async waitForRequestSlot(signal?: AbortSignal, options: ProviderRequestSlotOptions = {}): Promise<void> {
    this.assertRequestAllowed(signal, options);
    if (this.intervalMs === 0) {
      this.attempts += 1;
      return;
    }
    let release: () => void = () => undefined;
    const previous = this.queue;
    this.queue = new Promise<void>((resolve) => { release = resolve; });
    let acquired = false;
    try {
      await awaitWithAbort(previous, signal);
      acquired = true;
      this.assertRequestAllowed(signal, options);
      const delayMs = Math.max(0, this.previousRequestAt + this.intervalMs - Date.now());
      await waitAbortable(delayMs, signal);
      this.assertRequestAllowed(signal, options);
      this.previousRequestAt = Date.now();
      this.attempts += 1;
    } finally {
      if (acquired) release();
      else void previous.finally(release);
    }
  }
}

export function createProviderExecutionContext(policy: ProviderRequestPolicy = {}): ProviderExecutionContext {
  return new ProviderExecutionContext(policy);
}

export function isProviderCostLimitError(error: unknown): error is ProviderCostLimitError {
  return error instanceof ProviderCostLimitError;
}

export async function waitForProviderRequestSlot(
  signal: AbortSignal | undefined,
  runtime: ProviderExecutionContext,
  options: ProviderRequestSlotOptions = {},
): Promise<void> {
  await runtime.waitForRequestSlot(signal, options);
}

export function recordProviderUsage(
  response: unknown,
  config: UsagePricingConfig | undefined,
  runtime: ProviderExecutionContext,
): void {
  runtime.recordUsage(response, config);
}

export function resetProviderUsage(runtime: ProviderExecutionContext): void {
  runtime.resetUsage();
}

export function getProviderUsage(runtime: ProviderExecutionContext): ProviderUsageSnapshot {
  return runtime.getUsage();
}

export function recordGeminiUsage(
  response: unknown,
  model: GeminiModel | undefined,
  runtime: ProviderExecutionContext,
): void {
  runtime.recordUsage(response, model ? { provider: 'gemini', model } : undefined);
}

export function recordGeminiInteractionStepUsages(
  responses: readonly unknown[],
  model: GeminiModel | undefined,
  runtime: ProviderExecutionContext,
): void {
  runtime.recordUsageParts(responses, model ? { provider: 'gemini', model } : undefined);
}
