import { betterAuth } from 'better-auth';
import { getMigrations } from 'better-auth/db/migration';
import { genericOAuth } from 'better-auth/plugins';
import { decodeJwt, decodeProtectedHeader } from 'jose';
import { z } from 'zod';

import type { DatabaseSync } from 'node:sqlite';

const issuer = 'https://auth.aranlucas.workers.dev/api/auth';
const scopes = ['openid', 'profile', 'email'];
const providerId = 'sidequest';

export interface SharedAuth {
  binding(headers: Headers): Promise<string | undefined>;
  start(next: string): Promise<Response>;
  callback(request: Request): Promise<Response>;
  logout(headers: Headers): Promise<void>;
}

// v1 has one operator. Bind the installation once, preserving its operator ID and grants.
export function bindOperator(database: DatabaseSync, subject: string): void {
  if (database.prepare('SELECT 1 FROM operators LIMIT 1 OFFSET 1').get())
    throw new Error('Expected a single operator');
  database.prepare('INSERT OR IGNORE INTO shared_operator(slot,subject) VALUES(1,?)').run(subject);
  if (!database.prepare('SELECT 1 FROM shared_operator WHERE slot=1 AND subject=?').get(subject))
    throw new Error('VAULTGATE_OPERATOR_SUB conflicts with the existing operator');
}

const profileSchema = z.object({
  sub: z.string(),
  email: z.string().nullish(),
  email_verified: z.boolean().optional(),
  name: z.string().nullish(),
});

async function profile(accessToken: string, sub: string) {
  const response = await fetch(issuer + '/oauth2/userinfo', {
    headers: { authorization: 'Bearer ' + accessToken },
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) return null;
  const info = profileSchema.safeParse(await response.json());
  if (!info.success || info.data.sub !== sub) return null;
  return {
    id: sub,
    sub,
    email: info.data.email ?? sub + '@users.sidequest.invalid',
    emailVerified: info.data.email_verified === true,
    name: info.data.name ?? 'Operator',
  };
}

interface SharedSettings {
  readonly sub: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly secret: string;
}
export function sharedSettings(environment: NodeJS.ProcessEnv): SharedSettings {
  const sub = environment['VAULTGATE_OPERATOR_SUB']?.trim();
  const clientId = environment['BETTER_AUTH_CLIENT_ID']?.trim();
  const clientSecret = environment['BETTER_AUTH_CLIENT_SECRET']?.trim();
  const secret = environment['BETTER_AUTH_SECRET'];
  if (
    !sub ||
    !clientId ||
    !clientSecret ||
    !secret ||
    /[\s,]/.test(sub) ||
    secret.trim().length < 32
  )
    throw new Error(
      'Set one VAULTGATE_OPERATOR_SUB, BETTER_AUTH_CLIENT_ID, BETTER_AUTH_CLIENT_SECRET and a random BETTER_AUTH_SECRET (32+ characters)',
    );

  return { sub, clientId, clientSecret, secret };
}

function sidequest({ sub, clientId, clientSecret }: SharedSettings) {
  return genericOAuth({
    config: [
      {
        providerId,
        clientId,
        clientSecret,
        authentication: 'basic',
        discoveryUrl: issuer + '/.well-known/openid-configuration',
        scopes,
        pkce: true,
        requireIdTokenVerification: true,
        disableProviderLogout: true,
        // Better Auth verifies signature, audience and nonce before this hook. Never fall back to UserInfo alone.
        getUserInfo: async ({ idToken, accessToken, scopes: granted }) => {
          if (
            !idToken ||
            !accessToken ||
            decodeProtectedHeader(idToken).alg !== 'RS256' ||
            scopes.some((scope) => !granted?.includes(scope))
          )
            return null;
          const claims = decodeJwt(idToken);
          return claims.iss !== issuer ||
            claims.sub !== sub ||
            typeof claims.exp !== 'number' ||
            claims.exp <= Date.now() / 1000
            ? null
            : profile(accessToken, sub);
        },
      },
    ],
  });
}

export async function createSharedAuth(
  database: DatabaseSync,
  baseURL: string,
  settings: SharedSettings,
): Promise<SharedAuth> {
  const { secret, sub } = settings;
  const auth = betterAuth({
    database,
    baseURL,
    secret,
    logger: { disabled: true },
    account: { accountLinking: { enabled: false }, encryptOAuthTokens: true },
    session: { disableSessionRefresh: true },
    plugins: [sidequest(settings)],
  });
  const context = await auth.$context;
  const metadata = context.socialProviders.find((p) => p.id === providerId)?.idToken;
  if (
    !metadata ||
    !('issuer' in metadata) ||
    metadata.issuer !== issuer ||
    metadata.algorithms?.length !== 1 ||
    metadata.algorithms[0] !== 'RS256'
  )
    throw new Error('Unexpected Sidequest discovery issuer or signing algorithm');
  const migrations = await getMigrations(auth.options);
  await migrations.runMigrations();
  bindOperator(database, sub);
  return {
    async binding(headers) {
      const current = await auth.api.getSession({ headers });
      if (!current) return;
      const account = database
        .prepare('SELECT 1 FROM account WHERE userId=? AND providerId=? AND accountId=?')
        .get(current.user.id, providerId, sub);
      return account ? JSON.stringify([sub, current.session.id]) : undefined;
    },
    async start(next) {
      const result = await auth.api.signInSocial({
        body: { provider: providerId, callbackURL: new URL(next, baseURL).href },
        asResponse: true,
      });
      // The server API returns 200 with Location on success. Turn it into a browser redirect.
      result.headers.set('Cache-Control', 'no-store');
      return new Response(null, { status: 303, headers: result.headers });
    },
    callback: (request) => auth.handler(request),
    async logout(headers) {
      await auth.api.signOut({ headers });
    },
  };
}
