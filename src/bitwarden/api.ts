/**
 * The transport under the vault client: one loopback HTTP call, one zod
 * validation, one `Result`. Error mapping follows spec §05.4 and VAULT-14:
 * a message handed back never repeats what `bw serve` said, because that
 * text can name items, files or accounts. Every call is bounded (VAULT-16):
 * a `bw serve` that stops answering yields `vault_unavailable` with a message
 * that says so, never a request that hangs with nothing logged. Calls go to
 * `bw serve` one at a time, in arrival order (VAULT-20).
 */
import { fail, ok, type Result } from '../result.ts';
import { VaultError, type VaultErrorCode } from '../vault/client.ts';

import { type Clock, type Sleep, sleep, systemClock } from './clock.ts';
import { envelopeSchema } from './types.ts';

import type { z } from 'zod';

export type FetchFunction = (input: string, init?: RequestInit) => Promise<Response>;

type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE';

export interface ApiRequest<T> {
  readonly method: HttpMethod;
  /**
  Path and query, already encoded, e.g. `/object/item/abc`.
  */
  readonly path: string;
  readonly body?: unknown;
  /**
  Applied to the envelope's `data`.
  */
  readonly schema: z.ZodType<T>;
  /**
  Code for a `success: false` that is neither "not found" nor "locked".
  */
  readonly rejectedCode?: VaultErrorCode;
  /**
  Sent at once, beside any call in progress. Only the shutdown `/lock` (VAULT-7) uses it: the child
  is stopped straight afterwards either way, so it must not wait behind a stuck call (VAULT-20).
  */
  readonly unqueued?: true;
}

/**
The same bound as a one-shot CLI command; a sync of a large vault fits comfortably.
*/
export const CALL_TIMEOUT_MS = 60_000;

/**
 * The message for a call vaultgate itself aborted at `CALL_TIMEOUT_MS`, kept
 * apart from the one for a refused or reset connection so a log line tells a
 * `bw serve` that stalled from one that is gone. The code is the same.
 */
export const TIMED_OUT_MESSAGE = `the vault did not answer within ${CALL_TIMEOUT_MS / 1000} s`;

const NOT_FOUND = /not found/i;
const UNAVAILABLE = /locked|not logged in/i;
const BAD_PASSWORD = /invalid master password/i;

const MESSAGES: Readonly<Record<VaultErrorCode, string>> = {
  vault_unavailable: 'the vault is locked or not reachable',
  not_found: 'no such item, folder or field',
  invalid_item: 'the vault rejected the request',
  vault_protocol_error: 'the vault gave an unexpected response',
};

export function vaultError(code: VaultErrorCode): VaultError {
  return new VaultError(code, MESSAGES[code]);
}

function classifyRejection(message: string, fallback: VaultErrorCode): VaultError {
  if (NOT_FOUND.test(message)) {
    return vaultError('not_found');
  }
  if (BAD_PASSWORD.test(message)) {
    return new VaultError('vault_unavailable', 'the vault rejected the master password');
  }
  return vaultError(UNAVAILABLE.test(message) ? 'vault_unavailable' : fallback);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function parseEnvelope<T>(text: string, request: ApiRequest<T>): Result<T, VaultError> {
  const envelope = envelopeSchema.safeParse(parseJson(text));
  if (!envelope.success) {
    return fail(vaultError('vault_protocol_error'));
  }
  if (!envelope.data.success) {
    const fallback = request.rejectedCode ?? 'vault_protocol_error';
    return fail(classifyRejection(envelope.data.message ?? '', fallback));
  }
  const data = request.schema.safeParse(envelope.data.data);
  return data.success ? ok(data.data) : fail(vaultError('vault_protocol_error'));
}

interface QueueSlot {
  /**
  Settles once every call queued before this one has finished.
  */
  readonly turn: Promise<'turn'>;
  readonly leave: () => void;
}

const NO_WAIT: Promise<'turn'> = Promise.resolve('turn');

async function turnAfter(ahead: Promise<unknown>): Promise<'turn'> {
  await ahead;
  return 'turn';
}

async function bothSettled(ahead: Promise<unknown>, left: Promise<unknown>): Promise<unknown> {
  await ahead;
  return left;
}

/**
 * One `bw serve` command at a time, first come first served (VAULT-20). The
 * CLI writes its state file under a file lock with a bounded retry, and a
 * command that loses that race makes the whole `bw serve` process exit, so
 * vaultgate never lets two commands overlap. A slot that leaves early (its
 * deadline passed while it waited) still lets the calls behind it wait for
 * the ones in front.
 */
class CallQueue {
  #tail: Promise<unknown> = NO_WAIT;

  join(): QueueSlot {
    const { promise: left, resolve: leave } = Promise.withResolvers<boolean>();
    const ahead = this.#tail;
    this.#tail = bothSettled(ahead, left);
    return {
      turn: turnAfter(ahead),
      leave: () => {
        leave(true);
      },
    };
  }
}

export class BwServeApi {
  readonly #endpoint: () => string | undefined;
  readonly #fetch: FetchFunction;
  readonly #clock: Clock;
  readonly #queue = new CallQueue();

  /**
  `endpoint` yields the current loopback origin, or `undefined` while no `bw serve` runs.
  */
  constructor(endpoint: () => string | undefined, fetchFunction: FetchFunction, clock?: Clock) {
    this.#endpoint = endpoint;
    this.#fetch = fetchFunction;
    this.#clock = clock ?? systemClock;
  }

  /**
  The response body, or `vault_unavailable` when the call failed or `deadline` elapsed.
  */
  async #send(
    endpoint: string,
    request: ApiRequest<unknown>,
    deadline: Sleep,
  ): Promise<Result<string, VaultError>> {
    const headers: Record<string, string> = { accept: 'application/json' };
    const controller = new AbortController();
    const init: RequestInit = { method: request.method, headers, signal: controller.signal };
    if (request.body !== undefined) {
      init.body = JSON.stringify(request.body);
      headers['content-type'] = 'application/json';
    }
    void deadline.done.then((outcome) => {
      if (outcome === 'elapsed') {
        controller.abort();
      }
    });
    try {
      const response = await this.#fetch(`${endpoint}${request.path}`, init);
      return ok(await response.text());
    } catch {
      return fail(
        controller.signal.aborted
          ? new VaultError('vault_unavailable', TIMED_OUT_MESSAGE)
          : vaultError('vault_unavailable'),
      );
    }
  }

  /**
  Waits its turn (VAULT-20), then sends; the VAULT-16 bound covers the wait and the call together.
  */
  async call<T>(request: ApiRequest<T>): Promise<Result<T, VaultError>> {
    if (this.#endpoint() === undefined) {
      return fail(vaultError('vault_unavailable'));
    }
    const deadline = sleep(this.#clock, CALL_TIMEOUT_MS);
    const slot = request.unqueued === true ? undefined : this.#queue.join();
    try {
      if ((await Promise.race([slot?.turn ?? NO_WAIT, deadline.done])) !== 'turn') {
        return fail(new VaultError('vault_unavailable', TIMED_OUT_MESSAGE));
      }
      const endpoint = this.#endpoint();
      if (endpoint === undefined) {
        return fail(vaultError('vault_unavailable'));
      }
      const body = await this.#send(endpoint, request, deadline);
      return body.ok ? parseEnvelope(body.value, request) : body;
    } finally {
      deadline.cancel();
      slot?.leave();
    }
  }
}
