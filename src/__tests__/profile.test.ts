import {
  HawcxProfileClient,
  HawcxProfileError,
  buildProfileTokenExchangeBody,
  jwtExpiry,
  parseBaseUrl,
} from '../profile';
import type { HawcxProfileClientOptions } from '../profile';

type Call = { url: string; init: RequestInit };
type Reply =
  | { status: number; body?: unknown; headers?: Record<string, string>; url?: string }
  | Error;

const BASE = 'https://stage-api.hawcx.com';
const TOKEN_URL = `${BASE}/oauth2/token`;
const ME_URL = `${BASE}/profile/v1/me`;

const b64url = (s: string): string => {
  const b64 = btoa(unescape(encodeURIComponent(s)));
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/[=]+$/, '');
};

const JWT_HEADER = b64url(JSON.stringify({ alg: 'ES256', typ: 'at+jwt' }));
const jwt = (claims: Record<string, unknown>): string =>
  `${JWT_HEADER}.${b64url(JSON.stringify(claims))}.c2ln`;

const NOW_S = 1_800_000_000;
const ACCESS = jwt({ sub: 'u1', exp: NOW_S + 300 });
const PROFILE_TOKEN = jwt({ sub: 'u1', scope: 'profile:self', exp: NOW_S + 300 });
const PROFILE = {
  tenant_id: 't1',
  user_id: 'u1',
  email: 'ada@example.com',
  email_verified: true,
  phone: null,
  phone_verified: false,
  given_name: 'Ada',
  family_name: 'Lovelace',
  marketing_opt_in: false,
  custom_attributes: {},
  status: 'active',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
};

const exchangeOk = (token = PROFILE_TOKEN, extra: Record<string, unknown> = {}): Reply => ({
  status: 200,
  body: {
    access_token: token,
    issued_token_type: 'urn:ietf:params:oauth:token-type:access_token',
    token_type: 'Bearer',
    expires_in: 300,
    scope: 'profile:self',
    ...extra,
  },
});

const profileOk = (body: Record<string, unknown> = PROFILE): Reply => ({ status: 200, body });

/** An OAuth error answer from the token endpoint. */
const oauthErr = (status: number, error: string, description?: string): Reply => ({
  status,
  body: { error, error_description: description },
});

