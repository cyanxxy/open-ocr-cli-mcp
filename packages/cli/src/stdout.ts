import { once } from 'node:events';
import process from 'node:process';

import { isBrokenPipeError } from './errors';

let closed = false;
const closeListeners = new Set<() => void>();

export const STDOUT_CLOSED_EXIT_CODE = 0;

export function installStdoutPipeGuard(): void {
  process.stdout.on('error', (error: Error) => {
    if (!isBrokenPipeError(error)) throw error;
    if (closed) return;
    closed = true;
    if (closeListeners.size === 0) process.exit(STDOUT_CLOSED_EXIT_CODE);
    for (const listener of closeListeners) listener();
  });
}

export const stdoutClosedByReader = (): boolean => closed;

export function onStdoutClosed(listener: () => void): () => void {
  closeListeners.add(listener);
  return () => { closeListeners.delete(listener); };
}

export async function writeStdout(text: string): Promise<void> {
  if (closed || process.stdout.destroyed) return;
  if (process.stdout.write(text)) return;
  try {
    await once(process.stdout, 'drain');
  } catch (error) {
    if (!isBrokenPipeError(error)) throw error;
  }
}
