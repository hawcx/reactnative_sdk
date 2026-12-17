import { HawcxTokenClient, HawcxTokenError } from '../token';
import type { HawcxTokenClientOptions } from '../token';
import { HawcxTokenClient as FromIndex, HawcxTokenError as ErrorFromIndex } from '../index';

type Call = { url: string; init: RequestInit };
type Reply =
  | { status: number; body?: unknown; headers?: Record<string, string>; url?: string }
  | Error;

const BASE = 'https://api.example.com';
const TOKEN_URL = `${BASE}/oauth2/token`;
const CLIENT_ID = 'mobile-app';
const ISSUER = 'https://api.example.com';

const b64url = (s: string): string => {
  const b64 = btoa(unescape(encodeURIComponent(s)));
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/[=]+$/, '');
};

const JWT_HEADER = b64url(JSON.stringify({ alg: 'EdDSA', typ: 'JWT' }));
const jwt = (claims: Record<string, unknown>): string =>
  `${JWT_HEADER}.${b64url(JSON.stringify(claims))}.c2ln`;

const NOW_S = 1_800_000_000;
const CLAIMS = {
  iss: ISSUER,
  sub: 'u1',
  aud: CLIENT_ID,
  iat: NOW_S,
  exp: NOW_S + 60,
  email: 'ada@example.com',
};
const ID_TOKEN = jwt(CLAIMS);
const ACCESS = jwt({ sub: 'u1', aud: 'hx-api', exp: NOW_S + 300 });
const CODE = 'auth-code-0123456789';
const VERIFIER = 'verifier-0123456789-abcdefghijklmnopqrstuvwxyz';

const tokenOk = (body: Record<string, unknown> = {}): Reply => ({
  status: 200,
  body: {
    access_token: ACCESS,
    token_type: 'Bearer',
    expires_in: 300,
    scope: 'email openid profile',
    id_token: ID_TOKEN,
    ...body,
  },
});

const oauthErr = (
  status: number,
  error: string,
  description?: string,
  headers?: Record<string, string>,
): Reply => ({ status, body: { error, error_description: description }, headers });

function setup(replies: Reply[], extra: Partial<HawcxTokenClientOptions> = {}) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const reply = replies.shift();
    if (!reply) {
      throw new Error('unexpected request');
    }
    if (reply instanceof Error) {
      throw reply;
    }
    const headers = new Map<string, string>();
    Object.entries(reply.headers ?? {}).forEach(([k, v]) => headers.set(k.toLowerCase(), v));
    const body = reply.body ?? {};
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    return {
      ok: reply.status >= 200 && reply.status < 300,
      status: reply.status,
      url: reply.url ?? url,
      headers: { get: (k: string) => headers.get(k.toLowerCase()) ?? null },
      text: async () => text,
    };
  }) as unknown as typeof fetch;
  const client = new HawcxTokenClient({
    baseUrl: `${BASE}/`,
    configId: 'cfg-123',
    clientId: CLIENT_ID,
    fetch: fetchImpl,
    ...extra,
  });
  return { client, calls };
}

const form = (init: RequestInit): Record<string, string> => {
  const out: Record<string, string> = {};
  String(init.body)
    .split('&')
    .forEach((pair) => {
      const [k, v] = pair.split('=');
      out[decodeURIComponent(k)] = decodeURIComponent(v);
    });
  return out;
};

const headersOf = (init: RequestInit) => init.headers as Record<string, string>;

const caught = async (p: Promise<unknown>): Promise<HawcxTokenError> => {
  try {
    await p;
  } catch (error) {
    expect(error).toBeInstanceOf(HawcxTokenError);
    return error as HawcxTokenError;
  }
  throw new Error('expected a rejection');
};

