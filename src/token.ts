/**
 * Hawcx token endpoint helper for apps that sign users in as a public OAuth
 * client (no client secret, `token_endpoint_auth_method: none`).
 *
 * After `startV6Flow` completes, the app holds an authorization code and the
 * PKCE verifier (`HawcxV6CompletedPayload.authCode` / `.codeVerifier`).
 * {@link HawcxTokenClient.exchangeCode} redeems them at `/oauth2/token` for an
 * ID token and an access token, the same call the backend SDKs make, without
 * a client secret or key. An app with its own backend should send the code
 * and verifier there instead and redeem them with a backend SDK.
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
  /** Any other token-endpoint refusal. */
  | 'exchange_failed'
  /**
   * 429 or 503; see `retryAfter`. The code may already be spent: retry once
   * with the same code only while it is still fresh, and start a new sign-in
   * if that answers `invalid_grant`.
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

const optionalString = (v: unknown): string | undefined =>
  typeof v === 'string' && v !== '' ? v : undefined;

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

    const secrets = [code, codeVerifier];
    const { res, text } = await sendWithDeadline(
      this.fetchImpl,
      this.tokenEndpoint,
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
    const data = parseJsonObject(text);
    if (!res.ok) throw tokenError(res.status, res.headers, data, secrets);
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
    const expiresIn = data.expires_in;
    if (typeof expiresIn === 'number' && Number.isFinite(expiresIn) && expiresIn > 0) {
      result.expiresIn = Math.floor(expiresIn);
    }
    const scope = optionalString(data.scope);
    if (scope !== undefined) result.scope = scope;
    const refreshToken = optionalString(data.refresh_token);
    if (refreshToken !== undefined) result.refreshToken = refreshToken;
    return result;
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

function tokenError(
  status: number,
  headers: Headers,
  data: Record<string, unknown> | null,
  secrets: string[],
): HawcxTokenError {
  const oauthError = cleanText(data?.error, secrets);
  const detail = cleanText(data?.error_description, secrets);
  let code: HawcxTokenErrorCode = 'exchange_failed';
  if (oauthError === 'invalid_grant') {
    code = 'invalid_grant';
  } else if (
    oauthError === 'invalid_client' ||
    (oauthError === 'invalid_request' &&
      /^(unknown client|invalid client_id format)$/i.test(detail ?? ''))
  ) {
    code = 'client_not_allowed';
  } else if (status === 429 || status === 503) {
    code = 'unavailable';
  }
  const label = oauthError ?? `HTTP ${status}`;
  const message = `Code exchange failed (${status} ${label})${detail ? `: ${detail}` : ''}`;
  return new HawcxTokenError(code, message, {
    status,
    oauthError,
    detail,
    retryAfter: retryAfterFrom(headers),
    requestId: requestIdFrom(headers, data),
  });
}
