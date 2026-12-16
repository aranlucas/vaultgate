/**
 * `VaultClient` over the `bw serve` Vault Management API (VAULT-11). Every
 * call is one `BwServeApi` request validated by a zod schema; writes wait for
 * the new revision to be readable before returning (VAULT-10, `writes.ts`).
 */
import { fail, ok, type Result } from '../result.ts';

import { type BwServeApi, vaultError } from './api.ts';
import { itemTypeOf, secretFromItem, summariseItem } from './items.ts';
import {
  DEFAULT_SERVER_URL,
  fieldPath,
  generatePath,
  itemPath,
  searchPath,
  toVaultStatus,
  unavailableStatus,
} from './requests.ts';
import { StatusMemo } from './status-memo.ts';
import {
  collectionListSchema,
  folderListSchema,
  itemListSchema,
  itemSchema,
  messageDataSchema,
  type RawItem,
  statusDataSchema,
  stringDataSchema,
} from './types.ts';
import { createFolder, createItem, moveItem, trashItem, updateItem } from './writes.ts';

import type { Clock } from './clock.ts';
import type {
  Collection,
  Folder,
  ItemPatch,
  ItemSummary,
  NewItem,
  PassphraseOptions,
  PasswordOptions,
  SearchQuery,
  SecretField,
  SecretValue,
  VaultClient,
  VaultError,
  VaultResult,
  VaultStatus,
} from '../vault/client.ts';

const TOTP_PERIOD_SECONDS = 30;

export interface BwServeVaultClientOptions {
  readonly api: BwServeApi;
  readonly clock: Clock;
  /**
  The configured server, reported when `bw serve` names none; it can change with a reconfiguration (VAULT-18).
  */
  readonly serverUrl?: () => string | undefined;
  /**
  The backend's current ready period, `undefined` while it is not ready (VAULT-21). Without it
  the client treats `bw serve` as always ready.
  */
  readonly readyPeriod?: () => number | undefined;
  /**
  How long one live status answer is reused (VAULT-21); without it every caller asks `bw serve`,
  joining a call already in flight.
  */
  readonly statusMaxAgeMs?: number;
}

function noServer(): string | undefined {
  return undefined;
}

function alwaysReady(): number {
  return 0;
}

export class BwServeVaultClient implements VaultClient {
  readonly #api: BwServeApi;
  readonly #clock: Clock;
  readonly #serverUrl: () => string | undefined;
  readonly #status: StatusMemo<Result<VaultStatus, VaultError>>;

