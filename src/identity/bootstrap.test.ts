import { describe, expect, it } from 'vitest';

import {
  createHarness,
  csrfOf,
  EMAIL,
  enrolmentKeyOf,
  pageText,
  setUpOperator,
  totpFor,
} from '../test-support/identity-app.ts';

import { hashBootstrapToken } from './bootstrap.ts';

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
