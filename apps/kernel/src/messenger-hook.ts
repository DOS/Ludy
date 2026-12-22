// SPDX-License-Identifier: AGPL-3.0-only
// Outbound HMAC webhook secret sealing, minute sweep, and delivery worker for Ludy Messenger Pillar 2 (#11757).
//
// - Secret generation & sealing: makeMessengerOutgoingWebhookSecret runs at the HTTP RPC edge before Runtime.execute(),
//   minting a 32-byte random `whsec_<base64url>` secret and a public `whk_<8 hex>` hint, and sealing the secret through
//   CredentialBroker bound to (orgId, 'messenger-webhook', webhookId). Plaintext secrets never enter Runtime.execute(),
//   the database, audit_event, outbox_event, or idempotency_key.
// - Two-stage delivery: runMessengerHookSweep (egress: 'none') reads queued/stale/expired rows via
//   ludy_messenger.outgoing_webhook_open, skips orgs where Messenger is switched off, and hands singleton jobs to
//   messenger-hook-deliver; runMessengerHookDelivery (egress: ['tenant_url']) opens active + 24h grace secrets via
//   ludy_worker-only definers, re-validates the canonical payload through messengerWebhookBody, and calls postSigned
//   from mcp-wake.ts (SSRF-safe egressFetch + HMAC-SHA256 webhook signature header).
import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import {
  messengerWebhookBody,
  type MessengerHookDeliveryRow,
  type MessengerHookTargetRow,
  type MessengerWebhookSealedCredential,
} from '@ludy/kernel-contract';
import { DomainError, type CredentialBroker, type Runtime } from '@ludy/kernel-runtime';
import { postSigned, type WakeDeps, type WakeJob, type WakeResult } from './mcp-wake.ts';

export const MESSENGER_WEBHOOK_PROVIDER = 'messenger-webhook';
export const MESSENGER_HOOK_SWEEP_CRON = '* * * * *';
export const MESSENGER_HOOK_SWEEP_EXPIRE_SECONDS = 120;

const PER_PASS = 200;
const ACTOR = { type: 'system' as const, component: 'messenger.hook' };

const codeOf = (error: unknown): string =>
  error instanceof DomainError ? error.code : error instanceof Error ? error.name : 'error';

export type MessengerHookJob = WakeJob;
export type MessengerHookDeps = WakeDeps & { runtime: Runtime };

export interface MadeMessengerWebhookSecret {
  secret: string;
  credential: MessengerWebhookSealedCredential;
}

export function makeMessengerOutgoingWebhookSecret(
  broker: CredentialBroker,
  orgId: string,
  webhookId: string,
): MadeMessengerWebhookSecret {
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
    provider: MESSENGER_WEBHOOK_PROVIDER,
    externalAccountId: webhookId,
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

export interface MessengerHookSweepDeps {
  runtime: Runtime;
  workerDb: Db;
  send: (job: MessengerHookJob) => Promise<unknown>;
}

export async function runMessengerHookSweep(
  deps: MessengerHookSweepDeps,
): Promise<{ handedOver: number; expired: number; failures: number }> {
  const done = { handedOver: 0, expired: 0, failures: 0 };
  const open = await sql<{ org_id: string; id: string; kind: 'send' | 'expire' }>`
    SELECT org_id, id, kind FROM ludy_messenger.outgoing_webhook_open(${PER_PASS}::int)
  `.execute(deps.workerDb);
  for (const row of open.rows) {
    const ctx = { actor: ACTOR, orgId: row.org_id };
    try {
      if (row.kind === 'expire') {
        await deps.runtime.execute('messenger.hook.record', { id: row.id, outcome: 'expired' }, ctx);
        done.expired += 1;
      } else {
        if (!(await deps.runtime.appOn(row.org_id, 'messenger'))) continue;
        await deps.send({ orgId: row.org_id, id: row.id });
        await deps.runtime.execute('messenger.hook.queued', { id: row.id }, ctx);
        done.handedOver += 1;
      }
    } catch (error) {
      done.failures += 1;
      console.warn(`[messenger-hook-sweep] delivery ${row.id.slice(0, 8)}`, codeOf(error));
    }
  }
  return done;
}

export async function runMessengerHookDelivery(
  deps: MessengerHookDeps,
  job: MessengerHookJob,
  attempt: { retryCount: number; retryLimit: number },
): Promise<WakeResult> {
  const ctx = { actor: ACTOR, orgId: job.orgId };
  if (!(await deps.runtime.appOn(job.orgId, 'messenger', { fresh: true }))) {
    await deps.runtime.execute('messenger.hook.record', { id: job.id, outcome: 'dropped' }, ctx);
    return 'dropped';
  }

  const delivery = await deps.runtime.query<MessengerHookDeliveryRow | null>(
    'messenger.hook.delivery',
    { id: job.id },
    ctx,
  );
  if (!delivery || delivery.status !== 'queued') return 'skipped';

  if (!delivery.payload) {
    await deps.runtime.execute('messenger.hook.record', { id: job.id, outcome: 'dropped' }, ctx);
    return 'dropped';
  }

  const target = await deps.runtime.query<MessengerHookTargetRow | null>(
    'messenger.hook.target',
    { webhookId: delivery.webhookId },
    ctx,
  );
  if (!target) {
    await deps.runtime.execute('messenger.hook.record', { id: job.id, outcome: 'dropped' }, ctx);
    return 'dropped';
  }

  let status: number | null = null;
  try {
    const binding = {
      orgId: job.orgId,
      provider: MESSENGER_WEBHOOK_PROVIDER,
      externalAccountId: target.id,
    };
    const open = (sealed: { keyId: string; envelope: string }) =>
      deps.broker.open({ keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') }, binding);
    const secrets = [open(target.sealed), ...(target.previous ? [open(target.previous)] : [])];
    const message = messengerWebhookBody(delivery.payload);
    status = await postSigned(deps, { url: target.url, eventId: job.id, message, secrets });
  } catch (error) {
    console.warn(`[messenger-hook] ${job.id.slice(0, 8)} not delivered`, codeOf(error));
  }

  if (status !== null && status >= 200 && status < 300) {
    await deps.runtime.execute('messenger.hook.record', { id: job.id, outcome: 'sent', code: status }, ctx);
    return 'sent';
  }

  const last = attempt.retryCount >= attempt.retryLimit;
  await deps.runtime.execute(
    'messenger.hook.record',
    {
      id: job.id,
      outcome: last ? 'failed' : 'retry',
      ...(status !== null && status >= 100 && status <= 599 ? { code: status } : {}),
    },
    ctx,
  );
  if (last) return 'failed';
  throw new Error(`messenger webhook ${job.id.slice(0, 8)} not delivered (attempt ${attempt.retryCount + 1})`);
}
