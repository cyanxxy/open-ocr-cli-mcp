import type { NormalizedRegion } from './agentTypes';
import { isRecord } from './shared';

export function isNormalizedRegion(value: unknown): value is NormalizedRegion {
  if (!isRecord(value) || value.units !== 'normalized') return false;
  const { page, x, y, width, height } = value;
  if (typeof page !== 'number' || !Number.isInteger(page) || page < 1) return false;
  if (
    typeof x !== 'number' || typeof y !== 'number'
    || typeof width !== 'number' || typeof height !== 'number'
    || !Number.isFinite(x) || !Number.isFinite(y)
    || !Number.isFinite(width) || !Number.isFinite(height)
  ) {
    return false;
  }
  return x >= 0 && y >= 0 && x < 1 && y < 1 && width > 0 && height > 0 && x + width <= 1 && y + height <= 1;
}

/** Validate a region and return a clean copy containing only the six region keys. */
export function assertNormalizedRegion(value: unknown, fieldName = 'region'): NormalizedRegion {
  if (!isNormalizedRegion(value)) {
    throw new TypeError(
      `"${fieldName}" must be a normalized region object with page, x, y, width, height, and units: "normalized".`,
    );
  }
  return {
    page: value.page,
    x: value.x,
    y: value.y,
    width: value.width,
    height: value.height,
    units: 'normalized',
  };
}
