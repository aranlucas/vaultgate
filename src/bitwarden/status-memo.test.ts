import { describe, expect, it } from 'vitest';

import { ManualClock } from '../test-support/manual-clock.ts';
import { unwrapOk } from '../test-support/result.ts';
import { SupervisorHarness } from '../test-support/supervisor-harness.ts';

import { STATUS_MAX_AGE_MS, StatusMemo } from './status-memo.ts';

const MAX_AGE_MS = 5000;

interface Probe {
  readonly memo: StatusMemo<string>;
  readonly clock: ManualClock;
  readonly calls: () => number;
  readonly live: () => Promise<string>;
  setPeriod(period: number | undefined): void;
}

function probe(): Probe {
  const clock = new ManualClock();
  let period: number | undefined = 1;
  let calls = 0;
  const memo = new StatusMemo<string>({
    clock,
    readyPeriod: () => period,
    maxAgeMs: MAX_AGE_MS,
  });
  return {
    memo,
    clock,
    calls: () => calls,
    live: () => {
      calls += 1;
      return Promise.resolve(`live ${calls}`);
    },
    setPeriod: (next) => {
      period = next;
    },
  };
}

function unready(): string {
  return 'unavailable';
}

describe('StatusMemo (VAULT-21)', () => {
  it('answers unavailable without a live call while the backend is not ready', async () => {
    const { memo, live, calls, setPeriod } = probe();
    setPeriod(undefined);
    expect(await memo.answer(live, unready)).toBe('unavailable');
    expect(calls()).toBe(0);
  });

  it('shares one live answer for the maximum age, then asks again', async () => {
    const { memo, live, calls, clock } = probe();
    expect(await memo.answer(live, unready)).toBe('live 1');
    await clock.advance(MAX_AGE_MS - 1);
    expect(await memo.answer(live, unready)).toBe('live 1');
    expect(calls()).toBe(1);
    await clock.advance(1);
    expect(await memo.answer(live, unready)).toBe('live 2');
    expect(calls()).toBe(2);
  });

  it('joins a live call still in flight, however long it takes', async () => {
    const { memo, clock } = probe();
    const { promise, resolve } = Promise.withResolvers<string>();
    let calls = 0;
    const slow = (): Promise<string> => {
      calls += 1;
      return promise;
    };
    const first = memo.answer(slow, unready);
    await clock.advance(MAX_AGE_MS * 3);
    const second = memo.answer(slow, unready);
    resolve('slow');
    expect(await Promise.all([first, second])).toStrictEqual(['slow', 'slow']);
    expect(calls).toBe(1);
  });

  it('settles the age even when the live call rejects', async () => {
    const { memo, clock } = probe();
    let calls = 0;
    const failing = (): Promise<string> => {
      calls += 1;
      return Promise.reject(new Error('gone'));
    };
    await expect(memo.answer(failing, unready)).rejects.toThrow('gone');
    await clock.advance(MAX_AGE_MS);
    await expect(memo.answer(failing, unready)).rejects.toThrow('gone');
    expect(calls).toBe(2);
  });

  it('never reuses an answer across a restart, even within the maximum age', async () => {
    const { memo, live, calls, setPeriod } = probe();
    expect(await memo.answer(live, unready)).toBe('live 1');
    setPeriod(2);
    expect(await memo.answer(live, unready)).toBe('live 2');
    setPeriod(undefined);
    expect(await memo.answer(live, unready)).toBe('unavailable');
    setPeriod(2);
    expect(await memo.answer(live, unready)).toBe('live 3');
    expect(calls()).toBe(3);
  });
});

describe('the supervisor client status (VAULT-21)', () => {
  it('sends no /status to bw serve while not ready, and one per maximum age while ready', async () => {
    const harness = new SupervisorHarness();
    const supervisor = harness.start();
    await harness.until(() => supervisor.isReady());
    const before = harness.fake.requestsTo('/status').length;
    const answers = await Promise.all(
      Array.from({ length: 20 }, async () => unwrapOk(await supervisor.client.status()).state),
    );
    expect(new Set(answers)).toStrictEqual(new Set(['unlocked']));
    expect(harness.fake.requestsTo('/status')).toHaveLength(before + 1);
    await harness.clock.advance(STATUS_MAX_AGE_MS);
    unwrapOk(await supervisor.client.status());
    expect(harness.fake.requestsTo('/status')).toHaveLength(before + 2);

    harness.serveChild(0).exit(1);
    await harness.until(() => !supervisor.isReady());
    const during = harness.fake.requestsTo('/status').length;
    expect(unwrapOk(await supervisor.client.status()).state).toBe('unavailable');
    expect(harness.fake.requestsTo('/status')).toHaveLength(during);

    harness.fake.state = 'locked';
    await harness.clock.advance(1000);
    await harness.until(() => supervisor.isReady());
    expect(unwrapOk(await supervisor.client.status()).state).toBe('unlocked');
    await supervisor.stop();
  });
});
