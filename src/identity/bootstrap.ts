import { createHash } from 'node:crypto';

import { type Clock, MS_PER_MINUTE } from './primitives.ts';

import type { Logger } from '../logger.ts';
import type { BootstrapTokensStore } from './repositories/bootstrap-tokens.ts';
import type { OperatorsStore } from './repositories/operators.ts';

const BOOTSTRAP_TOKEN_TTL_MS = 30 * MS_PER_MINUTE;

export interface BootstrapDependencies {
  readonly operators: OperatorsStore;
  readonly bootstrapTokens: BootstrapTokensStore;
  readonly publicUrl: string;
  readonly presetToken: string | undefined;
  readonly logger: Logger;

  readonly clock: Clock;
}

export interface Bootstrap {
  /**
  Requires an out-of-band setup token for initial enrolment (ID-1, ID-2).
  */
  ensureToken(): void;
  isTokenUsable(token: string | undefined): boolean;
  consumeToken(token: string): boolean;
  hasOperator(): boolean;
}

export function hashBootstrapToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function createBootstrap(dependencies: BootstrapDependencies): Bootstrap {
  const { operators, bootstrapTokens, publicUrl, presetToken, logger, clock } = dependencies;
  const minted = { done: false };
  return {
    ensureToken: () => {
      if (minted.done || operators.count() > 0) {
        return;
      }
      if (!presetToken) throw new Error('Set VAULTGATE_BOOTSTRAP_TOKEN for initial enrolment');
      bootstrapTokens.replaceOutstanding(
        hashBootstrapToken(presetToken),
        clock() + BOOTSTRAP_TOKEN_TTL_MS,
      );
      minted.done = true;
      logger.info(`Open ${publicUrl}/setup to create the operator account`);
    },
    isTokenUsable: (token) =>
      token !== undefined && bootstrapTokens.isUsable(hashBootstrapToken(token), clock()),
    consumeToken: (token) => bootstrapTokens.consume(hashBootstrapToken(token), clock()),
    hasOperator: () => operators.count() > 0,
  };
}
