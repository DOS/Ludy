// SPDX-License-Identifier: AGPL-3.0-only
// Runtime.execute() command and query handlers for External Email API v1.1 Slice 3 (#10370):
//   - Definer-only outbound HMAC webhook endpoints (ludy_email.webhook_endpoint) with owner/admin RBAC,
//     fresh MFA step-up on state-changing endpoint mutations, edge-sealed CredentialBroker secrets,
//     and 24-hour dual-secret rotation grace window.
//   - PII-minimal delivery logs (ludy_email.webhook_delivery) and system worker delivery lifecycle
//     (email.hook.{queued,record,delivery,target}) strictly scoped to mail_message.source = 'email.api_v1'
//     and API-managed contacts for email.unsubscribed.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  EMAIL_MAX_WEBHOOKS,
  mcpWakeUrlProblem,
  tableWrite,
  zEmailHookEventRef,
  zEmailHookRecordInput,
  zEmailHookTargetRef,
  zEmailWebhookCreateCommandInput,
  zEmailWebhookDeleteInput,
  zEmailWebhookDeliveriesInput,
  zEmailWebhookDeliveryRecord,
  zEmailWebhookEnqueueMailEventInput,
  zEmailWebhookListInput,
  zEmailWebhookPingInput,
  zEmailWebhookPingResult,
  zEmailWebhookRecord,
  zEmailWebhookReplayInput,
  zEmailWebhookRotateSecretCommandInput,
  zEmailWebhookUpdateInput,
  type EmailHookDeliveryRow,
  type EmailHookTargetRow,
  type EmailWebhookBounceType,
  type EmailWebhookDeliveryRecord,
  type EmailWebhookEventType,
  type EmailWebhookPingResult,
  type EmailWebhookRecord,
  type EmailWebhookReplayResult,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  hasFreshMfa,
  type CommandContext,
  type QueryContext,
} from '@ludy/kernel-runtime';
import { emailManifest } from './manifest.ts';

const EMAIL_WEBHOOK_ADMINS: readonly MemberRole[] = ['owner', 'admin'];

let emailWebhookBrokerAvailable = false;

export function setEmailWebhookBrokerAvailable(available: boolean): void {
  emailWebhookBrokerAvailable = available;
}

export function isEmailWebhookBrokerAvailable(): boolean {
  return emailWebhookBrokerAvailable;
}

export const EMAIL_WEBHOOK_DELIVERY_ENQUEUE_WRITE = tableWrite(
  emailManifest.tables,
  'ludy_email',
  'webhook_delivery',
  ['org_id', 'id', 'endpoint_id', 'message_id', 'contact_point_id', 'event_type', 'status', 'payload_json', 'replayed_from_id', 'is_replay', 'created_at'],
);

const endpointTarget = (input: { endpointId: string }) => ({ type: 'email.webhook_endpoint', id: input.endpointId });
const deliveryTarget = (input: { id: string }) => ({ type: 'email.webhook_delivery', id: input.id });

function assertWebhookAdminUser(ctx: CommandContext | QueryContext, actionLabel: string): void {
  if (ctx.actor.type !== 'user' || ctx.actor.mcp || ctx.actor.extension) {
    throw new DomainError('FORBIDDEN', 403, `Only signed-in workspace admins can ${actionLabel}`);
  }
  if (ctx.role !== 'owner' && ctx.role !== 'admin') {
    throw new DomainError('FORBIDDEN', 403, 'Only workspace owners and admins can manage email webhooks');
  }
}

function assertWebhookStepUp(ctx: CommandContext, actionLabel: string): void {
  if (ctx.actor.type === 'user' && ctx.actor.aal === 'aal2' && !hasFreshMfa(ctx.actor)) {
    throw new DomainError(
      'STEP_UP_REQUIRED',
      403,
      `Fresh two-factor authentication (MFA within 5 minutes) is required to ${actionLabel}`,
    );
  }
}

function assertWebhookSystem(ctx: CommandContext | QueryContext): void {
  if (ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Only the background worker can run email webhook delivery operations');
  }
}

