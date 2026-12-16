/**
 * The relay's read routes (RELAY-5), each audited (RELAY-8). A handler
 * receives a caller the admission check already accepted and answers in
 * `bw serve`'s envelope. Nothing here writes to the vault: `/sync` asks for
 * the operator's own sync, at most once every ten seconds whichever node
 * asks (RELAY-13).
 */
import { ok } from '../result.ts';

import {
  type ItemBody,
  itemMetadata,
  revealItem,
  revealScalar,
  type ScalarKind,
} from './item-body.ts';
import {
  ambiguous,
  failure,
  NOT_FOUND,
  type RelayReply,
  stringReply,
  success,
  vaultFailure,
} from './responses.ts';
import { findInScope, type RelayScope, resolveOne } from './scope.ts';

import type { RelaySync } from './sync.ts';
import type { AuditDetails, AuditOutcome, AuditSink } from '../audit/event.ts';
import type { RelayRegistration } from '../auth/relay-registration.ts';
import type { ItemSummary, VaultClient, VaultError, VaultResult } from '../vault/client.ts';

export interface Caller {
  /**
  RELAY-19: present only after a trusted registration has been checked.
  */
  readonly registration?: RelayRegistration;
  /**
  The node's MagicDNS name (RELAY-3).
  */
  readonly node: string;
  readonly ip: string;
}

export interface HandlerDependencies {
  readonly vault: VaultClient;
  readonly scope: RelayScope;
  readonly audit: AuditSink;
  readonly sync: RelaySync;
}

/**
The longest lookup or search term accepted; item names are far shorter.
*/
export const MAX_TERM_LENGTH = 200;

/**
The most items one list answer reveals; a broader search must be narrowed.
*/
export const MAX_LIST_ITEMS = 20;

interface Recorded {
  readonly outcome: AuditOutcome;
  readonly itemId?: string;
  readonly field?: string;
  readonly details?: AuditDetails;
}

function record(
  dependencies: HandlerDependencies,
  caller: Caller,
  action: string,
  event: Recorded,
): void {
  dependencies.audit.record({
    category: 'relay',
    action: `relay.${action}`,
    outcome: event.outcome,
    itemId: event.itemId,
    field: event.field,
    ip: caller.ip,
    details: {
      node: caller.node,
      ...(caller.registration !== undefined && {
        nodeId: caller.registration.nodeId,
        sessionId: caller.registration.sessionId,
      }),
      ...event.details,
    },
  });
}

function failed(error: VaultError): AuditOutcome {
  return `error:${error.code}`;
}

/**
The term itself, or the reply refusing it: absent, blank or longer than `MAX_TERM_LENGTH`.
*/
function checkedTerm(term: string | undefined): string | RelayReply {
  if (term === undefined || term.trim().length === 0) {
    return failure(400, 'A search term is required.');
  }
  return term.length > MAX_TERM_LENGTH ? failure(400, 'The search term is too long.') : term;
}

export async function handleStatus(
  dependencies: HandlerDependencies,
  caller: Caller,
): Promise<RelayReply> {
  const status = await dependencies.vault.status();
  if (!status.ok) {
    record(dependencies, caller, 'status', { outcome: failed(status.error) });
    return vaultFailure(status.error);
  }
  const { state, lastSyncAt } = status.value;
  record(dependencies, caller, 'status', { outcome: 'ok', details: { state } });
  if (state === 'unavailable') {
    return failure(503, 'Vault is unavailable.');
  }
  // RELAY-10: the lock state only; never the server or the account.
  return success({
    object: 'template',
    template: { serverUrl: null, lastSync: lastSyncAt, userEmail: null, status: state },
  });
}

/**
RELAY-13: answered once the vault has synced, or with the reason it did not.
*/
export async function handleSync(
  dependencies: HandlerDependencies,
  caller: Caller,
): Promise<RelayReply> {
  const { result, shared } = await dependencies.sync();
  record(dependencies, caller, 'sync', {
    outcome: result.ok ? 'ok' : failed(result.error),
    ...(shared && { details: { shared } }),
  });
  return result.ok
    ? success({ object: 'message', title: 'Syncing complete.', message: null })
    : vaultFailure(result.error);
}