describe('HawcxTokenClient.exchangeCode', () => {
  it('is exported from the package entry point', () => {
    expect(FromIndex).toBe(HawcxTokenClient);
    expect(ErrorFromIndex).toBe(HawcxTokenError);
  });

  it('redeems the code at the token endpoint as a public client', async () => {
    const { client, calls } = setup([tokenOk()]);

    await client.exchangeCode(CODE, VERIFIER);

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(TOKEN_URL);
    expect(calls[0].init.method).toBe('POST');
    expect(headersOf(calls[0].init)).toEqual({
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
      'X-Config-Id': 'cfg-123',
    });
    expect(form(calls[0].init)).toEqual({
      grant_type: 'authorization_code',
      code: CODE,
      code_verifier: VERIFIER,
      client_id: CLIENT_ID,
    });
    expect(calls[0].init.credentials).toBe('omit');
    expect(calls[0].init.redirect).toBe('manual');
  });

  it('sends redirect_uri only when given, percent-encoded', async () => {
    const { client, calls } = setup([tokenOk()]);

    await client.exchangeCode('a b+c', 'v/+=', { redirectUri: 'com.example.app:/cb?x=1' });

    expect(String(calls[0].init.body)).toBe(
      'grant_type=authorization_code&code=a%20b%2Bc&code_verifier=v%2F%2B%3D' +
        '&client_id=mobile-app&redirect_uri=com.example.app%3A%2Fcb%3Fx%3D1',
    );
  });

  it('returns the tokens and the id_token claims', async () => {
    const { client } = setup([tokenOk({ refresh_token: 'rt-1' })]);

    const result = await client.exchangeCode(CODE, VERIFIER);

    expect(result).toEqual({
      idToken: ID_TOKEN,
      claims: CLAIMS,
      accessToken: ACCESS,
      tokenType: 'Bearer',
      expiresIn: 300,
      scope: 'email openid profile',
      refreshToken: 'rt-1',
    });
  });

  it('leaves out fields the token response did not carry', async () => {
    const { client } = setup([
      tokenOk({
        access_token: undefined,
        token_type: undefined,
        expires_in: 'soon',
        scope: undefined,
      }),
    ]);

    const result = await client.exchangeCode(CODE, VERIFIER);

    expect(result).toEqual({ idToken: ID_TOKEN, claims: CLAIMS });
  });

  it('uses tokenEndpoint when set', async () => {
    const { client, calls } = setup([tokenOk()], {
      tokenEndpoint: 'https://login.example.com/oauth2/token',
    });

    await client.exchangeCode(CODE, VERIFIER);

    expect(calls[0].url).toBe('https://login.example.com/oauth2/token');
  });

  it.each([
    ['', VERIFIER, 'code is required'],
    [CODE, '', 'codeVerifier is required'],
    [CODE, undefined, 'codeVerifier is required'],
    [42, VERIFIER, 'code is required'],
    ['x'.repeat(4097), VERIFIER, 'code is too long'],
  ])('refuses bad input before sending (%#)', async (code, verifier, message) => {
    const { client, calls } = setup([]);

    const error = await caught(
      client.exchangeCode(code as unknown as string, verifier as unknown as string),
    );

    expect(error.code).toBe('invalid_input');
    expect(error.message).toContain(message);
    expect(calls).toHaveLength(0);
  });

  it('refuses a non-string redirectUri or expectedNonce', async () => {
    const { client, calls } = setup([]);

    for (const options of [{ redirectUri: 7 }, { expectedNonce: '' }]) {
      const error = await caught(
        client.exchangeCode(CODE, VERIFIER, options as unknown as { redirectUri?: string }),
      );
      expect(error.code).toBe('invalid_input');
    }
    expect(calls).toHaveLength(0);
  });

  describe('token endpoint refusals', () => {
    it('maps invalid_grant (code spent, expired or verifier mismatch)', async () => {
      const { client } = setup([oauthErr(400, 'invalid_grant', 'Invalid authorization code')]);

      const error = await caught(client.exchangeCode(CODE, VERIFIER));

      expect(error).toMatchObject({
        code: 'invalid_grant',
        status: 400,
        oauthError: 'invalid_grant',
        detail: 'Invalid authorization code',
      });
    });

    it('maps invalid_client and an unknown client to client_not_allowed', async () => {
      const a = setup([oauthErr(401, 'invalid_client', 'client authentication failed')]);
      const b = setup([oauthErr(400, 'invalid_request', 'Unknown client')]);
      const c = setup([oauthErr(400, 'invalid_request', 'Invalid client_id format')]);

      expect((await caught(a.client.exchangeCode(CODE, VERIFIER))).code).toBe('client_not_allowed');
      expect((await caught(b.client.exchangeCode(CODE, VERIFIER))).code).toBe('client_not_allowed');
      expect((await caught(c.client.exchangeCode(CODE, VERIFIER))).code).toBe('client_not_allowed');
    });

    it('maps 429 and 503 to unavailable with Retry-After', async () => {
      const a = setup([oauthErr(429, 'slow_down', undefined, { 'Retry-After': '7' })]);
      const b = setup([oauthErr(503, 'temporarily_unavailable', 'Service unavailable')]);

      expect(await caught(a.client.exchangeCode(CODE, VERIFIER))).toMatchObject({
        code: 'unavailable',
        status: 429,
        retryAfter: 7,
      });
      expect(await caught(b.client.exchangeCode(CODE, VERIFIER))).toMatchObject({
        code: 'unavailable',
        status: 503,
        retryAfter: null,
      });
    });

    it('maps any other refusal to exchange_failed, with the request id', async () => {
      const { client } = setup([
        { status: 500, body: '<html>bad gateway</html>', headers: { 'X-Request-Id': 'req-9' } },
      ]);

      const error = await caught(client.exchangeCode(CODE, VERIFIER));

      expect(error).toMatchObject({
        code: 'exchange_failed',
        status: 500,
        oauthError: null,
        requestId: 'req-9',
      });
    });

    it('never puts the code or the verifier in the error', async () => {
      const { client } = setup([
        oauthErr(400, 'invalid_grant', `bad code ${CODE} for verifier ${VERIFIER}`),
      ]);

      const error = await caught(client.exchangeCode(CODE, VERIFIER));

      expect(error.message).not.toContain(CODE);
      expect(error.message).not.toContain(VERIFIER);
      expect(error.detail).toBe('bad code [redacted] for verifier [redacted]');
    });
  });

  describe('transport failures', () => {
    it('maps a failed fetch to network_error', async () => {
      const { client } = setup([new TypeError('Network request failed')]);

      expect((await caught(client.exchangeCode(CODE, VERIFIER))).code).toBe('network_error');
    });

    it('maps no answer within timeoutMs to timeout', async () => {
      const never = (() => new Promise(() => undefined)) as unknown as typeof fetch;
      const client = new HawcxTokenClient({
        baseUrl: BASE,
        configId: 'cfg-123',
        clientId: CLIENT_ID,
        fetch: never,
        timeoutMs: 20,
      });

      expect((await caught(client.exchangeCode(CODE, VERIFIER))).code).toBe('timeout');
    });

    it('maps a 2xx that is not a JSON object to invalid_response', async () => {
      const { client } = setup([{ status: 200, body: 'ok' }]);

      expect((await caught(client.exchangeCode(CODE, VERIFIER))).code).toBe('invalid_response');
    });

    it('refuses an answer that was redirected to another URL', async () => {
      const { client } = setup([
        { ...(tokenOk() as Exclude<Reply, Error>), url: 'https://evil.example.net/token' } as Reply,
      ]);

      const error = await caught(client.exchangeCode(CODE, VERIFIER));

      expect(error).toMatchObject({ code: 'invalid_response', status: 200 });
      expect(error.message).toContain('redirected');
    });

    it('accepts the same URL spelled with a default port or another case', async () => {
      const { client } = setup(
        [
          {
            ...(tokenOk() as Exclude<Reply, Error>),
            url: 'https://api.example.com/oauth2/token',
          } as Reply,
        ],
        { tokenEndpoint: 'https://API.Example.com:443/oauth2/token' },
      );

      await expect(client.exchangeCode(CODE, VERIFIER)).resolves.toBeDefined();
    });

    it('maps a 2xx without an id_token to invalid_response', async () => {
      const { client } = setup([tokenOk({ id_token: undefined })]);

      expect((await caught(client.exchangeCode(CODE, VERIFIER))).code).toBe('invalid_response');
    });
  });

  describe('id_token checks', () => {
    const withIdToken = (claims: Record<string, unknown> | string) =>
      tokenOk({ id_token: typeof claims === 'string' ? claims : jwt(claims) });

    it('refuses an id_token issued to another client', async () => {
      const { client } = setup([withIdToken({ ...CLAIMS, aud: 'default-client' })]);

      const error = await caught(client.exchangeCode(CODE, VERIFIER));

      expect(error.code).toBe('id_token_invalid');
      expect(error.message).toContain('aud');
    });

    it('keeps the status and request id on an id_token refusal', async () => {
      const { client } = setup([
        {
          ...(withIdToken({ ...CLAIMS, aud: 'default-client' }) as Exclude<Reply, Error>),
          headers: { 'X-Request-Id': 'req-7' },
        } as Reply,
      ]);

      expect(await caught(client.exchangeCode(CODE, VERIFIER))).toMatchObject({
        code: 'id_token_invalid',
        status: 200,
        requestId: 'req-7',
      });
    });

    it('accepts an audience list that names this client as azp', async () => {
      const claims = { ...CLAIMS, aud: [CLIENT_ID, 'other'], azp: CLIENT_ID };
      const { client } = setup([withIdToken(claims)]);

      expect((await client.exchangeCode(CODE, VERIFIER)).claims).toEqual(claims);
    });

    it('refuses an audience list without a matching azp', async () => {
      const a = setup([withIdToken({ ...CLAIMS, aud: [CLIENT_ID, 'other'] })]);
      const b = setup([withIdToken({ ...CLAIMS, aud: ['other'] })]);

      expect((await caught(a.client.exchangeCode(CODE, VERIFIER))).code).toBe('id_token_invalid');
      expect((await caught(b.client.exchangeCode(CODE, VERIFIER))).code).toBe('id_token_invalid');
    });

    it('refuses an id_token without a subject or that is not a JWT', async () => {
      const noSub: Record<string, unknown> = { ...CLAIMS };
      delete noSub.sub;
      const a = setup([withIdToken(noSub)]);
      const b = setup([withIdToken('not-a-jwt')]);

      expect((await caught(a.client.exchangeCode(CODE, VERIFIER))).code).toBe('id_token_invalid');
      expect((await caught(b.client.exchangeCode(CODE, VERIFIER))).code).toBe('id_token_invalid');
    });

    it('checks iss when issuer is set, ignoring a trailing slash', async () => {
      const ok = setup([tokenOk()], { issuer: `${ISSUER}/` });
      const bad = setup([tokenOk()], { issuer: 'https://other.example.com' });

      expect((await ok.client.exchangeCode(CODE, VERIFIER)).claims.iss).toBe(ISSUER);
      expect((await caught(bad.client.exchangeCode(CODE, VERIFIER))).code).toBe('id_token_invalid');
    });

    it('checks the nonce when one is expected', async () => {
      const ok = setup([withIdToken({ ...CLAIMS, nonce: 'n-1' })]);
      const bad = setup([withIdToken({ ...CLAIMS, nonce: 'n-2' })]);
      const missing = setup([tokenOk()]);

      await expect(
        ok.client.exchangeCode(CODE, VERIFIER, { expectedNonce: 'n-1' }),
      ).resolves.toBeDefined();
      expect(
        (await caught(bad.client.exchangeCode(CODE, VERIFIER, { expectedNonce: 'n-1' }))).code,
      ).toBe('id_token_invalid');
      expect(
        (await caught(missing.client.exchangeCode(CODE, VERIFIER, { expectedNonce: 'n-1' }))).code,
      ).toBe('id_token_invalid');
    });

    it('refuses an id_token that carries a nonce nobody expected', async () => {
      const { client } = setup([withIdToken({ ...CLAIMS, nonce: 'n-1' })]);

      expect((await caught(client.exchangeCode(CODE, VERIFIER))).code).toBe('id_token_invalid');
    });

    it('does not judge exp by the device clock', async () => {
      const claims = { ...CLAIMS, iat: NOW_S - 7200, exp: NOW_S - 7140 };
      const { client } = setup([withIdToken(claims)]);

      expect((await client.exchangeCode(CODE, VERIFIER)).claims).toEqual(claims);
    });
  });
});

