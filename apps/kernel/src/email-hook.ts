// SPDX-License-Identifier: AGPL-3.0-only
// Outbound HMAC webhook secret sealing, minute sweep, and delivery worker for External Email API v1.1 Slice 3 (#10370).
//
// - Secret generation & sealing: makeEmailWebhookSecret runs at the HTTP RPC edge before Runtime.execute(), minting a
//   32-byte random `whsec_<base64url>` secret and a public `whk_<8 hex>` hint, and sealing the secret through
//   CredentialBroker bound to (orgId, 'email-webhook', endpointId). Plaintext secrets never enter Runtime.execute(),
//   the database, audit_event, outbox_event, or idempotency_key.
// - Two-stage delivery: runEmailHookSweep (egress: 'none') reads queued/stale/expired rows via ludy_email.webhook_open,
//   skips orgs where Email is switched off, and hands singleton jobs to email-hook-deliver; runEmailHookDelivery
//   (egress: ['tenant_url']) opens the active and 24-hour grace-window secrets via ludy_worker-only definers,
//   re-validates the PII-minimal payload through emailWebhookBody, and calls postSigned from mcp-wake.ts.
// - Isolation boundary: mail-backed events are strictly restricted to mail_message.source = 'email.api_v1' at SQL
//   enqueue time and re-checked here as defense in depth before any secret is opened or any network call is made.
import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import {
  emailWebhookBody,
  type EmailHookDeliveryRow,
  type EmailHookTargetRow,
  type EmailWebhookSealedCredential,
} from '@ludy/kernel-contract';
import { DomainError, type CredentialBroker, type Runtime } from '@ludy/kernel-runtime';
import { postSigned, type WakeDeps, type WakeJob, type WakeResult } from './mcp-wake.ts';

export const EMAIL_WEBHOOK_PROVIDER = 'email-webhook';
export const EMAIL_HOOK_SWEEP_CRON = '* * * * *';
export const EMAIL_HOOK_SWEEP_EXPIRE_SECONDS = 120;

const PER_PASS = 200;
const ACTOR = { type: 'system' as const, component: 'email.hook' };
const ALLOWED_MAIL_SOURCE = 'email.api_v1';

const codeOf = (error: unknown): string =>
  error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error';

export type EmailHookJob = WakeJob;
export type EmailHookDeps = WakeDeps & { runtime: Runtime };

export interface MadeEmailWebhookSecret {
  secret: string;
  credential: EmailWebhookSealedCredential;
}

export function makeEmailWebhookSecret(
  broker: CredentialBroker,
  orgId: string,
  endpointId: string,
): MadeEmailWebhookSecret {
  if (broker.id === 'none') {
    throw new DomainError(
      'BROKER_NOT_CONFIGURED',
      503,
      'Chưa cấu hình khóa mã hóa thông tin kết nối (CREDENTIAL_KEY)',
    );
  }
  const secret = `whsec_${randomBytes(32).toString('base64url')}`;
  const sealed = broker.seal(secret, {
    orgId,
    provider: EMAIL_WEBHOOK_PROVIDER,
    externalAccountId: endpointId,
  });
  return {
    secret,
    credential: {
      keyId: sealed.keyId,
      secretEnvelope: sealed.envelope.toString('base64'),
      secretHint: `whk_${randomBytes(4).toString('hex')}`,
    },
  };
}

export interface EmailHookSweepDeps {
  runtime: Runtime;
  workerDb: Db;
  send: (job: EmailHookJob) => Promise<unknown>;
}

export async function runEmailHookSweep(
  deps: EmailHookSweepDeps,
): Promise<{ handedOver: number; expired: number; failures: number }> {
  const done = { handedOver: 0, expired: 0, failures: 0 };
  const open = await sql<{ org_id: string; id: string; kind: 'send' | 'expire' }>`
    SELECT org_id, id, kind FROM ludy_email.webhook_open(${PER_PASS}::int)
  `.execute(deps.workerDb);
  for (const row of open.rows) {
    const ctx = { actor: ACTOR, orgId: row.org_id };
    try {
      if (row.kind === 'expire') {
        await deps.runtime.execute('email.hook.record', { id: row.id, outcome: 'expired' }, ctx);
        done.expired += 1;
      } else {
        if (!(await deps.runtime.appOn(row.org_id, 'email'))) continue;
        await deps.send({ orgId: row.org_id, id: row.id });
        await deps.runtime.execute('email.hook.queued', { id: row.id }, ctx);
        done.handedOver += 1;
      }
    } catch (error) {
      done.failures += 1;
      console.warn(`[email-hook-sweep] delivery ${row.id.slice(0, 8)}`, codeOf(error));
    }
  }
  return done;
}

export async function runEmailHookDelivery(
  deps: EmailHookDeps,
  job: EmailHookJob,
  attempt: { retryCount: number; retryLimit: number },
): Promise<WakeResult> {
  const ctx = { actor: ACTOR, orgId: job.orgId };
  // If Email was switched off after the sweep queued this job, drop without running non-runsWhenOff queries.
  if (!(await deps.runtime.appOn(job.orgId, 'email', { fresh: true }))) {
    await deps.runtime.execute('email.hook.record', { id: job.id, outcome: 'dropped' }, ctx);
    return 'dropped';
  }

  const delivery = await deps.runtime.query<EmailHookDeliveryRow | null>(
    'email.hook.delivery',
    { id: job.id },
    ctx,
  );
  if (!delivery || delivery.status !== 'queued') return 'skipped';

  // Defense in depth: mail-backed webhook events must belong strictly to External Email API v1 sends.
  if (delivery.messageId !== null && delivery.messageSource !== ALLOWED_MAIL_SOURCE) {
    await deps.runtime.execute('email.hook.record', { id: job.id, outcome: 'dropped' }, ctx);
    return 'dropped';
  }
  if (!delivery.payload) {
    await deps.runtime.execute('email.hook.record', { id: job.id, outcome: 'dropped' }, ctx);
    return 'dropped';
  }

  const target = await deps.runtime.query<EmailHookTargetRow | null>(
    'email.hook.target',
    { endpointId: delivery.endpointId },
    ctx,
  );
  if (!target) {
    await deps.runtime.execute('email.hook.record', { id: job.id, outcome: 'dropped' }, ctx);
    return 'dropped';
  }

  let status: number | null = null;
  try {
    const binding = {
      orgId: job.orgId,
      provider: EMAIL_WEBHOOK_PROVIDER,
      externalAccountId: target.id,
    };
    const open = (sealed: { keyId: string; envelope: string }) =>
      deps.broker.open({ keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') }, binding);
    const secrets = [open(target.sealed), ...(target.previous ? [open(target.previous)] : [])];
    const message = emailWebhookBody(delivery.payload);
    status = await postSigned(deps, { url: target.url, eventId: job.id, message, secrets });
  } catch (error) {
    console.warn(`[email-hook] ${job.id.slice(0, 8)} not delivered`, codeOf(error));
  }

  if (status !== null && status >= 200 && status < 300) {
    await deps.runtime.execute('email.hook.record', { id: job.id, outcome: 'sent', code: status }, ctx);
    return 'sent';
  }

  const last = attempt.retryCount >= attempt.retryLimit;
  await deps.runtime.execute(
    'email.hook.record',
    {
      id: job.id,
      outcome: last ? 'failed' : 'retry',
      ...(status !== null && status >= 100 && status <= 599 ? { code: status } : {}),
    },
    ctx,
  );
  if (last) return 'failed';
  throw new Error(`email webhook ${job.id.slice(0, 8)} not delivered (attempt ${attempt.retryCount + 1})`);
}