/**
The one in-scope item `term` names, or the reply that says why there is none.
*/
async function lookUp(
  dependencies: HandlerDependencies,
  caller: Caller,
  action: string,
  requested: string,
): Promise<ItemSummary | RelayReply> {
  const term = checkedTerm(requested);
  if (typeof term !== 'string') {
    record(dependencies, caller, action, { outcome: 'failure', details: { reason: 'term' } });
    return term;
  }
  const matches = await findInScope(
    dependencies.vault,
    dependencies.scope,
    term,
    caller.registration,
  );
  if (!matches.ok) {
    record(dependencies, caller, action, { outcome: failed(matches.error) });
    return vaultFailure(matches.error);
  }
  const resolution = resolveOne(term, matches.value);
  if (resolution.kind === 'one') {
    return resolution.item;
  }
  const reason = resolution.kind === 'none' ? 'not_found' : 'ambiguous';
  record(dependencies, caller, action, { outcome: 'failure', details: { reason, term } });
  return resolution.kind === 'none' ? NOT_FOUND : ambiguous(resolution.ids);
}

function isReply(value: ItemSummary | RelayReply): value is RelayReply {
  return 'status' in value;
}

/**
 * How an item route answers: revealed with its secrets (RELAY-7), or its
 * metadata alone (RELAY-18), which is built without the vault and so never
 * reads a secret. `item` and `list` name the audit actions (RELAY-8).
 */
export interface ItemView {
  readonly item: string;
  readonly list: string;
  readonly body: (vault: VaultClient, item: ItemSummary) => VaultResult<ItemBody>;
}

export const REVEALED: ItemView = { item: 'item', list: 'list', body: revealItem };

export const METADATA: ItemView = {
  item: 'item_metadata',
  list: 'list_metadata',
  body: (_vault, item) => Promise.resolve(ok(itemMetadata(item))),
};

export async function handleItem(
  dependencies: HandlerDependencies,
  caller: Caller,
  term: string,
  view: ItemView = REVEALED,
): Promise<RelayReply> {
  const item = await lookUp(dependencies, caller, view.item, term);
  if (isReply(item)) {
    return item;
  }
  const body = await view.body(dependencies.vault, item);
  record(dependencies, caller, view.item, {
    outcome: body.ok ? 'ok' : failed(body.error),
    itemId: item.id,
  });
  return body.ok ? success(body.value) : vaultFailure(body.error);
}

export async function handleScalar(
  dependencies: HandlerDependencies,
  caller: Caller,
  kind: ScalarKind,
  term: string,
): Promise<RelayReply> {
  const item = await lookUp(dependencies, caller, 'secret', term);
  if (isReply(item)) {
    return item;
  }
  const value = await revealScalar(dependencies.vault, item, kind);
  record(dependencies, caller, 'secret', {
    outcome: value.ok ? 'ok' : failed(value.error),
    itemId: item.id,
    field: kind,
  });
  return value.ok ? stringReply(value.value) : vaultFailure(value.error);
}

/**
RELAY-6: every in-scope match of a search, in the route's view, capped at `MAX_LIST_ITEMS`.
*/
export async function handleList(
  dependencies: HandlerDependencies,
  caller: Caller,
  requested: string | undefined,
  view: ItemView = REVEALED,
): Promise<RelayReply> {
  const search = checkedTerm(requested);
  if (typeof search !== 'string') {
    record(dependencies, caller, view.list, { outcome: 'failure', details: { reason: 'term' } });
    return search;
  }
  const matches = await findInScope(
    dependencies.vault,
    dependencies.scope,
    search,
    caller.registration,
  );
  if (!matches.ok) {
    record(dependencies, caller, view.list, { outcome: failed(matches.error) });
    return vaultFailure(matches.error);
  }
  if (matches.value.length > MAX_LIST_ITEMS) {
    record(dependencies, caller, view.list, {
      outcome: 'failure',
      details: { reason: 'too_many' },
    });
    return failure(400, 'Too many results; search more narrowly.');
  }
  return answerAll(dependencies, caller, view, { search, items: matches.value });
}

interface Matches {
  readonly search: string;
  readonly items: readonly ItemSummary[];
}

async function answerAll(
  dependencies: HandlerDependencies,
  caller: Caller,
  view: ItemView,
  { search, items }: Matches,
): Promise<RelayReply> {
  const bodies: ItemBody[] = [];
  for (const item of items) {
    const body = await view.body(dependencies.vault, item);
    if (!body.ok) {
      record(dependencies, caller, view.list, { outcome: failed(body.error), itemId: item.id });
      return vaultFailure(body.error);
    }
    record(dependencies, caller, view.list, { outcome: 'ok', itemId: item.id });
    bodies.push(body.value);
  }
  if (items.length === 0) {
    record(dependencies, caller, view.list, {
      outcome: 'ok',
      details: { results: 0, term: search },
    });
  }
  return success({ object: 'list', data: bodies });
}
