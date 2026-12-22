// SPDX-License-Identifier: AGPL-3.0-only
// Runtime.execute() command and query handlers for Ludy Messenger Pillar 2 (#11757):
//   - Incoming Webhooks: channel-scoped owner/admin creation, secret rotation (24h dual-token grace),
//     revocation, and admin test message posting. Plaintext tokens never enter Runtime.execute() or DB.
//   - Outgoing Webhooks: owner/admin HTTPS endpoint subscriptions (SSRF-safe URL validation, broker-sealed
//     HMAC-SHA256 secrets with 24h rotation grace, rate-limited test ping, delivery history, and worker lifecycle).
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  MESSENGER_MAX_INCOMING_WEBHOOKS,
  MESSENGER_MAX_OUTGOING_WEBHOOKS,
  mcpWakeUrlProblem,
  tableWrite,
  zMessengerHookEventRef,
  zMessengerHookRecordInput,
  zMessengerHookTargetRef,
  zMessengerIncomingWebhookCreateCommandInput,
  zMessengerIncomingWebhookListInput,
  zMessengerIncomingWebhookRecord,
  zMessengerIncomingWebhookRevokeInput,
  zMessengerIncomingWebhookRotateCommandInput,
  zMessengerIncomingWebhookTestInput,
  zMessengerOutgoingWebhookCreateCommandInput,
  zMessengerOutgoingWebhookDeleteInput,
  zMessengerOutgoingWebhookDeliveriesInput,
  zMessengerOutgoingWebhookDeliveryRecord,
  zMessengerOutgoingWebhookListInput,
  zMessengerOutgoingWebhookPingInput,
  zMessengerOutgoingWebhookPingResult,
  zMessengerOutgoingWebhookRecord,
  zMessengerOutgoingWebhookRotateCommandInput,
  zMessengerOutgoingWebhookUpdateInput,
  type MessengerHookDeliveryRow,
  type MessengerHookTargetRow,
  type MessengerIncomingWebhookRecord,
  type MessengerMessageSenderKind,
  type MessengerMessageView,
  type MessengerOutgoingWebhookDeliveryRecord,
  type MessengerOutgoingWebhookEventType,
  type MessengerOutgoingWebhookPingResult,
  type MessengerOutgoingWebhookRecord,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  hasFreshMfa,
  type CommandContext,
  type QueryContext,
} from '@ludy/kernel-runtime';
import { messengerManifest } from './manifest.ts';

const WEBHOOK_ADMINS: readonly MemberRole[] = ['owner', 'admin'];

let messengerWebhookBrokerAvailable = false;

export function setMessengerWebhookBrokerAvailable(available: boolean): void {
  messengerWebhookBrokerAvailable = available;
}

export function isMessengerWebhookBrokerAvailable(): boolean {
  return messengerWebhookBrokerAvailable;
}

function assertWebhookAdminUser(ctx: CommandContext | QueryContext, actionLabel: string): void {
  if (ctx.actor.type !== 'user' || ctx.actor.mcp || ctx.actor.extension) {
    throw new DomainError('FORBIDDEN', 403, `Only signed-in workspace admins can ${actionLabel}`);
  }
  if (ctx.role !== 'owner' && ctx.role !== 'admin') {
    throw new DomainError('FORBIDDEN', 403, 'Only workspace owners and admins can manage Messenger webhooks');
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
    throw new DomainError('FORBIDDEN', 403, 'Only the background worker can run Messenger webhook delivery operations');
  }
}

