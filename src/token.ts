/**
 * Hawcx token endpoint helper for apps that sign users in as a public OAuth
 * client (no client secret, `token_endpoint_auth_method: none`).
 *
 * After `startV6Flow` completes, the app holds an authorization code and the
 * PKCE verifier (`HawcxV6CompletedPayload.authCode` / `.codeVerifier`).
 * {@link HawcxTokenClient.exchangeCode} redeems them at `/oauth2/token` for an
 * ID token and an access token, the same call the backend SDKs make, without
 * a client secret or key. {@link HawcxTokenClient.refresh} and
 * {@link HawcxTokenClient.revoke} use the refresh token, when Hawcx issued one.
 * An app with its own backend should send the code and verifier there instead
 * and redeem them with a backend SDK.
 *
 * This module has no React Native imports; it only needs `fetch`.
 */
import {
  cleanText,
  decodeJwtPayload,
  fetchOption,
  formEncode,
  isObject,
  isPrintableToken,
  parseHttpsUrl,
  parseJsonObject,
  requestIdFrom,
  requiredString,
  retryAfterFrom,
  sendWithDeadline,
  timeoutOption,
} from './http';

const DEFAULT_TIMEOUT_MS = 10000;
const MAX_CODE_LENGTH = 4096;
/** Longest refresh token accepted (same cap as the backend SDKs). */
const MAX_REFRESH_TOKEN_LENGTH = 4096;

export type HawcxTokenErrorCode =
  /** A bad argument; nothing was sent. */
  | 'invalid_input'
  /**
   * The code was refused: already used, expired (codes live briefly), or the
   * verifier doesn't match. Start a new sign-in; the same code never works twice.
   */
  | 'invalid_grant'
  /**
   * The token endpoint doesn't know this client, the client ID is malformed, or
   * the client is not registered as a public client (`invalid_client`, or
   * `invalid_request` "Unknown client" / "Invalid client_id format").
   */
  | 'client_not_allowed'
  /** Any other refusal of a code exchange. */
  | 'exchange_failed'
  /**
   * The refresh token was refused (`invalid_grant`): spent, revoked, expired,
   * its session ended, or refresh tokens are turned off for the project or
   * client. Sign the user in again.
   */
  | 'refresh_token_invalid'
  /** The refresh asked for a scope wider than the grant, or without `openid`. */
  | 'invalid_scope'
  /** This client may not use refresh tokens (`unauthorized_client`). */
  | 'refresh_not_allowed'
  /** The server has refresh tokens turned off entirely (`unsupported_grant_type`). */
  | 'refresh_unavailable'
  /**
   * This refresh token is already being refreshed with another scope; nothing
   * was sent. Wait for that call and use the refresh token it returns.
   */
  | 'refresh_in_progress'
  /**
   * Any other refusal of a refresh. With a `status` of 500 or more (a gateway
   * error, say) the token may still be live or already rotated, as after
   * `network_error`.
   */
  | 'refresh_failed'
  /** Any other refusal of a revocation. With a `status` of 500 or more, retry. */
  | 'revoke_failed'
  /**
   * 429 or 503; see `retryAfter`. A refresh token is normally still live:
   * retry with the same one, and sign in again if that answers
   * `refresh_token_invalid`. A code may already be spent: retry once with the
   * same code only while it is still fresh, and start a new sign-in if that
   * answers `invalid_grant`.
   */
  | 'unavailable'
  /** The ID token is not for this app: wrong `aud`/`azp`, `iss` or `nonce`, no `sub`, or not a JWT. */
  | 'id_token_invalid'
  /** A 2xx answer that was not the expected JSON, had no `id_token`, or came from a redirect. */
  | 'invalid_response'
  /** No answer (offline, DNS, TLS, connection reset). */
  | 'network_error'
  /** No answer within `timeoutMs`. */
  | 'timeout';

/** Error raised by {@link HawcxTokenClient}. Never carries a code, verifier or token. */
export class HawcxTokenError extends Error {
  readonly code: HawcxTokenErrorCode;
  /** HTTP status; 0 when there was no answer or nothing was sent. */
  readonly status: number;
  /** OAuth `error` from the token endpoint, when there was one. */
  readonly oauthError: string | null;
  /** OAuth `error_description`, trimmed and capped. */
  readonly detail: string | null;
  /** `Retry-After` in seconds, when sent. */
  readonly retryAfter: number | null;
  /** `X-Request-Id` (or a gateway `request_id`), for support tickets. */
  readonly requestId: string | null;

