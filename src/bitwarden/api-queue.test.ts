/**
 * VAULT-20: `bw serve` gets one call at a time, in arrival order, with the
 * VAULT-16 bound covering the wait; only the shutdown `/lock` skips the queue.
 */
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { ManualClock } from '../test-support/manual-clock.ts';
import { unwrapFail, unwrapOk } from '../test-support/result.ts';

import { BwServeApi, CALL_TIMEOUT_MS, TIMED_OUT_MESSAGE } from './api.ts';

const ENDPOINT = 'http://127.0.0.1:4242';
const schema = z.object({ value: z.number() });

describe('BwServeApi call queue', () => {
  it('VAULT-20 sends one call at a time, in arrival order', async () => {
    const answers: ((body: string) => void)[] = [];
    const paths: string[] = [];
    const api = new BwServeApi(
      () => ENDPOINT,
      (url) => {
        paths.push(url.slice(ENDPOINT.length));
        const { promise, resolve } = Promise.withResolvers<Response>();
        answers.push((body) => {
          resolve(new Response(body));
        });
        return promise;
      },
    );
    const first = api.call({ method: 'POST', path: '/sync', schema });
    const second = api.call({ method: 'GET', path: '/object/item/a', schema });
    const third = api.call({ method: 'GET', path: '/object/item/b', schema });
    await vi.waitFor(() => {
      expect(paths).toStrictEqual(['/sync']);
    });
    answers[0]?.('{"success":true,"data":{"value":1}}');
    expect(unwrapOk(await first)).toStrictEqual({ value: 1 });
    await vi.waitFor(() => {
      expect(paths).toStrictEqual(['/sync', '/object/item/a']);
    });
    answers[1]?.('{"success":false,"message":"Not found."}');
    expect(unwrapFail(await second).code).toBe('not_found');
    await vi.waitFor(() => {
      expect(paths).toStrictEqual(['/sync', '/object/item/a', '/object/item/b']);
    });
    answers[2]?.('{"success":true,"data":{"value":3}}');
    expect(unwrapOk(await third)).toStrictEqual({ value: 3 });
  });

  it('VAULT-20 lets the next call through after one that failed', async () => {
    let attempt = 0;
    const api = new BwServeApi(
      () => ENDPOINT,
      () => {
        attempt += 1;
        return attempt === 1
          ? Promise.reject(new Error('ECONNRESET'))
          : Promise.resolve(new Response('{"success":true,"data":{"value":2}}'));
      },
    );
    const failed = api.call({ method: 'GET', path: '/status', schema });
    const next = api.call({ method: 'GET', path: '/status', schema });
    expect(unwrapFail(await failed).code).toBe('vault_unavailable');
    expect(unwrapOk(await next)).toStrictEqual({ value: 2 });
  });

  it('VAULT-16 VAULT-20 times out a call still waiting its turn without sending it', async () => {
    const clock = new ManualClock();
    const paths: string[] = [];
    // A child so stuck that it ignores the abort: the call ahead never leaves the queue.
    const { promise: never, resolve: finallyAnswer } = Promise.withResolvers<Response>();
    const api = new BwServeApi(
      () => ENDPOINT,
      (url) => {
        paths.push(url.slice(ENDPOINT.length));
        return never;
      },
      clock,
    );
    const stuck = api.call({ method: 'POST', path: '/sync', schema });
    const waiting = api.call({ method: 'GET', path: '/object/item/a', schema });
    await clock.advance(CALL_TIMEOUT_MS);
    const error = unwrapFail(await waiting);
    expect(error.code).toBe('vault_unavailable');
    expect(error.message).toBe(TIMED_OUT_MESSAGE);
    expect(paths).toStrictEqual(['/sync']);
    finallyAnswer(new Response('{"success":true,"data":{"value":1}}'));
    expect(unwrapOk(await stuck)).toStrictEqual({ value: 1 });
    expect(clock.pending()).toBe(0);
  });

  it('VAULT-7 VAULT-20 sends an unqueued call beside one in progress', async () => {
    const paths: string[] = [];
    const { promise: held, resolve: answer } = Promise.withResolvers<Response>();
    const api = new BwServeApi(
      () => ENDPOINT,
      (url) => {
        paths.push(url.slice(ENDPOINT.length));
        return url.endsWith('/lock')
          ? Promise.resolve(new Response('{"success":true,"data":{"value":9}}'))
          : held;
      },
    );
    const syncing = api.call({ method: 'POST', path: '/sync', schema });
    await vi.waitFor(() => {
      expect(paths).toStrictEqual(['/sync']);
    });
    const locked = await api.call({ method: 'POST', path: '/lock', schema, unqueued: true });
    expect(unwrapOk(locked)).toStrictEqual({ value: 9 });
    expect(paths).toStrictEqual(['/sync', '/lock']);
    answer(new Response('{"success":true,"data":{"value":1}}'));
    expect(unwrapOk(await syncing)).toStrictEqual({ value: 1 });
  });

  it('VAULT-5 VAULT-20 reports vault_unavailable when bw serve went away while a call waited', async () => {
    let endpoint: string | undefined = ENDPOINT;
    const { promise: held, resolve: answer } = Promise.withResolvers<Response>();
    const paths: string[] = [];
    const api = new BwServeApi(
      () => endpoint,
      (url) => {
        paths.push(url);
        return held;
      },
    );
    const first = api.call({ method: 'GET', path: '/status', schema });
    const second = api.call({ method: 'GET', path: '/status', schema });
    await vi.waitFor(() => {
      expect(paths).toHaveLength(1);
    });
    endpoint = undefined;
    answer(new Response('{"success":true,"data":{"value":1}}'));
    expect(unwrapOk(await first)).toStrictEqual({ value: 1 });
    expect(unwrapFail(await second).code).toBe('vault_unavailable');
    expect(paths).toHaveLength(1);
  });
});
