/**
 * Access tokens the credential relay hands to admitted tailnet nodes
 * (RELAY-14…16). The relay is the one holder of the grant: it mints each
 * access token directly under the newest live consent of one configured
 * client, exactly as the token endpoint mints one (OAUTH-24), carrying every
 * scope in the registry in explicit log-only migration mode. Registered
 * callers instead receive only their consent-bounded scope and expiry
 * (RELAY-21). It never issues a
 * refresh token, so many short-lived sandboxes can use `/mcp` at once without
 * any of them rotating a refresh family (OAUTH-25).
 */
import { SCOPES } from '../scopes/registry.ts';

import { type Clock, toSeconds } from './clock.ts';
import {
  CREDENTIAL_PREFIX,
  hashCredential,
  mintCredential,
  type RandomSource,
} from './credentials.ts';
import { canonicalResource } from './metadata.ts';

import type { OAuthAuditSink } from './audit.ts';
import type { OAuthRepos } from './repositories/index.ts';

/**
The first characters of the token hash, as `/mcp` records them (MCP-13).
*/
const TOKEN_ID_LENGTH = 12;

export interface RelayTokenIssuerOptions {
  readonly repos: Pick<OAuthRepos, 'tokens' | 'clients' | 'consents'>;
  readonly publicUrl: string;
  /**
  The configured `VAULTGATE_RELAY_MCP_CLIENT`.
  */
  readonly clientId: string;
  readonly accessTokenTtlMs: number;
  readonly audit: OAuthAuditSink;
  readonly now: Clock;
  readonly random: RandomSource;
  readonly newId: () => string;
}

/**
The node the token is issued to, as the relay admitted it (RELAY-3).
*/
export interface RelayTokenRequest {
  /**
  RELAY-21: the relay verified these constraints from its trusted registry.
  */
  readonly registration?: {
    readonly nodeId?: string;
    readonly sessionId?: string;
    readonly expiresAt: number;
    readonly mcpScopes: readonly string[];
  };
  readonly node: string;
  readonly ip: string;
}

export interface RelayToken {
  readonly object: 'token';
  readonly access_token: string;
  readonly token_type: 'Bearer';
  readonly expires_in: number;
  readonly scope: string;
  readonly resource: string;
}

export interface IssuedRelayToken {
  readonly clientId: string;
  /**
  First 12 hex characters of the token's SHA-256, never the token.
  */
  readonly tokenId: string;
  readonly token: RelayToken;
}

/**
The issued token, or `undefined` when the client is unknown or revoked or has no live consent (RELAY-15).
*/
export type IssueRelayToken = (request: RelayTokenRequest) => IssuedRelayToken | undefined;

function tokenConstraints(
  request: RelayTokenRequest,
  consentScopes: readonly string[],
  at: number,
  ttl: number,
): { scopes: readonly string[]; expiresAt: number } {
  const scopes =
    request.registration === undefined
      ? SCOPES
      : SCOPES.filter(
          (scope) =>
            request.registration?.mcpScopes.includes(scope) === true &&
            consentScopes.includes(scope) &&
            !['vault:read', 'vault:reveal', 'vault:write'].includes(scope),
        );
  return {
    scopes,
    expiresAt: Math.min(at + ttl, request.registration?.expiresAt ?? Number.MAX_SAFE_INTEGER),
  };
}

function recordIssue(
  options: RelayTokenIssuerOptions,
  request: RelayTokenRequest,
  operatorId: string,
  tokenId: string,
): void {
  options.audit.record({
    category: 'oauth',
    action: 'token_issued',
    outcome: 'ok',
    operatorId,
    clientId: options.clientId,
    tokenPrefix: tokenId,
    ip: request.ip,
    details: {
      via: 'relay',
      node: request.node,
      ...(request.registration?.nodeId !== undefined && { nodeId: request.registration.nodeId }),
      ...(request.registration?.sessionId !== undefined && {
        sessionId: request.registration.sessionId,
      }),
    },
  });
}

export function createRelayTokenIssuer(options: RelayTokenIssuerOptions): IssueRelayToken {
  const resource = canonicalResource(options.publicUrl);
  return (request) => {
    const { repos, clientId } = options;
    const client = repos.clients.findByClientId(clientId);
    const consent =
      client === undefined || client.revokedAt !== undefined
        ? undefined
        : repos.consents.findNewestActiveForClient(clientId);
    if (consent === undefined) {
      return;
    }
    const at = options.now();
    const { scopes, expiresAt } = tokenConstraints(
      request,
      consent.scopes,
      at,
      options.accessTokenTtlMs,
    );
    if (scopes.length === 0 || expiresAt <= at) {
      return;
    }
    const accessToken = mintCredential(CREDENTIAL_PREFIX.accessToken, options.random);
    const tokenHash = hashCredential(accessToken);
    repos.tokens.insert({
      id: options.newId(),
      tokenHash,
      kind: 'access',
      familyId: options.newId(),
      parentId: undefined,
      replacedById: undefined,
      clientId,
      consentId: consent.id,
      scopes,
      resource,
      issuedAt: at,
      expiresAt,
      revokedAt: undefined,
      lastUsedAt: undefined,
      relayNode: request.node,
    });
    const tokenId = tokenHash.slice(0, TOKEN_ID_LENGTH);
    recordIssue(options, request, consent.operatorId, tokenId);
    return {
      clientId,
      tokenId,
      token: {
        object: 'token',
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: toSeconds(expiresAt - at),
        scope: scopes.join(' '),
        resource,
      },
    };
  };
}
