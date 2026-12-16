import {
  clearSessionCookie,
  clearStateCookie,
  field,
  type Form,
  type IdentityContext,
  type IdentityEnvironment,
  readForm,
  readState,
  setSessionCookie,
  setStateCookie,
} from './browser.ts';
import { generateCsrfToken } from './csrf.ts';
import { accountSubject, ipSubject } from './login-throttle.ts';
import { LOGIN_FAILURE_MESSAGE, renderSecondStep } from './pages/login.ts';
import { safeNextPath } from './provider.ts';
import { hashRecoveryCode } from './recovery-codes.ts';
import { verifyTotp } from './totp.ts';

import type { AuditDetails } from '../audit/event.ts';
import type { OperatorRecord } from './repositories/operators.ts';
import type { IdentityServices } from './services.ts';
import type { BrowserState } from './state-cookie.ts';
import type { Hono } from 'hono';

const TOTP_SHAPE = /^\d{6}$/;

/**
An anonymous form must carry a valid state cookie and its synchroniser token (ID-12, ID-18).
*/
function requireState(
  context: IdentityContext,
  services: IdentityServices,
  form: Form,
): BrowserState | Response {
  const state = readState(context, services);
  return state === undefined
    ? services.guards.deny(context, 'missing browser state')
    : (services.guards.stateChange(context, form, state.csrfToken) ?? state);
}

function subjectsFor(
  services: IdentityServices,
  context: IdentityContext,
  operator: OperatorRecord,
) {
  return [ipSubject(services.guards.clientInfo(context).ip), accountSubject(operator)];
}

function emailDetail(operator: OperatorRecord): AuditDetails {
  return operator.email === undefined ? {} : { email: operator.email };
}

function recordFailure(
  services: IdentityServices,
  context: IdentityContext,
  subjects: readonly string[],
  operator: OperatorRecord,
): void {
  services.throttle.record(subjects, false);
  services.audit.record({
    category: 'identity',
    action: 'login.failed',
    outcome: 'failure',
    ip: services.guards.clientInfo(context).ip,
    requestId: context.get('requestId'),
    details: { step: 'second-factor', ...emailDetail(operator) },
  });
}

/**
TOTP for six digits, otherwise a recovery code; returns which one succeeded (ID-10, ID-11).
*/
export function verifySecondFactor(
  services: IdentityServices,
  operator: OperatorRecord,
  code: string,
): 'totp' | 'recovery' | undefined {
  const { stores, totpBox, clock } = services;
  const trimmed = code.trim();
  if (TOTP_SHAPE.test(trimmed)) {
    const ciphertext = operator.totpSecretCiphertext ?? '';
    const secret = totpBox.open(ciphertext);
    if (secret === undefined) {
      return undefined;
    }
    const step = verifyTotp({
      secret,
      code: trimmed,
      nowMs: clock(),
      lastStep: operator.totpLastStep,
    });
    if (step === undefined) {
      return undefined;
    }
    return stores.operators.consumeTotpStep(operator.id, ciphertext, step) ? 'totp' : undefined;
  }
  const wasConsumed = stores.recoveryCodes.consume(operator.id, hashRecoveryCode(trimmed), clock());
  return wasConsumed ? 'recovery' : undefined;
}

async function secondStep(context: IdentityContext, services: IdentityServices): Promise<Response> {
  const form = await readForm(context);
  const state = requireState(context, services, form);
  if (state instanceof Response) {
    return state;
  }
  const binding = context.get('binding');
  const operator = services.stores.operators.findAny();
  if (!binding || !operator || state.setupSecret || state.binding !== binding)
    return services.guards.deny(context, 'shared sign-in required');
  const next = safeNextPath(form.get('next'), services.homePath);
  const subjects = subjectsFor(services, context, operator);
  await services.delay(services.throttle.delayFor(subjects));
  const method = verifySecondFactor(services, operator, field(form, 'code'));
  if (method === undefined) {
    recordFailure(services, context, subjects, operator);
    const view = { csrfToken: state.csrfToken, next, error: LOGIN_FAILURE_MESSAGE };
    return context.html(renderSecondStep(view), 401);
  }
  services.throttle.record(subjects, true);
  const previous = context.get('session');
  if (previous !== undefined) {
    services.sessions.end(previous.idHash);
  }
  const client = services.guards.clientInfo(context);
  const started = services.sessions.start(operator.id, client, binding);
  setSessionCookie(context, services, started.id);
  clearStateCookie(context, services);
  services.audit.record({
    category: 'identity',
    action: 'login.succeeded',
    outcome: 'ok',
    operatorId: operator.id,
    ip: client.ip,
    requestId: context.get('requestId'),
    details: { method, ...emailDetail(operator) },
  });
  return context.redirect(next, 303);
}

export function registerLoginRoutes(
  app: Hono<IdentityEnvironment>,
  services: IdentityServices,
): void {
  app.get('/login', (context) => {
    const next = safeNextPath(context.req.query('next'), services.homePath);
    if (context.get('session') !== undefined) {
      return context.redirect(next, 303);
    }
    const binding = context.get('binding');
    if (!binding) return services.shared.start('/login?next=' + encodeURIComponent(next));
    const csrfToken = generateCsrfToken(services.random);
    setStateCookie(context, services, { csrfToken, binding });
    return context.html(renderSecondStep({ csrfToken, next, error: undefined }));
  });

  app.post('/login/verify', (context) => secondStep(context, services));

  app.post('/logout', async (context) => {
    const session = context.get('session');
    if (session === undefined) {
      return context.redirect('/login', 303);
    }
    const denied = services.guards.stateChange(context, await readForm(context), session.csrfToken);
    if (denied !== undefined) {
      return denied;
    }
    services.sessions.end(session.idHash);
    clearSessionCookie(context, services);
    await services.shared.logout(context.req.raw.headers);
    services.audit.record({
      category: 'identity',
      action: 'logout',
      outcome: 'ok',
      operatorId: session.operatorId,
      ip: services.guards.clientInfo(context).ip,
      requestId: context.get('requestId'),
    });
    return context.redirect('/login', 303);
  });
}