function setup(replies: Reply[], extra: Partial<HawcxProfileClientOptions> = {}) {
  const calls: Call[] = [];
  let nowMs = NOW_S * 1000;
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
  const client = new HawcxProfileClient({
    baseUrl: `${BASE}/`,
    configId: 'cfg-123',
    clientId: 'mobile-app',
    fetch: fetchImpl,
    now: () => nowMs,
    ...extra,
  });
  const exchanges = () => calls.filter((c) => c.url === TOKEN_URL).length;
  const advance = (s: number) => {
    nowMs += s * 1000;
  };
  return { client, calls, exchanges, advance };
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
const bodyOf = (init: RequestInit) => JSON.parse(String(init.body));

describe('HawcxProfileClient', () => {
  it('exchanges the access token as a public client, then reads /profile/v1/me', async () => {
    const { client, calls } = setup([exchangeOk(), profileOk()]);

    const me = await client.getMyProfile(ACCESS);

    expect(me).toEqual(PROFILE);
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe(TOKEN_URL);
    expect(calls[0].init.method).toBe('POST');
    const exchangeHeaders = headersOf(calls[0].init);
    expect(exchangeHeaders['Content-Type']).toBe('application/x-www-form-urlencoded');
    expect(exchangeHeaders.Authorization).toBeUndefined();
    // Same gateway key as HawcxTokenClient sends on /oauth2/token.
    expect(exchangeHeaders['X-Config-Id']).toBe('cfg-123');
    expect(form(calls[0].init)).toEqual({
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      client_id: 'mobile-app',
      subject_token: ACCESS,
      subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      audience: 'hx-profile',
      scope: 'profile:self',
    });
    expect(calls[1].url).toBe(ME_URL);
    expect(calls[1].init.method).toBe('GET');
    expect(headersOf(calls[1].init)).toEqual({
      Authorization: `Bearer ${PROFILE_TOKEN}`,
      Accept: 'application/json',
      'X-Config-Id': 'cfg-123',
    });
    expect(calls[1].init.body).toBeUndefined();
  });

  it('builds the exchange body in the documented field order', () => {
    const body = buildProfileTokenExchangeBody('c id', 'tok');
    expect(body.split('&')).toEqual([
      'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Atoken-exchange',
      'client_id=c%20id',
      'subject_token=tok',
      'subject_token_type=urn%3Aietf%3Aparams%3Aoauth%3Atoken-type%3Aaccess_token',
      'audience=hx-profile',
      'scope=profile%3Aself',
    ]);
  });

  it('reuses the profile token until 30 s before it expires', async () => {
    const { client, exchanges, advance } = setup([
      exchangeOk(),
      profileOk(),
      profileOk(),
      exchangeOk(),
      profileOk(),
    ]);
    await client.getMyProfile(ACCESS);
    advance(269);
    await client.getMyProfile(ACCESS);
    expect(exchanges()).toBe(1);
    advance(1);
    await client.getMyProfile(ACCESS);
    expect(exchanges()).toBe(2);
  });

  it('without expires_in, never keeps the profile token past the access token expiry', async () => {
    const shortAccess = jwt({ sub: 'u1', exp: NOW_S + 60 });
    const longProfileToken = exchangeOk(jwt({ exp: NOW_S + 3600 }), { expires_in: undefined });
    const { client, exchanges, advance } = setup([
      longProfileToken,
      profileOk(),
      longProfileToken,
      profileOk(),
    ]);
    await client.getMyProfile(shortAccess);
    advance(31);
    await client.getMyProfile(shortAccess);
    expect(exchanges()).toBe(2);
  });

  it('uses expires_in when the profile token is not a readable JWT', async () => {
    const opaque = exchangeOk('opaque-token-value', { expires_in: 100 });
    const { client, exchanges, advance } = setup([
      opaque,
      profileOk(),
      profileOk(),
      opaque,
      profileOk(),
    ]);
    await client.getMyProfile(ACCESS);
    advance(69);
    await client.getMyProfile(ACCESS);
    expect(exchanges()).toBe(1);
    advance(1);
    await client.getMyProfile(ACCESS);
    expect(exchanges()).toBe(2);
  });

  it('shares one exchange between concurrent calls', async () => {
    const { client, exchanges } = setup([exchangeOk(), profileOk(), profileOk(), profileOk()]);
    const calls = [1, 2, 3].map(() => client.getMyProfile(ACCESS));
    await Promise.all(calls);
    expect(exchanges()).toBe(1);
  });

  it('exchanges again for a different access token', async () => {
    const other = jwt({ sub: 'u2', exp: NOW_S + 300 });
    const { client, calls } = setup([
      exchangeOk(),
      profileOk(),
      exchangeOk(),
      profileOk({ ...PROFILE, user_id: 'u2' }),
    ]);
    await client.getMyProfile(ACCESS);
    await client.getMyProfile(other);
    expect(form(calls[2].init).subject_token).toBe(other);
  });

  it('clearCache forgets the token, also one still being exchanged', async () => {
    const { client, exchanges } = setup([exchangeOk(), profileOk(), exchangeOk(), profileOk()]);
    const pending = client.getMyProfile(ACCESS);
    client.clearCache();
    await pending;
    await client.getMyProfile(ACCESS);
    expect(exchanges()).toBe(2);
  });

  it('sends only the given fields on PATCH and returns the saved profile', async () => {
    const saved = { ...PROFILE, given_name: 'Augusta', family_name: null };
    const { client, calls } = setup([exchangeOk(), profileOk(saved)]);

    const out = await client.updateMyProfile(ACCESS, {
      given_name: 'Augusta',
      family_name: null,
      display_name: undefined,
    });

    expect(out).toEqual(saved);
    expect(calls[1].init.method).toBe('PATCH');
    expect(headersOf(calls[1].init)['Content-Type']).toBe('application/json');
    expect(headersOf(calls[1].init)['X-Config-Id']).toBe('cfg-123');
    expect(bodyOf(calls[1].init)).toEqual({ given_name: 'Augusta', family_name: null });
  });

  it('accepts gender, address, locale and timezone', async () => {
    const { client, calls } = setup([exchangeOk(), profileOk()]);
    await client.updateMyProfile(ACCESS, {
      gender: 'female',
      address: { country: 'GB' },
      locale: 'en-GB',
      timezone: 'Europe/London',
      date_of_birth: '1815-12-10',
    });
    expect(Object.keys(bodyOf(calls[1].init)).sort()).toEqual([
      'address',
      'date_of_birth',
      'gender',
      'locale',
      'timezone',
    ]);
  });

  it('refuses read-only, unknown, empty and mistyped patches without a request', async () => {
    const { client, calls } = setup([]);
    const bad: unknown[] = [
      { email: 'x@example.com' },
      { phone: '+15550100' },
      { status: 'disabled' },
      {},
      { display_name: undefined },
      { given_name: 42 },
      { address: 'Main St' },
      null,
      [],
    ];
    for (const patch of bad) {
      const result = client.updateMyProfile(ACCESS, patch as never);
      await expect(result).rejects.toMatchObject({ code: 'invalid_input' });
    }
    expect(calls).toHaveLength(0);
  });

  it('refuses a missing or malformed access token without a request', async () => {
    const { client, calls } = setup([]);
    const bad = ['', 'has space', 'tab\there', 'x'.repeat(16385), undefined];
    for (const token of bad) {
      const result = client.getMyProfile(token as never);
      await expect(result).rejects.toMatchObject({ code: 'invalid_input' });
    }
    expect(calls).toHaveLength(0);
  });

  it('re-exchanges once and retries once when a cached token gets a 401', async () => {
    const { client, calls } = setup([
      exchangeOk(),
      profileOk(),
      { status: 401, body: { title: 'Unauthorized', detail: 'invalid_token' } },
      exchangeOk(),
      profileOk(),
    ]);
    await client.getMyProfile(ACCESS);
    await client.updateMyProfile(ACCESS, { given_name: 'Ada' });
    const sent = calls.map((c) => `${c.init.method} ${c.url.slice(BASE.length)}`);
    expect(sent).toEqual([
      'POST /oauth2/token',
      'GET /profile/v1/me',
      'PATCH /profile/v1/me',
      'POST /oauth2/token',
      'PATCH /profile/v1/me',
    ]);
    expect(calls[4].init.body).toBe(calls[2].init.body);
  });

  it('does not retry a 401 on a freshly exchanged token, and drops it', async () => {
    const { client, calls } = setup([
      exchangeOk(),
      { status: 401, body: { title: 'Unauthorized', detail: 'invalid_token' } },
      exchangeOk(),
      profileOk(),
    ]);
    await expect(client.getMyProfile(ACCESS)).rejects.toMatchObject({
      code: 'unauthorized',
      status: 401,
      detail: 'invalid_token',
    });
    expect(calls).toHaveLength(2);
    await client.getMyProfile(ACCESS);
    expect(calls).toHaveLength(4);
  });

  it('stops after one retry', async () => {
    const { client, calls } = setup([
      exchangeOk(),
      profileOk(),
      { status: 401, body: {} },
      exchangeOk(),
      { status: 401, body: {} },
    ]);
    await client.getMyProfile(ACCESS);
    await expect(client.getMyProfile(ACCESS)).rejects.toMatchObject({ code: 'unauthorized' });
    expect(calls).toHaveLength(5);
  });

  it('maps the OP refusing the public exchange to exchange_not_enabled', async () => {
    const description = 'public token exchange is not enabled for this client';
    const { client } = setup([oauthErr(401, 'invalid_client', description)]);
    const err = await client.getMyProfile(ACCESS).catch((e) => e);
    expect(err).toBeInstanceOf(HawcxProfileError);
    expect(err).toMatchObject({
      code: 'exchange_not_enabled',
      status: 401,
      oauthError: 'invalid_client',
      detail: description,
    });
  });

  it('maps a confidential-only token exchange to exchange_not_enabled', async () => {
    const description = 'token-exchange requires private_key_jwt authentication';
    const { client } = setup([oauthErr(401, 'invalid_client', description)]);
    const result = client.getMyProfile(ACCESS);
    await expect(result).rejects.toMatchObject({ code: 'exchange_not_enabled' });
  });

  it('maps an OP that only accepts ID-token subjects to exchange_not_enabled', async () => {
    const { client } = setup([
      oauthErr(400, 'invalid_request', 'unsupported subject_token_type'),
      oauthErr(400, 'invalid_request', 'subject_token and subject_token_type are required'),
    ]);
    await expect(client.getMyProfile(ACCESS)).rejects.toMatchObject({
      code: 'exchange_not_enabled',
      status: 400,
      oauthError: 'invalid_request',
    });
    await expect(client.getMyProfile(ACCESS)).rejects.toMatchObject({ code: 'exchange_failed' });
  });

  it('maps invalid_grant to access_token_invalid and masks an echoed token', async () => {
    const { client } = setup([oauthErr(400, 'invalid_grant', `bad subject_token ${ACCESS}`)]);
    const err = await client.getMyProfile(ACCESS).catch((e) => e);
    expect(err).toMatchObject({
      code: 'access_token_invalid',
      status: 400,
      oauthError: 'invalid_grant',
    });
    expect(err.message).not.toContain(ACCESS);
    expect(err.detail).not.toContain(ACCESS);
  });

  it('maps other exchange failures and keeps Retry-After', async () => {
    const { client } = setup([
      { status: 503, body: { error: 'temporarily_unavailable' }, headers: { 'Retry-After': '7' } },
      oauthErr(400, 'invalid_target', 'unsupported audience/resource'),
    ]);
    await expect(client.getMyProfile(ACCESS)).rejects.toMatchObject({
      code: 'unavailable',
      retryAfter: 7,
    });
    await expect(client.getMyProfile(ACCESS)).rejects.toMatchObject({
      code: 'exchange_failed',
      oauthError: 'invalid_target',
    });
  });

  it('maps profile service errors', async () => {
    const { client } = setup([
      exchangeOk(),
      { status: 422, body: { title: 'Validation Error', detail: 'bad', fields: ['gender'] } },
      {
        status: 403,
        body: { title: 'Forbidden', missing: ['profile:self'] },
        headers: { 'X-Request-Id': 'rid-1' },
      },
      exchangeOk(),
      { status: 404, body: { title: 'Not Found' } },
      { status: 429, body: {}, headers: { 'Retry-After': '3' } },
      { status: 500, body: '<html>oops</html>' },
    ]);
    await expect(client.updateMyProfile(ACCESS, { gender: 'x' })).rejects.toMatchObject({
      code: 'validation_failed',
      status: 422,
      fields: ['gender'],
      detail: 'bad',
    });
    await expect(client.getMyProfile(ACCESS)).rejects.toMatchObject({
      code: 'forbidden',
      missing: ['profile:self'],
      requestId: 'rid-1',
    });
    await expect(client.getMyProfile(ACCESS)).rejects.toMatchObject({ code: 'not_found' });
    await expect(client.getMyProfile(ACCESS)).rejects.toMatchObject({
      code: 'unavailable',
      retryAfter: 3,
    });
    await expect(client.getMyProfile(ACCESS)).rejects.toMatchObject({
      code: 'http_error',
      status: 500,
    });
  });

  it('surfaces the gateway message when X-Config-Id is refused', async () => {
    const { client } = setup([
      exchangeOk(),
      { status: 401, body: { message: 'No API key found in request', request_id: 'kong-1' } },
    ]);
    await expect(client.getMyProfile(ACCESS)).rejects.toMatchObject({
      code: 'unauthorized',
      detail: 'No API key found in request',
      requestId: 'kong-1',
    });
  });

  it('rejects a 2xx that is not the expected JSON', async () => {
    const { client } = setup([
      { status: 200, body: 'not json' },
      exchangeOk(),
      profileOk({ hello: 'world' }),
    ]);
    const invalid = { code: 'invalid_response' };
    await expect(client.getMyProfile(ACCESS)).rejects.toMatchObject(invalid);
    await expect(client.getMyProfile(ACCESS)).rejects.toMatchObject(invalid);
  });

  it('reports network failures without leaking the request', async () => {
    const { client } = setup([new TypeError(`Network request failed ${ACCESS}`)]);
    const err = await client.getMyProfile(ACCESS).catch((e) => e);
    expect(err).toMatchObject({ code: 'network_error', status: 0 });
    expect(err.message).not.toContain(ACCESS);
  });

  it('times out a request that never answers', async () => {
    const hangingFetch = ((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      })) as unknown as typeof fetch;
    const client = new HawcxProfileClient({
      baseUrl: BASE,
      configId: 'cfg',
      clientId: 'app',
      timeoutMs: 20,
      fetch: hangingFetch,
    });
    await expect(client.getMyProfile(ACCESS)).rejects.toMatchObject({ code: 'timeout' });
  });
});

