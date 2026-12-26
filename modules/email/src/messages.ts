// SPDX-License-Identifier: AGPL-3.0-only
// Message log query over ludy_kernel.mail_message and latest ludy_kernel.mail_event (#541, email plan 3.5).
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  zEmailApiTags,
  zEmailMessageListInput,
  type EmailApiTag,
  type EmailEventKind,
  type EmailMessageListResult,
  type EmailMessageLogItem,
  type EmailMessageStatus,
  type EmailStream,
} from '@ludy/kernel-contract';
import { defineQuery } from '@ludy/kernel-runtime';

const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

interface MessageRow {
  id: string;
  stream: EmailStream;
  source: string;
  template_key: string;
  template_version: number;
  to_address: string | null;
  status: EmailMessageStatus;
  attempts: number;
  provider: string | null;
  error_code: string | null;
  created_at: Date;
  updated_at: Date;
  scheduled_at: Date | null;
  sent_at: Date | null;
  tags: unknown;
}

interface EventRow {
  id: string;
  message_id: string;
  kind: EmailEventKind;
  provider: string;
  occurred_at: Date;
}

export const emailMessageList = defineQuery({
  name: 'email.message.list',
  input: zEmailMessageListInput,
  access: MANAGERS,
  handler: async (ctx, input): Promise<EmailMessageListResult> => {
    const recipientQuery = input.recipient?.trim() ?? '';

    let base = ctx.trx
      .selectFrom('ludy_kernel.mail_message as m')
      .where('m.org_id', '=', ctx.orgId);

    if (input.status) {
      base = base.where('m.status', '=', input.status);
    }
    if (input.stream) {
      base = base.where('m.stream', '=', input.stream);
    }
    if (recipientQuery) {
      const normalized = recipientQuery.toLowerCase();
      const pattern = `%${escapeLike(normalized)}%`;
      base = base.where((eb) =>
        eb.or([
          eb('m.to_hash', '=', sql<string>`ludy_kernel.mail_address_hash(${normalized})`),
          eb(sql<boolean>`m.to_address ILIKE ${pattern} ESCAPE '\\'`, '=', true),
        ]),
      );
    }

    const countRow = await base
      .select((eb) => eb.fn.countAll<string>().as('total'))
      .executeTakeFirstOrThrow();
    const total = Number(countRow.total);

    const rows = (await base
      .select([
        'm.id',
        'm.stream',
        'm.source',
        'm.template_key',
        'm.template_version',
        'm.to_address',
        'm.status',
        'm.attempts',
        'm.provider',
        'm.error_code',
        'm.created_at',
        'm.updated_at',
        'm.scheduled_at',
        'm.sent_at',
        'm.tags',
      ])
      .orderBy('m.created_at', 'desc')
      .orderBy('m.id', 'desc')
      .limit(input.limit)
      .offset(input.offset)
      .execute()) as MessageRow[];

    const latestEvents = new Map<string, EventRow>();
    if (rows.length > 0) {
      const ids = rows.map((r) => r.id);
      const events = await sql<EventRow>`
        SELECT DISTINCT ON (e.message_id)
          e.id, e.message_id, e.kind, e.provider, e.occurred_at
        FROM ludy_kernel.mail_event e
        WHERE e.org_id = ${ctx.orgId}
          AND e.message_id = ANY (${ids}::uuid[])
        ORDER BY e.message_id, e.occurred_at DESC, e.created_at DESC
      `.execute(ctx.trx);
      for (const ev of events.rows) {
        latestEvents.set(ev.message_id, ev);
      }
    }

    const messages: EmailMessageLogItem[] = rows.map((row) => {
      const ev = latestEvents.get(row.id);
      const parsedTags = zEmailApiTags.safeParse(row.tags);
      const tags: EmailApiTag[] = parsedTags.success ? parsedTags.data : [];
      return {
        id: row.id,
        stream: row.stream,
        source: row.source,
        templateKey: row.template_key,
        templateVersion: row.template_version,
        toAddress: row.to_address,
        status: row.status,
        attempts: row.attempts,
        provider: row.provider,
        errorCode: row.error_code,
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
        scheduledAt: row.scheduled_at ? row.scheduled_at.toISOString() : null,
        sentAt: row.sent_at ? row.sent_at.toISOString() : null,
        tags,
        lastEvent: ev
          ? {
              id: ev.id,
              kind: ev.kind,
              provider: ev.provider,
              occurredAt: ev.occurred_at.toISOString(),
            }
          : null,
      };
    });

    return { messages, total };
  },
});

export const messageQueries = [emailMessageList];