  constructor(
    code: HawcxTokenErrorCode,
    message: string,
    init: Partial<{
      status: number;
      oauthError: string | null;
      detail: string | null;
      retryAfter: number | null;
      requestId: string | null;
    }> = {},
  ) {
    super(message);
    // Keep instanceof working when Babel down-levels classes extending Error.
    Object.setPrototypeOf(this, HawcxTokenError.prototype);
    this.name = 'HawcxTokenError';
    this.code = code;
    this.status = init.status ?? 0;
    this.oauthError = init.oauthError ?? null;
    this.detail = init.detail ?? null;
    this.retryAfter = init.retryAfter ?? null;
    this.requestId = init.requestId ?? null;
  }
}

const invalidInput = (message: string) => new HawcxTokenError('invalid_input', message);

export type HawcxTokenClientOptions = {
  /** Tenant host root, the same value passed to `initialize` (for example `https://api.example.com`). */
  baseUrl: string;
  /** Config ID of the project, the same value passed to `initialize` as `projectApiKey`. Sent as `X-Config-Id`. */
  configId: string;
  /** The app's public OAuth client ID. The ID token's `aud` must name it. */
  clientId: string;
  /** Token endpoint. Default `{baseUrl}/oauth2/token`. */
  tokenEndpoint?: string;
  /** Revocation endpoint. Default `{baseUrl}/oauth2/revoke`. */
  revocationEndpoint?: string;
  /**
   * The OP's issuer (discovery `issuer`). When set, the ID token's `iss` must
   * match it (a trailing slash is ignored). When unset, `iss` is not checked.
   */
  issuer?: string;
  /** Timeout in ms for the request, including reading its body (default 10000). */
  timeoutMs?: number;
  /** `fetch` implementation (default: global `fetch`). */
  fetch?: typeof fetch;
};

export type HawcxExchangeCodeOptions = {
  /** The `redirect_uri` of the authorization request, if it had one. The embedded `startV6Flow` sign-in has none. */
  redirectUri?: string;
  /** The `nonce` bound to the authorization request, if any; the ID token's `nonce` must equal it. */
  expectedNonce?: string;
};

/** ID token claims. Read from the token endpoint's answer; see {@link HawcxTokenClient.exchangeCode}. */
export type HawcxIdTokenClaims = {
  sub: string;
  aud: string | string[];
  iss?: string;
  azp?: string;
  exp?: number;
  iat?: number;
  nonce?: string;
  [claim: string]: unknown;
};

export type HawcxCodeExchangeResult = {
  /** The raw ID token (JWT). */
  idToken: string;
  /** Its claims. */
  claims: HawcxIdTokenClaims;
  /** Access token, when the answer had one. Pass it to `HawcxProfileClient` or `/userinfo`. */
  accessToken?: string;
  /** `token_type` (`Bearer`), when present. */
  tokenType?: string;
  /** Access-token lifetime in seconds, when present. Relative, so a wrong device clock doesn't matter. */
  expiresIn?: number;
  /** Space-separated scopes granted, when present. */
  scope?: string;
  /** Refresh token, when the OP issued one to this client. */
  refreshToken?: string;
};

export type HawcxRefreshOptions = {
  /**
   * Scope to ask for: the original grant or narrower, and it must include
   * `openid`. Omitted or blank: the original scope.
   */
  scope?: string;
};

export type HawcxRefreshResult = {
  /** The new access token. */
  accessToken: string;
  /**
   * The rotated refresh token. Hawcx rotates on every refresh: store this one
   * and drop the old one, which is now spent.
   */
  refreshToken?: string;
  /** `token_type` (`Bearer`), when present. */
  tokenType?: string;
  /** Access-token lifetime in seconds, when present. */
  expiresIn?: number;
  /** Space-separated scopes granted, when present. */
  scope?: string;
};

const optionalString = (v: unknown): string | undefined =>
  typeof v === 'string' && v !== '' ? v : undefined;

