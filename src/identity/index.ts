import { createSecretBox, STATE_COOKIE_INFO, TOTP_SECRET_INFO } from '../crypto/secret-box.ts';

import { type Bootstrap, createBootstrap } from './bootstrap.ts';
import { attachSession, pageHeaders } from './browser.ts';
import { type ConsoleRenderer, createConsoleRenderer } from './console-chrome.ts';
import { createLoginThrottle } from './login-throttle.ts';
import { notFound } from './not-found.ts';
import { EMPTY } from './pages/template.ts';
import { createLocalProvider, type IdentityProvider } from './provider.ts';
import { createIdentityStores } from './repositories/index.ts';
import { actionGates, type SensitiveAction } from './routes-account.ts';
import { type ConsoleAccess, consoleAccess } from './routes-console.ts';
import { createIdentityRoutes } from './routes.ts';
import { createSessionManager } from './session-manager.ts';
import { cookiePolicyFor, type CookiePolicy } from './sessions.ts';
import { createStateCodec } from './state-cookie.ts';

import type { AuditSink } from '../audit/event.ts';
import type { Config } from '../config/index.ts';
import type { Logger } from '../logger.ts';
import type { VaultConnection } from '../vault/connection.ts';
import type { IdentityEnvironment } from './context.ts';
import type { Guards } from './guards.ts';
import type { ScryptParameters } from './password.ts';
import type { Clock, Delay, RandomSource } from './primitives.ts';
import type {
  ConnectedClientsRenderer,
  ConsoleSections,
  IdentityServices,
  NavigationProvider,
} from './services.ts';
import type { Hono, MiddlewareHandler, NotFoundHandler } from 'hono';
import type { DatabaseSync } from 'node:sqlite';

export type { IdentityContext, IdentityEnvironment, IdentityVariables } from './context.ts';
export type { SensitiveAction, SensitiveActionContext } from './routes-account.ts';
export type { ConsoleAccess } from './routes-console.ts';
export type { ConsoleRenderer } from './console-chrome.ts';
export type {
  ConnectedClientsRenderer,
  ConsoleNavigation,
  ConsoleSectionRenderer,
  ConsoleSections,
  NavigationProvider,
} from './services.ts';
export type { ConsolePage, NavChild } from './pages/console.ts';
export type { SessionState } from './session-manager.ts';
export { createGuards, type Guards } from './guards.ts';
export { CURRENT_PARAMETERS } from './password.ts';

type IdentityConfig = Pick<Config, 'publicUrl' | 'trustProxy' | 'sessionTtlMs' | 'secrets'>;

export interface IdentityDependencies {
  readonly config: IdentityConfig;
  readonly database: DatabaseSync;
  readonly logger: Logger;
  readonly audit: AuditSink;
  readonly random: RandomSource;
  readonly clock: Clock;
  readonly delay: Delay;
  /**
  ID-18 origin and synchroniser-token checks, built by the composition layer (`createGuards`)
  because the OAuth authorization server shares them.
  */
  readonly guards: Guards;
  readonly passwordParameters: ScryptParameters;
  /**
  The account page's connected-clients section, supplied by the OAuth layer; empty without one.
  */
  readonly connectedClients?: ConnectedClientsRenderer | undefined;
  /**
  Sections other layers add to the Agents, Activity and Vault pages (ACT-5); none by default.
  */
  readonly sections?: ConsoleSections | undefined;
  /**
  The console navigation other layers add (the actions layer's Computers, ACT-5); none by default.
  */
  readonly navigation?: NavigationProvider | undefined;
  /**
  Where `/` and a sign-in without a destination lead (ID-23); the Agents page by default.
  */
  readonly homePath?: string | undefined;
  /**
  Status and changes of the vault connection for the account page (ID-25).
  */
  readonly vaultConnection: VaultConnection;
}

