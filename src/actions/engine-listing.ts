/**
 * `actions_list_targets` (ACT-19): only granted, enabled targets of enabled
 * connectors that the caller's scopes can reach, with `operations` computed
 * from the policy and the scopes; the output type has no place for a
 * destination, a credential field name or a policy pattern.
 */
import { validateTarget } from './targets-schemas.ts';

import type { ActionsConfig, ConnectorKind } from '../config/actions.ts';
import type { TargetCapabilities } from './connectors/connector.ts';
import type { ConnectorRegistry } from './connectors/registry.ts';
import type { OperationKind } from './policy.ts';
import type { TargetsRepo } from './targets-repo.ts';

export interface TargetListing {
  readonly name: string;
  readonly description: string;
  readonly connector: ConnectorKind;
  readonly operations: readonly OperationKind[];
  readonly engine?: 'mssql' | 'postgres';
  readonly unrestricted?: true;
  /**
  ACT-112: a code target's repository, configured ref, content types and whether code_read is allowed.
  */
  readonly repository?: string;
  readonly ref?: string;
  readonly content?: readonly string[];
  readonly read?: boolean;
}

export interface ListingDependencies {
  readonly config: Pick<ActionsConfig, 'enabled' | 'connectors'>;
  readonly targets: Pick<TargetsRepo, 'listGranted' | 'isReadOnly'>;
  readonly connectors: ConnectorRegistry;
  /**
  ACT-115: false for a connector that found itself unable to serve; its targets are not listed.
  */
  readonly available: (kind: ConnectorKind) => boolean;
}

function codeListing(code: TargetCapabilities['code']): Partial<TargetListing> {
  if (code === undefined) {
    return {};
  }
  return {
    repository: code.repository,
    ...(code.ref !== undefined && { ref: code.ref }),
    content: code.content,
    read: code.read,
  };
}

/**
The connector a listed row belongs to, when its switch is on and it can serve (ACT-67, ACT-115).
*/
function servingConnector(
  dependencies: ListingDependencies,
  kind: ConnectorKind,
): ReturnType<ConnectorRegistry['get']> {
  return dependencies.config.connectors[kind] && dependencies.available(kind)
    ? dependencies.connectors.get(kind)
    : undefined;
}

export function listTargets(
  dependencies: ListingDependencies,
  caller: { readonly clientId: string; readonly scopes: readonly string[] },
): readonly TargetListing[] {
  if (!dependencies.config.enabled) {
    return [];
  }
  const listings: TargetListing[] = [];
  for (const row of dependencies.targets.listGranted(caller.clientId)) {
    const connector = servingConnector(dependencies, row.connector);
    const target = validateTarget(row);
    if (connector === undefined || target.state === 'invalid' || !row.enabled) {
      continue;
    }
    const capabilities = connector.capabilities(
      target.documents.destination,
      target.documents.policy,
    );
    const isReadOnly = dependencies.targets.isReadOnly(row.id, caller.clientId);
    const operations = [
      ...new Set(
        capabilities.operations
          .filter(
            (grant) =>
              caller.scopes.includes(grant.scope) && (!isReadOnly || grant.operation === 'read'),
          )
          .map((grant) => grant.operation),
      ),
    ];
    if (operations.length === 0) {
      continue;
    }
    listings.push({
      name: row.name,
      description: row.description,
      connector: row.connector,
      operations,
      ...(capabilities.engine !== undefined && { engine: capabilities.engine }),
      ...(capabilities.unrestricted === true && { unrestricted: true }),
      ...codeListing(capabilities.code),
    });
  }
  return listings;
}
