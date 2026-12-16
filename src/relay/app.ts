/**
 * The relay's HTTP surface (RELAY-2, RELAY-3, RELAY-5): its own Hono app on
 * its own listener, sharing nothing with the OAuth, MCP and console routes.
 * Every request is admitted before any route runs: no browser origin, the
 * listen address as its `Host`, a tailnet peer the local Tailscale daemon
 * names, a tag the operator listed, and the node's rate limit. Whatever
 * fails is refused before the vault is touched, and audited.
 */
import { Hono, type Context } from 'hono';

import { createRateLimiter, type RateLimiter } from '../net/rate-limit.ts';

import {
  type Caller,
  handleItem,
  handleList,
  handleScalar,
  handleStatus,
  handleSync,
  type HandlerDependencies,
  METADATA,
} from './handlers.ts';
import { SCALAR_KINDS, type ScalarKind } from './item-body.ts';
import { handleMcpToken, type IssueMcpToken } from './mcp-token.ts';
import { failure, FORBIDDEN, type RelayReply, UNKNOWN_ROUTE } from './responses.ts';
import { admissionProblem, type WhoIs, type TailnetPeer } from './whois.ts';

import type { RelayRegistrations } from '../auth/relay-registration.ts';
import type { RelayListen } from '../config/relay.ts';
import type { Logger } from '../logger.ts';

export interface RelayAppDependencies extends HandlerDependencies {
  readonly registrations: RelayRegistrations;
  readonly listen: RelayListen;
  readonly tags: readonly string[];
  readonly whoIs: WhoIs;
  /**
  The socket's remote address; never a header (RELAY-3).
  */
  readonly peerAddress: (context: Context) => string | undefined;
  readonly logger: Logger;
  readonly now: () => number;
  /**
  RELAY-14: present only when `VAULTGATE_RELAY_MCP_CLIENT` is set; otherwise `/mcp/token` is an unknown route.
  */
  readonly issueMcpToken?: IssueMcpToken | undefined;
}

interface RelayEnvironment {
  readonly Variables: { caller: Caller };
}

export type RelayApp = Hono<RelayEnvironment>;

/**
RELAY-9: requests per minute one node may make.
*/
export const RATE_LIMIT_PER_MINUTE = 300;
const MINUTE_MS = 60_000;
const IPV4_MAPPED = /^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i;
const HTTP_DEFAULT_PORT = 80;

/**
The `Host` values that name the listener: the address and port, or the bare address on port 80.
*/
function expectedHosts(listen: RelayListen): ReadonlySet<string> {
  const host = listen.host.includes(':') ? `[${listen.host.toLowerCase()}]` : listen.host;
  const hosts = new Set([`${host}:${String(listen.port)}`]);
  if (listen.port === HTTP_DEFAULT_PORT) {
    hosts.add(host);
  }
  return hosts;
}

function send(context: Context, reply: RelayReply, retryAfterSeconds?: number): Response {
  if (retryAfterSeconds !== undefined) {
    context.header('retry-after', String(retryAfterSeconds));
  }
  return context.json(reply.body, reply.status);
}

interface Refusal {
  readonly reason: string;
  readonly ip?: string | undefined;
  readonly node?: string;
  readonly reply?: RelayReply;
  readonly retryAfterSeconds?: number;
}

function registeredCaller(
  dependencies: RelayAppDependencies,
  peer: TailnetPeer,
  address: string,
): Caller | Refusal {
  const caller = { node: peer.node, ip: address };
  const registered = dependencies.registrations.find(peer.nodeId, dependencies.now());
  if ('registration' in registered) {
    return dependencies.registrations.mode === 'enforce'
      ? { ...caller, registration: registered.registration }
      : caller;
  }
  if (dependencies.registrations.mode === 'enforce') {
    return { reason: registered.problem, ip: address, node: peer.node };
  }
  dependencies.audit.record({
    category: 'relay',
    action: 'relay.registration_would_deny',
    outcome: 'denied',
    ip: address,
    details: { reason: registered.problem, node: peer.node },
  });
  dependencies.logger.warn(
    { reason: registered.problem, node: peer.node },
    'relay registration alert',
  );
  return caller;
}

