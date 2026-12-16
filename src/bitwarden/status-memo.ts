/**
 * The vault status without a `bw serve` call per poll (VAULT-21). Clients
 * poll status far more often than they read anything (the credential relay's
 * `/status`, every session's start-up checks), and Bitwarden CLI 2026.9.0
 * re-reads and re-parses its whole state file under the file lock for each
 * state access a command makes, so a poll is not cheap: a herd of them is
 * what starves the lock until `bw serve` exits (VAULT-20). While the backend
 * is not ready the answer is `unavailable` with no call at all; while it is
 * ready one live answer is shared by every caller for `maxAgeMs`, and a call
 * already in flight is joined rather than repeated.
 */
import type { Clock } from './clock.ts';

/**
How long one live `/status` answer is reused while the backend is ready.
*/
export const STATUS_MAX_AGE_MS = 5000;

export interface StatusMemoOptions {
  readonly clock: Clock;
  /**
  The current ready period, a number that changes each time the backend becomes ready, or
  `undefined` while it is not ready. An answer is reused only within the period it was asked in,
  so nothing from before a restart or a reconfiguration is ever repeated.
  */
  readonly readyPeriod: () => number | undefined;
  readonly maxAgeMs: number;
}

interface Entry<T> {
  readonly period: number;
  readonly answer: Promise<T>;
  settledAt: number | undefined;
}

export class StatusMemo<T> {
  readonly #options: StatusMemoOptions;
  #entry: Entry<T> | undefined;

  constructor(options: StatusMemoOptions) {
    this.#options = options;
  }

  #isFresh(entry: Entry<T> | undefined, period: number): entry is Entry<T> {
    return (
      entry?.period === period &&
      (entry.settledAt === undefined ||
        this.#options.clock.now() - entry.settledAt < this.#options.maxAgeMs)
    );
  }

  /**
  `unready()` while the backend is not ready; otherwise a shared answer of `live()`.
  */
  answer(live: () => Promise<T>, unready: () => T): Promise<T> {
    const period = this.#options.readyPeriod();
    if (period === undefined) {
      this.#entry = undefined;
      return Promise.resolve(unready());
    }
    if (this.#isFresh(this.#entry, period)) {
      return this.#entry.answer;
    }
    const entry: Entry<T> = { period, answer: live(), settledAt: undefined };
    this.#entry = entry;
    const settle = (): void => {
      entry.settledAt = this.#options.clock.now();
    };
    void entry.answer.then(settle).catch(settle);
    return entry.answer;
  }
}