const expiresInFrom = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : undefined;

const checkRefreshToken = (token: unknown): string => {
  if (typeof token !== 'string' || token === '') throw invalidInput('refreshToken is required');
  if (token.length > MAX_REFRESH_TOKEN_LENGTH || !isPrintableToken(token)) {
    throw invalidInput('refreshToken is malformed');
  }
  return token;
};

/** Unicode code-point order, the same in every Hawcx SDK. */
function compareCodePoints(a: string, b: string): number {
  const x = Array.from(a);
  const y = Array.from(b);
  for (let i = 0; i < x.length && i < y.length; i++) {
    const d = (x[i].codePointAt(0) ?? 0) - (y[i].codePointAt(0) ?? 0);
    if (d !== 0) return d;
  }
  return x.length - y.length;
}

/**
 * `scope` as sent: its distinct words, sorted and joined by one space (the
 * server compares scopes as a set, so calls naming the same words share one
 * request). Missing or blank: undefined, as the server treats a blank scope.
 */
function normalizeScope(scope: unknown): string | undefined {
  if (scope === undefined || scope === null) return undefined;
  if (typeof scope !== 'string') throw invalidInput('scope must be a string');
  const words = Array.from(new Set(scope.split(/[ \t\n\v\f\r]+/).filter((w) => w !== '')));
  return words.length === 0 ? undefined : words.sort(compareCodePoints).join(' ');
}

/**
 * Refreshes in flight, keyed by the refresh token alone and shared by every
 * client in the app. Hawcx rotates refresh tokens and treats a second use of a
 * spent one as theft (it revokes the whole token family), so overlapping calls
 * must not both send a token: a second call with the same scope shares the
 * request, one with another scope is refused without sending. A call made after
 * the first one finished is not caught here; see `refresh`.
 */
const inflightRefreshes = new Map<
  string,
  { scope: string | undefined; promise: Promise<HawcxRefreshResult> }
>();

/** A caller's own copy of a shared refresh error. */
const copyTokenError = (error: unknown): unknown =>
  error instanceof HawcxTokenError
    ? new HawcxTokenError(error.code, error.message, {
        status: error.status,
        oauthError: error.oauthError,
        detail: error.detail,
        retryAfter: error.retryAfter,
        requestId: error.requestId,
      })
    : error;

/**
 * Redeems the embedded sign-in's authorization code from the app itself, as a
 * public OAuth client.
 *
 * ```ts
 * const tokens = new HawcxTokenClient({ baseUrl, configId, clientId });
 * // when the V6 flow completes (a HawcxV6CompletedPayload):
 * const { authCode, codeVerifier } = completed;
 * if (codeVerifier) {
 *   const { claims, accessToken } = await tokens.exchangeCode(authCode, codeVerifier);
 * }
 * ```
 *
 * One instance per app is enough. Results hold secrets: keep tokens in the
 * Keychain / Keystore, never in logs or AsyncStorage.
 */