/**
The caller, or why it is refused; checks run cheapest first and stop at the first failure.
*/
async function admit(
  dependencies: RelayAppDependencies,
  hosts: ReadonlySet<string>,
  limiter: RateLimiter,
  context: Context,
): Promise<Caller | Refusal> {
  const address = dependencies.peerAddress(context)?.replace(IPV4_MAPPED, '');
  if (context.req.header('origin') !== undefined) {
    return { reason: 'origin', ip: address };
  }
  if (!hosts.has((context.req.header('host') ?? '').toLowerCase())) {
    return { reason: 'host', ip: address };
  }
  if (address === undefined) {
    return { reason: 'no_address' };
  }
  const peer = await dependencies.whoIs(address);
  if (peer === undefined) {
    return { reason: 'not_a_peer', ip: address };
  }
  const problem = admissionProblem(peer, dependencies.tags, address);
  if (problem !== undefined) {
    return { reason: problem, ip: address, node: peer.node };
  }
  const decision = limiter.take(peer.nodeId ?? peer.node);
  if (!decision.allowed) {
    return {
      reason: 'rate_limited',
      ip: address,
      node: peer.node,
      reply: failure(429, 'Too many requests.'),
      retryAfterSeconds: decision.retryAfterSeconds,
    };
  }
  return registeredCaller(dependencies, peer, address);
}

function isScalarKind(kind: string): kind is ScalarKind {
  return (SCALAR_KINDS as readonly string[]).includes(kind);
}

/**
RELAY-14: `POST /mcp/token` exists only when the composition layer passed an issuer.
*/
function addMcpTokenRoute(app: RelayApp, dependencies: RelayAppDependencies): void {
  const { issueMcpToken, audit } = dependencies;
  if (issueMcpToken !== undefined) {
    app.post('/mcp/token', (context) =>
      send(context, handleMcpToken({ audit, issueMcpToken }, context.var.caller)),
    );
  }
}

/**
RELAY-18: the item and list routes again under `/metadata`, answering metadata only.
*/
function addMetadataRoutes(app: RelayApp, dependencies: RelayAppDependencies): void {
  app.get('/metadata/list/object/items', async (context) =>
    send(
      context,
      await handleList(dependencies, context.var.caller, context.req.query('search'), METADATA),
    ),
  );
  app.get('/metadata/object/item/:id', async (context) =>
    send(
      context,
      await handleItem(dependencies, context.var.caller, context.req.param('id'), METADATA),
    ),
  );
}

export function createRelayApp(dependencies: RelayAppDependencies): RelayApp {
  const app = new Hono<RelayEnvironment>();
  const hosts = expectedHosts(dependencies.listen);
  const limiter = createRateLimiter({
    limit: RATE_LIMIT_PER_MINUTE,
    windowMs: MINUTE_MS,
    now: dependencies.now,
  });

  app.use(async (context, next) => {
    const admitted = await admit(dependencies, hosts, limiter, context);
    if ('reason' in admitted) {
      dependencies.audit.record({
        category: 'relay',
        action: 'relay.denied',
        outcome: 'denied',
        ip: admitted.ip,
        details: {
          reason: admitted.reason,
          ...(admitted.node !== undefined && { node: admitted.node }),
        },
      });
      dependencies.logger.warn({ reason: admitted.reason, ip: admitted.ip }, 'relay refused');
      return send(context, admitted.reply ?? FORBIDDEN, admitted.retryAfterSeconds);
    }
    context.set('caller', admitted);
    await next();
    return;
  });

  app.get('/status', async (context) =>
    send(context, await handleStatus(dependencies, context.var.caller)),
  );
  app.post('/sync', async (context) =>
    send(context, await handleSync(dependencies, context.var.caller)),
  );
  app.get('/list/object/items', async (context) =>
    send(context, await handleList(dependencies, context.var.caller, context.req.query('search'))),
  );
  app.get('/object/item/:id', async (context) =>
    send(context, await handleItem(dependencies, context.var.caller, context.req.param('id'))),
  );
  addMetadataRoutes(app, dependencies);
  app.get('/object/:kind/:id', async (context) => {
    const kind = context.req.param('kind');
    if (!isScalarKind(kind)) {
      return send(context, UNKNOWN_ROUTE);
    }
    const term = context.req.param('id');
    return send(context, await handleScalar(dependencies, context.var.caller, kind, term));
  });
  addMcpTokenRoute(app, dependencies);
  app.notFound((context) => send(context, UNKNOWN_ROUTE));
  app.onError((error, context) => {
    dependencies.logger.error({ err: error }, 'relay request failed');
    return send(context, failure(500, 'Relay error.'));
  });
  return app;
}