describe('HawcxProfileClient redirects', () => {
  it('refuses a profile answer that was redirected to another URL', async () => {
    const { client } = setup([
      exchangeOk(),
      { ...(profileOk() as Exclude<Reply, Error>), url: 'https://evil.example.net/me' } as Reply,
    ]);

    await expect(client.getMyProfile(ACCESS)).rejects.toMatchObject({
      code: 'invalid_response',
      status: 200,
    });
  });
});

describe('profile helper inputs', () => {
  it('accepts https, and http only on loopback or the Android emulator host', () => {
    expect(parseBaseUrl('https://api.example.com/', 'baseUrl')).toBe('https://api.example.com');
    expect(parseBaseUrl('https://a.example.com/t//', 'baseUrl')).toBe('https://a.example.com/t');
    expect(parseBaseUrl('http://localhost:8080', 'baseUrl')).toBe('http://localhost:8080');
    expect(parseBaseUrl('http://10.0.2.2:9443', 'baseUrl')).toBe('http://10.0.2.2:9443');
    const bad = [
      'http://api.example.com',
      'https://user:pass@api.example.com',
      'https://@api.example.com',
      'https://api.example.com?x=1',
      'https://api.example.com#f',
      'ftp://api.example.com',
      'api.example.com',
      'https://',
      '',
    ];
    for (const url of bad) {
      expect(() => parseBaseUrl(url, 'baseUrl')).toThrow(HawcxProfileError);
    }
  });

  it('requires clientId and configId and a positive timeout', () => {
    const fetchStub = (() => undefined) as unknown as typeof fetch;
    const base = { baseUrl: 'https://a.example.com', fetch: fetchStub };
    const bad = [
      { ...base, clientId: ' ', configId: 'c' },
      { ...base, clientId: 'a', configId: '' },
      { ...base, clientId: 'a', configId: 'c', timeoutMs: 0 },
      { ...base, clientId: 'a', configId: 'c', timeoutMs: 2147483648 },
    ];
    for (const options of bad) {
      expect(() => new HawcxProfileClient(options)).toThrow(HawcxProfileError);
    }
  });

  it('reads exp from a JWT, including a UTF-8 payload', () => {
    expect(jwtExpiry(jwt({ exp: 123.9, name: 'Zoë 日本' }))).toBe(123);
    expect(jwtExpiry(jwt({ name: 'no exp' }))).toBeNull();
    expect(jwtExpiry('not-a-jwt')).toBeNull();
    expect(jwtExpiry('a.@@@.c')).toBeNull();
  });
});