function mapEmailWebhookSqlError(error: unknown): never {
  const msg = (error as { message?: unknown } | null)?.message;
  switch (msg) {
    case 'NO_CONTEXT':
    case 'EMAIL_WEBHOOK_FORBIDDEN':
    case 'EMAIL_FORBIDDEN':
      throw new DomainError('FORBIDDEN', 403, 'Only workspace owners and admins can manage email webhooks');
    case 'EMAIL_APP_DISABLED':
      throw new DomainError('MODULE_OFF', 404, 'Ứng dụng email đã được tắt cho công ty này', { module: 'email' });
    case 'EMAIL_WEBHOOK_NOT_FOUND':
      throw new DomainError('EMAIL_WEBHOOK_NOT_FOUND', 404, 'Email webhook endpoint not found');
    case 'EMAIL_WEBHOOK_DELIVERY_NOT_FOUND':
      throw new DomainError('EMAIL_WEBHOOK_DELIVERY_NOT_FOUND', 404, 'Email webhook delivery not found');
    case 'EMAIL_WEBHOOK_DISABLED':
      throw new DomainError('EMAIL_WEBHOOK_DISABLED', 409, 'Email webhook endpoint is currently disabled');
    case 'EMAIL_WEBHOOK_REPLAY_NOT_FAILED':
      throw new DomainError(
        'EMAIL_WEBHOOK_REPLAY_NOT_FAILED',
        409,
        'Only failed webhook deliveries can be replayed',
      );
    case 'EMAIL_WEBHOOK_REPLAY_NO_PAYLOAD':
      throw new DomainError(
        'EMAIL_WEBHOOK_REPLAY_NO_PAYLOAD',
        422,
        'This delivery no longer has a stored payload to replay',
      );
    case 'EMAIL_WEBHOOK_REPLAY_PENDING':
      throw new DomainError(
        'EMAIL_WEBHOOK_REPLAY_PENDING',
        409,
        'This failed delivery already has a queued or sent replay',
      );
    case 'EMAIL_WEBHOOK_REPLAY_RATE_LIMITED':
      throw new DomainError(
        'EMAIL_WEBHOOK_REPLAY_RATE_LIMITED',
        429,
        'Webhook replays are limited to 10 per minute and 100 per hour per workspace',
      );
    case 'EMAIL_WEBHOOKS_MAX':
      throw new DomainError(
        'EMAIL_WEBHOOKS_MAX',
        422,
        `Workspace can configure at most ${EMAIL_MAX_WEBHOOKS} email webhook endpoints`,
      );
    case 'EMAIL_WEBHOOK_PING_RATE_LIMITED':
      throw new DomainError(
        'EMAIL_WEBHOOK_PING_RATE_LIMITED',
        429,
        'Test ping can be sent at most once per minute and ten times per hour per webhook',
      );
    case 'EMAIL_WEBHOOK_INVALID':
      throw new DomainError(
        'EMAIL_WEBHOOK_INVALID',
        422,
        'Webhook URL must use HTTPS on a public domain (port 443, no credentials or IP literals)',
      );
    default:
      throw error;
  }
}

export async function enqueueEmailWebhookEvent(
  ctx: CommandContext,
  params: {
    eventType: EmailWebhookEventType;
    messageId?: string | null;
    bounceType?: EmailWebhookBounceType | null;
    occurredAt: Date;
    contactPointId?: string | null;
    topicId?: string | null;
  },
): Promise<number> {
  const { rows } = await sql<{ count: number }>`
    SELECT ludy_email.webhook_enqueue_event(
      ${params.eventType},
      ${params.messageId ?? null}::uuid,
      ${params.bounceType ?? null},
      ${params.occurredAt}::timestamptz,
      ${params.contactPointId ?? null}::uuid,
      ${params.topicId ?? null}::uuid
    ) AS count
  `
    .execute(ctx.trx)
    .catch(mapEmailWebhookSqlError);
  return rows[0]?.count ?? 0;
}

