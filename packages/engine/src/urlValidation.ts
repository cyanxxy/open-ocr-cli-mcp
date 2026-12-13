import ipaddr from 'ipaddr.js';

const SUPPORTED_URL_PROTOCOLS = new Set(['http:', 'https:']);

const BLOCKED_EXACT_HOSTNAMES = new Set([
  'localhost',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
]);

const BLOCKED_HOST_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.ngrok.io',
  '.ngrok-free.app',
  '.ngrok.app',
  '.ngrok.dev',
  '.pinggy.io',
  '.pinggy.link',
  '.pinggy.online',
  '.loca.lt',
];

/** Return true only for globally routable IPv4 or IPv6 addresses. */
export function isPublicIpAddress(address: string): boolean {
  const normalized = address.replace(/^\[|\]$/gu, '').toLowerCase();
  if (!ipaddr.isValid(normalized)) return false;
  const parsed = ipaddr.parse(normalized);
  if (parsed instanceof ipaddr.IPv6) {
    // Reject IPv4-mapped (::ffff:7f00:1) and deprecated IPv4-compatible (::/96) addresses.
    if (parsed.isIPv4MappedAddress() || parsed.parts.slice(0, 6).every((part) => part === 0)) {
      return false;
    }
  }
  return parsed.range() === 'unicast';
}

function isBlockedHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/\.+$/u, '');
  if (!normalized || BLOCKED_EXACT_HOSTNAMES.has(normalized)) return true;
  return BLOCKED_HOST_SUFFIXES.some((suffix) => normalized === suffix.slice(1) || normalized.endsWith(suffix));
}

/**
 * Parse a URL and return it only when it is a publicly-fetchable HTTP/HTTPS URL.
 * Rejects embedded credentials, localhost / *.localhost, private/link-local/CGNAT IPs,
 * cloud metadata hosts, internal suffixes, and public tunneling services.
 */
export function parseSupportedHttpUrl(value: string): URL | null {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (!SUPPORTED_URL_PROTOCOLS.has(parsed.protocol) || parsed.username || parsed.password) {
    return null;
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!hostname || isBlockedHostname(hostname)) return null;

  const unwrapped = hostname.replace(/^\[|\]$/gu, '');
  if (ipaddr.isValid(unwrapped) && !isPublicIpAddress(unwrapped)) return null;
  return parsed;
}

export function isSupportedHttpUrl(value: string): boolean {
  return parseSupportedHttpUrl(value) !== null;
}

export function getUnsupportedUrls(urls: string[]): string[] {
  return urls.filter((url) => !isSupportedHttpUrl(url));
}