describe('HawcxProfileClient edge cases', () => {
  it('does not keep a token the service refused after the retry', async () => {
    const { client, exchanges } = setup([
      exchangeOk(),
      profileOk(),
      { status: 401, body: {} },
      exchangeOk(),
      { status: 401, body: {} },
      exchangeOk(),
      profileOk(),
    ]);
    await client.getMyProfile(ACCESS);
    await expect(client.getMyProfile(ACCESS)).rejects.toMatchObject({ code: 'unauthorized' });
    await client.getMyProfile(ACCESS);
    expect(exchanges()).toBe(3);
  });

  it('does not retry, or cache, after clearCache during an in-flight call', async () => {
    const { client, calls, exchanges } = setup([
      exchangeOk(),
      profileOk(),
      { status: 401, body: {} },
      exchangeOk(),
      profileOk(),
    ]);
    await client.getMyProfile(ACCESS);
    const inFlight = client.getMyProfile(ACCESS);
    client.clearCache();
    await expect(inFlight).rejects.toMatchObject({ code: 'unauthorized' });
    expect(calls).toHaveLength(3);
    await client.getMyProfile(ACCESS);
    expect(exchanges()).toBe(2);
  });

  it('masks an echoed token longer than the detail cap', async () => {
    const longAccess = jwt({ sub: 'u1', exp: NOW_S + 300, pad: 'x'.repeat(600) });
    const { client } = setup([oauthErr(400, 'invalid_grant', `bad subject_token ${longAccess}`)]);
    const err = await client.getMyProfile(longAccess).catch((e) => e);
    expect(err.detail).toBe('bad subject_token [redacted]');
    expect(err.message).not.toContain(longAccess.slice(0, 40));
  });

  it('expires the cache at expires_in, not the exp claim', async () => {
    const { client, exchanges, advance } = setup([
      exchangeOk(PROFILE_TOKEN, { expires_in: 60 }),
      profileOk(),
      exchangeOk(),
      profileOk(),
    ]);
    await client.getMyProfile(ACCESS);
    advance(31);
    await client.getMyProfile(ACCESS);
    expect(exchanges()).toBe(2);
  });

  it('caches by expires_in when the device clock runs fast', async () => {
    // The device is 10 minutes ahead: both exp claims already look past.
    const access = jwt({ sub: 'u1', exp: NOW_S - 300 });
    const { client, exchanges, advance } = setup([
      exchangeOk(jwt({ exp: NOW_S - 300 }), { expires_in: 300 }),
      profileOk(),
      profileOk(),
    ]);
    await client.getMyProfile(access);
    advance(60);
    await client.getMyProfile(access);
    expect(exchanges()).toBe(1);
  });

  it('caps an expires_in that outlives the access token', async () => {
    // A profile token that would outlive its access token by 3540 s.
    const access = jwt({ sub: 'u1', exp: NOW_S + 60 });
    const tooLong = exchangeOk(jwt({ exp: NOW_S + 3600 }), { expires_in: 3600 });
    const { client, exchanges, advance } = setup([tooLong, profileOk(), tooLong, profileOk()]);
    await client.getMyProfile(access);
    advance(31);
    await client.getMyProfile(access);
    expect(exchanges()).toBe(2);
  });

  it('does not cache a retry exchange that clearCache overtook', async () => {
    const { client, exchanges } = setup([
      exchangeOk(),
      profileOk(),
      { status: 401, body: {} },
      exchangeOk(),
      profileOk(),
      exchangeOk(),
      profileOk(),
    ]);
    await client.getMyProfile(ACCESS);
    // Sign out while the retry's exchange is on the wire.
    const signOutDuringRetry = (async () => {
      while (exchanges() < 2) {
        await Promise.resolve();
      }
      client.clearCache();
    })();
    await client.getMyProfile(ACCESS);
    await signOutDuringRetry;
    await client.getMyProfile(ACCESS);
    expect(exchanges()).toBe(3);
  });

  it('sends a configured audience', async () => {
    const { client, calls } = setup([exchangeOk(), profileOk()], { audience: 'profile-eu' });
    await client.getMyProfile(ACCESS);
    expect(form(calls[0].init).audience).toBe('profile-eu');
  });

  it('times out while reading a body that never ends', async () => {
    const stalledBody = (async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: () => new Promise(() => undefined),
    })) as unknown as typeof fetch;
    const client = new HawcxProfileClient({
      baseUrl: BASE,
      configId: 'cfg',
      clientId: 'app',
      timeoutMs: 20,
      fetch: stalledBody,
    });
    await expect(client.getMyProfile(ACCESS)).rejects.toMatchObject({ code: 'timeout' });
  });

  it('times out a fetch that ignores the abort signal', async () => {
    const deaf = (() => new Promise(() => undefined)) as unknown as typeof fetch;
    const client = new HawcxProfileClient({
      baseUrl: BASE,
      configId: 'cfg',
      clientId: 'app',
      timeoutMs: 20,
      fetch: deaf,
    });
    await expect(client.getMyProfile(ACCESS)).rejects.toMatchObject({ code: 'timeout' });
  });

  it('calls fetch unbound, as a browser fetch requires', async () => {
    const seen: unknown[] = [];
    const strictFetch = function (this: unknown) {
      'use strict';
      seen.push(this);
      return Promise.reject(new TypeError('stop'));
    } as unknown as typeof fetch;
    const client = new HawcxProfileClient({
      baseUrl: BASE,
      configId: 'cfg',
      clientId: 'app',
      fetch: strictFetch,
    });
    await expect(client.getMyProfile(ACCESS)).rejects.toMatchObject({ code: 'network_error' });
    expect(seen).toEqual([undefined]);
  });

  it('refuses malformed ports and whitespace in base URLs', () => {
    const bad = [
      'https://h.example:abc',
      'https://h.example:99999',
      'https://h.example:0',
      'https://h.example/a b',
      'https://h.example/a\nb',
      'https://h.example:',
    ];
    for (const url of bad) {
      expect(() => parseBaseUrl(url, 'baseUrl')).toThrow(HawcxProfileError);
    }
    expect(parseBaseUrl('http://[::1]:8080/', 'baseUrl')).toBe('http://[::1]:8080');
    expect(parseBaseUrl('https://h.example:443', 'baseUrl')).toBe('https://h.example:443');
  });
});