export interface Identity {
  readonly routes: Hono<IdentityEnvironment>;
  /**
  Resolves the session cookie into `context.var.session`; install before any browser route.
  */
  readonly attachSession: MiddlewareHandler<IdentityEnvironment>;
  /**
  The 404 fallback: JSON for API clients, a page under ID-19 for a browser (ID-24).
  */
  readonly notFound: NotFoundHandler<IdentityEnvironment>;
  readonly provider: IdentityProvider;
  readonly bootstrap: Bootstrap;
  readonly cookiePolicy: CookiePolicy;
  /**
  The ID-18 and ID-15 gate for a sensitive `POST /account/*` another layer serves (ACT-5).
  */
  readonly sensitiveAction: SensitiveAction;
  /**
  ID-18 without ID-15, for a write another layer serves that changes no setting (ACT-108).
  */
  readonly operatorAction: SensitiveAction;
  /**
   * ID-19 on a page another layer serves (ACT-5): the strict CSP and
   * `Cache-Control: no-store`. Injected rather than inherited, so an account
   * page keeps them whatever order the composition layer mounts it in.
   */
  readonly pageHeaders: MiddlewareHandler<IdentityEnvironment>;
  /**
  ID-19: a page another layer serves, drawn inside the console's frame for the session's operator.
  */
  readonly renderConsole: ConsoleRenderer;
  /**
  Who may read a page another layer serves (ACT-5): a signed-in operator with an address (ID-26).
  */
  readonly consoleAccess: ConsoleAccess;
}

/**
Without another layer's sections the console starts at the connected agents (ID-23).
*/
export const DEFAULT_HOME_PATH = '/account/agents';

const NO_NAVIGATION: NavigationProvider = () => ({ items: [] });

/**
 * Wires spec 04 together over an open, migrated database. Entropy, the
 * clock, the backoff sleep and the socket-address lookup are injected so the
 * whole module is testable in-process (ADR 0006).
 */
export function createIdentity(dependencies: IdentityDependencies): Identity {
  const { config, database, logger, audit, random, clock, delay, guards } = dependencies;
  const cookiePolicy = cookiePolicyFor(config.publicUrl);
  if (!cookiePolicy.isSecure) {
    logger.warn(
      'VAULTGATE_PUBLIC_URL is plain http: session cookies are sent without Secure or the __Host- prefix (development only)',
    );
  }
  const stores = createIdentityStores(database);
  const bootstrap = createBootstrap({
    operators: stores.operators,
    bootstrapTokens: stores.bootstrapTokens,
    publicUrl: config.publicUrl,
    presetToken: config.secrets.bootstrapToken,
    logger,
    random,
    clock,
  });
  const services: IdentityServices = {
    database,
    stores,
    bootstrap,
    sessions: createSessionManager({
      sessions: stores.sessions,
      random,
      clock,
      absoluteTtlMs: config.sessionTtlMs,
    }),
    throttle: createLoginThrottle(stores.loginAttempts, clock),
    guards,
    stateCodec: createStateCodec(
      createSecretBox(config.secrets.secretKey, STATE_COOKIE_INFO, random),
    ),
    totpBox: createSecretBox(config.secrets.secretKey, TOTP_SECRET_INFO, random),
    cookiePolicy,
    audit,
    random,
    clock,
    delay,
    passwordParameters: dependencies.passwordParameters,
    absoluteSessionTtlMs: config.sessionTtlMs,
    connectedClients: dependencies.connectedClients ?? (() => EMPTY),
    sections: dependencies.sections ?? {},
    navigation: dependencies.navigation ?? NO_NAVIGATION,
    homePath: dependencies.homePath ?? DEFAULT_HOME_PATH,
    vaultConnection: dependencies.vaultConnection,
  };
  return {
    routes: createIdentityRoutes(services),
    attachSession: attachSession(services),
    notFound,
    provider: createLocalProvider(),
    bootstrap,
    cookiePolicy,
    ...actionGates(services),
    pageHeaders,
    renderConsole: createConsoleRenderer(services),
    consoleAccess: consoleAccess(services),
  };
}