export class HawcxTokenClient {
  private readonly tokenEndpoint: string;
  private readonly revocationEndpoint: string;
  private readonly clientId: string;
  private readonly configId: string;
  private readonly issuer: string | null;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: HawcxTokenClientOptions) {
    if (!isObject(options)) throw invalidInput('options are required');
    const base = parseHttpsUrl(options.baseUrl, 'baseUrl', invalidInput);
    this.tokenEndpoint = parseHttpsUrl(
      options.tokenEndpoint ?? `${base}/oauth2/token`,
      'tokenEndpoint',
      invalidInput,
    );
    this.revocationEndpoint = parseHttpsUrl(
      options.revocationEndpoint ?? `${base}/oauth2/revoke`,
      'revocationEndpoint',
      invalidInput,
    );
    this.clientId = requiredString(options.clientId, 'clientId', invalidInput);
    this.configId = requiredString(options.configId, 'configId', invalidInput);
    this.issuer =
      options.issuer === undefined ? null : parseHttpsUrl(options.issuer, 'issuer', invalidInput);
    this.timeoutMs = timeoutOption(options.timeoutMs, DEFAULT_TIMEOUT_MS, invalidInput);
    this.fetchImpl = fetchOption(options.fetch, invalidInput);
  }

  /**
   * Redeem an authorization code and its PKCE verifier for tokens (RFC 6749
   * §4.1.3 with RFC 7636), as a public client: `client_id` in the form, no
   * secret, no client assertion.
   *
   * The ID token is checked for this app: `aud` names `clientId` (with
   * several audiences, `azp` must be `clientId`), `sub` is present, `iss`
   * matches `issuer` when that option is set, and `nonce` matches
   * `expectedNonce` (a nonce nobody expected is refused). Its signature is not
   * checked: it came from the token endpoint over TLS (an answer redirected
   * elsewhere is refused), which OIDC Core §3.1.3.7 accepts in place of a
   * signature check. Its `exp` is not compared with the device clock either:
   * ID tokens are short-lived (a minute by default) and phone clocks drift.
   * Verify the ID token on your server before trusting claims there.
   *
   * A code works once. If this call fails with `network_error` or `timeout`
   * the code may already be spent; start a new sign-in rather than retrying.
   */
  async exchangeCode(
    code: string,
    codeVerifier: string,
    options: HawcxExchangeCodeOptions = {},
  ): Promise<HawcxCodeExchangeResult> {
    if (typeof code !== 'string' || code === '') throw invalidInput('code is required');
    if (code.length > MAX_CODE_LENGTH) throw invalidInput('code is too long');
    if (typeof codeVerifier !== 'string' || codeVerifier === '') {
      throw invalidInput('codeVerifier is required (the completed sign-in returned none)');
    }
    if (codeVerifier.length > MAX_CODE_LENGTH) throw invalidInput('codeVerifier is too long');
    if (!isObject(options)) throw invalidInput('options must be an object');
    const { redirectUri, expectedNonce } = options;
    if (redirectUri !== undefined && (typeof redirectUri !== 'string' || redirectUri === '')) {
      throw invalidInput('redirectUri must be a non-empty string');
    }
    if (
      expectedNonce !== undefined &&
      (typeof expectedNonce !== 'string' || expectedNonce === '')
    ) {
      throw invalidInput('expectedNonce must be a non-empty string');
    }

    const fields: [string, string][] = [
      ['grant_type', 'authorization_code'],
      ['code', code],
      ['code_verifier', codeVerifier],
      ['client_id', this.clientId],
    ];
    if (redirectUri !== undefined) fields.push(['redirect_uri', redirectUri]);

    const { res, data } = await this.post(this.tokenEndpoint, fields);
    if (!res.ok)
      throw endpointError('exchange', res.status, res.headers, data, [code, codeVerifier]);
    if (!data) {
      throw new HawcxTokenError('invalid_response', 'Token endpoint returned an unexpected body', {
        status: res.status,
        requestId: requestIdFrom(res.headers, null),
      });
    }
    const idToken = data.id_token;
    if (typeof idToken !== 'string' || idToken === '' || !isPrintableToken(idToken)) {
      throw new HawcxTokenError('invalid_response', 'Token endpoint returned no id_token', {
        status: res.status,
        requestId: requestIdFrom(res.headers, data),
      });
    }

    const result: HawcxCodeExchangeResult = {
      idToken,
      claims: this.checkIdToken(idToken, expectedNonce, {
        status: res.status,
        requestId: requestIdFrom(res.headers, data),
      }),
    };
    const accessToken = optionalString(data.access_token);
    if (accessToken !== undefined) result.accessToken = accessToken;
    const tokenType = optionalString(data.token_type);
    if (tokenType !== undefined) result.tokenType = tokenType;
    const expiresIn = expiresInFrom(data.expires_in);
    if (expiresIn !== undefined) result.expiresIn = expiresIn;
    const scope = optionalString(data.scope);
    if (scope !== undefined) result.scope = scope;
    const refreshToken = optionalString(data.refresh_token);
    if (refreshToken !== undefined) result.refreshToken = refreshToken;
    return result;
  }

  /**
   * Trade a refresh token for a new access token (RFC 6749 §6), as a public
   * client. Hawcx rotates refresh tokens: store the returned `refreshToken`
   * and drop the old one, which is spent.
   *
   * Presenting a spent refresh token makes Hawcx revoke the whole token
   * family, which signs the user out. So concurrent calls with the same token
   * and scope share one request and its result, and a concurrent call with
   * the same token and another scope fails with `refresh_in_progress` without
   * sending. This covers calls that overlap in this JavaScript runtime only:
   * read, refresh and store the token inside one lock in your app, so a
   * caller never refreshes with a token that was already rotated. Never retries.
   *
   * After `unavailable` the token is normally still live: retry with the same
   * one after `retryAfter`. After `network_error`, `timeout` or
   * `invalid_response` the server may have rotated it already, so the user
   * may have to sign in again (a retry answers `refresh_token_invalid`).
   */
  refresh(refreshToken: string, options: HawcxRefreshOptions = {}): Promise<HawcxRefreshResult> {
    let token: string;
    let scope: string | undefined;
    try {
      token = checkRefreshToken(refreshToken);
      if (!isObject(options)) throw invalidInput('options must be an object');
      scope = normalizeScope(options.scope);
    } catch (error) {
      return Promise.reject(error);
    }
    let shared: Promise<HawcxRefreshResult>;
    const running = inflightRefreshes.get(token);
    if (running !== undefined) {
      if (running.scope !== scope) {
        return Promise.reject(
          new HawcxTokenError(
            'refresh_in_progress',
            'This refresh token is already being refreshed with another scope',
          ),
        );
      }
      shared = running.promise;
    } else {
      const entry = { scope, promise: this.refreshUpstream(token, scope) };
      inflightRefreshes.set(token, entry);
      const clear = () => {
        if (inflightRefreshes.get(token) === entry) inflightRefreshes.delete(token);
      };
      // Registered before any caller's handler, so the entry is gone by the
      // time a caller sees the result and might refresh again.
      void entry.promise.then(clear, clear);
      shared = entry.promise;
    }
    // Each caller gets its own copy, so no two callers share a mutable object.
    return shared.then(
      (result) => ({ ...result }),
      (error: unknown) => Promise.reject(copyTokenError(error)),
    );
  }

  /**
   * Revoke a refresh token (RFC 7009), as a public client: Hawcx revokes its
   * whole rotation chain. Resolves when the server accepted the request; it
   * answers the same whether or not the token was live, so this does not say
   * that anything was revoked. Call it on sign-out, then forget the tokens.
   * After `unavailable`, `network_error` or `timeout` the token may still be
   * live: retry.
   */
  async revoke(refreshToken: string): Promise<void> {
    const token = checkRefreshToken(refreshToken);
    const { res, data } = await this.post(this.revocationEndpoint, [
      ['token', token],
      ['token_type_hint', 'refresh_token'],
      ['client_id', this.clientId],
    ]);
    if (!res.ok) throw endpointError('revoke', res.status, res.headers, data, [token]);
  }

  private async refreshUpstream(
    token: string,
    scope: string | undefined,
  ): Promise<HawcxRefreshResult> {
    const fields: [string, string][] = [
      ['grant_type', 'refresh_token'],
      ['refresh_token', token],
      ['client_id', this.clientId],
    ];
    if (scope !== undefined) fields.push(['scope', scope]);
    const { res, data } = await this.post(this.tokenEndpoint, fields);
    if (!res.ok) throw endpointError('refresh', res.status, res.headers, data, [token]);
    const accessToken = optionalString(data?.access_token);
    if (!data || accessToken === undefined || !isPrintableToken(accessToken)) {
      throw new HawcxTokenError('invalid_response', 'Token endpoint returned no access_token', {
        status: res.status,
        requestId: requestIdFrom(res.headers, data),
      });
    }
    const result: HawcxRefreshResult = { accessToken };
    const rotated = optionalString(data.refresh_token);
    if (rotated !== undefined) result.refreshToken = rotated;
    const tokenType = optionalString(data.token_type);
    if (tokenType !== undefined) result.tokenType = tokenType;
    const expiresIn = expiresInFrom(data.expires_in);
    if (expiresIn !== undefined) result.expiresIn = expiresIn;
    const granted = optionalString(data.scope);
    if (granted !== undefined) result.scope = granted;
    return result;
  }

  /** POST a form as this public client, with `X-Config-Id`, under the deadline. */
  private async post(
    url: string,
    fields: [string, string][],
  ): Promise<{ res: Response; data: Record<string, unknown> | null }> {
    const { res, text } = await sendWithDeadline(
      this.fetchImpl,
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
          'X-Config-Id': this.configId,
        },
        body: formEncode(fields),
      },
      this.timeoutMs,
      (failure, message, status) => new HawcxTokenError(failure, message, { status }),
    );
    return { res, data: parseJsonObject(text) };
  }

  private checkIdToken(
    idToken: string,
    expectedNonce: string | undefined,
    answer: { status: number; requestId: string | null },
  ): HawcxIdTokenClaims {
    const refuse = (why: string) =>
      new HawcxTokenError('id_token_invalid', `ID token refused: ${why}`, answer);
    const claims = decodeJwtPayload(idToken);
    if (!claims) throw refuse('not a JWT');
    if (typeof claims.sub !== 'string' || claims.sub === '') throw refuse('no sub');

    const aud = claims.aud;
    const audiences = typeof aud === 'string' ? [aud] : Array.isArray(aud) ? aud : [];
    if (!audiences.includes(this.clientId)) {
      throw refuse('aud does not name this client');
    }
    if (audiences.length > 1 && claims.azp !== this.clientId) {
      throw refuse('aud names several clients and azp is not this client');
    }
    if (claims.azp !== undefined && claims.azp !== this.clientId) {
      throw refuse('azp is not this client');
    }

    if (this.issuer !== null) {
      const iss = typeof claims.iss === 'string' ? claims.iss.replace(/\/+$/, '') : null;
      if (iss !== this.issuer) throw refuse('iss does not match issuer');
    }

    if (expectedNonce !== undefined) {
      if (claims.nonce !== expectedNonce) throw refuse('nonce does not match');
    } else if (claims.nonce !== undefined && claims.nonce !== null) {
      throw refuse('it carries a nonce but no expectedNonce was given');
    }
    return claims as HawcxIdTokenClaims;
  }
}