const CONSENT = {
  consent_id: 'c1',
  purpose: 'marketing:offers',
  status: 'granted',
  lawful_basis: 'consent',
  notice_version: '2026-01',
  source: 'app',
  created_at: '2026-01-01T00:00:00Z',
};
const CONSENTS = {
  current: { 'marketing:offers': CONSENT },
  history: [CONSENT],
  next_cursor: 'abc+/=',
};
const AUDIT_EVENT = {
  event_id: 'e1',
  actor: 'u1',
  action: 'consent_change',
  resource: '/v1/users/u1/consents',
  before_hash: null,
  after_hash: 'h',
  detail: { purpose: 'marketing:offers' },
  created_at: '2026-01-01T00:00:00Z',
};
const ok = (body: unknown): Reply => ({ status: 200, body });

describe('HawcxProfileClient consents', () => {
  it('reads the current consents and one page of history', async () => {
    const { client, calls } = setup([exchangeOk(), ok(CONSENTS)]);

    await expect(client.getMyConsents(ACCESS)).resolves.toEqual({
      current: CONSENTS.current,
      history: CONSENTS.history,
      nextCursor: 'abc+/=',
    });
    expect(calls[1].url).toBe(`${ME_URL}/consents`);
    expect(calls[1].init.method).toBe('GET');
    expect(calls[1].init.body).toBeUndefined();
    expect(calls[1].init.headers).toMatchObject({
      Authorization: `Bearer ${PROFILE_TOKEN}`,
      'X-Config-Id': 'cfg-123',
    });
  });

  it('asks for the next page with an encoded cursor, and ends with null', async () => {
    const { client, calls } = setup([
      exchangeOk(),
      ok({ current: {}, history: [], next_cursor: null }),
      ok({ current: {}, history: [] }),
    ]);

    const page = await client.getMyConsents(ACCESS, { limit: 200, cursor: 'abc+/=' });
    expect(page.nextCursor).toBeNull();
    expect(calls[1].url).toBe(`${ME_URL}/consents?limit=200&cursor=abc%2B%2F%3D`);
    // A page's nextCursor can be passed straight back, null included.
    const first = await client.getMyConsents(ACCESS, { cursor: page.nextCursor });
    expect(first.nextCursor).toBeNull();
    expect(calls[2].url).toBe(`${ME_URL}/consents`);
  });

  it('grants a consent: PUT to the encoded purpose with only the given fields', async () => {
    const { client, calls } = setup([exchangeOk(), ok(CONSENT)]);

    const saved = await client.setMyConsent(ACCESS, 'marketing:offers', {
      status: 'granted',
      source: 'app',
      notice_version: undefined,
    });
    expect(saved).toEqual(CONSENT);
    expect(calls[1].url).toBe(`${ME_URL}/consents/marketing%3Aoffers`);
    expect(calls[1].init.method).toBe('PUT');
    expect(calls[1].init.headers).toMatchObject({ 'Content-Type': 'application/json' });
    expect(JSON.parse(String(calls[1].init.body))).toEqual({ status: 'granted', source: 'app' });
  });

  it('refuses a bad purpose, consent or page without a request', async () => {
    const { client, calls } = setup([]);
    const invalid = { code: 'invalid_input', status: 0 };
    const purposes = ['', '.', '..', 'a/b', 'a\\b', 'a\nb', 'a\u0000', '\ud800', null, 7, ['a']];
    for (const purpose of purposes) {
      await expect(
        client.setMyConsent(ACCESS, purpose as string, { status: 'granted' }),
      ).rejects.toMatchObject(invalid);
    }
    const inputs = [
      undefined,
      null,
      [],
      {},
      { status: 'yes' },
      { status: ['granted'] },
      { status: 'granted', source: 1 },
      { status: 'granted', source: null },
      { status: 'granted', user_id: 'someone-else' },
      JSON.parse('{"status":"granted","__proto__":{"a":1}}'),
    ];
    for (const input of inputs) {
      await expect(client.setMyConsent(ACCESS, 'news', input as never)).rejects.toMatchObject(
        invalid,
      );
    }
    const pages = [
      7,
      [],
      { limit: 0 },
      { limit: 201 },
      { limit: 1.5 },
      { limit: '5' },
      { limit: NaN },
      { cursor: '' },
      { cursor: 5 },
      { cursor: '\ud800' },
    ];
    for (const page of pages) {
      await expect(client.getMyConsents(ACCESS, page as never)).rejects.toMatchObject(invalid);
      await expect(client.getMyAudit(ACCESS, page as never)).rejects.toMatchObject(invalid);
    }
    expect(calls).toHaveLength(0);
  });

  it('exchanges again and repeats the PUT once when a cached token gets a 401', async () => {
    const second = jwt({ sub: 'u1', exp: NOW_S + 300, n: 2 });
    const { client, calls, exchanges } = setup([
      exchangeOk(),
      ok(CONSENTS),
      { status: 401, body: { title: 'Unauthorized' } },
      exchangeOk(second),
      ok(CONSENT),
    ]);

    await client.getMyConsents(ACCESS);
    await client.setMyConsent(ACCESS, 'news', { status: 'withdrawn' });
    expect(exchanges()).toBe(2);
    expect(calls[4].init.body).toBe(calls[2].init.body);
    expect(calls[4].init.headers).toMatchObject({ Authorization: `Bearer ${second}` });
  });

  it('reports a purpose the tenant has not configured as validation_failed', async () => {
    const { client } = setup([exchangeOk(), { status: 422, body: { title: 'Unknown purpose' } }]);

    await expect(client.setMyConsent(ACCESS, 'nope', { status: 'granted' })).rejects.toMatchObject({
      code: 'validation_failed',
      status: 422,
    });
  });
});

