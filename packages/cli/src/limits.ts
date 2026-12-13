/** Single source of truth for numeric bounds across CLI, protocol, MCP, and capabilities. */

export interface NumericRange {
  min: number;
  max: number;
}

export const OCR_REQUEST_LIMITS = {
  concurrency: { min: 1, max: 16 },
  retries: { min: 0, max: 10 },
  timeoutSeconds: { min: 1, max: 3600 },
  maxFiles: { min: 1, max: 100_000 },
  maxTotalMb: { min: 1, max: 1_048_576 },
  maxCostUsd: { min: 0.000001, max: 1_000_000 },
  requestsPerMinute: { min: 0, max: 60_000 },
  maxTokens: { min: 256, max: 1_048_576 },
  maxIterations: { min: 1, max: 20 },
  confidenceThreshold: { min: 0, max: 1 },
  urlInputs: { min: 1, max: 20 },
} as const satisfies Record<string, NumericRange>;

export type OcrRequestLimitKey = keyof typeof OCR_REQUEST_LIMITS;

export const PRICE_PER_MILLION_LIMIT: NumericRange = { min: 0, max: 1_000_000 };