// ---------------------------------------------------------------------------
// Admin queries
// ---------------------------------------------------------------------------

const emailWebhookList = defineQuery({
  name: 'email.webhook.list',
  input: zEmailWebhookListInput,
  access: EMAIL_WEBHOOK_ADMINS,
  handler: async (ctx) => {
    assertWebhookAdminUser(ctx, 'view email webhooks');
    const { rows } = await sql<{ items: unknown }>`
      SELECT ludy_email.webhook_list() AS items
    `
      .execute(ctx.trx)
      .catch(mapEmailWebhookSqlError);
    const items = zEmailWebhookRecord.array().parse(rows[0]?.items ?? []);
    return {
      items,
      brokerAvailable: emailWebhookBrokerAvailable,
    };
  },
});

const emailWebhookDeliveries = defineQuery({
  name: 'email.webhook.deliveries',
  input: zEmailWebhookDeliveriesInput,
  access: EMAIL_WEBHOOK_ADMINS,
  handler: async (ctx, input): Promise<{ items: EmailWebhookDeliveryRecord[] }> => {
    assertWebhookAdminUser(ctx, 'view email webhook deliveries');
    const { rows } = await sql<{ items: unknown }>`
      SELECT ludy_email.webhook_deliveries_list(
        ${input.endpointId ?? null}::uuid,
        ${input.limit}::int,
        ${input.status ?? null}::text
      ) AS items
    `
      .execute(ctx.trx)
      .catch(mapEmailWebhookSqlError);
    const items = zEmailWebhookDeliveryRecord.array().parse(rows[0]?.items ?? []);
    return { items };
  },
});

// ---------------------------------------------------------------------------
// Admin commands
// ---------------------------------------------------------------------------

const emailWebhookCreate = defineCommand({
  name: 'email.webhook.create',
  input: zEmailWebhookCreateCommandInput,
  risk: 'R2',
  // Queued External Email API delivery metadata is POSTed to the receiver URL configured here by email-hook-deliver (#10370).
  sideEffect: 'external',
  access: EMAIL_WEBHOOK_ADMINS,
  target: (input) => ({ type: 'email.webhook_endpoint', id: input.id }),
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'webhook_endpoint', [
      'org_id',
      'id',
      'url',
      'events',
      'enabled',
      'key_id',
      'secret_envelope',
      'secret_hint',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<EmailWebhookRecord> => {
    assertWebhookAdminUser(ctx, 'create an email webhook');
    assertWebhookStepUp(ctx, 'create an email webhook');
    if (mcpWakeUrlProblem(input.url) !== null) {
      throw new DomainError(
        'EMAIL_WEBHOOK_INVALID',
        422,
        'Webhook URL must use HTTPS on a public domain (port 443, no credentials or IP literals)',
      );
    }
    const parsedUrl = new URL(input.url);
    const { rows } = await sql<{ item: unknown }>`
      SELECT ludy_email.webhook_create(
        ${input.id}::uuid,
        ${parsedUrl.href},
        ${input.events}::text[],
        ${input.enabled},
        ${input.keyId},
        ${input.secretEnvelope},
        ${input.secretHint}
      ) AS item
    `
      .execute(ctx.trx)
      .catch(mapEmailWebhookSqlError);
    const item = zEmailWebhookRecord.parse(rows[0]?.item);
    // Audit host and non-secret metadata only; never persist the full URL path, plaintext secret, or sealed envelope.
    ctx.audit({
      endpointId: item.id,
      host: parsedUrl.hostname,
      events: item.events,
      enabled: item.enabled,
      secretHint: item.secretHint,
    });
    return item;
  },
});

const emailWebhookUpdate = defineCommand({
  name: 'email.webhook.update',
  input: zEmailWebhookUpdateInput.omit({ idempotencyKey: true }),
  risk: 'R2',
  sideEffect: 'external',
  access: EMAIL_WEBHOOK_ADMINS,
  target: endpointTarget,
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'webhook_endpoint', [
      'url',
      'events',
      'enabled',
      'paused_reason',
      'failing_since',
      'consecutive_failures',
      'updated_at',
    ]),
    tableWrite(emailManifest.tables, 'ludy_email', 'webhook_delivery', ['status', 'payload_json']),
  ],
  handler: async (ctx, input): Promise<EmailWebhookRecord> => {
    assertWebhookAdminUser(ctx, 'update an email webhook');
    assertWebhookStepUp(ctx, 'update an email webhook');
    if (mcpWakeUrlProblem(input.url) !== null) {
      throw new DomainError(
        'EMAIL_WEBHOOK_INVALID',
        422,
        'Webhook URL must use HTTPS on a public domain (port 443, no credentials or IP literals)',
      );
    }
    const parsedUrl = new URL(input.url);
    const { rows } = await sql<{ item: unknown }>`
      SELECT ludy_email.webhook_update(
        ${input.endpointId}::uuid,
        ${parsedUrl.href},
        ${input.events}::text[],
        ${input.enabled}
      ) AS item
    `
      .execute(ctx.trx)
      .catch(mapEmailWebhookSqlError);
    const item = zEmailWebhookRecord.parse(rows[0]?.item);
    ctx.audit({
      endpointId: item.id,
      host: parsedUrl.hostname,
      events: item.events,
      enabled: item.enabled,
    });
    return item;
  },
});

