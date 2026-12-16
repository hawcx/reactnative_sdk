/**
 * Internal helpers shared by the profile and token clients: URL checks, JWT
 * payload decoding, error-text cleaning and a fetch with a deadline. Not part
 * of the package's public API. No React Native imports; only `fetch`.
 */

/** setTimeout's limit; larger values fire at once. */
export const MAX_TIMEOUT_MS = 2147483647;
const MAX_DETAIL_LENGTH = 300;
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]', '10.0.2.2'];

/** Builds the caller's error type for a bad argument. */
export type InvalidInput = (message: string) => Error;

export type SendFailure = 'network_error' | 'timeout' | 'invalid_response';

/** Builds the caller's error type for a request that got no usable answer. */
export type SendError = (code: SendFailure, message: string, status?: number) => Error;

export const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/** Printable ASCII with no spaces: what a token, code or verifier may contain. */
export const isPrintableToken = (v: string): boolean => /^[\x21-\x7e]+$/.test(v);

/**
 * A trimmed, printable, capped string, or null. Any copy of a secret in
 * `secrets` is masked first, so a cut can't leave part of a token behind.
 */
export function cleanText(v: unknown, secrets: string[] = []): string | null {
  if (typeof v !== 'string') return null;
  let masked = v;
  for (const secret of secrets) {
    if (secret.length >= 8) masked = masked.split(secret).join('[redacted]');
  }
  // eslint-disable-next-line no-control-regex
  const t = masked.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (t === '') return null;
  return t.length > MAX_DETAIL_LENGTH ? `${t.slice(0, MAX_DETAIL_LENGTH)}...` : t;
}

export const strArray = (v: unknown): string[] | null =>
  Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : null;

/** A path as RFC 3986 writes it: unreserved, sub-delims, `:`, `@`, `/` and `%XX`. */
const URL_PATH = /^(?:[A-Za-z0-9\-._~!$&'()*+,;=:@/]|%[0-9A-Fa-f]{2})*$/;
const DOT_SEGMENT = /\/(?:\.|%2e){1,2}(?=\/|$)/i;

/**
 * Parse a base URL without the `URL` class (React Native's is incomplete).
 * https only, or http on a loopback/emulator host; no userinfo, query or fragment.
 * Returns the URL without trailing slashes, spelled as the native stack reports
 * it (see wasRedirected): lower-case host, plain port number. Spellings the
 * native stack would rewrite (a non-ASCII host, `..`, an unescaped `|`, an IPv6
 * literal other than `[::1]`) are refused.
 */
export function parseHttpsUrl(raw: unknown, name: string, invalid: InvalidInput): string {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw invalid(`${name} is required`);
  }
  const value = raw.trim();
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f\u007f]/.test(value)) {
    throw invalid(`${name} must not contain spaces`);
  }
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/?#]*)([^?#]*)$/.exec(value);
  if (!m) {
    throw invalid(`${name} must be an absolute URL with no query or fragment`);
  }
  const scheme = m[1].toLowerCase();
  const authority = m[2];
  if (authority.includes('@')) {
    throw invalid(`${name} must not contain credentials`);
  }
  if (authority === '' || /\s/.test(authority) || authority.includes('\\')) {
    throw invalid(`${name} must have a valid host`);
  }
  const hostPort = /^(\[::1\]|[A-Za-z0-9._-]+)(?::(\d{1,5}))?$/.exec(authority);
  const port = hostPort?.[2] === undefined ? null : Number(hostPort[2]);
  if (!hostPort || (port !== null && (port < 1 || port > 65535))) {
    throw invalid(`${name} must have a valid host and port`);
  }
  const host = hostPort[1].toLowerCase();
  if (scheme !== 'https' && !(scheme === 'http' && LOOPBACK_HOSTS.includes(host))) {
    throw invalid(`${name} must use https (http only for localhost)`);
  }
  if (!URL_PATH.test(m[3]) || DOT_SEGMENT.test(m[3])) {
    throw invalid(`${name} must have a plain path (percent-encode other characters)`);
  }
  return `${scheme}://${host}${port === null ? '' : `:${port}`}${m[3]}`.replace(/\/+$/, '');
}

/** A trimmed, non-empty string option, or the `invalid` error. */
export function requiredString(raw: unknown, name: string, invalid: InvalidInput): string {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (value === '') throw invalid(`${name} is required`);
  return value;
}

/** `timeoutMs`, defaulting to `fallback`; must fit setTimeout. */
export function timeoutOption(raw: unknown, fallback: number, invalid: InvalidInput): number {
  const t = raw ?? fallback;
  if (typeof t !== 'number' || !Number.isFinite(t) || t <= 0 || t > MAX_TIMEOUT_MS) {
    throw invalid('timeoutMs must be between 1 and 2147483647');
  }
  return t;
}

