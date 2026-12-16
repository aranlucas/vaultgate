/**
 * The credential relay (spec §15, ADR 0009): a `bw serve`-compatible,
 * read-only HTTP endpoint for helpers on tagged tailnet nodes that need a
 * credential's value in process. Composition builds it only when a listen
 * address is configured (RELAY-1) and serves it on its own listener.
 */
import { fileRegistrations } from '../auth/relay-registration.ts';
import { createLocalHttp, type LocalRequestFunction } from '../net/local-http.ts';

import { createRelayApp, type RelayApp } from './app.ts';
import { createScope } from './scope.ts';
import { createRelaySync, type RequestSync } from './sync.ts';
import { createWhoIs } from './whois.ts';

import type { IssueMcpToken } from './mcp-token.ts';
import type { AuditSink } from '../audit/event.ts';
import type { RelayConfig, RelayListen } from '../config/relay.ts';
import type { Logger } from '../logger.ts';
import type { VaultClient } from '../vault/client.ts';
import type { Context } from 'hono';

export type { RelayApp } from './app.ts';
export type { IssueMcpToken } from './mcp-token.ts';

export interface RelayOptions {
  readonly config: RelayConfig;
  readonly listen: RelayListen;
  readonly vault: VaultClient;
  /**
  The operator's sync (VAULT-19), which `/sync` asks for (RELAY-13).
  */
  readonly requestSync: RequestSync;
  readonly audit: AuditSink;
  readonly logger: Logger;
  readonly now: () => number;
  readonly peerAddress: (context: Context) => string | undefined;
  /**
  `http.request` for the LocalAPI socket; replaceable for tests.
  */
  readonly request?: LocalRequestFunction;
  /**
  RELAY-14: mints `/mcp` access tokens; the composition layer passes it only when a client is configured.
  */
  readonly issueMcpToken?: IssueMcpToken | undefined;
}

export function createRelay(options: RelayOptions): RelayApp {
  const localApi = createLocalHttp(`unix:${options.config.tailscaleSocket}`, options.request);
  return createRelayApp({
    registrations: fileRegistrations(
      options.config.registrationMode ?? 'enforce',
      options.config.registrationsFile,
    ),
    listen: options.listen,
    tags: options.config.tags,
    scope: createScope(options.config.collections, options.config.items, options.config.allItems),
    whoIs: createWhoIs(localApi),
    vault: options.vault,
    sync: createRelaySync(options.requestSync, options.now),
    audit: options.audit,
    logger: options.logger,
    now: options.now,
    peerAddress: options.peerAddress,
    issueMcpToken: options.issueMcpToken,
  });
}