const emailWebhookRotateSecret = defineCommand({
  name: 'email.webhook.rotate_secret',
  input: zEmailWebhookRotateSecretCommandInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: EMAIL_WEBHOOK_ADMINS,
  target: endpointTarget,
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'webhook_endpoint', [
      'key_id',
      'secret_envelope',
      'secret_hint',
      'previous_key_id',
      'previous_secret_envelope',
      'previous_expires_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<EmailWebhookRecord> => {
    assertWebhookAdminUser(ctx, 'rotate an email webhook secret');
    assertWebhookStepUp(ctx, 'rotate an email webhook secret');
    const { rows } = await sql<{ item: unknown }>`
      SELECT ludy_email.webhook_rotate_secret(
        ${input.endpointId}::uuid,
        ${input.keyId},
        ${input.secretEnvelope},
        ${input.secretHint}
      ) AS item
    `
      .execute(ctx.trx)
      .catch(mapEmailWebhookSqlError);
    const item = zEmailWebhookRecord.parse(rows[0]?.item);
    ctx.audit({
      endpointId: item.id,
      secretHint: item.secretHint,
      previousExpiresAt: item.previousExpiresAt,
    });
    return item;
  },
});

const emailWebhookDelete = defineCommand({
  name: 'email.webhook.delete',
  input: zEmailWebhookDeleteInput.omit({ idempotencyKey: true }),
  risk: 'R2',
  sideEffect: 'internal',
  access: EMAIL_WEBHOOK_ADMINS,
  target: endpointTarget,
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'webhook_endpoint', ['id']),
    tableWrite(emailManifest.tables, 'ludy_email', 'webhook_delivery', ['id']),
  ],
  handler: async (ctx, input) => {
    assertWebhookAdminUser(ctx, 'delete an email webhook');
    assertWebhookStepUp(ctx, 'delete an email webhook');
    const { rows } = await sql<{ deleted: boolean }>`
      SELECT ludy_email.webhook_delete(${input.endpointId}::uuid) AS deleted
    `
      .execute(ctx.trx)
      .catch(mapEmailWebhookSqlError);
    const deleted = rows[0]?.deleted === true;
    if (!deleted) {
      throw new DomainError('EMAIL_WEBHOOK_NOT_FOUND', 404, 'Email webhook endpoint not found');
    }
    ctx.audit({ endpointId: input.endpointId, deleted: true });
    return { endpointId: input.endpointId, deleted: true };
  },
});