type Operation = 'exchange' | 'refresh' | 'revoke';

const FAILED: Record<Operation, { code: HawcxTokenErrorCode; label: string }> = {
  exchange: { code: 'exchange_failed', label: 'Code exchange' },
  refresh: { code: 'refresh_failed', label: 'Refresh' },
  revoke: { code: 'revoke_failed', label: 'Revocation' },
};

/** The error for a non-2xx answer. `secrets` are masked out of every text field. */
function endpointError(
  op: Operation,
  status: number,
  headers: Headers,
  data: Record<string, unknown> | null,
  secrets: string[],
): HawcxTokenError {
  const oauthError = cleanText(data?.error, secrets);
  const detail = cleanText(data?.error_description, secrets);
  const busy = status === 429 || status === 503;
  const unknownClient =
    oauthError === 'invalid_client' ||
    (oauthError === 'invalid_request' &&
      /^(unknown client|invalid client_id format)$/i.test(detail ?? ''));
  let code: HawcxTokenErrorCode = FAILED[op].code;
  if (op === 'exchange') {
    // A refused code is final whatever the status; see `unavailable`.
    if (oauthError === 'invalid_grant') code = 'invalid_grant';
    else if (unknownClient) code = 'client_not_allowed';
    else if (busy) code = 'unavailable';
  } else if (busy) {
    // Before anything else: a 429 / 503 leaves the refresh token live.
    code = 'unavailable';
  } else if (unknownClient) {
    code = 'client_not_allowed';
  } else if (op === 'refresh') {
    if (oauthError === 'invalid_grant') code = 'refresh_token_invalid';
    else if (oauthError === 'invalid_scope') code = 'invalid_scope';
    else if (oauthError === 'unauthorized_client') code = 'refresh_not_allowed';
    else if (oauthError === 'unsupported_grant_type') code = 'refresh_unavailable';
  }
  const label = oauthError ?? `HTTP ${status}`;
  const message = `${FAILED[op].label} failed (${status} ${label})${detail ? `: ${detail}` : ''}`;
  return new HawcxTokenError(code, message, {
    status,
    oauthError,
    detail,
    retryAfter: retryAfterFrom(headers),
    requestId: requestIdFrom(headers, data),
  });
}