describe('HawcxProfileClient audit', () => {
  it('reads one page of the own audit trail', async () => {
    const { client, calls } = setup([
      exchangeOk(),
      ok({ items: [AUDIT_EVENT], next_cursor: 'n2' }),
    ]);

    await expect(client.getMyAudit(ACCESS, { limit: 1 })).resolves.toEqual({
      items: [AUDIT_EVENT],
      nextCursor: 'n2',
    });
    expect(calls[1].url).toBe(`${ME_URL}/audit?limit=1`);
    expect(calls[1].init.method).toBe('GET');
  });

  it('shares one exchange with the other profile calls', async () => {
    const { client, exchanges } = setup([
      exchangeOk(),
      profileOk(),
      ok(CONSENTS),
      ok({ items: [], next_cursor: null }),
    ]);

    await client.getMyProfile(ACCESS);
    await client.getMyConsents(ACCESS);
    await client.getMyAudit(ACCESS);
    expect(exchanges()).toBe(1);
  });
});

describe('HawcxProfileClient consent and audit answers', () => {
  it('rejects a 2xx that does not have the expected shape', async () => {
    const consentsBodies = [
      'not json',
      [],
      {},
      { current: [], history: [] },
      { current: {}, history: {} },
      { current: {}, history: [], next_cursor: 5 },
    ];
    const invalid = { code: 'invalid_response', status: 200 };
    for (const body of consentsBodies) {
      const { client } = setup([exchangeOk(), ok(body)]);
      await expect(client.getMyConsents(ACCESS)).rejects.toMatchObject(invalid);
    }
    for (const body of [{}, { items: {} }, { items: [], next_cursor: {} }]) {
      const { client } = setup([exchangeOk(), ok(body)]);
      await expect(client.getMyAudit(ACCESS)).rejects.toMatchObject(invalid);
    }
    for (const body of [{}, { consent_id: 'c1' }, { purpose: 'news', status: 1 }]) {
      const { client } = setup([exchangeOk(), ok(body)]);
      await expect(
        client.setMyConsent(ACCESS, 'news', { status: 'granted' }),
      ).rejects.toMatchObject(invalid);
    }
  });
});

