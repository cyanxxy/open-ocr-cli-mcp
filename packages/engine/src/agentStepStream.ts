import type { AgentStep, StepCallback } from './agentTypes';
import { waitAbortable } from './shared';

export { waitAbortable as waitForAbortableAgentDelay };

export interface AgentDeadline {
  signal: AbortSignal;
  hasExpired: () => boolean;
  dispose: () => void;
}

export function createAgentDeadline(durationMs: number, signal?: AbortSignal): AgentDeadline {
  const controller = new AbortController();
  const timeoutReason = new Error('Agent document time budget exhausted');
  const disposedReason = new Error('Agent run stopped');
  const expiresAt = Date.now() + durationMs;
  const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const timer = setTimeout(() => controller.abort(timeoutReason), durationMs);
  timer.unref();
  return {
    signal: combined,
    hasExpired: () => (combined.aborted ? combined.reason === timeoutReason : Date.now() >= expiresAt),
    dispose: () => {
      clearTimeout(timer);
      if (!controller.signal.aborted) controller.abort(disposedReason);
    },
  };
}

/** Bridge a callback-based model/tool operation into a live async generator. */
export async function* streamAgentOperation<T>(
  operation: (onStep: StepCallback) => Promise<T>,
): AsyncGenerator<AgentStep, T, unknown> {
  const queue: AgentStep[] = [];
  let wake: (() => void) | undefined;
  let settled = false;
  let result: T | undefined;
  let failure: unknown;
  let failed = false;

  const notify = (): void => {
    const pending = wake;
    wake = undefined;
    pending?.();
  };
  void operation((step) => { queue.push(step); notify(); }).then(
    (value) => { result = value; },
    (error: unknown) => { failed = true; failure = error; },
  ).finally(() => { settled = true; notify(); });

  while (!settled || queue.length > 0) {
    const step = queue.shift();
    if (step) {
      yield step;
      continue;
    }
    await new Promise<void>((resolve) => {
      wake = resolve;
      if (queue.length > 0 || settled) { wake = undefined; resolve(); }
    });
  }

  if (failed) {
    throw failure instanceof Error
      ? failure
      : new Error(typeof failure === 'string' ? failure : 'Agent operation failed');
  }
  return result as T;
}
