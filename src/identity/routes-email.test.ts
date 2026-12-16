import { describe, expect, it } from 'vitest';

import {
  createHarness,
  csrfOf,
  EMAIL,
  type Harness,
  makeLegacy,
  pageText,
  confirmation,
  setUpOperator,
  statusOf,
  totpFor,
} from '../test-support/identity-app.ts';

import type { Browser } from '../test-support/browser.ts';

const MINUTE = 60_000;
const NEW_EMAIL = 'grace@example.com';

async function confirmedBrowser(harness: Harness): Promise<{ browser: Browser; key: string }> {
  const { browser, key } = await setUpOperator(harness);
  const csrf = csrfOf(await pageText(browser, '/account'));
  await browser.submit('/account/reauthenticate', { csrf, code: confirmation(browser) });
  return { browser, key };
}

async function signInWith(harness: Harness, code: string): Promise<number> {
  const browser = harness.browser();
  const csrf = csrfOf(await pageText(browser, '/login'));

  await browser.submit('/login/verify', { csrf, code });
  return statusOf(browser, '/account');
}

describe('POST /account/email', () => {
  it('ID-15 needs a fresh re-authentication', async () => {
    const harness = createHarness();
    const { browser } = await setUpOperator(harness);
    const csrf = csrfOf(await pageText(browser, '/account'));
    const response = await browser.submit('/account/email', { csrf, email: NEW_EMAIL });
    expect(response.status).toBe(403);
    expect(harness.audits.at(-1)?.details?.['reason']).toBe('re-authentication required');
    expect(harness.stores.operators.findAny()?.email).toBe(EMAIL);
  });

  it('ID-3 ID-15 validates, changes the address and keeps sign-in independent of the local address', async () => {
    const harness = createHarness();
    const { browser, key } = await confirmedBrowser(harness);
    const page = await pageText(browser, '/account');
    const csrf = csrfOf(page);
    const bad = await browser.submit('/account/email', { csrf, email: 'grace' });
    const changed = await browser.submit('/account/email', {
      csrf,
      email: ` ${NEW_EMAIL.toUpperCase()} `,
    });
    const after = await pageText(browser, '/account?notice=email-changed');
    harness.advance(MINUTE);
    const oldStatus = await signInWith(harness, totpFor(key, harness.now()));
    harness.advance(MINUTE);
    const newStatus = await signInWith(harness, totpFor(key, harness.now()));
    expect(page).toContain(`it is <strong>${EMAIL}</strong> now`);
    expect(page).toContain('action="/account/email"');
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain('enter a valid e-mail address');
    expect(changed.status).toBe(303);
    expect(changed.headers.get('location')).toBe('/account?notice=email-changed');
    expect(after).toContain('Contact e-mail address changed.');
    expect(after).toContain(`Signed in as <strong>${NEW_EMAIL}</strong>`);
    expect(harness.stores.operators.findAny()?.email).toBe(NEW_EMAIL);
    expect(harness.audits.filter((event) => event.action === 'email.changed')).toHaveLength(1);
    expect(harness.audits.find((event) => event.action === 'email.changed')?.details).toStrictEqual(
      { email: NEW_EMAIL },
    );
    expect([oldStatus, newStatus]).toStrictEqual([200, 200]);
  });
});

describe('legacy mode (account created before the operator-email migration)', () => {
  it('ID-26 replaces the account page with the set-your-e-mail page until an address is set', async () => {
    const harness = createHarness();
    const { browser, key } = await setUpOperator(harness);
    makeLegacy(harness);
    const before = await pageText(browser, '/account');
    const csrf = csrfOf(before);
    const passwordChange = await browser.submit('/account/password', {
      csrf,
      password: 'a brand new passphrase',
    });
    const earlyEmail = await browser.submit('/account/email', { csrf, email: NEW_EMAIL });
    const wrongPassword = await browser.submit('/account/reauthenticate', {
      csrf,
      password: 'not it',
    });
    await browser.submit('/account/reauthenticate', { csrf, code: confirmation(browser) });
    const confirmed = await pageText(browser, '/account?notice=reauthenticated');
    const bad = await browser.submit('/account/email', { csrf, email: 'grace' });
    const set = await browser.submit('/account/email', { csrf, email: NEW_EMAIL });
    const after = await pageText(browser, '/account?notice=email-set');
    harness.advance(MINUTE);
    const legacyLogin = harness.browser();
    const loginPage = await pageText(legacyLogin, '/login');
    const status = await signInWith(harness, totpFor(key, harness.now()));
    expect(before).toContain('Set your e-mail address');
    expect(before).toContain('action="/account/reauthenticate"');
    expect(before).not.toContain('action="/account/email"');
    expect(before).not.toContain('Connected clients');
    expect(before).toContain('action="/logout"');
    expect([passwordChange.status, earlyEmail.status, wrongPassword.status]).toStrictEqual([
      404, 403, 401,
    ]);
    const wrongPasswordText = await wrongPassword.text();
    expect(wrongPasswordText).toContain('Set your e-mail address');
    expect(wrongPasswordText).toContain('That code was not recognised.');
    expect(confirmed).toContain('Code confirmed.');
    expect(confirmed).toContain('action="/account/email"');
    expect(confirmed).not.toContain('action="/account/reauthenticate"');
    const badText = await bad.text();
    expect(bad.status).toBe(400);
    expect(badText).toContain('Set your e-mail address');
    expect(badText).toContain('enter a valid e-mail address');
    expect(set.status).toBe(303);
    expect(set.headers.get('location')).toBe('/account?notice=email-set');
    expect(after).toContain('Contact e-mail address saved.');
    expect(after).toContain(`Signed in as <strong>${NEW_EMAIL}</strong>`);
    expect(after).toContain('<h2>Sessions</h2>');
    expect(loginPage).not.toContain('name="email"');
    expect(status).toBe(200);
    expect(
      harness.audits
        .filter((event) => event.action === 'request.denied')
        .map((event) => event.details),
    ).toStrictEqual([{ reason: 're-authentication required', path: '/account/email' }]);
  });

  it('ID-26 keeps the second step and its audit trail free of an address it does not have', async () => {
    const harness = createHarness();
    await setUpOperator(harness);
    makeLegacy(harness);
    const browser = harness.browser();
    const csrf = csrfOf(await pageText(browser, '/login'));

    const refused = await browser.submit('/login/verify', { csrf, code: '000000' });
    expect(refused.status).toBe(401);
    expect(harness.audits.at(-1)?.details).toStrictEqual({ step: 'second-factor' });
  });
});
