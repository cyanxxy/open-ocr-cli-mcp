import { lookup } from 'node:dns/promises';
import http, { type IncomingMessage, type RequestOptions } from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { pipeline, type Readable, type Transform } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';

import { abortReason } from '@open-ocr/engine/shared';
import { isPublicIpAddress, parseSupportedHttpUrl } from '@open-ocr/engine/urlValidation';
import { CliExitError } from './errors';

export const NETWORK_TOTAL_TIMEOUT_MS = 120_000;
const MAX_REDIRECTS = 5;
const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const NETWORK_IDLE_TIMEOUT_MS = 30_000;
const RETRYABLE_TRANSPORT_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'EAI_AGAIN', 'EPIPE',
  'EHOSTUNREACH', 'ENETUNREACH', 'ENETDOWN', 'ERR_STREAM_PREMATURE_CLOSE', 'URL_NETWORK_IDLE', 'Z_BUF_ERROR',
]);

export interface SecureFetchOptions {
  totalTimeoutMs?: number;
}

export interface SecureFetchResult {
  url: string;
  contentType: string;
  bytes: Uint8Array;
}

function urlInputError(message: string, hint: string, retryable = false, cause?: unknown): CliExitError {
  return new CliExitError(message, 2, {
    ...(cause === undefined ? {} : { cause }),
    code: 'INPUT_INVALID',
    category: 'input',
    retryable,
    hint,
  });
}

function transportError(error: unknown, value: string, signal: AbortSignal): unknown {
  if (error instanceof CliExitError || signal.aborted) return error;
  const rec = typeof error === 'object' && error !== null ? (error as { name?: unknown; code?: unknown }) : undefined;
  if (rec?.name === 'AbortError' || rec?.name === 'TimeoutError') return error;
  const code = typeof rec?.code === 'string' ? rec.code : undefined;
  const message = error instanceof Error ? error.message : String(error);
  const detail = code && !code.startsWith('URL_') && !message.includes(code)
    ? `${message || code} (${code})`
    : message || code || 'unknown error';
  if (code === 'ENOTFOUND') {
    return urlInputError(`Could not retrieve ${value}: ${detail}`, 'Check the URL; its host name does not resolve.', false, error);
  }
  const retryable = code !== undefined && RETRYABLE_TRANSPORT_CODES.has(code);
  return urlInputError(
    `Could not retrieve ${value}: ${detail}`,
    retryable
      ? 'The connection to the source site failed; retry later or use a different URL.'
      : 'The source site could not be fetched (a TLS or certificate failure, or a malformed response); check the URL.',
    retryable,
    error,
  );
}

const unbracketHost = (host: string): string => (host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host);

async function resolvedPublicAddresses(hostname: string): Promise<Array<{ address: string; family: 4 | 6 }>> {
  const directFamily = isIP(hostname);
  const addresses = directFamily
    ? [{ address: hostname, family: directFamily as 4 | 6 }]
    : await lookup(hostname, { all: true, verbatim: true });
  if (addresses.length === 0 || addresses.some((entry) => !isPublicIpAddress(entry.address))) {
    throw urlInputError(
      `URL host does not resolve exclusively to public addresses: ${hostname}`,
      'Use a public HTTP(S) URL; loopback, private, and link-local hosts are refused.',
    );
  }
  return addresses.map((entry) => ({ address: entry.address, family: entry.family as 4 | 6 }));
}

function decodedStream(response: IncomingMessage): Readable {
  const enc = String(response.headers['content-encoding'] ?? '').toLowerCase();
  const decoder: Transform | undefined = enc === 'gzip' ? createGunzip()
    : enc === 'deflate' ? createInflate()
    : enc === 'br' ? createBrotliDecompress()
    : undefined;
  if (!decoder) return response;
  pipeline(response, decoder, () => undefined);
  return decoder;
}

function readBounded(stream: Readable, signal?: AbortSignal): Promise<Uint8Array> {
  return new Promise<Uint8Array>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let ended = false;
    const onAbort = (): void => { stream.destroy(abortReason(signal)); };
    const cleanup = (): void => { signal?.removeEventListener('abort', onAbort); };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();

    stream.on('data', (chunk: Buffer | Uint8Array | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_RESPONSE_BYTES) {
        stream.destroy(urlInputError(`URL response exceeds ${MAX_RESPONSE_BYTES / 1024 / 1024} MB`, 'Use a smaller source document.'));
        return;
      }
      chunks.push(buf);
    });
    stream.once('error', (error) => { cleanup(); reject(error); });
    stream.once('end', () => { ended = true; cleanup(); resolve(Buffer.concat(chunks, total)); });
    stream.once('close', () => {
      cleanup();
      if (!ended) {
        reject(urlInputError('URL response ended before its body was complete', 'The connection to the source site dropped; retry later or use a different URL.', true));
      }
    });
  });
}

