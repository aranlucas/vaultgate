import { describe, expect, it } from 'vitest';

import { unwrapOk } from '../test-support/result.ts';

import { describeConfig, loadConfig } from './index.ts';

const KEY_BYTES = Buffer.alloc(32, 1);
const REQUIRED = {
  VAULTGATE_PUBLIC_URL: 'https://vault.example.com',
  VAULTGATE_SECRET_KEY: KEY_BYTES.toString('base64'),
  VAULTGATE_BW_PASSWORD: 'master-password',
  VAULTGATE_BW_CLIENT_ID: 'user.abc',
  VAULTGATE_BW_CLIENT_SECRET: 'client-secret',
};

describe('describeConfig', () => {
  it('replaces every secret with a set/unset marker and keeps everything else', () => {
    const { config } = unwrapOk(loadConfig(REQUIRED));
    const description = describeConfig(config);
    expect(description['secrets']).toStrictEqual({
      secretKey: '[set]',
      masterPassword: '[set]',
      clientSecret: '[set]',
      bootstrapToken: '[unset]',
    });
    expect(description['publicUrl']).toBe('https://vault.example.com');
    const serialised = JSON.stringify(description);
    for (const secret of ['master-password', 'client-secret', KEY_BYTES.toString('base64')]) {
      expect(serialised).not.toContain(secret);
    }
  });

  it('marks a present bootstrap token as set', () => {
    const { config } = unwrapOk(
      loadConfig({
        ...REQUIRED,
        VAULTGATE_BOOTSTRAP_TOKEN: 'bootstrap-token-of-sixteen',
      }),
    );
    expect(describeConfig(config)['secrets']).toMatchObject({ bootstrapToken: '[set]' });
  });
});