/** The injected `fetch`, else the global one. */
export function fetchOption(raw: unknown, invalid: InvalidInput): typeof fetch {
  const f = raw ?? (typeof fetch === 'function' ? fetch : undefined);
  if (typeof f !== 'function') throw invalid('fetch is not available');
  return f as typeof fetch;
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** Decode base64url to a string (UTF-8). No `atob`/`Buffer`, so it runs on any RN engine. */
function base64UrlDecode(input: string): string | null {
  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < input.length; i++) {
    const idx = B64.indexOf(input[i]);
    if (idx < 0) return null;
    buffer = (buffer << 6) | idx;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }
  try {
    return decodeURIComponent(bytes.map((b) => `%${b.toString(16).padStart(2, '0')}`).join(''));
  } catch {
    return null;
  }
}

/** The claims of a JWT, unverified; null if it is not a three-part JWT with a JSON object payload. */
export function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const json = base64UrlDecode(parts[1]);
  if (json === null) return null;
  try {
    const claims: unknown = JSON.parse(json);
    return isObject(claims) ? claims : null;
  } catch {
    return null;
  }
}

/** The `exp` claim (epoch seconds) of a JWT, unverified; null if absent or unreadable. */
export function jwtExpiry(token: string): number | null {
  const exp = decodeJwtPayload(token)?.exp;
  return typeof exp === 'number' && Number.isFinite(exp) ? Math.floor(exp) : null;
}

/** application/x-www-form-urlencoded, built by hand because React Native's URLSearchParams is incomplete. */
export const formEncode = (fields: [string, string][]): string =>
  fields.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');

export function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(text);
    return isObject(v) ? v : null;
  } catch {
    return null;
  }
}

export const retryAfterFrom = (headers: Headers): number | null => {
  const ra = headers.get('Retry-After');
  return ra !== null && /^\d{1,9}$/.test(ra.trim()) ? Number(ra.trim()) : null;
};

/** `X-Request-Id` (or a gateway `request_id` in the body), for support tickets. */
export function requestIdFrom(
  headers: Headers,
  body: Record<string, unknown> | null,
): string | null {
  return cleanText(headers.get('X-Request-Id')) ?? cleanText(body?.request_id);
}

const DEFAULT_PORTS: Record<string, string> = { https: '443', http: '80' };

/** `%XX` decoded, so `a%3Ab` and `a:b` compare equal; unchanged if malformed. */
function decodePath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/**
 * scheme://host[:port]/path for comparing: lower-cased host, default port
 * dropped, path percent-decoded; null if unparseable.
 */
function urlKey(raw: string): string | null {
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/?#]*)([^?#]*)/.exec(raw);
  if (!m) return null;
  const scheme = m[1].toLowerCase();
  const hostPort = /^(\[[0-9a-fA-F:.]+\]|[^:[\]@]+)(?::(\d{1,5}))?$/.exec(m[2]);
  if (!hostPort) return null;
  const port = hostPort[2] && hostPort[2] !== DEFAULT_PORTS[scheme] ? `:${hostPort[2]}` : '';
  return `${scheme}://${hostPort[1].toLowerCase()}${port}${decodePath(m[3]) || '/'}`;
}

/**
 * True when the response came from another URL than the one requested.
 * React Native's fetch follows redirects even with `redirect: 'manual'`, and
 * reports the final URL in `Response.url` (empty when unknown).
 */
function wasRedirected(requested: string, res: Response): boolean {
  const finalUrl = typeof res.url === 'string' ? res.url : '';
  if (finalUrl === '') return false;
  const key = urlKey(finalUrl);
  return key === null || key !== urlKey(requested);
}

/**
 * One request, response and body, under a single deadline. The deadline holds
 * even when an injected fetch ignores the abort signal. Never sends cookies.
 * An answer that was redirected to another URL is refused unread.
 */
export async function sendWithDeadline(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  fail: SendError,
): Promise<{ res: Response; text: string }> {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const run = async () => {
    let res: Response;
    try {
      // Called unbound: a browser's fetch throws "Illegal invocation" with `this` set.
      res = await fetchImpl(url, {
        ...init,
        signal: controller?.signal,
        credentials: 'omit',
        // Honoured on web; React Native's fetch follows redirects regardless.
        redirect: 'manual',
      } as RequestInit);
    } catch {
      throw fail('network_error', 'Request failed before a response arrived');
    }
    if (wasRedirected(url, res)) {
      throw fail(
        'invalid_response',
        'The request was redirected away from the endpoint',
        res.status,
      );
    }
    try {
      return { res, text: await res.text() };
    } catch {
      throw fail('invalid_response', 'Response body could not be read', res.status);
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(fail('timeout', `Request timed out after ${timeoutMs} ms`));
      controller?.abort();
    }, timeoutMs);
  });
  const request = run();
  // The loser of the race must not surface as an unhandled rejection.
  void request.catch(() => undefined);
  try {
    return await Promise.race([request, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