const emailWebhookPing = defineCommand({
  name: 'email.webhook.ping',
  input: zEmailWebhookPingInput.omit({ idempotencyKey: true }),
  risk: 'R2',
  sideEffect: 'external',
  access: EMAIL_WEBHOOK_ADMINS,
  target: endpointTarget,
  writes: [EMAIL_WEBHOOK_DELIVERY_ENQUEUE_WRITE],
  handler: async (ctx, input): Promise<EmailWebhookPingResult> => {
    assertWebhookAdminUser(ctx, 'send a test email webhook');
    assertWebhookStepUp(ctx, 'send a test email webhook');
    const { rows } = await sql<{ item: unknown }>`
      SELECT ludy_email.webhook_ping(${input.endpointId}::uuid) AS item
    `
      .execute(ctx.trx)
      .catch(mapEmailWebhookSqlError);
    const item = zEmailWebhookPingResult.parse(rows[0]?.item);
    ctx.audit({ endpointId: item.endpointId, deliveryId: item.deliveryId });
    return item;
  },
});

const emailWebhookReplay = defineCommand({
  name: 'email.webhook.replay',
  input: zEmailWebhookReplayInput.omit({ idempotencyKey: true }),
  risk: 'R2',
  sideEffect: 'external',
  access: EMAIL_WEBHOOK_ADMINS,
  target: (input) => ({ type: 'email.webhook_delivery', id: input.deliveryId }),
  writes: [EMAIL_WEBHOOK_DELIVERY_ENQUEUE_WRITE],
  handler: async (ctx, input): Promise<EmailWebhookReplayResult> => {
    assertWebhookAdminUser(ctx, 'replay a failed email webhook delivery');
    assertWebhookStepUp(ctx, 'replay a failed email webhook delivery');
    const { rows } = await sql<{ item: unknown }>`
      SELECT ludy_email.webhook_replay(${input.deliveryId}::uuid) AS item
    `
      .execute(ctx.trx)
      .catch(mapEmailWebhookSqlError);
    const delivery = zEmailWebhookDeliveryRecord.parse(rows[0]?.item);
    ctx.audit({
      deliveryId: delivery.id,
      replayedFromId: input.deliveryId,
      endpointId: delivery.endpointId,
      eventType: delivery.eventType,
    });
    return { delivery };
  },
});

// ---------------------------------------------------------------------------
// System worker commands & queries (mail-events / email-hook-sweep / email-hook-deliver)
// ---------------------------------------------------------------------------

const emailWebhookEnqueueMailEvent = defineCommand({
  name: 'email.webhook.enqueue_mail_event',
  input: zEmailWebhookEnqueueMailEventInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  writes: [EMAIL_WEBHOOK_DELIVERY_ENQUEUE_WRITE],
  handler: async (ctx, input): Promise<{ enqueued: number }> => {
    assertWebhookSystem(ctx);
    const eventType: EmailWebhookEventType =
      input.kind === 'delivered'
        ? 'email.delivered'
        : input.kind === 'complaint'
          ? 'email.complained'
          : 'email.bounced';
    const bounceType: EmailWebhookBounceType | null =
      input.kind === 'bounce_hard' ? 'hard' : input.kind === 'bounce_soft' ? 'soft' : null;
    const enqueued = await enqueueEmailWebhookEvent(ctx, {
      eventType,
      messageId: input.messageId,
      bounceType,
      occurredAt: new Date(input.occurredAt),
    });
    if (enqueued > 0) {
      ctx.audit({ messageId: input.messageId, eventType, bounceType, enqueued });
    }
    return { enqueued };
  },
});

const emailHookQueued = defineCommand({
  name: 'email.hook.queued',
  input: zEmailHookEventRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: deliveryTarget,
  writes: [tableWrite(emailManifest.tables, 'ludy_email', 'webhook_delivery', ['handed_at'])],
  handler: async (ctx, input) => {
    assertWebhookSystem(ctx);
    const { rows } = await sql<{ done: boolean }>`
      SELECT ludy_email.webhook_touch(${input.id}::uuid) AS done
    `
      .execute(ctx.trx)
      .catch(mapEmailWebhookSqlError);
    return { id: input.id, touched: rows[0]?.done === true };
  },
});