function mapMessengerWebhookSqlError(error: unknown): never {
  const msg = (error as { message?: unknown } | null)?.message;
  switch (msg) {
    case 'NO_CONTEXT':
    case 'MESSENGER_WEBHOOK_FORBIDDEN':
      throw new DomainError('FORBIDDEN', 403, 'Only workspace owners and admins can manage Messenger webhooks');
    case 'MESSENGER_APP_DISABLED':
      throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Messenger đã được tắt cho công ty này', { module: 'messenger' });
    case 'MESSENGER_CHANNEL_NOT_FOUND':
      throw new DomainError('NOT_FOUND', 404, 'Channel not found');
    case 'MESSENGER_WEBHOOK_DM_FORBIDDEN':
      throw new DomainError('VALIDATION', 422, 'Webhooks cannot be attached to direct message channels');
    case 'MESSENGER_INCOMING_WEBHOOK_NOT_FOUND':
      throw new DomainError('MESSENGER_INCOMING_WEBHOOK_NOT_FOUND', 404, 'Incoming webhook not found');
    case 'MESSENGER_INCOMING_WEBHOOK_REVOKED':
      throw new DomainError('MESSENGER_INCOMING_WEBHOOK_REVOKED', 409, 'Incoming webhook has been revoked');
    case 'MESSENGER_INCOMING_WEBHOOKS_MAX':
      throw new DomainError(
        'MESSENGER_INCOMING_WEBHOOKS_MAX',
        422,
        `Workspace can configure at most ${MESSENGER_MAX_INCOMING_WEBHOOKS} incoming webhooks`,
      );
    case 'MESSENGER_OUTGOING_WEBHOOK_NOT_FOUND':
      throw new DomainError('MESSENGER_OUTGOING_WEBHOOK_NOT_FOUND', 404, 'Outgoing webhook not found');
    case 'MESSENGER_OUTGOING_WEBHOOK_DISABLED':
      throw new DomainError('MESSENGER_OUTGOING_WEBHOOK_DISABLED', 409, 'Outgoing webhook is currently disabled');
    case 'MESSENGER_OUTGOING_WEBHOOKS_MAX':
      throw new DomainError(
        'MESSENGER_OUTGOING_WEBHOOKS_MAX',
        422,
        `Workspace can configure at most ${MESSENGER_MAX_OUTGOING_WEBHOOKS} outgoing webhooks`,
      );
    case 'MESSENGER_OUTGOING_WEBHOOK_PING_RATE_LIMITED':
      throw new DomainError(
        'MESSENGER_OUTGOING_WEBHOOK_PING_RATE_LIMITED',
        429,
        'Test ping can be sent at most once per minute and ten times per hour per webhook',
      );
    case 'MESSENGER_OUTGOING_WEBHOOK_INVALID':
      throw new DomainError(
        'MESSENGER_OUTGOING_WEBHOOK_INVALID',
        422,
        'Webhook URL must use HTTPS on a public domain (port 443, no credentials or IP literals)',
      );
    default:
      throw error;
  }
}

export async function enqueueMessengerOutgoingWebhookEvent(
  ctx: CommandContext,
  params: {
    eventType: MessengerOutgoingWebhookEventType;
    channelId: string;
    messageId?: string | null;
    senderKind?: MessengerMessageSenderKind | null;
    appName?: string | null;
    hasCard?: boolean;
    occurredAt: Date;
  },
): Promise<number> {
  const { rows } = await sql<{ count: number }>`
    SELECT ludy_messenger.outgoing_webhook_enqueue_event(
      ${params.eventType},
      ${params.channelId}::uuid,
      ${params.messageId ?? null}::uuid,
      ${params.senderKind ?? null},
      ${params.appName ?? null},
      ${params.hasCard ?? false},
      ${params.occurredAt}::timestamptz
    ) AS count
  `
    .execute(ctx.trx)
    .catch(mapMessengerWebhookSqlError);
  return rows[0]?.count ?? 0;
}

// ---------------------------------------------------------------------------
// Incoming Webhook Admin Queries & Commands
// ---------------------------------------------------------------------------

const incomingWebhookList = defineQuery({
  name: 'messenger.incoming_webhook.list',
  input: zMessengerIncomingWebhookListInput,
  access: WEBHOOK_ADMINS,
  handler: async (ctx, input): Promise<MessengerIncomingWebhookRecord[]> => {
    assertWebhookAdminUser(ctx, 'view incoming webhooks');
    const { rows } = await sql<{ items: unknown }>`
      SELECT ludy_messenger.incoming_webhook_list(${input.channelId ?? null}::uuid) AS items
    `
      .execute(ctx.trx)
      .catch(mapMessengerWebhookSqlError);
    return zMessengerIncomingWebhookRecord.array().parse(rows[0]?.items ?? []);
  },
});

