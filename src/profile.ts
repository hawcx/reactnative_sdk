/**
 * Hawcx Profile API helper for apps that sign users in as a public OAuth
 * client (no client secret, `token_endpoint_auth_method: none`).
 *
 * The app passes the user's OAuth access token. The helper exchanges it at the
 * token endpoint for a short-lived `profile:self` token (RFC 8693, audience
 * `hx-profile`, no client assertion), caches that token in memory, and calls
 * `/profile/v1/me` with it plus the `X-Config-Id` header the API gateway needs.
 *
 * Server requirements: the OP must support the public-client token exchange,
 * and the OAuth client must have "public token exchange" turned on. Without
 * either, calls fail with `HawcxProfileError` code `exchange_not_enabled`.
 *
 * This module has no React Native imports; it only needs `fetch`.
 */
import {
  cleanText,
  fetchOption,
  formEncode,
  isObject,
  isPrintableToken,
  jwtExpiry,
  parseHttpsUrl,
  parseJsonObject,
  requestIdFrom,
  requiredString,
  retryAfterFrom,
  sendWithDeadline,
  strArray,
  timeoutOption,
} from './http';

export { jwtExpiry };

export const PROFILE_TOKEN_EXCHANGE_GRANT = 'urn:ietf:params:oauth:grant-type:token-exchange';
export const PROFILE_SUBJECT_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:access_token';
export const PROFILE_AUDIENCE = 'hx-profile';
export const PROFILE_SCOPE = 'profile:self';

/** Exchange again this many seconds before the cached profile token expires. */
const TOKEN_SKEW_S = 30;
const DEFAULT_TIMEOUT_MS = 10000;
const MAX_TOKEN_LENGTH = 16384;

/** The signed-in user's profile, as `/profile/v1/me` returns it (snake_case, unknown fields kept). */
export type HawcxProfile = {
  tenant_id: string;
  user_id: string;
  email?: string | null;
  email_verified: boolean;
  phone?: string | null;
  phone_verified: boolean;
  given_name?: string | null;
  family_name?: string | null;
  display_name?: string | null;
  date_of_birth?: string | null;
  gender?: string | null;
  address?: Record<string, unknown> | null;
  locale?: string | null;
  timezone?: string | null;
  marketing_opt_in: boolean;
  custom_attributes: Record<string, unknown>;
  status: string;
  created_at: string;
  updated_at: string;
  [key: string]: unknown;
};

/**
 * Fields the user may change on their own profile. `null` clears a field; an
 * omitted key is left unchanged. Email, phone and the other fields are
 * read-only here (the service answers 422).
 */
export type HawcxProfilePatch = Partial<{
  given_name: string | null;
  family_name: string | null;
  display_name: string | null;
  /** `YYYY-MM-DD`. */
  date_of_birth: string | null;
  /** OIDC `gender`: free-form, max 64 characters. */
  gender: string | null;
  address: Record<string, unknown> | null;
  locale: string | null;
  timezone: string | null;
}>;

const PATCH_FIELDS: readonly (keyof HawcxProfilePatch)[] = [
  'given_name',
  'family_name',
  'display_name',
  'date_of_birth',
  'gender',
  'address',
  'locale',
  'timezone',
];

export type HawcxProfileErrorCode =
  /** A bad argument; nothing was sent. */
  | 'invalid_input'
  /**
   * The client can't use the public-client exchange: the OP doesn't offer it,
   * it is off for this client, or the client is not a public client (401 `invalid_client`).
   */
  | 'exchange_not_enabled'
  /** The access token was refused for the exchange (expired, revoked session, wrong client). Sign in again. */
  | 'access_token_invalid'
  /** Any other token-endpoint refusal. */
  | 'exchange_failed'
  /** The profile service refused the profile token (401). */
  | 'unauthorized'
  /** 403 from the profile service (for example a missing scope, see `missing`). */
  | 'forbidden'
  /** 404: no profile for this user. */
  | 'not_found'
  /** 422: the patch was rejected; see `fields`. */
  | 'validation_failed'
  /** 429 or 503; see `retryAfter`. */
  | 'unavailable'
  /** Any other non-2xx answer. */
  | 'http_error'
  /** A 2xx answer that was not the expected JSON. */
  | 'invalid_response'
  /** No answer (offline, DNS, TLS, connection reset). */
  | 'network_error'
  /** No answer within `timeoutMs`. */
  | 'timeout';