const emailHookRecord = defineCommand({
  name: 'email.hook.record',
  runsWhenOff: 'records what an email webhook delivery answered, so a call already made is not lost when the app is switched off',
  input: zEmailHookRecordInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: deliveryTarget,
  writes: [
    tableWrite(emailManifest.tables, 'ludy_email', 'webhook_delivery', [
      'id',
      'status',
      'payload_json',
      'attempts',
      'last_code',
      'sent_at',
    ]),
    tableWrite(emailManifest.tables, 'ludy_email', 'webhook_endpoint', [
      'enabled',
      'paused_reason',
      'failing_since',
      'consecutive_failures',
      'last_delivery_at',
      'last_status',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input) => {
    assertWebhookSystem(ctx);
    const { rows } = await sql<{ done: boolean }>`
      SELECT ludy_email.webhook_record(${input.id}::uuid, ${input.outcome}, ${input.code ?? null}::int) AS done
    `
      .execute(ctx.trx)
      .catch(mapEmailWebhookSqlError);
    const done = rows[0]?.done === true;
    ctx.audit({
      deliveryId: input.id,
      outcome: input.outcome,
      code: input.code ?? null,
      settled: done,
    });
    return { id: input.id, recorded: done };
  },
});

const emailHookDelivery = defineQuery({
  name: 'email.hook.delivery',
  input: zEmailHookEventRef,
  access: 'system',
  handler: async (ctx, input): Promise<EmailHookDeliveryRow | null> => {
    assertWebhookSystem(ctx);
    const { rows } = await sql<{
      id: string;
      endpoint_id: string;
      message_id: string | null;
      message_source: string | null;
      contact_point_id: string | null;
      event_type: EmailHookDeliveryRow['eventType'];
      payload_json: EmailHookDeliveryRow['payload'];
      status: EmailHookDeliveryRow['status'];
      attempts: number;
    }>`
      SELECT id, endpoint_id, message_id, message_source, contact_point_id, event_type, payload_json, status, attempts
      FROM ludy_email.webhook_delivery_get(${ctx.orgId}::uuid, ${input.id}::uuid)
    `
      .execute(ctx.trx)
      .catch(mapEmailWebhookSqlError);
    const r = rows[0];
    if (!r) return null;
    return {
      id: r.id,
      endpointId: r.endpoint_id,
      messageId: r.message_id,
      messageSource: r.message_source,
      contactPointId: r.contact_point_id,
      eventType: r.event_type,
      payload: r.payload_json,
      status: r.status,
      attempts: r.attempts,
    };
  },
});

const emailHookTarget = defineQuery({
  name: 'email.hook.target',
  input: zEmailHookTargetRef,
  access: 'system',
  handler: async (ctx, input): Promise<EmailHookTargetRow | null> => {
    assertWebhookSystem(ctx);
    const { rows } = await sql<{
      id: string;
      url: string;
      key_id: string;
      secret_envelope: string;
      previous_key_id: string | null;
      previous_secret_envelope: string | null;
    }>`
      SELECT id, url, key_id, secret_envelope, previous_key_id, previous_secret_envelope
      FROM ludy_email.webhook_target(${input.endpointId}::uuid)
    `
      .execute(ctx.trx)
      .catch(mapEmailWebhookSqlError);
    const r = rows[0];
    if (!r) return null;
    return {
      id: r.id,
      url: r.url,
      sealed: { keyId: r.key_id, envelope: r.secret_envelope },
      previous:
        r.previous_key_id && r.previous_secret_envelope
          ? { keyId: r.previous_key_id, envelope: r.previous_secret_envelope }
          : null,
    };
  },
});

export const emailWebhookQueries = [
  emailWebhookList,
  emailWebhookDeliveries,
  emailHookDelivery,
  emailHookTarget,
];

export const emailWebhookCommands = [
  emailWebhookCreate,
  emailWebhookUpdate,
  emailWebhookRotateSecret,
  emailWebhookDelete,
  emailWebhookPing,
  emailWebhookReplay,
  emailWebhookEnqueueMailEvent,
  emailHookQueued,
  emailHookRecord,
];
