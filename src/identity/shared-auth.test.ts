import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { openTestDatabase } from '../test-support/database.ts';

import { bindOperator, createSharedAuth, sharedSettings } from './shared-auth.ts';

const issuer = 'https://auth.aranlucas.workers.dev/api/auth';
const origin = 'https://vault.example.com';
const callback = origin + '/api/auth/callback/sidequest';
const settings = {
  BETTER_AUTH_SECRET: crypto.randomUUID(),
  BETTER_AUTH_CLIENT_ID: 'vaultgate',
  BETTER_AUTH_CLIENT_SECRET: crypto.randomUUID(),
  VAULTGATE_OPERATOR_SUB: 'owner',
};

async function tokenResponse(scenario: string, nonce: string, request: Request, key: CryptoKey) {
  const basic =
    'Basic ' + Buffer.from('vaultgate:' + settings.BETTER_AUTH_CLIENT_SECRET).toString('base64');
  const body = new URLSearchParams(await request.text());
  if (request.headers.get('authorization') !== basic || body.has('client_secret'))
    return Response.json({ error: 'invalid_client' }, { status: 401 });
  const token = await new SignJWT({ acr: '0', nonce: scenario === 'nonce' ? 'wrong' : nonce })
    .setProtectedHeader({ alg: 'RS256' })
    .setIssuedAt()
    .setExpirationTime(scenario === 'expired' ? 0 : '5m')
    .setIssuer(scenario === 'issuer' ? 'https://other.example' : issuer)
    .setAudience(scenario === 'aud' ? 'other' : 'vaultgate')
    .setSubject(scenario === 'denied' ? 'other' : 'owner')
    .sign(key);
  return Response.json({
    access_token: 'fixture',
    token_type: 'Bearer',
    scope: scenario === 'scope' ? 'profile' : 'openid profile email',
    id_token: scenario === 'missing' ? undefined : token,
  });
}

function userInfo(request: Request, scenario: string) {
  if (scenario === 'unavailable' || request.headers.get('authorization') !== 'Bearer fixture')
    return new Response(null, { status: 401 });
  return Response.json({
    sub: scenario === 'mismatch' ? 'other' : 'owner',
    email: scenario === 'no email' ? undefined : 'operator@example.com',
    email_verified: true,
    name: scenario === 'no email' ? undefined : 'Test',
  });
}

async function mockProvider(scenario: string) {
  const alg = ['RS384', 'ES256'].includes(scenario) ? scenario : 'RS256';
  const keys = await generateKeyPair(alg);
  const jwk = await exportJWK(keys.publicKey);
  const signingKeys = scenario === 'signature' ? await generateKeyPair(alg) : keys;
  const state = { nonce: '', profiles: 0 };
  vi.stubGlobal('fetch', async (input: Request | string | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = request.url;
    if (url.endsWith('openid-configuration'))
      return Response.json({
        issuer: scenario === 'discovery' ? 'https://other.example' : issuer,
        authorization_endpoint: issuer + '/oauth2/authorize',
        token_endpoint: issuer + '/oauth2/token',
        jwks_uri: issuer + '/jwks',
        userinfo_endpoint: issuer + '/oauth2/userinfo',
        id_token_signing_alg_values_supported: [alg],
      });
    if (url.endsWith('/jwks')) return Response.json({ keys: [jwk] });
    if (url.endsWith('/oauth2/token'))
      return tokenResponse(scenario, state.nonce, request, signingKeys.privateKey);
    if (url === issuer + '/oauth2/userinfo') {
      state.profiles++;
      return userInfo(request, scenario);
    }
    throw new Error('Unexpected fetch');
  });
  return state;
}

function cookies(response: Response) {
  return new Headers({
    cookie: response.headers
      .getSetCookie()
      .map((c) => c.split(';', 1)[0])
      .join('; '),
  });
}

async function signIn(scenario: string) {
  const state = await mockProvider(scenario);
  const database = openTestDatabase();
  const shared = await createSharedAuth(database, origin, sharedSettings(settings));
  expect(await shared.binding(new Headers())).toBeUndefined();
  const start = await shared.start('/login');
  expect(start.status).toBe(303);
  const authUrl = new URL(start.headers.get('location') ?? '');
  expect(authUrl.searchParams.get('redirect_uri')).toBe(callback);
  expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
  state.nonce = authUrl.searchParams.get('nonce') ?? '';
  expect(state.nonce.length).toBeGreaterThan(0);
  const url = new URL(callback);
  url.searchParams.set('code', 'test');
  url.searchParams.set('state', authUrl.searchParams.get('state') ?? '');
  const result = await shared.callback(new Request(url, { headers: cookies(start) }));
  return { shared, database, headers: cookies(result), state };
}
describe('Sidequest', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('keeps the single owner binding across restarts', () => {
    const database = openTestDatabase();
    bindOperator(database, 'first');
    bindOperator(database, 'first');
    expect(() => {
      bindOperator(database, 'other');
    }).toThrow(/conflicts/);
    database.exec("INSERT INTO operators(id,display_name,created_at) VALUES ('a','',0),('b','',0)");
    expect(() => {
      bindOperator(database, 'first');
    }).toThrow(/single operator/);
    database.close();
  });
  it('fails closed without an operator', () => {
    expect(() => sharedSettings({ ...settings, VAULTGATE_OPERATOR_SUB: '' })).toThrow(
      /VAULTGATE_OPERATOR_SUB/,
    );
  });
  it.each(['discovery', 'RS384', 'ES256'])('rejects discovery %s', async (scenario) => {
    await mockProvider(scenario);
    const database = openTestDatabase();
    await expect(createSharedAuth(database, origin, sharedSettings(settings))).rejects.toThrow(
      /discovery/,
    );
    database.close();
  });
  it.each([
    'issuer',
    'aud',
    'expired',
    'signature',
    'nonce',
    'missing',
    'scope',
    'denied',
    'mismatch',
    'unavailable',
  ])('rejects %s', async (scenario) => {
    const { shared, database, headers, state } = await signIn(scenario);
    expect(await shared.binding(headers)).toBeUndefined();
    expect(state.profiles).toBe(['mismatch', 'unavailable'].includes(scenario) ? 1 : 0);
    database.close();
  });
  it.each(['allowed', 'no email'])('binds verified subject and logs out (%s)', async (scenario) => {
    const { shared, database, headers } = await signIn(scenario);
    expect(await shared.binding(headers)).toBeDefined();
    database.exec("UPDATE account SET accountId='another'");
    expect(await shared.binding(headers)).toBeUndefined();
    database.exec("UPDATE account SET accountId='owner'");
    await shared.logout(headers);
    expect(await shared.binding(headers)).toBeUndefined();
    database.close();
  });
});