/** Error raised by {@link HawcxProfileClient}. Never carries a token. */
export class HawcxProfileError extends Error {
  readonly code: HawcxProfileErrorCode;
  /** HTTP status; 0 when there was no answer or nothing was sent. */
  readonly status: number;
  /** OAuth `error` from the token endpoint, when there was one. */
  readonly oauthError: string | null;
  /** OAuth `error_description`, or the problem `detail`/`title`, trimmed and capped. */
  readonly detail: string | null;
  /** Rejected field names on a 422. */
  readonly fields: string[] | null;
  /** Scopes the token lacked on a 403. */
  readonly missing: string[] | null;
  /** `Retry-After` in seconds, when sent. */
  readonly retryAfter: number | null;
  /** `X-Request-Id` (or a gateway `request_id`), for support tickets. */
  readonly requestId: string | null;

  constructor(
    code: HawcxProfileErrorCode,
    message: string,
    init: Partial<{
      status: number;
      oauthError: string | null;
      detail: string | null;
      fields: string[] | null;
      missing: string[] | null;
      retryAfter: number | null;
      requestId: string | null;
    }> = {},
  ) {
    super(message);
    this.name = 'HawcxProfileError';
    this.code = code;
    this.status = init.status ?? 0;
    this.oauthError = init.oauthError ?? null;
    this.detail = init.detail ?? null;
    this.fields = init.fields ?? null;
    this.missing = init.missing ?? null;
    this.retryAfter = init.retryAfter ?? null;
    this.requestId = init.requestId ?? null;
  }
}

export type HawcxProfileClientOptions = {
  /** Tenant host root, the same value passed to `initialize` (for example `https://stage-api.hawcx.com`). */
  baseUrl: string;
  /** Config ID of the project, the same value passed to `initialize` as `projectApiKey`. Sent as `X-Config-Id`. */
  configId: string;
  /** The app's public OAuth client ID (the one its access tokens were issued to). */
  clientId: string;
  /** Token endpoint. Default `{baseUrl}/oauth2/token`. */
  tokenEndpoint?: string;
  /** Profile service root. Default `{baseUrl}/profile`. */
  profileBaseUrl?: string;
  /** Token-exchange `audience`; must match the tenant's profile API audience (default `hx-profile`). */
  audience?: string;
  /** Timeout in ms for each request, including reading its body (default 10000). */
  timeoutMs?: number;
  /** `fetch` implementation (default: global `fetch`). */
  fetch?: typeof fetch;
  /** Clock in ms (default `Date.now`). For tests. */
  now?: () => number;
};

type CachedToken = { subject: string; token: string; expiresAtS: number };

const invalidInput = (message: string) => new HawcxProfileError('invalid_input', message);

/**
 * Parse a base URL without the `URL` class (React Native's is incomplete).
 * https only, or http on a loopback/emulator host; no userinfo, query or fragment.
 * Returns the URL without trailing slashes.
 */
export function parseBaseUrl(raw: unknown, name: string): string {
  return parseHttpsUrl(raw, name, invalidInput);
}

/** Form body of the public-client exchange. No client assertion. */
export function buildProfileTokenExchangeBody(
  clientId: string,
  accessToken: string,
  audience: string = PROFILE_AUDIENCE,
): string {
  return formEncode([
    ['grant_type', PROFILE_TOKEN_EXCHANGE_GRANT],
    ['client_id', clientId],
    ['subject_token', accessToken],
    ['subject_token_type', PROFILE_SUBJECT_TOKEN_TYPE],
    ['audience', audience],
    ['scope', PROFILE_SCOPE],
  ]);
}

