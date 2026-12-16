import { Hono } from 'hono';
import { requestId } from 'hono/request-id';

import {
  type ConnectedClientsRenderer,
  type ConsoleSections,
  createGuards,
  createIdentity,
  type Guards,
  type Identity,
  type NavigationProvider,
} from '../identity/index.ts';
import { createIdentityStores, type IdentityStores } from '../identity/repositories/index.ts';

import { base32Decode } from './base32.ts';
import { type Browser, createBrowser } from './browser.ts';
import { openTestDatabase } from './database.ts';
import { FakeVaultConnection } from './fake-vault-connection.ts';
import { sequentialRandom } from './identity.ts';
import { captureLogger } from './logging.ts';
import { totp } from './totp.ts';

import type { AuditEvent } from '../audit/event.ts';
import type { IdentityEnvironment } from '../identity/browser.ts';
import type { DatabaseSync } from 'node:sqlite';

const START = Date.parse('2026-09-22T12:00:00Z');
const PUBLIC_URL = 'https://vault.example.com';

const SECRET_KEY = Buffer.alloc(32, 9);

export const CLIENT_IP = '203.0.113.7';

export interface HarnessClock {
  readonly now: () => number;
  readonly advance: (ms: number) => void;
}

function settableClock(): HarnessClock {
  let now = START;
  return {
    now: () => now,
    advance: (ms) => {
      now += ms;
    },
  };
}

export interface HarnessOptions {
  readonly binding?: () => string | undefined;
  readonly publicUrl?: string;
  readonly trustProxy?: boolean;
  readonly trustedProxyHops?: number;
  readonly bootstrapToken?: string;
  /**
  An open, migrated database to share with another feature; a fresh in-memory one by default.
  */
  readonly database?: DatabaseSync;
  /**
  Where identity (and the guards) record audit events; a fresh list by default.
  */
  readonly audits?: AuditEvent[];
  /**
  ID-18 guards shared with the OAuth harness; built over `audits` by default.
  */
  readonly guards?: Guards;
  /**
  A clock shared with another feature; the harness's own settable clock by default.
  */
  readonly clock?: HarnessClock;
  /**
  The account page's connected-clients section, supplied by the OAuth harness.
  */
  readonly connectedClients?: ConnectedClientsRenderer;
  /**
  The sections the actions layer adds to the Agents and Activity pages (ACT-5).
  */
  readonly sections?: ConsoleSections | undefined;
  /**
  The actions layer's Computers entry of the console navigation (ACT-5).
  */
  readonly navigation?: NavigationProvider | undefined;
  /**
  Where `/` leads once signed in (ID-23); the Agents page by default.
  */
  readonly homePath?: string | undefined;
  /**
  The vault as the account page sees it; a fresh unconfigured fake by default.
  */
  readonly vault?: FakeVaultConnection;
}

export interface Harness {
  readonly app: Hono<IdentityEnvironment>;
  readonly identity: Identity;
  readonly guards: Guards;
  readonly database: DatabaseSync;
  readonly stores: IdentityStores;
  readonly audits: AuditEvent[];
  readonly delays: number[];
  readonly vault: FakeVaultConnection;
  readonly logged: () => readonly Record<string, unknown>[];
  readonly now: () => number;
  readonly advance: (ms: number) => void;
  readonly browser: () => Browser;
  /**
  The test deployment’s setup token.
  */
  readonly setupToken: () => string;
}

export function harnessGuards(
  options: Pick<HarnessOptions, 'publicUrl' | 'trustProxy' | 'trustedProxyHops'>,
  audits: AuditEvent[],
): Guards {
  return createGuards({
    publicUrl: options.publicUrl ?? PUBLIC_URL,
    trustProxy: options.trustProxy ?? false,
    trustedProxyHops: options.trustedProxyHops ?? 1,
    clientAddress: () => CLIENT_IP,
    audit: {
      record: (event) => {
        audits.push(event);
      },
    },
  });
}