  constructor(options: BwServeVaultClientOptions) {
    this.#api = options.api;
    this.#clock = options.clock;
    this.#serverUrl = options.serverUrl ?? noServer;
    this.#status = new StatusMemo({
      clock: options.clock,
      readyPeriod: options.readyPeriod ?? alwaysReady,
      maxAgeMs: options.statusMaxAgeMs ?? 0,
    });
  }

  #fallbackServerUrl(): string {
    return this.#serverUrl() ?? DEFAULT_SERVER_URL;
  }

  async #string(path: string): VaultResult<string> {
    const result = await this.#api.call({ method: 'GET', path, schema: stringDataSchema });
    return result.ok ? ok(result.value.data) : result;
  }

  async #listItems(query: SearchQuery, isTrash: boolean): VaultResult<readonly RawItem[]> {
    const result = await this.#api.call({
      method: 'GET',
      path: searchPath(query, isTrash),
      schema: itemListSchema,
    });
    return result.ok ? ok(result.value.data) : result;
  }

  async #totp(id: string): VaultResult<SecretValue> {
    const code = await this.#string(fieldPath('totp', id));
    if (!code.ok) {
      return code;
    }
    const elapsed = Math.floor(this.#clock.now() / 1000) % TOTP_PERIOD_SECONDS;
    return ok({ kind: 'totp', code: code.value, secondsRemaining: TOTP_PERIOD_SECONDS - elapsed });
  }

  async #itemSecret(id: string, field: SecretField): VaultResult<SecretValue> {
    const raw = await this.#api.call({ method: 'GET', path: itemPath(id), schema: itemSchema });
    if (!raw.ok) {
      return raw;
    }
    const value = secretFromItem(raw.value, field);
    return value === undefined ? fail(vaultError('not_found')) : ok({ kind: 'text', value });
  }

  async #liveStatus(): VaultResult<VaultStatus> {
    const result = await this.#api.call({
      method: 'GET',
      path: '/status',
      schema: statusDataSchema,
    });
    if (result.ok) {
      return ok(toVaultStatus(result.value.template, this.#fallbackServerUrl()));
    }
    return result.error.code === 'vault_unavailable'
      ? ok(unavailableStatus(this.#fallbackServerUrl()))
      : result;
  }

  /**
  Answered without a `bw serve` call while the backend is not ready, and shared while it is (VAULT-21).
  */
  status(): VaultResult<VaultStatus> {
    return this.#status.answer(
      () => this.#liveStatus(),
      () => ok(unavailableStatus(this.#fallbackServerUrl())),
    );
  }

  async sync(): VaultResult<void> {
    const result = await this.#api.call({
      method: 'POST',
      path: '/sync',
      schema: messageDataSchema,
    });
    return result.ok ? ok(undefined) : result;
  }

  async searchItems(query: SearchQuery): VaultResult<readonly ItemSummary[]> {
    const live = await this.#listItems(query, false);
    if (!live.ok) {
      return live;
    }
    const trashed = query.includeTrash === true ? await this.#listItems(query, true) : ok([]);
    if (!trashed.ok) {
      return trashed;
    }
    const matches = [...live.value, ...trashed.value].filter(
      (item) => query.type === undefined || itemTypeOf(item) === query.type,
    );
    return ok(matches.slice(0, query.limit).map((item) => summariseItem(item)));
  }

  async getItem(id: string): VaultResult<ItemSummary> {
    const raw = await this.#api.call({ method: 'GET', path: itemPath(id), schema: itemSchema });
    return raw.ok ? ok(summariseItem(raw.value)) : raw;
  }

  async getSecret(id: string, field: SecretField): VaultResult<SecretValue> {
    switch (field.kind) {
      case 'password':
      case 'notes': {
        const value = await this.#string(fieldPath(field.kind, id));
        return value.ok ? ok({ kind: 'text', value: value.value }) : value;
      }
      case 'totp': {
        return this.#totp(id);
      }
      default: {
        return this.#itemSecret(id, field);
      }
    }
  }

  async listFolders(): VaultResult<readonly Folder[]> {
    const result = await this.#api.call({
      method: 'GET',
      path: '/list/object/folders',
      schema: folderListSchema,
    });
    if (!result.ok) {
      return result;
    }
    // The "No Folder" pseudo-folder has a null id on older CLIs and an
    // empty-string id on current ones; neither is a folder (spec §06.2).
    const folders: Folder[] = [];
    for (const folder of result.value.data) {
      if (folder.id !== null && folder.id !== '') {
        folders.push({ id: folder.id, name: folder.name });
      }
    }
    return ok(folders);
  }

  async listCollections(): VaultResult<readonly Collection[]> {
    const result = await this.#api.call({
      method: 'GET',
      path: '/list/object/collections',
      schema: collectionListSchema,
    });
    return result.ok ? ok(result.value.data) : result;
  }

  generatePassword(options: PasswordOptions): VaultResult<string> {
    return this.#string(
      generatePath({
        length: options.length,
        uppercase: options.uppercase,
        lowercase: options.lowercase,
        number: options.numbers,
        special: options.special,
      }),
    );
  }

  generatePassphrase(options: PassphraseOptions): VaultResult<string> {
    return this.#string(
      generatePath({
        passphrase: true,
        words: options.words,
        separator: options.separator,
        capitalize: options.capitalize,
        includeNumber: options.includeNumber,
      }),
    );
  }

  createItem(item: NewItem): VaultResult<ItemSummary> {
    return createItem({ api: this.#api, clock: this.#clock }, item);
  }

  updateItem(id: string, patch: ItemPatch): VaultResult<ItemSummary> {
    return updateItem({ api: this.#api, clock: this.#clock }, id, patch);
  }

  trashItem(id: string): VaultResult<void> {
    return trashItem({ api: this.#api, clock: this.#clock }, id);
  }

  moveItem(id: string, collection: Collection): VaultResult<ItemSummary> {
    return moveItem({ api: this.#api, clock: this.#clock }, id, collection);
  }

  createFolder(name: string): VaultResult<Folder> {
    return createFolder(this.#api, name);
  }
}