const incomingWebhookCreate = defineCommand({
  name: 'messenger.incoming_webhook.create',
  input: zMessengerIncomingWebhookCreateCommandInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: WEBHOOK_ADMINS,
  target: (input) => ({ type: 'messenger.incoming_webhook', id: input.id }),
  writes: [
    tableWrite(messengerManifest.tables, 'ludy_messenger', 'incoming_webhook', [
      'org_id',
      'id',
      'channel_id',
      'name',
      'description',
      'hook_key_sha256',
      'token_sha256',
      'token_hint',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<MessengerIncomingWebhookRecord> => {
    assertWebhookAdminUser(ctx, 'create an incoming webhook');
    assertWebhookStepUp(ctx, 'create an incoming webhook');
    const { rows } = await sql<{ item: unknown }>`
      SELECT ludy_messenger.incoming_webhook_create(
        ${input.id}::uuid,
        ${input.channelId}::uuid,
        ${input.name},
        ${input.description},
        ${input.hookKeySha256},
        ${input.tokenSha256},
        ${input.tokenHint}
      ) AS item
    `
      .execute(ctx.trx)
      .catch(mapMessengerWebhookSqlError);
    const item = zMessengerIncomingWebhookRecord.parse(rows[0]?.item);
    ctx.audit({
      webhookId: item.id,
      channelId: item.channelId,
      name: item.name,
      tokenHint: item.tokenHint,
    });
    return item;
  },
});

const incomingWebhookRotate = defineCommand({
  name: 'messenger.incoming_webhook.rotate',
  input: zMessengerIncomingWebhookRotateCommandInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: WEBHOOK_ADMINS,
  target: (input) => ({ type: 'messenger.incoming_webhook', id: input.webhookId }),
  writes: [
    tableWrite(messengerManifest.tables, 'ludy_messenger', 'incoming_webhook', [
      'token_sha256',
      'token_hint',
      'previous_token_sha256',
      'previous_expires_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<MessengerIncomingWebhookRecord> => {
    assertWebhookAdminUser(ctx, 'rotate an incoming webhook token');
    assertWebhookStepUp(ctx, 'rotate an incoming webhook token');
    const { rows } = await sql<{ item: unknown }>`
      SELECT ludy_messenger.incoming_webhook_rotate(
        ${input.webhookId}::uuid,
        ${input.tokenSha256},
        ${input.tokenHint}
      ) AS item
    `
      .execute(ctx.trx)
      .catch(mapMessengerWebhookSqlError);
    const item = zMessengerIncomingWebhookRecord.parse(rows[0]?.item);
    ctx.audit({
      webhookId: item.id,
      channelId: item.channelId,
      tokenHint: item.tokenHint,
      previousExpiresAt: item.previousExpiresAt,
    });
    return item;
  },
});

const incomingWebhookRevoke = defineCommand({
  name: 'messenger.incoming_webhook.revoke',
  input: zMessengerIncomingWebhookRevokeInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: WEBHOOK_ADMINS,
  target: (input) => ({ type: 'messenger.incoming_webhook', id: input.webhookId }),
  writes: [
    tableWrite(messengerManifest.tables, 'ludy_messenger', 'incoming_webhook', [
      'enabled',
      'revoked_at',
      'previous_token_sha256',
      'previous_expires_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<MessengerIncomingWebhookRecord> => {
    assertWebhookAdminUser(ctx, 'revoke an incoming webhook');
    assertWebhookStepUp(ctx, 'revoke an incoming webhook');
    const { rows } = await sql<{ item: unknown }>`
      SELECT ludy_messenger.incoming_webhook_revoke(${input.webhookId}::uuid) AS item
    `
      .execute(ctx.trx)
      .catch(mapMessengerWebhookSqlError);
    const item = zMessengerIncomingWebhookRecord.parse(rows[0]?.item);
    ctx.audit({
      webhookId: item.id,
      channelId: item.channelId,
      revokedAt: item.revokedAt,
    });
    return item;
  },
});

const incomingWebhookTest = defineCommand({
  name: 'messenger.incoming_webhook.test',
  input: zMessengerIncomingWebhookTestInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WEBHOOK_ADMINS,
  target: (input) => ({ type: 'messenger.incoming_webhook', id: input.webhookId }),
  writes: [
    tableWrite(messengerManifest.tables, 'ludy_messenger', 'channel', [
      'last_message_at',
      'message_count',
      'updated_at',
    ]),
    tableWrite(messengerManifest.tables, 'ludy_messenger', 'message', [
      'channel_id',
      'sender_kind',
      'app_name',
      'app_card',
      'body',
      'mentions',
      'mentions_vy',
    ]),
    tableWrite(messengerManifest.tables, 'ludy_messenger', 'incoming_webhook', [
      'last_used_at',
      'message_count',
      'updated_at',
    ]),
    tableWrite(messengerManifest.tables, 'ludy_messenger', 'outgoing_webhook_delivery', [
      'org_id',
      'id',
      'webhook_id',
      'channel_id',
      'message_id',
      'event_type',
      'status',
      'payload_json',
    ]),
  ],
  handler: async (ctx, input): Promise<{ message: MessengerMessageView }> => {
    assertWebhookAdminUser(ctx, 'test an incoming webhook');
    const { rows } = await sql<{ items: unknown }>`
      SELECT ludy_messenger.incoming_webhook_list(NULL::uuid) AS items
    `
      .execute(ctx.trx)
      .catch(mapMessengerWebhookSqlError);
    const list = zMessengerIncomingWebhookRecord.array().parse(rows[0]?.items ?? []);
    const hook = list.find((w) => w.id === input.webhookId);
    if (!hook) {
      throw new DomainError('MESSENGER_INCOMING_WEBHOOK_NOT_FOUND', 404, 'Incoming webhook not found');
    }
    if (!hook.enabled || hook.revokedAt !== null) {
      throw new DomainError('MESSENGER_INCOMING_WEBHOOK_REVOKED', 409, 'Incoming webhook has been revoked');
    }

    const testCard = {
      title: `Test message from ${hook.name}`,
      subtitle: 'Webhook connection verified cleanly',
      status: 'success' as const,
      statusLabel: 'Connected',
      fields: [
        { label: 'App', value: hook.name },
        { label: 'Token hint', value: hook.tokenHint },
      ],
      actions: [
        {
          id: 'ack',
          label: 'Ask Vy to summarize',
          style: 'secondary' as const,
          actionType: 'reply_prompt' as const,
          promptText: `@Vy summarize the latest alert from ${hook.name}`,
        },
      ],
      footer: 'Ludy Messenger Incoming Webhook',
    };

    const posted = await sql<{
      id: string;
      channel_id: string;
      created_at: Date;
      updated_at: Date;
    }>`
      SELECT id, channel_id, created_at, updated_at
      FROM ludy_messenger.incoming_webhook_post(
        ${ctx.orgId}::uuid,
        ${hook.id}::uuid,
        ${hook.channelId}::uuid,
        ${hook.name},
        ${`Test alert from ${hook.name}`},
        ${JSON.stringify(testCard)}::jsonb,
        NULL::text
      )
    `
      .execute(ctx.trx)
      .catch(mapMessengerWebhookSqlError);

    const row = posted.rows[0];
    if (!row) {
      throw new DomainError('MESSENGER_INCOMING_WEBHOOK_NOT_FOUND', 404, 'Incoming webhook not found');
    }

    ctx.audit({
      webhookId: hook.id,
      channelId: hook.channelId,
      messageId: row.id,
    });

    return {
      message: {
        id: row.id,
        channelId: row.channel_id,
        parentMessageId: null,
        senderKind: 'app',
        authorUserId: null,
        appName: hook.name,
        appCard: testCard,
        body: `Test alert from ${hook.name}`,
        mentions: [],
        mentionsVy: false,
        objectType: null,
        objectId: null,
        approvalId: null,
        approvalCard: null,
        replyCount: 0,
        reactions: [],
        editedAt: null,
        deletedAt: null,
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
      },
    };
  },
});

// ---------------------------------------------------------------------------
// Outgoing Webhook Admin Queries & Commands
// ---------------------------------------------------------------------------

const outgoingWebhookList = defineQuery({
  name: 'messenger.outgoing_webhook.list',
  input: zMessengerOutgoingWebhookListInput,
  access: WEBHOOK_ADMINS,
  handler: async (ctx, input) => {
    assertWebhookAdminUser(ctx, 'view outgoing webhooks');
    const { rows } = await sql<{ items: unknown }>`
      SELECT ludy_messenger.outgoing_webhook_list(${input.channelId ?? null}::uuid) AS items
    `
      .execute(ctx.trx)
      .catch(mapMessengerWebhookSqlError);
    return {
      items: zMessengerOutgoingWebhookRecord.array().parse(rows[0]?.items ?? []),
      brokerAvailable: messengerWebhookBrokerAvailable,
    };
  },
});

const outgoingWebhookDeliveries = defineQuery({
  name: 'messenger.outgoing_webhook.deliveries',
  input: zMessengerOutgoingWebhookDeliveriesInput,
  access: WEBHOOK_ADMINS,
  handler: async (ctx, input): Promise<{ items: MessengerOutgoingWebhookDeliveryRecord[] }> => {
    assertWebhookAdminUser(ctx, 'view outgoing webhook deliveries');
    const { rows } = await sql<{ items: unknown }>`
      SELECT ludy_messenger.outgoing_webhook_deliveries_list(
        ${input.webhookId ?? null}::uuid,
        ${input.limit}::int,
        ${input.status ?? null}::text
      ) AS items
    `
      .execute(ctx.trx)
      .catch(mapMessengerWebhookSqlError);
    return {
      items: zMessengerOutgoingWebhookDeliveryRecord.array().parse(rows[0]?.items ?? []),
    };
  },
});

const outgoingWebhookCreate = defineCommand({
  name: 'messenger.outgoing_webhook.create',
  input: zMessengerOutgoingWebhookCreateCommandInput,
  risk: 'R2',
  // Outgoing Messenger events are POSTed to the external HTTPS receiver configured here by messenger-hook-deliver (#11757).
  sideEffect: 'external',
  access: WEBHOOK_ADMINS,
  target: (input) => ({ type: 'messenger.outgoing_webhook', id: input.id }),
  writes: [
    tableWrite(messengerManifest.tables, 'ludy_messenger', 'outgoing_webhook', [
      'org_id',
      'id',
      'channel_id',
      'name',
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
  handler: async (ctx, input): Promise<MessengerOutgoingWebhookRecord> => {
    assertWebhookAdminUser(ctx, 'create an outgoing webhook');
    assertWebhookStepUp(ctx, 'create an outgoing webhook');
    if (mcpWakeUrlProblem(input.url) !== null) {
      throw new DomainError(
        'MESSENGER_OUTGOING_WEBHOOK_INVALID',
        422,
        'Webhook URL must use HTTPS on a public domain (port 443, no credentials or IP literals)',
      );
    }
    const parsedUrl = new URL(input.url);
    const { rows } = await sql<{ item: unknown }>`
      SELECT ludy_messenger.outgoing_webhook_create(
        ${input.id}::uuid,
        ${input.channelId ?? null}::uuid,
        ${input.name},
        ${parsedUrl.href},
        ${input.events}::text[],
        ${input.enabled},
        ${input.keyId},
        ${input.secretEnvelope},
        ${input.secretHint}
      ) AS item
    `
      .execute(ctx.trx)
      .catch(mapMessengerWebhookSqlError);
    const item = zMessengerOutgoingWebhookRecord.parse(rows[0]?.item);
    ctx.audit({
      webhookId: item.id,
      channelId: item.channelId,
      host: parsedUrl.hostname,
      events: item.events,
      enabled: item.enabled,
      secretHint: item.secretHint,
    });
    return item;
  },
});

const outgoingWebhookUpdate = defineCommand({
  name: 'messenger.outgoing_webhook.update',
  input: zMessengerOutgoingWebhookUpdateInput,
  risk: 'R2',
  sideEffect: 'external',
  access: WEBHOOK_ADMINS,
  target: (input) => ({ type: 'messenger.outgoing_webhook', id: input.webhookId }),
  writes: [
    tableWrite(messengerManifest.tables, 'ludy_messenger', 'outgoing_webhook', [
      'name',
      'url',
      'events',
      'enabled',
      'paused_reason',
      'failing_since',
      'consecutive_failures',
      'updated_at',
    ]),
    tableWrite(messengerManifest.tables, 'ludy_messenger', 'outgoing_webhook_delivery', ['status', 'payload_json']),
  ],
  handler: async (ctx, input): Promise<MessengerOutgoingWebhookRecord> => {
    assertWebhookAdminUser(ctx, 'update an outgoing webhook');
    assertWebhookStepUp(ctx, 'update an outgoing webhook');
    if (mcpWakeUrlProblem(input.url) !== null) {
      throw new DomainError(
        'MESSENGER_OUTGOING_WEBHOOK_INVALID',
        422,
        'Webhook URL must use HTTPS on a public domain (port 443, no credentials or IP literals)',
      );
    }
    const parsedUrl = new URL(input.url);
    const { rows } = await sql<{ item: unknown }>`
      SELECT ludy_messenger.outgoing_webhook_update(
        ${input.webhookId}::uuid,
        ${input.name},
        ${parsedUrl.href},
        ${input.events}::text[],
        ${input.enabled}
      ) AS item
    `
      .execute(ctx.trx)
      .catch(mapMessengerWebhookSqlError);
    const item = zMessengerOutgoingWebhookRecord.parse(rows[0]?.item);
    ctx.audit({
      webhookId: item.id,
      host: parsedUrl.hostname,
      events: item.events,
      enabled: item.enabled,
    });
    return item;
  },
});

const outgoingWebhookRotate = defineCommand({
  name: 'messenger.outgoing_webhook.rotate',
  input: zMessengerOutgoingWebhookRotateCommandInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: WEBHOOK_ADMINS,
  target: (input) => ({ type: 'messenger.outgoing_webhook', id: input.webhookId }),
  writes: [
    tableWrite(messengerManifest.tables, 'ludy_messenger', 'outgoing_webhook', [
      'key_id',
      'secret_envelope',
      'secret_hint',
      'previous_key_id',
      'previous_secret_envelope',
      'previous_expires_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<MessengerOutgoingWebhookRecord> => {
    assertWebhookAdminUser(ctx, 'rotate an outgoing webhook secret');
    assertWebhookStepUp(ctx, 'rotate an outgoing webhook secret');
    const { rows } = await sql<{ item: unknown }>`
      SELECT ludy_messenger.outgoing_webhook_rotate(
        ${input.webhookId}::uuid,
        ${input.keyId},
        ${input.secretEnvelope},
        ${input.secretHint}
      ) AS item
    `
      .execute(ctx.trx)
      .catch(mapMessengerWebhookSqlError);
    const item = zMessengerOutgoingWebhookRecord.parse(rows[0]?.item);
    ctx.audit({
      webhookId: item.id,
      secretHint: item.secretHint,
      previousExpiresAt: item.previousExpiresAt,
    });
    return item;
  },
});

const outgoingWebhookDelete = defineCommand({
  name: 'messenger.outgoing_webhook.delete',
  input: zMessengerOutgoingWebhookDeleteInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: WEBHOOK_ADMINS,
  target: (input) => ({ type: 'messenger.outgoing_webhook', id: input.webhookId }),
  writes: [
    tableWrite(messengerManifest.tables, 'ludy_messenger', 'outgoing_webhook', ['id']),
    tableWrite(messengerManifest.tables, 'ludy_messenger', 'outgoing_webhook_delivery', ['id']),
  ],
  handler: async (ctx, input): Promise<{ deleted: boolean }> => {
    assertWebhookAdminUser(ctx, 'delete an outgoing webhook');
    assertWebhookStepUp(ctx, 'delete an outgoing webhook');
    const { rows } = await sql<{ deleted: boolean }>`
      SELECT ludy_messenger.outgoing_webhook_delete(${input.webhookId}::uuid) AS deleted
    `
      .execute(ctx.trx)
      .catch(mapMessengerWebhookSqlError);
    ctx.audit({ webhookId: input.webhookId });
    return { deleted: rows[0]?.deleted === true };
  },
});

const outgoingWebhookPing = defineCommand({
  name: 'messenger.outgoing_webhook.ping',
  input: zMessengerOutgoingWebhookPingInput,
  risk: 'R2',
  sideEffect: 'external',
  access: WEBHOOK_ADMINS,
  target: (input) => ({ type: 'messenger.outgoing_webhook', id: input.webhookId }),
  writes: [
    tableWrite(messengerManifest.tables, 'ludy_messenger', 'outgoing_webhook_delivery', [
      'org_id',
      'id',
      'webhook_id',
      'event_type',
      'status',
      'payload_json',
      'created_at',
    ]),
  ],
  handler: async (ctx, input): Promise<MessengerOutgoingWebhookPingResult> => {
    assertWebhookAdminUser(ctx, 'send a test ping to an outgoing webhook');
    const { rows } = await sql<{ item: unknown }>`
      SELECT ludy_messenger.outgoing_webhook_ping(${input.webhookId}::uuid) AS item
    `
      .execute(ctx.trx)
      .catch(mapMessengerWebhookSqlError);
    const result = zMessengerOutgoingWebhookPingResult.parse(rows[0]?.item);
    ctx.audit({ webhookId: input.webhookId, deliveryId: result.deliveryId });
    return result;
  },
});

// ---------------------------------------------------------------------------
// Worker Delivery Lifecycle Queries & Commands (system-only)
// ---------------------------------------------------------------------------

const messengerHookDelivery = defineQuery({
  name: 'messenger.hook.delivery',
  input: zMessengerHookEventRef,
  access: 'system',
  handler: async (ctx, input): Promise<MessengerHookDeliveryRow | null> => {
    assertWebhookSystem(ctx);
    const { rows } = await sql<{ item: MessengerHookDeliveryRow | null }>`
      SELECT ludy_messenger.outgoing_webhook_delivery_get(${input.id}::uuid) AS item
    `
      .execute(ctx.trx)
      .catch(mapMessengerWebhookSqlError);
    return rows[0]?.item ?? null;
  },
});

const messengerHookTarget = defineQuery({
  name: 'messenger.hook.target',
  input: zMessengerHookTargetRef,
  access: 'system',
  handler: async (ctx, input): Promise<MessengerHookTargetRow | null> => {
    assertWebhookSystem(ctx);
    const { rows } = await sql<{ item: MessengerHookTargetRow | null }>`
      SELECT ludy_messenger.outgoing_webhook_target_get(${input.webhookId}::uuid) AS item
    `
      .execute(ctx.trx)
      .catch(mapMessengerWebhookSqlError);
    return rows[0]?.item ?? null;
  },
});

const messengerHookQueued = defineCommand({
  name: 'messenger.hook.queued',
  input: zMessengerHookEventRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'messenger.outgoing_webhook_delivery', id: input.id }),
  writes: [tableWrite(messengerManifest.tables, 'ludy_messenger', 'outgoing_webhook_delivery', ['handed_at'])],
  handler: async (ctx, input): Promise<{ queued: boolean }> => {
    assertWebhookSystem(ctx);
    const { rows } = await sql<{ queued: boolean }>`
      SELECT ludy_messenger.outgoing_webhook_queued(${input.id}::uuid) AS queued
    `
      .execute(ctx.trx)
      .catch(mapMessengerWebhookSqlError);
    return { queued: rows[0]?.queued === true };
  },
});

const messengerHookRecord = defineCommand({
  name: 'messenger.hook.record',
  input: zMessengerHookRecordInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  runsWhenOff: 'Settles an already-made outbound Messenger webhook delivery while Messenger is off',
  target: (input) => ({ type: 'messenger.outgoing_webhook_delivery', id: input.id }),
  writes: [
    tableWrite(messengerManifest.tables, 'ludy_messenger', 'outgoing_webhook_delivery', [
      'status',
      'attempts',
      'last_code',
      'sent_at',
      'payload_json',
    ]),
    tableWrite(messengerManifest.tables, 'ludy_messenger', 'outgoing_webhook', [
      'consecutive_failures',
      'failing_since',
      'paused_reason',
      'enabled',
      'last_delivery_at',
      'last_status',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<{ recorded: boolean }> => {
    assertWebhookSystem(ctx);
    const { rows } = await sql<{ recorded: boolean }>`
      SELECT ludy_messenger.outgoing_webhook_record(
        ${input.id}::uuid,
        ${input.outcome},
        ${input.code ?? null}::smallint
      ) AS recorded
    `
      .execute(ctx.trx)
      .catch(mapMessengerWebhookSqlError);
    return { recorded: rows[0]?.recorded === true };
  },
});

export const webhookCommands = [
  incomingWebhookCreate,
  incomingWebhookRotate,
  incomingWebhookRevoke,
  incomingWebhookTest,
  outgoingWebhookCreate,
  outgoingWebhookUpdate,
  outgoingWebhookRotate,
  outgoingWebhookDelete,
  outgoingWebhookPing,
  messengerHookQueued,
  messengerHookRecord,
];

export const webhookQueries = [
  incomingWebhookList,
  outgoingWebhookList,
  outgoingWebhookDeliveries,
  messengerHookDelivery,
  messengerHookTarget,
];