const checkToken = (token: unknown): string => {
  if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
    throw new HawcxProfileError('invalid_input', 'accessToken must be a non-empty string');
  }
  if (!isPrintableToken(token)) {
    throw new HawcxProfileError('invalid_input', 'accessToken contains invalid characters');
  }
  return token;
};

/**
 * Read and edit the signed-in user's own Hawcx profile from the app.
 *
 * ```ts
 * const profiles = new HawcxProfileClient({ baseUrl, configId, clientId });
 * const me = await profiles.getMyProfile(accessToken);
 * await profiles.updateMyProfile(accessToken, { given_name: 'Ada' });
 * ```
 *
 * One instance per app is enough. Call {@link clearCache} on sign-out.
 */
export class HawcxProfileClient {
  private readonly tokenEndpoint: string;
  private readonly meUrl: string;
  private readonly clientId: string;
  private readonly configId: string;
  private readonly audience: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private cached: CachedToken | null = null;
  /** Bumped by clearCache so an exchange that started before it is not cached. */
  private generation = 0;
  private inflight: { subject: string; promise: Promise<CachedToken> } | null = null;

  constructor(options: HawcxProfileClientOptions) {
    if (!isObject(options)) {
      throw new HawcxProfileError('invalid_input', 'options are required');
    }
    const base = parseBaseUrl(options.baseUrl, 'baseUrl');
    this.tokenEndpoint = parseBaseUrl(
      options.tokenEndpoint ?? `${base}/oauth2/token`,
      'tokenEndpoint',
    );
    const profileBase = parseBaseUrl(options.profileBaseUrl ?? `${base}/profile`, 'profileBaseUrl');
    this.meUrl = `${profileBase}/v1/me`;
    this.clientId = requiredString(options.clientId, 'clientId', invalidInput);
    this.configId = requiredString(options.configId, 'configId', invalidInput);
    const audience = options.audience === undefined ? PROFILE_AUDIENCE : options.audience;
    if (typeof audience !== 'string' || !isPrintableToken(audience)) {
      throw new HawcxProfileError('invalid_input', 'audience must be a non-empty string');
    }
    this.audience = audience;
    this.timeoutMs = timeoutOption(options.timeoutMs, DEFAULT_TIMEOUT_MS, invalidInput);
    this.fetchImpl = fetchOption(options.fetch, invalidInput);
    this.now = options.now ?? Date.now;
  }

  /** The user's profile. */
  getMyProfile(accessToken: string): Promise<HawcxProfile> {
    return this.withProfileToken(accessToken, (token) =>
      this.profileRequest('GET', token, undefined, accessToken),
    );
  }

  /**
   * Change the user's own profile and return it as saved. Send only the
   * fields that changed; `null` clears one.
   */
  updateMyProfile(accessToken: string, patch: HawcxProfilePatch): Promise<HawcxProfile> {
    let body: string;
    try {
      body = JSON.stringify(checkPatch(patch));
    } catch (error) {
      return Promise.reject(error);
    }
    return this.withProfileToken(accessToken, (token) =>
      this.profileRequest('PATCH', token, body, accessToken),
    );
  }

  /** Forget the cached profile token. Call on sign-out or user switch. */
  clearCache(): void {
    this.cached = null;
    this.inflight = null;
    this.generation += 1;
  }

  private async withProfileToken(
    accessToken: string,
    call: (profileToken: string) => Promise<HawcxProfile>,
  ): Promise<HawcxProfile> {
    const subject = checkToken(accessToken);
    const generation = this.generation;
    const reused = this.usable(subject);
    const first = reused ?? (await this.exchange(subject));
    try {
      return await this.callAndDropOnRefusal(first, call);
    } catch (error) {
      // A cached token the service no longer accepts (for example after a
      // signing-key rotation): exchange once more and retry once. A 401 means
      // the request did not run, so a PATCH is safe to repeat. Not after
      // clearCache(): the user signed out while this call was in flight.
      const retry =
        reused !== null &&
        generation === this.generation &&
        error instanceof HawcxProfileError &&
        error.code === 'unauthorized';
      if (!retry) throw error;
      const fresh = await this.exchange(subject);
      return this.callAndDropOnRefusal(fresh, call);
    }
  }

