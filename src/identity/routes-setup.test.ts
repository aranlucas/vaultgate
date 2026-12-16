import { describe, expect, it, vi } from 'vitest';

import {
  createHarness,
  csrfOf,
  EMAIL,
  enrolmentKeyOf,
  pageText,
  recoveryCodesOf,
  setUpOperator,
  totpFor,
} from '../test-support/identity-app.ts';

import { hashBootstrapToken } from './bootstrap.ts';
import { CONTENT_SECURITY_POLICY } from './browser.ts';

describe('bootstrap', () => {
  it('ID-1 stores only a hash and logs the safe setup path once', () => {
    const harness = createHarness();
    harness.identity.bootstrap.ensureToken();
    harness.identity.bootstrap.ensureToken();
    const token = harness.setupToken();
    const messages = harness.logged().map((line) => line['msg']);

    expect(messages).toStrictEqual([
      `Open https://vault.example.com/setup to create the operator account`,
    ]);
    const hash = hashBootstrapToken(token);
    expect(harness.stores.bootstrapTokens.isUsable(hash, harness.now() + 30 * 60_000 - 1)).toBe(
      true,
    );
    expect(harness.stores.bootstrapTokens.isUsable(hash, harness.now() + 30 * 60_000)).toBe(false);
  });

  it('ID-2 requires a setup token on a new installation', () => {
    const harness = createHarness({ bootstrapToken: '' });
    expect(() => {
      harness.identity.bootstrap.ensureToken();
    }).toThrow(/VAULTGATE_BOOTSTRAP_TOKEN/);
  });
  it('ID-18 rejects enrolment after a shared session change', async () => {
    let binding = 'one';
    const harness = createHarness({ binding: () => binding });
    harness.identity.bootstrap.ensureToken();
    const browser = harness.browser();
    const page = await pageText(browser, '/setup');
    binding = 'two';
    const switched = await browser.submit('/setup', { csrf: csrfOf(page) });
    const callback = await browser.get('/api/auth/callback/sidequest');
    expect(switched.status).toBe(403);
    expect(callback.status).toBe(403);
  });
  it('ID-2 uses the preset token when configured', () => {
    const preset = 'preset-'.repeat(3);
    const harness = createHarness({ bootstrapToken: preset });
    harness.identity.bootstrap.ensureToken();
    expect(harness.setupToken()).toBe(preset);
    expect(harness.identity.bootstrap.isTokenUsable(preset)).toBe(true);
    expect(harness.identity.bootstrap.isTokenUsable(undefined)).toBe(false);
  });

  it('ID-2 ID-4 rejects the previous token after rotation and prevents reuse after setup', async () => {
    const first = createHarness();
    first.identity.bootstrap.ensureToken();
    const { database } = first;
    const rotated = createHarness({ database });
    rotated.identity.bootstrap.ensureToken();
    const browser = rotated.browser();
    const markup = await pageText(browser, '/setup');
    const fields = {
      csrf: csrfOf(markup),
      email: EMAIL,
      code: totpFor(enrolmentKeyOf(markup), rotated.now()),
    };
    const rejected = await browser.submit('/setup', { ...fields, token: first.setupToken() });
    expect(rejected.status).toBe(400);
    const accepted = await browser.submit('/setup', { ...fields, token: rotated.setupToken() });
    expect(accepted.status).toBe(200);

    const restarted = createHarness({ database, bootstrapToken: rotated.setupToken() });
    restarted.identity.bootstrap.ensureToken();
    expect(restarted.identity.bootstrap.isTokenUsable(first.setupToken())).toBe(false);
    expect(restarted.identity.bootstrap.isTokenUsable(rotated.setupToken())).toBe(false);
    const replay = await restarted
      .browser()
      .submit('/setup', { ...fields, token: rotated.setupToken() });
    expect(replay.status).toBe(404);
  });

  it('ID-2 rolls back retirement of the current token if replacement fails', () => {
    const first = createHarness();
    first.identity.bootstrap.ensureToken();
    const { database } = first;
    database.exec(`CREATE TRIGGER fail_rotation BEFORE INSERT ON bootstrap_tokens
      BEGIN SELECT RAISE(ABORT, 'replacement failed'); END`);
    const rotated = createHarness({ database });
    expect(() => {
      rotated.identity.bootstrap.ensureToken();
    }).toThrow(/replacement failed/);
    expect(first.identity.bootstrap.isTokenUsable(first.setupToken())).toBe(true);
  });

  it('ID-1 mints nothing once an operator exists', async () => {
    const harness = createHarness();
    await setUpOperator(harness);
    const before = harness.logged().length;
    harness.identity.bootstrap.ensureToken();
    expect(harness.logged().length).toBe(before);
  });
});

