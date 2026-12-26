// Delivery events from the mail provider (issue #539, Email plan §3.3).
//
// API side: POST /webhooks/mail/<provider> checks the provider's signature and hands the events to the worker
// through ludy_kernel.mail_event_enqueue(), without parsing anything further and without a tenant context. A forged,
// stale or malformed delivery is refused and stored nowhere.
//
// Worker side: one job per event finds the mail by the provider's message id (the org comes from the stored mail,
// never from the payload) and records the event with kernel.mail.event.record in that org's system context. An event
// for a mail Ludy does not know is dropped.
import { sql } from 'kysely';
import type { Db } from '@ludy/db';
import type { MailEvent, MailProvider, WebhookRequest } from '@ludy/mail';
import { WebhookRejected } from '@ludy/mail';
import type { Runtime } from '@ludy/kernel-runtime';

// A webhook delivery carries one event (or one SNS notification envelope); this bounds what the API reads before checking its signature.
export const MAX_MAIL_WEBHOOK_BYTES = 512 * 1024;

const CAPACITY_RETRY_AFTER_SECONDS = 5;

export type MailWebhookOutcome =
  | { status: 202; queued: number }
  | { status: 200; queued: 0 }
  | { status: 401; code: 'WEBHOOK_SIGNATURE' }
  | { status: 400; code: 'WEBHOOK_MALFORMED' }
  | { status: 503; code: 'WEBHOOK_CAPACITY'; retryAfterSeconds: number };

export async function acceptMailWebhook(runtime: Runtime, provider: MailProvider, request: WebhookRequest, now: number = Date.now()): Promise<MailWebhookOutcome> {
  if (!provider.parseWebhook) throw new Error('the provider has no webhooks');
  let events: MailEvent[];
  try {
    events = await provider.parseWebhook(request, now);
  } catch (error) {
    if (!(error instanceof WebhookRejected)) throw error;
    if (error.reason === 'malformed') return { status: 400, code: 'WEBHOOK_MALFORMED' };
    if (error.reason === 'capacity') return { status: 503, code: 'WEBHOOK_CAPACITY', retryAfterSeconds: CAPACITY_RETRY_AFTER_SECONDS };
    return { status: 401, code: 'WEBHOOK_SIGNATURE' };
  }
  // An event type Ludy does not record: acknowledged, so the provider stops retrying it.
  if (events.length === 0) return { status: 200, queued: 0 };
  const queued = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ queued: number }>`
      SELECT ludy_kernel.mail_event_enqueue(${provider.name}, ${JSON.stringify(events)}::jsonb) AS queued`.execute(db);
    return Number(rows[0]?.queued ?? 0);
  });
  return { status: 202, queued };
}

export interface MailEventJob {
  provider: string;
  providerEventId: string;
  providerMessageId: string;
  kind: MailEvent['kind'];
  occurredAt: string;
  detail: Record<string, string>;
  // Set for per-org BYO provider webhooks (#11940): the resolved mail_message.org_id must match,
  // preventing Org A's webhook from ever affecting Org B's messages or suppressions.
  expectedOrgId?: string;
}

export interface MailEventRow {
  seq: string;
  provider: string;
  provider_event_id: string;
  provider_message_id: string;
  kind: MailEvent['kind'];
  occurred_at: Date;
  detail: Record<string, string>;
}

export interface OrgMailEventRow extends MailEventRow {
  org_id: string;
}

export function mailEventJob(row: MailEventRow, expectedOrgId?: string): MailEventJob {
  return {
    provider: row.provider,
    providerEventId: row.provider_event_id,
    providerMessageId: row.provider_message_id,
    kind: row.kind,
    occurredAt: row.occurred_at.toISOString(),
    detail: row.detail,
    ...(expectedOrgId ? { expectedOrgId } : {}),
  };
}

export type MailEventResult = { recorded: boolean; status: string; suppressed: 'all' | 'marketing' | null } | { dropped: 'UNKNOWN_MESSAGE' };

export async function processMailEvent(deps: { runtime: Runtime; workerDb: Db }, job: MailEventJob): Promise<MailEventResult> {
  const { rows } = await sql<{ org_id: string; message_id: string }>`
    SELECT org_id, message_id FROM ludy_kernel.mail_message_by_provider_id(${job.provider}, ${job.providerMessageId})`.execute(deps.workerDb);
  const mail = rows[0];
  if (!mail) return { dropped: 'UNKNOWN_MESSAGE' };
  if (job.expectedOrgId && mail.org_id !== job.expectedOrgId) return { dropped: 'UNKNOWN_MESSAGE' };
  const recorded = await deps.runtime.execute<MailEventResult>(
    'kernel.mail.event.record',
    {
      messageId: mail.message_id,
      provider: job.provider,
      providerEventId: job.providerEventId,
      kind: job.kind,
      occurredAt: job.occurredAt,
      detail: job.detail,
    },
    { actor: { type: 'system', component: 'kernel.mail' }, orgId: mail.org_id },
  );
  if (
    deps.runtime.installed('email') &&
    'recorded' in recorded &&
    recorded.recorded &&
    (job.kind === 'delivered' || job.kind === 'bounce_hard' || job.kind === 'bounce_soft' || job.kind === 'complaint')
  ) {
    await deps.runtime
      .execute(
        'email.campaign.event_settled',
        { mailMessageId: mail.message_id, kind: job.kind },
        { actor: { type: 'system', component: 'kernel.mail' }, orgId: mail.org_id },
      )
      .catch((error: unknown) => console.error(`[email.campaign] event_settled ${mail.message_id.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}`));
    await deps.runtime
      .execute(
        'email.webhook.enqueue_mail_event',
        { messageId: mail.message_id, kind: job.kind, occurredAt: job.occurredAt },
        { actor: { type: 'system', component: 'kernel.mail' }, orgId: mail.org_id },
      )
      .catch((error: unknown) => console.error(`[email.webhook] enqueue_mail_event ${mail.message_id.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}`));
    if (job.kind === 'delivered' || job.kind === 'bounce_hard' || job.kind === 'complaint') {
      await deps.runtime
        .execute(
          'email.api_guard.evaluate',
          { messageId: mail.message_id, kind: job.kind },
          { actor: { type: 'system', component: 'kernel.mail' }, orgId: mail.org_id },
        )
        .catch((error: unknown) => console.error(`[email.api_guard] evaluate ${mail.message_id.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}`));
    }
  }
  if (
    deps.runtime.installed('hr') &&
    'recorded' in recorded &&
    recorded.recorded &&
    (job.kind === 'delivered' || job.kind === 'bounce_hard')
  ) {
    await deps.runtime
      .execute(
        'hr.recruiting.email_settle',
        {
          mailId: mail.message_id,
          outcome: job.kind === 'delivered' ? 'delivered' : 'bounced',
          ...(job.kind === 'bounce_hard' ? { failureReason: 'HARD_BOUNCE' } : {}),
        },
        { actor: { type: 'system', component: 'kernel.mail' }, orgId: mail.org_id },
      )
      .catch((error: unknown) => console.error(`[hr.recruiting.email] event_settled ${mail.message_id.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}`));
  }
  return recorded;
}