const REFRESH = 'rt-0123456789-abcdefghij';
const REVOKE_URL = `${BASE}/oauth2/revoke`;

const refreshOk = (body: Record<string, unknown> = {}): Reply => ({
  status: 200,
  body: {
    access_token: ACCESS,
    token_type: 'Bearer',
    expires_in: 300,
    scope: 'email offline_access openid',
    refresh_token: 'rt-rotated-0123456789',
    ...body,
  },
});

/** A fetch whose answers the test releases by hand, to hold requests in flight. */
function deferredSetup() {
  const calls: Call[] = [];
  const pending: ((reply: Exclude<Reply, Error>) => void)[] = [];
  const fetchImpl = ((url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Promise((resolve) => {
      pending.push((reply) => {
        const text = JSON.stringify(reply.body ?? {});
        resolve({
          ok: reply.status >= 200 && reply.status < 300,
          status: reply.status,
          url,
          headers: { get: () => null },
          text: async () => text,
        });
      });
    });
  }) as unknown as typeof fetch;
  const client = new HawcxTokenClient({
    baseUrl: BASE,
    configId: 'cfg-123',
    clientId: CLIENT_ID,
    fetch: fetchImpl,
  });
  const release = (reply: Exclude<Reply, Error>) => pending.shift()?.(reply);
  return { client, calls, release };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('HawcxTokenClient.refresh', () => {
  it('sends the refresh grant to the token endpoint as a public client', async () => {
    const { client, calls } = setup([refreshOk()]);

    await client.refresh(REFRESH);

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(TOKEN_URL);
    expect(calls[0].init.method).toBe('POST');
    expect(headersOf(calls[0].init)).toEqual({
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
      'X-Config-Id': 'cfg-123',
    });
    expect(form(calls[0].init)).toEqual({
      grant_type: 'refresh_token',
      refresh_token: REFRESH,
      client_id: CLIENT_ID,
    });
  });

  it('returns the new access token and the rotated refresh token', async () => {
    const { client } = setup([refreshOk()]);

    expect(await client.refresh(REFRESH)).toEqual({
      accessToken: ACCESS,
      refreshToken: 'rt-rotated-0123456789',
      tokenType: 'Bearer',
      expiresIn: 300,
      scope: 'email offline_access openid',
    });
  });

  it('leaves out fields the answer did not carry', async () => {
    const { client } = setup([
      refreshOk({ refresh_token: undefined, token_type: '', expires_in: -1, scope: undefined }),
    ]);

    expect(await client.refresh(REFRESH)).toEqual({ accessToken: ACCESS });
  });

  it('sends scope as its distinct words, sorted; a blank scope is not sent', async () => {
    const { client, calls } = setup([refreshOk(), refreshOk()]);

    await client.refresh(REFRESH, { scope: ' profile openid\topenid email ' });
    await client.refresh(`${REFRESH}-2`, { scope: '  ' });

    expect(form(calls[0].init).scope).toBe('email openid profile');
    expect(form(calls[1].init).scope).toBeUndefined();
  });

  it.each([[''], [42], ['has space'], ['x'.repeat(4097)]])(
    'refuses a bad refresh token before sending (%#)',
    async (token) => {
      const { client, calls } = setup([]);

      const error = await caught(client.refresh(token as unknown as string));

      expect(error.code).toBe('invalid_input');
      expect(calls).toHaveLength(0);
    },
  );

  it('refuses a scope that is not a string', async () => {
    const { client, calls } = setup([]);

    const error = await caught(client.refresh(REFRESH, { scope: 7 as unknown as string }));

    expect(error.code).toBe('invalid_input');
    expect(calls).toHaveLength(0);
  });

  it.each([
    [oauthErr(400, 'invalid_grant', 'Invalid refresh token'), 'refresh_token_invalid'],
    [oauthErr(400, 'invalid_scope', 'Requested scope exceeds the granted scope'), 'invalid_scope'],
    [oauthErr(400, 'unauthorized_client', 'Client is not allowed'), 'refresh_not_allowed'],
    [oauthErr(400, 'unsupported_grant_type'), 'refresh_unavailable'],
    [oauthErr(401, 'invalid_client', 'client authentication failed'), 'client_not_allowed'],
    [oauthErr(400, 'invalid_request', 'Unknown client'), 'client_not_allowed'],
    [oauthErr(503, 'invalid_grant'), 'unavailable'],
    [{ status: 500, body: 'oops' }, 'refresh_failed'],
  ])('maps refusals (%#)', async (reply, code) => {
    const { client } = setup([reply as Reply]);

    expect((await caught(client.refresh(REFRESH))).code).toBe(code);
  });

  it('keeps Retry-After on a 429', async () => {
    const { client } = setup([oauthErr(429, 'slow_down', undefined, { 'Retry-After': '9' })]);

    expect(await caught(client.refresh(REFRESH))).toMatchObject({
      code: 'unavailable',
      status: 429,
      retryAfter: 9,
    });
  });

  it('never puts the refresh token in the error', async () => {
    const { client } = setup([oauthErr(400, 'invalid_grant', `token ${REFRESH} is spent`)]);

    const error = await caught(client.refresh(REFRESH));

    expect(error.message).not.toContain(REFRESH);
    expect(error.detail).toBe('token [redacted] is spent');
  });

  it('maps a 2xx without an access_token to invalid_response', async () => {
    const { client } = setup([refreshOk({ access_token: undefined })]);

    expect((await caught(client.refresh(REFRESH))).code).toBe('invalid_response');
  });

  it('maps a failed fetch to network_error', async () => {
    const { client } = setup([new TypeError('Network request failed')]);

    expect((await caught(client.refresh(REFRESH))).code).toBe('network_error');
  });

  it('shares one request between concurrent refreshes of the same token', async () => {
    const { client, calls, release } = deferredSetup();

    const a = client.refresh(`${REFRESH}-shared`);
    const b = client.refresh(`${REFRESH}-shared`, { scope: '' });
    await flush();
    expect(calls).toHaveLength(1);
    release(refreshOk() as Exclude<Reply, Error>);
    const [ra, rb] = await Promise.all([a, b]);

    expect(ra).toEqual(rb);
    expect(ra).not.toBe(rb);
  });

  it('gives each waiting caller its own copy of a shared error', async () => {
    const { client, calls, release } = deferredSetup();

    const a = caught(client.refresh(`${REFRESH}-err`));
    const b = caught(client.refresh(`${REFRESH}-err`));
    await flush();
    release(oauthErr(400, 'invalid_grant') as Exclude<Reply, Error>);
    const [ea, eb] = await Promise.all([a, b]);

    expect(calls).toHaveLength(1);
    expect(ea.code).toBe('refresh_token_invalid');
    expect(eb.code).toBe('refresh_token_invalid');
    expect(ea).not.toBe(eb);
  });

  it('refuses, without sending, a refresh of a token already in flight with another scope', async () => {
    const { client, calls, release } = deferredSetup();

    const a = client.refresh(`${REFRESH}-s`);
    const b = caught(client.refresh(`${REFRESH}-s`, { scope: 'openid' }));
    const c = caught(client.refresh(`${REFRESH}-s`, { scope: 'email offline_access openid' }));
    await flush();

    expect(calls).toHaveLength(1);
    expect((await b).code).toBe('refresh_in_progress');
    expect((await c).code).toBe('refresh_in_progress');
    release(refreshOk() as Exclude<Reply, Error>);
    await expect(a).resolves.toBeDefined();
  });

  it('goes upstream again once the earlier refresh settled', async () => {
    const { client, calls, release } = deferredSetup();

    const a = client.refresh(`${REFRESH}-again`);
    await flush();
    release(refreshOk() as Exclude<Reply, Error>);
    await a;

    const b = client.refresh(`${REFRESH}-again`, { scope: 'openid' });
    await flush();
    expect(calls).toHaveLength(2);
    release(oauthErr(400, 'invalid_grant') as Exclude<Reply, Error>);
    expect((await caught(b)).code).toBe('refresh_token_invalid');
  });

  it('shares a refresh across two clients holding the same token', async () => {
    const first = deferredSetup();
    const second = new HawcxTokenClient({
      baseUrl: 'https://API.example.com:443',
      configId: 'cfg-123',
      clientId: CLIENT_ID,
      fetch: (() =>
        Promise.reject(new Error('second client must not send'))) as unknown as typeof fetch,
    });

    const a = first.client.refresh(`${REFRESH}-two`);
    const b = second.refresh(`${REFRESH}-two`);
    await flush();
    first.release(refreshOk() as Exclude<Reply, Error>);

    expect(await b).toEqual(await a);
    expect(first.calls).toHaveLength(1);
  });
});

describe('HawcxTokenClient.revoke', () => {
  it('posts the refresh token to the revocation endpoint as a public client', async () => {
    const { client, calls } = setup([{ status: 200, body: '' }]);

    await expect(client.revoke(REFRESH)).resolves.toBeUndefined();

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(REVOKE_URL);
    expect(calls[0].init.method).toBe('POST');
    expect(headersOf(calls[0].init)).toEqual({
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
      'X-Config-Id': 'cfg-123',
    });
    expect(form(calls[0].init)).toEqual({
      token: REFRESH,
      token_type_hint: 'refresh_token',
      client_id: CLIENT_ID,
    });
  });

  it('uses revocationEndpoint when set', async () => {
    const { client, calls } = setup([{ status: 200, body: '' }], {
      revocationEndpoint: 'https://login.example.com/oauth2/revoke',
    });

    await client.revoke(REFRESH);

    expect(calls[0].url).toBe('https://login.example.com/oauth2/revoke');
  });

  it('refuses a bad token before sending', async () => {
    const { client, calls } = setup([]);

    expect((await caught(client.revoke(''))).code).toBe('invalid_input');
    expect(calls).toHaveLength(0);
  });

  it.each([
    [oauthErr(503, 'temporarily_unavailable', 'Service unavailable'), 'unavailable'],
    [oauthErr(429, 'slow_down'), 'unavailable'],
    [oauthErr(401, 'invalid_client'), 'client_not_allowed'],
    [oauthErr(400, 'invalid_request', 'token is required'), 'revoke_failed'],
  ])('maps refusals (%#)', async (reply, code) => {
    const { client } = setup([reply]);

    expect((await caught(client.revoke(REFRESH))).code).toBe(code);
  });

  it('maps a failed fetch to network_error and never puts the token in an error', async () => {
    const a = setup([new TypeError('Network request failed')]);
    const b = setup([oauthErr(400, 'invalid_request', `bad ${REFRESH}`)]);

    expect((await caught(a.client.revoke(REFRESH))).code).toBe('network_error');
    const error = await caught(b.client.revoke(REFRESH));
    expect(error.message).not.toContain(REFRESH);
  });
});

describe('HawcxTokenClient options', () => {
  const base = { baseUrl: BASE, configId: 'cfg-123', clientId: CLIENT_ID };

  it.each([
    [{ ...base, baseUrl: 'http://api.example.com' }],
    [{ ...base, baseUrl: 'https://user:pw@api.example.com' }],
    [{ ...base, clientId: ' ' }],
    [{ ...base, configId: '' }],
    [{ ...base, issuer: 'not a url' }],
    [{ ...base, timeoutMs: 0 }],
    [{ ...base, revocationEndpoint: 'http://api.example.com/oauth2/revoke' }],
  ])('refuses bad options (%#)', (options) => {
    expect(() => new HawcxTokenClient(options as HawcxTokenClientOptions)).toThrow(HawcxTokenError);
  });

  it('allows http on localhost for local development', () => {
    expect(
      () =>
        new HawcxTokenClient({
          ...base,
          baseUrl: 'http://localhost:8080',
          fetch: (() => Promise.reject(new Error('unused'))) as unknown as typeof fetch,
        }),
    ).not.toThrow();
  });
});