describe('GET /setup', () => {
  it('ID-3 requires shared sign-in before enrolment', async () => {
    const harness = createHarness({
      binding: vi.fn<() => string | undefined>(),
    });
    harness.identity.bootstrap.ensureToken();
    const result = await harness.browser().get('/setup');
    expect(result.status).toBe(302);
    expect(await result.text()).not.toContain('otpauth');
  });
  it('ID-9 ID-19 ID-20 shows the enrolment key and URI as text under a strict CSP', async () => {
    const harness = createHarness();
    harness.identity.bootstrap.ensureToken();
    const browser = harness.browser();
    const response = await browser.get('/setup');
    const markup = await response.text();
    const key = enrolmentKeyOf(markup);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-security-policy')).toBe(CONTENT_SECURITY_POLICY);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
    expect(key).toMatch(/^[A-Z2-7]{32}$/);
    expect(markup).toContain(
      `otpauth://totp/vaultgate%3Aoperator?secret=${key}&amp;issuer=vaultgate`,
    );
    expect(markup).not.toContain('<script');
    expect(browser.cookies.has('__Host-vg_state')).toBe(true);
  });
});

describe('POST /setup', () => {
  it('ID-3 ID-11 ID-14 creates the operator, shows eight recovery codes once and signs in', async () => {
    const harness = createHarness();
    harness.identity.bootstrap.ensureToken();
    const browser = harness.browser();
    const form = await browser.get('/setup');
    const markup = await form.text();
    const key = enrolmentKeyOf(markup);
    const done = await browser.submit('/setup', {
      token: harness.setupToken(),
      csrf: csrfOf(markup),
      email: ` ${EMAIL.toUpperCase()} `,

      code: totpFor(key, harness.now()),
    });
    const codes = recoveryCodesOf(await done.text());
    const cookie = done.headers.getSetCookie().find((c) => c.startsWith('__Host-vg_session='));
    expect(done.status).toBe(200);
    expect(codes).toHaveLength(8);
    expect(cookie).toMatch(
      /^__Host-vg_session=[\w-]{43}; Path=\/; HttpOnly; SameSite=Lax; Secure; Max-Age=43200$/,
    );
    expect(browser.cookies.has('__Host-vg_state')).toBe(false);
    expect(harness.stores.operators.findAny()?.email).toBe(EMAIL);
    expect(
      harness.stores.recoveryCodes.countUnused(harness.stores.operators.findAny()?.id ?? ''),
    ).toBe(8);
    expect(harness.audits.map((event) => [event.action, event.details])).toStrictEqual([
      ['operator.created', { email: EMAIL }],
    ]);
    const account = await browser.get('/account');
    expect(account.status).toBe(200);
  });

  it('ID-3 re-renders with the reason for a bad e-mail or code', async () => {
    const harness = createHarness();
    harness.identity.bootstrap.ensureToken();
    const browser = harness.browser();
    const markup = await pageText(browser, '/setup');
    const key = enrolmentKeyOf(markup);
    const base = { token: harness.setupToken(), csrf: csrfOf(markup), email: EMAIL };
    const good = totpFor(key, harness.now());

    const attempts = [
      { ...base, email: ' '.repeat(3), code: good },
      { ...base, email: 'ada.example.com', code: good },
      { ...base, code: '000000' },
    ];
    const responses = [];
    for (const fields of attempts) {
      const response = await browser.submit('/setup', fields);
      responses.push({ status: response.status, text: await response.text() });
    }
    expect(responses.map((r) => r.status)).toStrictEqual([400, 400, 400]);
    expect(responses.map((r) => /role="alert">([^<]+)</.exec(r.text)?.[1])).toStrictEqual([
      'enter a valid e-mail address',
      'enter a valid e-mail address',

      'the authenticator code was not accepted',
    ]);
    expect(responses.every((r) => r.text.includes(key))).toBe(true);
    expect(responses[0]?.text).toContain('otpauth://totp/vaultgate%3Aoperator?');
    expect(responses[2]?.text).toContain('otpauth://totp/vaultgate%3Aada%40example.com?');
    expect(responses[2]?.text).toContain('name="email"');
    expect(harness.stores.operators.count()).toBe(0);
  });

  it('ID-18 refuses a missing state cookie, a foreign origin, a stale token or login-flow state', async () => {
    const harness = createHarness();
    harness.identity.bootstrap.ensureToken();
    const browser = harness.browser();
    const markup = await pageText(browser, '/setup');
    const fields = {
      token: harness.setupToken(),
      csrf: csrfOf(markup),
      email: EMAIL,

      code: '000000',
    };
    const foreign = await browser.submit('/setup', fields, { origin: 'https://evil.example' });
    const staleCsrf = await browser.submit('/setup', { ...fields, csrf: 'nope' });
    const stateCookie = browser.cookies.get('__Host-vg_state') ?? '';
    browser.cookies.delete('__Host-vg_state');
    const noState = await browser.submit('/setup', fields);
    const loginPage = await browser.get('/login');
    const loginState = await browser.submit('/setup', {
      ...fields,
      csrf: csrfOf(await loginPage.text()),
    });
    browser.cookies.set('__Host-vg_state', stateCookie);
    const jsonBody = await browser.postRaw('/setup', '{}', 'application/json');
    expect([
      foreign.status,
      staleCsrf.status,
      noState.status,
      loginState.status,
      jsonBody.status,
    ]).toStrictEqual([403, 403, 403, 403, 403]);
    expect(harness.audits.map((event) => event.details?.['reason'])).toStrictEqual([
      'cross-origin request',
      'missing or stale synchroniser token',
      'missing browser state',
      'missing enrolment state',
      'missing or stale synchroniser token',
    ]);
    expect(harness.audits[0]?.ip).toBe('203.0.113.7');
  });

  it('ID-3 treats absent fields as empty', async () => {
    const harness = createHarness();
    harness.identity.bootstrap.ensureToken();
    const browser = harness.browser();
    const markup = await pageText(browser, '/setup');
    const csrf = csrfOf(markup);
    const noToken = await browser.submit('/setup', { csrf });
    const noName = await browser.submit('/setup', { csrf, token: harness.setupToken() });
    const noCode = await browser.submit('/setup', {
      csrf,
      token: harness.setupToken(),
      email: EMAIL,
    });
    expect([noToken.status, noName.status, noCode.status]).toStrictEqual([400, 400, 400]);
    expect(await noToken.text()).toContain('enter a valid e-mail address');
    expect(await noCode.text()).toContain('the authenticator code was not accepted');
  });

  it('ID-3 refuses a token that is invalid at submission time', async () => {
    const harness = createHarness();
    harness.identity.bootstrap.ensureToken();
    const browser = harness.browser();
    const markup = await pageText(browser, '/setup');
    const key = enrolmentKeyOf(markup);
    const response = await browser.submit('/setup', {
      token: 'wrong',
      csrf: csrfOf(markup),
      email: EMAIL,

      code: totpFor(key, harness.now()),
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain('Check the setup token');
    expect(harness.stores.operators.count()).toBe(0);
  });

  it('ID-4 answers 404 for every request once an operator exists', async () => {
    const harness = createHarness();
    await setUpOperator(harness);
    const browser = harness.browser();
    const get = await browser.get('/setup');
    const post = await browser.submit('/setup', {});
    expect(get.status).toBe(404);
    expect(post.status).toBe(404);
  });
});

describe('static assets', () => {
  it('ID-19 serves the single stylesheet', async () => {
    const harness = createHarness();
    const response = await harness.browser().get('/static/vaultgate.css');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/css; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('public, max-age=3600');
    expect(await response.text()).toContain('font-family');
  });
});