export function createHarness(options: HarnessOptions = {}): Harness {
  const setupToken = options.bootstrapToken ?? crypto.randomUUID();
  const publicUrl = options.publicUrl ?? PUBLIC_URL;
  const database = options.database ?? openTestDatabase();
  const { logger, lines } = captureLogger();
  const audits = options.audits ?? [];
  const guards = options.guards ?? harnessGuards(options, audits);
  const delays: number[] = [];
  const vault = options.vault ?? new FakeVaultConnection();
  const clock = options.clock ?? settableClock();
  const identity = createIdentity({
    config: {
      publicUrl,
      trustProxy: options.trustProxy ?? false,
      sessionTtlMs: 12 * 3_600_000,
      secrets: {
        secretKey: SECRET_KEY,
        masterPassword: 'unused',
        clientSecret: 'unused',
        bootstrapToken: setupToken,
      },
    },
    database,
    logger,
    audit: {
      record: (event) => {
        audits.push(event);
      },
    },
    random: sequentialRandom(),
    clock: clock.now,
    delay: (ms) => {
      delays.push(ms);
      return Promise.resolve();
    },
    guards,
    shared: {
      binding: () => Promise.resolve(options.binding ? options.binding() : 'test'),
      start: () => Promise.resolve(Response.redirect('https://example.com')),
      callback: () => Promise.resolve(new Response(null, { status: 403 })),
      logout: () => Promise.resolve(),
    },
    connectedClients: options.connectedClients,
    sections: options.sections,
    navigation: options.navigation,
    homePath: options.homePath,
    vaultConnection: vault,
  });
  const app = new Hono<IdentityEnvironment>();
  app.use(requestId());
  app.use(identity.attachSession);
  app.route('/', identity.routes);
  return {
    app,
    identity,
    guards,
    database,
    stores: createIdentityStores(database),
    audits,
    delays,
    vault,
    logged: lines,
    now: clock.now,
    advance: clock.advance,
    browser: () => createBrowser(app, publicUrl),
    setupToken: () => setupToken,
  };
}

export function csrfOf(markup: string): string {
  return /name="csrf" value="([^"]+)"/.exec(markup)?.[1] ?? '';
}

export function enrolmentKeyOf(markup: string): string {
  return /manually:\s*<code>([A-Z2-7]+)<\/code>/.exec(markup)?.[1] ?? '';
}

export function recoveryCodesOf(markup: string): string[] {
  return Array.from(
    markup.matchAll(/<li><code>([A-Z2-7]{10})<\/code><\/li>/g),
    (match) => match[1] ?? '',
  );
}

export async function pageText(browser: Browser, path: string): Promise<string> {
  const response = await browser.get(path);
  return response.text();
}

export async function statusOf(browser: Browser, path: string): Promise<number> {
  const response = await browser.get(path);
  return response.status;
}

export function totpFor(key: string, nowMs: number): string {
  return totp(base32Decode(key) ?? Buffer.alloc(0), nowMs);
}

const codes = new WeakMap<Browser, string[]>();
export function copyConfirmations(from: Browser, to: Browser): void {
  codes.set(to, codes.get(from) ?? []);
}
export function confirmation(browser: Browser): string {
  return codes.get(browser)?.pop() ?? '';
}
export const EMAIL = 'ada@example.com';

export interface OperatorSetup {
  readonly browser: Browser;
  readonly key: string;
  readonly recoveryCodes: string[];
  /**
  The recovery-codes page as rendered at the end of setup.
  */
  readonly page: string;
}

/**
Runs the whole first-run flow; the returned browser is signed in.
*/
export async function setUpOperator(harness: Harness): Promise<OperatorSetup> {
  harness.identity.bootstrap.ensureToken();
  const browser = harness.browser();
  const form = await browser.get('/setup');
  const markup = await form.text();
  const key = enrolmentKeyOf(markup);
  const done = await browser.submit('/setup', {
    token: harness.setupToken(),
    csrf: csrfOf(markup),
    email: EMAIL,

    code: totpFor(key, harness.now()),
  });
  const page = await done.text();
  codes.set(browser, recoveryCodesOf(page));
  return { browser, key, recoveryCodes: recoveryCodesOf(page), page };
}

/**
Strips the operator's e-mail address, as a row from before the `operator-email` migration (ID-26).
*/
export function makeLegacy(harness: Harness): void {
  harness.database.exec('UPDATE operators SET email = NULL');
}

/**
Signs a fresh browser in: shared session and a second-factor code.
*/
export async function signIn(harness: Harness, code: string, next?: string): Promise<Browser> {
  const browser = harness.browser();
  const page = await browser.get(next === undefined ? '/login' : `/login?next=${next}`);
  const csrf = csrfOf(await page.text());
  const nextField = next === undefined ? {} : { next };
  await browser.submit('/login/verify', { csrf, code, ...nextField });
  return browser;
}

/**
 * Markup with the template's line breaks inside tags and between them taken
 * out, so a test can look for `<span title="x">y</span>` however the
 * formatter wrapped the source that drew it.
 */
export function compact(markup: string): string {
  return markup.replaceAll(/[ \t]*\n\s*>/g, '>').replaceAll(/>[ \t]*\n\s*</g, '><');
}