  /** Run `call`; forget the token if the service refused it. */
  private async callAndDropOnRefusal(
    token: CachedToken,
    call: (profileToken: string) => Promise<HawcxProfile>,
  ): Promise<HawcxProfile> {
    try {
      return await call(token.token);
    } catch (error) {
      const refused =
        error instanceof HawcxProfileError &&
        (error.code === 'unauthorized' || error.code === 'forbidden');
      if (refused) this.drop(token);
      throw error;
    }
  }

  private usable(subject: string): CachedToken | null {
    const c = this.cached;
    if (c && c.subject === subject && c.expiresAtS - TOKEN_SKEW_S > this.now() / 1000) return c;
    return null;
  }

  private drop(token: CachedToken): void {
    if (this.cached === token) this.cached = null;
  }

  /** One exchange per access token at a time; concurrent callers share it. */
  private exchange(subject: string): Promise<CachedToken> {
    if (this.inflight && this.inflight.subject === subject) return this.inflight.promise;
    const promise = this.doExchange(subject);
    const entry = { subject, promise };
    this.inflight = entry;
    const clear = () => {
      if (this.inflight === entry) this.inflight = null;
    };
    void promise.then(clear, clear);
    return promise;
  }

  private async doExchange(subject: string): Promise<CachedToken> {
    const generation = this.generation;
    const { res, text } = await this.send(this.tokenEndpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: buildProfileTokenExchangeBody(this.clientId, subject, this.audience),
    });
    const data = parseJsonObject(text);
    if (!res.ok) {
      throw exchangeError(res.status, res.headers, data, [subject]);
    }
    const token = data?.access_token;
    if (typeof token !== 'string' || token === '' || !isPrintableToken(token)) {
      throw new HawcxProfileError('invalid_response', 'Token exchange returned no access_token', {
        status: res.status,
      });
    }
    const nowS = Math.floor(this.now() / 1000);
    const expiresIn = data?.expires_in;
    const fromExpiresIn =
      typeof expiresIn === 'number' && Number.isFinite(expiresIn) && expiresIn > 0
        ? nowS + Math.floor(expiresIn)
        : null;
    // Prefer expires_in: it is relative, so a device clock that runs fast or
    // slow doesn't matter. Still never outlive the access token: when the
    // profile token's exp is past the access token's, take the difference off.
    // Both are server times, so the difference ignores the device clock.
    // Without expires_in, the earlier of the two exp claims. With nothing
    // known, use the token once.
    const tokenExp = jwtExpiry(token);
    const subjectExp = jwtExpiry(subject);
    const claims = [tokenExp, subjectExp].filter((v): v is number => v !== null);
    let expiresAtS = claims.length ? Math.min(...claims) : nowS;
    if (fromExpiresIn !== null) {
      const overrun =
        tokenExp !== null && subjectExp !== null ? Math.max(0, tokenExp - subjectExp) : 0;
      expiresAtS = fromExpiresIn - overrun;
    }
    const entry: CachedToken = { subject, token, expiresAtS };
    if (generation === this.generation) this.cached = entry;
    return entry;
  }

  private async profileRequest(
    method: 'GET' | 'PATCH',
    profileToken: string,
    body: string | undefined,
    subject: string,
  ): Promise<HawcxProfile> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${profileToken}`,
      Accept: 'application/json',
      'X-Config-Id': this.configId,
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const { res, text } = await this.send(this.meUrl, { method, headers, body });
    const data = parseJsonObject(text);
    if (!res.ok) {
      throw profileError(res.status, res.headers, data, [profileToken, subject]);
    }
    if (!data || typeof data.user_id !== 'string') {
      throw new HawcxProfileError(
        'invalid_response',
        'Profile service returned an unexpected body',
        { status: res.status, requestId: requestIdFrom(res.headers, null) },
      );
    }
    return data as HawcxProfile;
  }

  /** One request under a single deadline (see sendWithDeadline). */
  private send(url: string, init: RequestInit): Promise<{ res: Response; text: string }> {
    return sendWithDeadline(
      this.fetchImpl,
      url,
      init,
      this.timeoutMs,
      (code, message, status) => new HawcxProfileError(code, message, { status }),
    );
  }
}

function checkPatch(patch: unknown): HawcxProfilePatch {
  if (!isObject(patch)) {
    throw new HawcxProfileError('invalid_input', 'patch must be an object');
  }
  const keys = Object.keys(patch);
  if (keys.length === 0) {
    throw new HawcxProfileError('invalid_input', 'patch has no fields to change');
  }
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (!(PATCH_FIELDS as readonly string[]).includes(key)) {
      throw new HawcxProfileError('invalid_input', `${key} cannot be changed here`);
    }
    const v = patch[key];
    if (v === undefined) continue;
    const ok = key === 'address' ? v === null || isObject(v) : v === null || typeof v === 'string';
    if (!ok) {
      throw new HawcxProfileError('invalid_input', `${key} has the wrong type`);
    }
    out[key] = v;
  }
  if (Object.keys(out).length === 0) {
    throw new HawcxProfileError('invalid_input', 'patch has no fields to change');
  }
  return out as HawcxProfilePatch;
}

function exchangeError(
  status: number,
  headers: Headers,
  data: Record<string, unknown> | null,
  secrets: string[],
): HawcxProfileError {
  const oauthError = cleanText(data?.error, secrets);
  const detail = cleanText(data?.error_description, secrets) ?? cleanText(data?.message, secrets);
  let code: HawcxProfileErrorCode = 'exchange_failed';
  if (status === 401 && oauthError === 'invalid_client') {
    code = 'exchange_not_enabled';
  } else if (oauthError === 'invalid_grant') {
    code = 'access_token_invalid';
  } else if (status === 429 || status === 503) {
    code = 'unavailable';
  } else if (
    status === 400 &&
    (oauthError === 'unsupported_grant_type' ||
      (oauthError === 'invalid_request' && /^unsupported subject_token_type$/i.test(detail ?? '')))
  ) {
    // An OP without the public-client exchange: it accepts only an ID-token
    // subject, so it refuses the access-token subject this helper always sends
    // ("unsupported subject_token_type").
    code = 'exchange_not_enabled';
  }
  const label = oauthError ?? `HTTP ${status}`;
  const message = `Token exchange failed (${status} ${label})${detail ? `: ${detail}` : ''}`;
  return new HawcxProfileError(code, message, {
    status,
    oauthError,
    detail,
    retryAfter: retryAfterFrom(headers),
    requestId: requestIdFrom(headers, data),
  });
}

function profileError(
  status: number,
  headers: Headers,
  data: Record<string, unknown> | null,
  secrets: string[],
): HawcxProfileError {
  const title = cleanText(data?.title, secrets);
  // Kong answers {"message": ...}, the service answers problem+json.
  const detail = cleanText(data?.detail, secrets) ?? title ?? cleanText(data?.message, secrets);
  let code: HawcxProfileErrorCode;
  switch (status) {
    case 401:
      code = 'unauthorized';
      break;
    case 403:
      code = 'forbidden';
      break;
    case 404:
      code = 'not_found';
      break;
    case 422:
      code = 'validation_failed';
      break;
    case 429:
    case 503:
      code = 'unavailable';
      break;
    default:
      code = 'http_error';
  }
  const message = `Profile request failed (${status})${detail ? `: ${detail}` : ''}`;
  return new HawcxProfileError(code, message, {
    status,
    detail,
    fields: strArray(data?.fields),
    missing: strArray(data?.missing),
    retryAfter: retryAfterFrom(headers),
    requestId: requestIdFrom(headers, data),
  });
}