async function requestOnce(url: URL, signal?: AbortSignal): Promise<IncomingMessage> {
  const host = unbracketHost(url.hostname);
  const addresses = await resolvedPublicAddresses(host);
  signal?.throwIfAborted();
  const selected = addresses[0];
  return new Promise<IncomingMessage>((resolve, reject) => {
    const options: RequestOptions = {
      protocol: url.protocol,
      hostname: host,
      port: url.port || undefined,
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      headers: {
        Accept: 'text/html,application/xhtml+xml,application/pdf,image/*,text/plain;q=0.9,*/*;q=0.5',
        'Accept-Encoding': 'gzip, deflate, br',
        'User-Agent': 'open-ocr-cli (+https://github.com/cyanxxy/open-ocr-cli-mcp)',
      },
      lookup: (_hostname, lookupOptions, callback) => {
        if (lookupOptions.all) callback(null, addresses.map(({ address, family }) => ({ address, family })));
        else callback(null, selected.address, selected.family);
      },
      ...(url.protocol === 'https:' && isIP(host) === 0 ? { servername: host } : {}),
    };
    const request = (url.protocol === 'https:' ? https : http).request(options, resolve);
    request.setTimeout(NETWORK_IDLE_TIMEOUT_MS, () => {
      const idle: NodeJS.ErrnoException = new Error(`URL network operation was idle for ${NETWORK_IDLE_TIMEOUT_MS / 1000} seconds`);
      idle.code = 'URL_NETWORK_IDLE';
      request.destroy(idle);
    });
    const onAbort = (): void => { request.destroy(abortReason(signal)); };
    signal?.addEventListener('abort', onAbort, { once: true });
    request.once('error', (error) => { signal?.removeEventListener('abort', onAbort); reject(error); });
    request.once('close', () => signal?.removeEventListener('abort', onAbort));
    request.end();
  });
}

async function fetchFollowingRedirects(value: string, signal: AbortSignal, redirectCount: number): Promise<SecureFetchResult> {
  signal.throwIfAborted();
  const url = parseSupportedHttpUrl(value);
  if (!url) throw urlInputError(`Unsupported or unsafe URL: ${value}`, 'Use a public http(s) URL without embedded credentials.');
  let response: IncomingMessage;
  try {
    response = await requestOnce(url, signal);
  } catch (error) {
    throw transportError(error, value, signal);
  }
  const status = response.statusCode ?? 0;
  if (status >= 300 && status < 400) {
    response.destroy();
    const location = response.headers.location;
    if (!location) throw urlInputError(`URL redirect from ${value} omitted Location`, 'Request the redirect target directly.');
    if (redirectCount >= MAX_REDIRECTS) throw urlInputError(`URL exceeded ${MAX_REDIRECTS} redirects`, 'Request the final URL directly.');
    let next: string;
    try {
      next = new URL(location, url).toString();
    } catch (error) {
      throw urlInputError(`URL redirect from ${value} has an invalid Location`, 'Request the redirect target directly.', false, error);
    }
    return fetchFollowingRedirects(next, signal, redirectCount + 1);
  }
  if (status < 200 || status >= 300) {
    response.destroy();
    const retryable = status >= 500 || status === 429;
    throw urlInputError(
      `URL returned HTTP ${status}: ${value}`,
      retryable ? 'The source site failed; retry later or use a different URL.' : 'Check the URL; the source site rejected the request.',
      retryable,
    );
  }
  const declaredLength = Number(response.headers['content-length'] ?? 0);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
    response.destroy();
    throw urlInputError(`URL response exceeds ${MAX_RESPONSE_BYTES / 1024 / 1024} MB: ${value}`, 'Use a smaller source document.');
  }
  let bytes: Uint8Array;
  try {
    bytes = await readBounded(decodedStream(response), signal);
  } catch (error) {
    response.destroy();
    throw transportError(error, value, signal);
  }
  return {
    url: url.toString(),
    contentType: String(response.headers['content-type'] ?? 'application/octet-stream').split(';')[0].trim().toLowerCase(),
    bytes,
  };
}

export async function secureFetchPublicUrl(
  value: string,
  signal?: AbortSignal,
  options: SecureFetchOptions = {},
): Promise<SecureFetchResult> {
  const totalTimeoutMs = options.totalTimeoutMs ?? NETWORK_TOTAL_TIMEOUT_MS;
  const deadline = new AbortController();
  const timer = setTimeout(() => {
    deadline.abort(urlInputError(
      `URL fetch exceeded the ${totalTimeoutMs / 1000}-second total time limit: ${value}`,
      'The source site is responding too slowly; retry later or use a different URL.',
      true,
    ));
  }, totalTimeoutMs);
  timer.unref?.();
  const combined = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  try {
    return await fetchFollowingRedirects(value, combined, 0);
  } catch (error) {
    if (deadline.signal.aborted && !signal?.aborted) throw deadline.signal.reason;
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