describe('the redirect check and how native code spells a URL', () => {
  // React Native reports the URL the native stack used, which may be written
  // differently from the one requested.
  const answer = (url: string, base: string) =>
    setup(
      [
        { ...(exchangeOk() as Exclude<Reply, Error>), url: `${base}/oauth2/token` },
        {
          ...(profileOk() as Exclude<Reply, Error>),
          url,
        } as Reply,
      ],
      { baseUrl: base },
    ).client.getMyProfile(ACCESS);

  it('accepts the same URL with another percent-encoding', async () => {
    const { client } = setup([
      exchangeOk(),
      { ...(ok(CONSENT) as Exclude<Reply, Error>), url: `${ME_URL}/consents/marketing:offers` },
    ]);
    await expect(
      client.setMyConsent(ACCESS, 'marketing:offers', { status: 'granted' }),
    ).resolves.toEqual(CONSENT);
  });

  it('still refuses another host, port, scheme or path', async () => {
    const bad = [
      'https://evil.example.net/profile/v1/me',
      `${BASE}:8443/profile/v1/me`,
      'http://stage-api.hawcx.com/profile/v1/me',
      `${BASE}/profile/v1/other`,
      'https://stage-api.hawcx.com@evil.example.net/profile/v1/me',
    ];
    for (const url of bad) {
      await expect(answer(url, BASE)).rejects.toMatchObject({ code: 'invalid_response' });
    }
  });

  it('writes base URLs the way the native stack reports them, or refuses them', () => {
    expect(parseBaseUrl('https://h.example:0443/t', 'baseUrl')).toBe('https://h.example:443/t');
    expect(parseBaseUrl('https://H.Example/T', 'baseUrl')).toBe('https://h.example/T');
    const bad = [
      'https://bücher.example',
      'https://h.example/café',
      'https://h.example/a|b',
      'https://h.example/{t}',
      'https://h.example/a%2',
      'https://h.example/../t',
      'https://h.example/a/./b',
      'https://[2001:0db8:0:0:0:0:0:1]',
    ];
    for (const url of bad) {
      expect(() => parseBaseUrl(url, 'baseUrl')).toThrow(HawcxProfileError);
    }
  });
});
