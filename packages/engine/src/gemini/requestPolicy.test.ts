import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createProviderExecutionContext,
  ProviderCostLimitError,
  recordGeminiUsage,
  waitForProviderRequestSlot,
} from '../providers/runtime';

afterEach(() => {
  vi.useRealTimers();
});

describe('Gemini request policy', () => {
  it('does not delay requests when no rate limit is configured', async () => {
    const runtime = createProviderExecutionContext();
    await expect(waitForProviderRequestSlot(undefined, runtime)).resolves.toBeUndefined();
  });

  it('spaces queued requests according to the configured RPM', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const runtime = createProviderExecutionContext({ requestsPerMinute: 60 });
    await waitForProviderRequestSlot(undefined, runtime);
    const second = waitForProviderRequestSlot(undefined, runtime);
    await vi.advanceTimersByTimeAsync(999);
    let completed = false;
    void second.then(() => { completed = true; });
    await Promise.resolve();
    expect(completed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(second).resolves.toBeUndefined();
  });

  it('aborts immediately while waiting behind another rate-limited request', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const runtime = createProviderExecutionContext({ requestsPerMinute: 60 });
    await waitForProviderRequestSlot(undefined, runtime);
    const second = waitForProviderRequestSlot(undefined, runtime);
    const abortController = new AbortController();
    const queued = waitForProviderRequestSlot(abortController.signal, runtime);

    abortController.abort(new Error('Interrupted'));
    await expect(queued).rejects.toThrow('Interrupted');
    const following = waitForProviderRequestSlot(undefined, runtime);

    await vi.advanceTimersByTimeAsync(1_000);
    await expect(second).resolves.toBeUndefined();
    let followingCompleted = false;
    void following.then(() => { followingCompleted = true; });
    await vi.advanceTimersByTimeAsync(999);
    expect(followingCompleted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(following).resolves.toBeUndefined();
  });

  it('blocks the next request after recorded usage reaches the cost limit', async () => {
    const runtime = createProviderExecutionContext({ maxCostUsd: 0.000001 });
    await waitForProviderRequestSlot(undefined, runtime);
    recordGeminiUsage({
      usageMetadata: { promptTokenCount: 1_000, candidatesTokenCount: 100, totalTokenCount: 1_100 },
    }, 'gemini-3.8-flash', runtime);

    await expect(waitForProviderRequestSlot(undefined, runtime)).rejects.toBeInstanceOf(ProviderCostLimitError);
  });
});
