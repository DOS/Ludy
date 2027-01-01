// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Mail Slice 4b (#13559, Refs #13355, ADR-0071, docs/plan/ludy-mail.md section 5.3):
// The 4 human-only cross-app superpowers through Runtime.execute() (ctx.run / ctx.query):
// 1. mail.cross_app.forward_to_chat (Messenger channel/DM)
// 2. mail.cross_app.create_task (Kernel or Projects task)
// 3. mail.cross_app.link_crm + mail.cross_app.crm_matches (CRM Contact / Deal + deterministic email match)
// 4. mail.cross_app.send_attachment_to_finance (kernel.file.ingest after outside-tx SHA-256 blob copy)
// Zero cross-module SQL: only mail and kernel tables are referenced here.
import { sql } from 'kysely';
import type { MemberRole } from '@ludy/db';
import {
  zMailCrossAppAttachmentForFinanceInput,
  zMailCrossAppAttachmentForFinanceView,
  zMailCrossAppCreateTaskInput,
  zMailCrossAppCreateTaskResult,
  zMailCrossAppCrmMatchesInput,
  zMailCrossAppCrmMatchesResult,
  zMailCrossAppForwardToChatInput,
  zMailCrossAppForwardToChatResult,
  zMailCrossAppLinkCrmInput,
  zMailCrossAppLinkCrmResult,
  zMailCrossAppSendAttachmentToFinanceCommandInput,
  zMailCrossAppSendAttachmentToFinanceResult,
  zMailThreadLinkView,
  zMailThreadLinksListInput,
  type MailCrossAppAttachmentForFinanceView,
  type MailCrossAppCreateTaskResult,
  type MailCrossAppCrmMatchDeal,
  type MailCrossAppCrmMatchParty,
  type MailCrossAppCrmMatchesResult,
  type MailCrossAppForwardToChatResult,
  type MailCrossAppLinkCrmResult,
  type MailCrossAppSendAttachmentToFinanceResult,
  type MailThreadLinkTargetKind,
  type MailThreadLinkView,
  type MessengerMessageChannelRef,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, fileKey, type CommandContext } from '@ludy/kernel-runtime';
import {
  NOT_DETACHED_TOMBSTONE,
  NOT_DETACHED_TOMBSTONE_M,
  isoOf,
  parseAddressList,
  requireHumanMailUser,
  requireMailboxAccess,
} from './threads.ts';

const MEMBERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const READERS: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

function toThreadLinkView(
  row: {
    id: string;
    mailbox_id: string;
    thread_id: string;
    target_kind: string;
    target_id: string;
    created_by: string;
    created_at: Date | string;
  },
  chatTarget?: { channelId: string; parentMessageId: string | null } | null,
): MailThreadLinkView {
  return zMailThreadLinkView.parse({
    id: row.id,
    mailboxId: row.mailbox_id,
    threadId: row.thread_id,
    targetKind: row.target_kind,
    targetId: row.target_id,
    ...(row.target_kind === 'messenger_message'
      ? {
          channelId: chatTarget?.channelId ?? null,
          parentMessageId: chatTarget?.parentMessageId ?? null,
        }
      : {}),
    createdBy: row.created_by,
    createdAt: isoOf(row.created_at),
  });
}

async function upsertThreadLink(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  params: {
    mailboxId: string;
    threadId: string;
    targetKind: MailThreadLinkTargetKind;
    targetId: string;
    createdBy: string;
    chatTarget?: { channelId: string; parentMessageId: string | null } | null;
  },
): Promise<{ link: MailThreadLinkView; alreadyLinked: boolean }> {
  const inserted = await ctx.trx
    .insertInto('ludy_mail.thread_link')
    .values({
      org_id: ctx.orgId,
      mailbox_id: params.mailboxId,
      thread_id: params.threadId,
      target_kind: params.targetKind,
      target_id: params.targetId,
      created_by: params.createdBy,
      created_at: ctx.now,
    })
    .onConflict((oc) => oc.columns(['org_id', 'thread_id', 'target_kind', 'target_id']).doNothing())
    .returningAll()
    .executeTakeFirst();

  if (inserted) {
    return { link: toThreadLinkView(inserted, params.chatTarget), alreadyLinked: false };
  }

  const existing = await ctx.trx
    .selectFrom('ludy_mail.thread_link')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .where('thread_id', '=', params.threadId)
    .where('target_kind', '=', params.targetKind)
    .where('target_id', '=', params.targetId)
    .executeTakeFirstOrThrow();
  return { link: toThreadLinkView(existing, params.chatTarget), alreadyLinked: true };
}

async function requireTargetAppEnabled(
  ctx: Pick<CommandContext, 'installed' | 'appEnabled'>,
  appId: 'messenger' | 'projects' | 'crm' | 'finance',
  vietnameseLabel: string,
): Promise<void> {
  const enabled = ctx.installed(appId) && (typeof ctx.appEnabled === 'function' ? await ctx.appEnabled(appId) : false);
  if (!enabled) {
    throw new DomainError('MODULE_OFF', 404, `Ứng dụng ${vietnameseLabel} đang tắt cho tổ chức này`, {
      module: appId,
    });
  }
}

// Org-slug-independent path so saved cross-app references keep working after an org rename (#14031).
function threadDeepLink(mailboxId: string, threadId: string): string {
  return `/mail?mailbox=${mailboxId}&thread=${threadId}`;
}

function cleanSingleLine(raw: string, maxLen: number): string {
  return raw
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function stripControlChars(raw: string, maxLen: number): string {
  return raw
    .replace(/(?!\n|\t)\p{Cc}/gu, '')
    .trim()
    .slice(0, maxLen);
}

const MAX_MATCH_PARTIES = 20;
const MAX_MATCH_COMPANIES = 10;
const MAX_MATCH_DEALS = 10;
const MAX_MATCH_DUPLICATES = 30;

interface MatchedParty {
  id: string;
  name: string;
  kind: string;
  email: string;
  // Populated when a company is listed only because matched employee(s) work there (#13960).
  matchedViaContactNames?: string[];
  // The kept record first, then the duplicates merged into it: a merge leaves deals on the record they were made for.
  recordIds: string[];
}

/**
 * The contacts whose email is in the list, then the companies those people work at (#13958): a deal usually belongs to
 * the company while the email comes from a person. A merged duplicate stands for the contact that was kept; only the
 * kept contact's company_id is read (matching the CRM contact screens, #13960).
 */
async function matchParties(
  ctx: Pick<CommandContext, 'trx' | 'orgId'>,
  emails: readonly string[],
): Promise<MatchedParty[]> {
  const matched = new Map<string, MatchedParty>();
  const add = (row: { id: string; name: string; kind: string; email: string | null }, matchedViaContactNames?: string[]): void => {
    if (matched.has(row.id)) return;
    matched.set(row.id, {
      id: row.id,
      name: row.name,
      kind: row.kind,
      email: row.email ?? '',
      ...(matchedViaContactNames && matchedViaContactNames.length > 0 ? { matchedViaContactNames } : {}),
      recordIds: [row.id],
    });
  };

  // The email is compared by the same expression as party_email_key_idx.
  const people = await sql<{
    id: string;
    name: string;
    kind: string;
    email: string | null;
    company_id: string | null;
  }>`
    SELECT DISTINCT ON (p.name, p.id) p.id, p.name, p.kind, src.email, p.company_id
    FROM ludy_kernel.party src
    JOIN ludy_kernel.party p ON p.org_id = src.org_id AND p.id = COALESCE(src.duplicate_of, src.id)
    WHERE src.org_id = ${ctx.orgId}::uuid
      AND src.email IS NOT NULL
      AND pg_catalog.lower(pg_catalog.btrim(src.email)) = ANY(${emails}::text[])
      AND src.erased_at IS NULL
      AND p.erased_at IS NULL
    ORDER BY p.name, p.id, (src.id = p.id) DESC, src.id
    LIMIT ${MAX_MATCH_PARTIES}
  `.execute(ctx.trx);
  for (const row of people.rows) add(row);

  const companyIds = [...new Set(people.rows.flatMap((row) => (row.company_id ? [row.company_id] : [])))];
  if (companyIds.length > 0) {
    const companies = await sql<{ id: string; name: string; kind: string; email: string | null; src_ids: string[] }>`
      SELECT c.id, c.name, c.kind, c.email, pg_catalog.array_agg(DISTINCT src.id) AS src_ids
      FROM ludy_kernel.party src
      JOIN ludy_kernel.party c ON c.org_id = src.org_id AND c.id = COALESCE(src.duplicate_of, src.id)
      WHERE src.org_id = ${ctx.orgId}::uuid
        AND src.id = ANY(${companyIds}::uuid[])
        AND c.erased_at IS NULL
      GROUP BY c.id, c.name, c.kind, c.email
      ORDER BY c.name, c.id
      LIMIT ${MAX_MATCH_COMPANIES}
    `.execute(ctx.trx);
    for (const row of companies.rows) {
      if (matched.has(row.id)) continue;
      const srcIdSet = new Set(row.src_ids);
      const viaNames = [
        ...new Set(people.rows.filter((p) => p.company_id !== null && srcIdSet.has(p.company_id)).map((p) => p.name)),
      ];
      add(row, viaNames);
    }
  }

  if (matched.size > 0) {
    // One duplicate of each record before the second of any, so a record with many cannot use up the limit.
    const duplicates = await sql<{ id: string; duplicate_of: string }>`
      SELECT d.id, d.duplicate_of
      FROM ludy_kernel.party d
      WHERE d.org_id = ${ctx.orgId}::uuid
        AND d.duplicate_of = ANY(${[...matched.keys()]}::uuid[])
        AND d.erased_at IS NULL
      ORDER BY pg_catalog.row_number() OVER (PARTITION BY d.duplicate_of ORDER BY d.id), d.duplicate_of
      LIMIT ${MAX_MATCH_DUPLICATES}
    `.execute(ctx.trx);
    for (const row of duplicates.rows) matched.get(row.duplicate_of)?.recordIds.push(row.id);
  }
  return [...matched.values()];
}

// ============================================================================
// Queries
// ============================================================================

export const mailThreadLinks = defineQuery({
  name: 'mail.thread.links',
  input: zMailThreadLinksListInput,
  access: READERS,
  handler: async (ctx, input): Promise<MailThreadLinkView[]> => {
    requireHumanMailUser(ctx);

    const thread = await ctx.trx
      .selectFrom('ludy_mail.thread')
      .select(['id', 'mailbox_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.threadId)
      .executeTakeFirst();
    if (!thread) {
      throw new DomainError('MAIL_THREAD_NOT_FOUND', 404, 'Không tìm thấy chuỗi email');
    }
    await requireMailboxAccess(ctx, thread.mailbox_id, 'read');

    const rows = await ctx.trx
      .selectFrom('ludy_mail.thread_link')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', thread.mailbox_id)
      .where('thread_id', '=', thread.id)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(100)
      .execute();

    // Resolve channelId/parentMessageId for saved Messenger links in one batched caller-RLS query
    // (zero cross-module SQL; fail-closed: inaccessible private/DM channels resolve to null).
    const messengerMessageIds = [
      ...new Set(rows.filter((r) => r.target_kind === 'messenger_message').map((r) => r.target_id)),
    ];
    const chatTargetByMessageId = new Map<string, { channelId: string; parentMessageId: string | null }>();
    if (messengerMessageIds.length > 0) {
      const messengerEnabled =
        ctx.installed('messenger') &&
        (typeof ctx.appEnabled === 'function' ? await ctx.appEnabled('messenger') : false);
      if (messengerEnabled) {
        try {
          const resolved = await ctx.query<MessengerMessageChannelRef[]>('messenger.message.channels', {
            messageIds: messengerMessageIds,
          });
          if (resolved.status === 'ok') {
            for (const ref of resolved.value) {
              chatTargetByMessageId.set(ref.messageId, {
                channelId: ref.channelId,
                parentMessageId: ref.parentMessageId,
              });
            }
          }
        } catch (err) {
          if (!(err instanceof DomainError && (err.code === 'MODULE_OFF' || err.code === 'FORBIDDEN'))) {
            throw err;
          }
        }
      }
    }

    return rows.map((row) =>
      toThreadLinkView(
        row,
        row.target_kind === 'messenger_message' ? (chatTargetByMessageId.get(row.target_id) ?? null) : undefined,
      ),
    );
  },
});

export const mailCrossAppCrmMatches = defineQuery({
  name: 'mail.cross_app.crm_matches',
  input: zMailCrossAppCrmMatchesInput,
  access: READERS,
  handler: async (ctx, input): Promise<MailCrossAppCrmMatchesResult> => {
    requireHumanMailUser(ctx);

    const thread = await ctx.trx
      .selectFrom('ludy_mail.thread')
      .select(['id', 'mailbox_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.threadId)
      .executeTakeFirst();
    if (!thread) {
      throw new DomainError('MAIL_THREAD_NOT_FOUND', 404, 'Không tìm thấy chuỗi email');
    }

    const { mailbox } = await requireMailboxAccess(ctx, thread.mailbox_id, 'read');
    const selfEmail = mailbox.email_address.trim().toLowerCase();

    const msgRows = await ctx.trx
      .selectFrom('ludy_mail.message')
      .select(['from_address', 'reply_to_addresses', 'to_addresses', 'cc_addresses'])
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', mailbox.id)
      .where('thread_id', '=', thread.id)
      .where('status', '<>', 'draft')
      .where('pii_erased_at', 'is', null)
      .orderBy(sql`COALESCE(sent_at, created_at)`, 'desc')
      .limit(20)
      .execute();

    const emails = new Set<string>();
    for (const m of msgRows) {
      const from = m.from_address.trim().toLowerCase();
      if (from && from !== selfEmail) emails.add(from);
      // A contact form or marketplace sends from a noreply address and puts the customer in Reply-To (#13785).
      for (const addr of [
        ...parseAddressList(m.reply_to_addresses),
        ...parseAddressList(m.to_addresses),
        ...parseAddressList(m.cc_addresses),
      ]) {
        const e = addr.email.trim().toLowerCase();
        if (e && e !== selfEmail) emails.add(e);
      }
    }

    const crmEnabled = ctx.installed('crm') && (typeof ctx.appEnabled === 'function' ? await ctx.appEnabled('crm') : false);

    const matches: MailCrossAppCrmMatchParty[] = [];
    if (emails.size > 0) {
      const emailList = [...emails].slice(0, 30);
      const parties = await matchParties(ctx, emailList);

      const allRecordIds = [...new Set(parties.flatMap((p) => p.recordIds))];
      const dealsByPartyId = new Map<string, MailCrossAppCrmMatchDeal[]>();
      if (crmEnabled && allRecordIds.length > 0) {
        try {
          const dealsLookup = await ctx.query<
            Array<{
              id: string;
              partyId: string;
              title: string;
              stageId: string;
              stageName: string;
              stageKind: string;
              pipelineName: string;
            }>
          >('crm.party.open_deals', { partyIds: allRecordIds, perPartyLimit: MAX_MATCH_DEALS });
          if (dealsLookup.status === 'ok') {
            for (const d of dealsLookup.value) {
              if (d.stageKind !== 'open') continue;
              let list = dealsByPartyId.get(d.partyId);
              if (!list) {
                list = [];
                dealsByPartyId.set(d.partyId, list);
              }
              list.push({
                id: d.id,
                title: d.title,
                stageName: d.stageName || d.pipelineName || '',
                status: d.stageKind,
              });
            }
          }
        } catch (err) {
          if (!(err instanceof DomainError && (err.code === 'MODULE_OFF' || err.code === 'FORBIDDEN'))) {
            throw err;
          }
        }
      }

      for (const p of parties) {
        const openDeals: MailCrossAppCrmMatchDeal[] = [];
        const seenDealIds = new Set<string>();
        for (const recordId of p.recordIds) {
          if (openDeals.length >= MAX_MATCH_DEALS) break;
          for (const d of dealsByPartyId.get(recordId) ?? []) {
            if (openDeals.length >= MAX_MATCH_DEALS) break;
            if (seenDealIds.has(d.id)) continue;
            seenDealIds.add(d.id);
            openDeals.push(d);
          }
        }
        matches.push({
          partyId: p.id,
          name: p.name,
          kind: p.kind,
          email: p.email,
          ...(p.matchedViaContactNames && p.matchedViaContactNames.length > 0
            ? { matchedViaContactNames: p.matchedViaContactNames }
            : {}),
          openDeals,
        });
      }
    }

    const existingRows = await ctx.trx
      .selectFrom('ludy_mail.thread_link')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', mailbox.id)
      .where('thread_id', '=', thread.id)
      .where('target_kind', 'in', ['crm_party', 'crm_deal'])
      .orderBy('created_at', 'desc')
      .execute();

    return zMailCrossAppCrmMatchesResult.parse({
      threadId: thread.id,
      crmEnabled,
      matches,
      existingLinks: existingRows.map((row) => toThreadLinkView(row)),
    });
  },
});

export const mailCrossAppAttachmentForFinance = defineQuery({
  name: 'mail.cross_app.attachment_for_finance',
  input: zMailCrossAppAttachmentForFinanceInput,
  access: MEMBERS,
  handler: async (ctx, input): Promise<MailCrossAppAttachmentForFinanceView> => {
    requireHumanMailUser(ctx);
    await requireTargetAppEnabled(ctx, 'finance', 'Tài chính');

    const row = await ctx.trx
      .selectFrom('ludy_mail.message_attachment as a')
      .innerJoin('ludy_mail.message as m', (join) =>
        join
          .onRef('m.org_id', '=', 'a.org_id')
          .onRef('m.mailbox_id', '=', 'a.mailbox_id')
          .onRef('m.id', '=', 'a.message_id'),
      )
      .select([
        'a.id as attachment_id',
        'a.mailbox_id',
        'm.thread_id',
        'a.message_id',
        'a.filename',
        'a.content_type',
        'a.size_bytes',
        'a.sha256',
        'a.storage_key',
        'a.finance_file_id',
      ])
      .where('a.org_id', '=', ctx.orgId)
      .where('a.id', '=', input.attachmentId)
      .where(NOT_DETACHED_TOMBSTONE_M)
      .executeTakeFirst();

    if (!row) {
      throw new DomainError('MAIL_ATTACHMENT_NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm');
    }

    await requireMailboxAccess(ctx, row.mailbox_id, 'write');

    let existingFileGeneration: string | null = null;
    let existingLink: MailThreadLinkView | null = null;
    if (row.finance_file_id !== null) {
      const [fileRow, linkRow] = await Promise.all([
        ctx.trx
          .selectFrom('ludy_kernel.file')
          .select('generation')
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', row.finance_file_id)
          .executeTakeFirst(),
        ctx.trx
          .selectFrom('ludy_mail.thread_link')
          .selectAll()
          .where('org_id', '=', ctx.orgId)
          .where('thread_id', '=', row.thread_id)
          .where('target_kind', '=', 'finance_document')
          .where('target_id', '=', row.finance_file_id)
          .executeTakeFirst(),
      ]);
      existingFileGeneration = fileRow?.generation ?? null;
      existingLink = linkRow ? toThreadLinkView(linkRow) : null;
    } else {
      // Fail closed BEFORE BlobStore copy if an incompatible or erased file already owns (org_id, sha256).
      const preExisting = await ctx.trx
        .selectFrom('ludy_kernel.file')
        .select(['source', 'promoted_at', 'erased_at'])
        .where('org_id', '=', ctx.orgId)
        .where('sha256', '=', row.sha256.toLowerCase())
        .executeTakeFirst();
      if (preExisting) {
        const compatible =
          preExisting.source === 'upload' ||
          preExisting.source === 'email' ||
          preExisting.promoted_at !== null ||
          preExisting.source === 'social' ||
          preExisting.source === 'expense_receipt';
        if (!compatible || preExisting.erased_at !== null) {
          throw new DomainError(
            'FILE_SOURCE_CONFLICT',
            409,
            'Tệp này đã tồn tại với mục đích khác trong tổ chức nên không thể chuyển sang Tài chính',
          );
        }
      }
    }

    return zMailCrossAppAttachmentForFinanceView.parse({
      attachmentId: row.attachment_id,
      mailboxId: row.mailbox_id,
      threadId: row.thread_id,
      messageId: row.message_id,
      filename: row.filename,
      contentType: row.content_type,
      sizeBytes: Number(row.size_bytes),
      sha256: row.sha256,
      storageKey: row.storage_key,
      financeFileId: row.finance_file_id ?? null,
      existingFileGeneration,
      existingLink,
    });
  },
});

// ============================================================================
// Commands (4 Human-Only Cross-App Superpowers)
// ============================================================================

export const mailCrossAppForwardToChat = defineCommand({
  name: 'mail.cross_app.forward_to_chat',
  input: zMailCrossAppForwardToChatInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  handler: async (ctx, input): Promise<MailCrossAppForwardToChatResult> => {
    const { userId } = requireHumanMailUser(ctx);
    await requireTargetAppEnabled(ctx, 'messenger', 'Ludy Chat');

    const thread = await ctx.trx
      .selectFrom('ludy_mail.thread')
      .select(['id', 'mailbox_id', 'subject', 'snippet', 'last_message_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.threadId)
      .executeTakeFirst();

    if (!thread) {
      throw new DomainError('MAIL_THREAD_NOT_FOUND', 404, 'Không tìm thấy chuỗi email');
    }

    await requireMailboxAccess(ctx, thread.mailbox_id, 'write');

    // Ground card excerpt strictly on caller-visible non-draft messages (never author_only drafts).
    const latest = await ctx.trx
      .selectFrom('ludy_mail.message')
      .select(['from_address', 'from_name', 'subject', 'body_text', 'sent_at', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', thread.mailbox_id)
      .where('thread_id', '=', thread.id)
      .where('status', '<>', 'draft')
      .where('pii_erased_at', 'is', null)
      .orderBy(sql`COALESCE(sent_at, created_at)`, 'desc')
      .orderBy('id', 'desc')
      .limit(1)
      .executeTakeFirst();

    const deepLink = threadDeepLink(thread.mailbox_id, thread.id);
    const subjectLine = cleanSingleLine(latest?.subject || thread.subject || '(Không có tiêu đề)', 200);
    const senderLabel = latest
      ? latest.from_name
        ? `${cleanSingleLine(latest.from_name, 100)} <${cleanSingleLine(latest.from_address, 160)}>`
        : cleanSingleLine(latest.from_address, 160)
      : 'Không rõ người gửi';
    const sentIso = isoOf(latest?.sent_at ?? latest?.created_at ?? thread.last_message_at).slice(0, 16).replace('T', ' ');
    const excerpt = cleanSingleLine(latest?.body_text || thread.snippet || '', 400);

    const cardLines: string[] = [];
    const cleanNote = input.note ? stripControlChars(input.note, 2000) : '';
    if (cleanNote.length > 0) {
      cardLines.push(cleanNote);
      cardLines.push('');
    }
    cardLines.push(`[Email] ${subjectLine}`);
    cardLines.push(`Từ: ${senderLabel} (${sentIso} UTC)`);
    if (excerpt) cardLines.push(`Trích đoạn: ${excerpt}`);
    cardLines.push(`Mở chuỗi email: ${deepLink}`);

    const body = cardLines.join('\n').slice(0, 4000);

    // Enforces target Messenger channel membership & ACL under caller's own user RLS context.
    const sent = await ctx.run<{ message: { id: string; channelId: string; parentMessageId?: string | null } }>(
      'messenger.message.send',
      {
        channelId: input.channelId,
        body,
        ...(input.parentMessageId ? { parentMessageId: input.parentMessageId } : {}),
      },
    );

    const { link } = await upsertThreadLink(ctx, {
      mailboxId: thread.mailbox_id,
      threadId: thread.id,
      targetKind: 'messenger_message',
      targetId: sent.message.id,
      createdBy: userId,
      chatTarget: {
        channelId: sent.message.channelId,
        parentMessageId: sent.message.parentMessageId ?? null,
      },
    });

    ctx.audit({
      mailboxId: thread.mailbox_id,
      threadId: thread.id,
      channelId: sent.message.channelId,
      messageId: sent.message.id,
      linkId: link.id,
    });

    return zMailCrossAppForwardToChatResult.parse({
      threadId: thread.id,
      channelId: sent.message.channelId,
      messageId: sent.message.id,
      link,
    });
  },
});

export const mailCrossAppCreateTask = defineCommand({
  name: 'mail.cross_app.create_task',
  input: zMailCrossAppCreateTaskInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  handler: async (ctx, input): Promise<MailCrossAppCreateTaskResult> => {
    const { userId } = requireHumanMailUser(ctx);

    const thread = await ctx.trx
      .selectFrom('ludy_mail.thread')
      .select(['id', 'mailbox_id', 'subject', 'snippet'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.threadId)
      .executeTakeFirst();

    if (!thread) {
      throw new DomainError('MAIL_THREAD_NOT_FOUND', 404, 'Không tìm thấy chuỗi email');
    }

    await requireMailboxAccess(ctx, thread.mailbox_id, 'write');

    const deepLink = threadDeepLink(thread.mailbox_id, thread.id);
    const title = cleanSingleLine(input.title || thread.subject || 'Việc từ email', 300) || 'Việc từ email';
    const descParts: string[] = [];
    const cleanDesc = input.description ? stripControlChars(input.description, 8000) : '';
    if (cleanDesc.length > 0) {
      descParts.push(cleanDesc);
    } else if (thread.snippet.trim().length > 0) {
      descParts.push(cleanSingleLine(thread.snippet, 600));
    }
    descParts.push(`Nguồn email: ${deepLink}`);
    const description = descParts.join('\n\n').slice(0, 10_000);

    if (input.projectId) {
      await requireTargetAppEnabled(ctx, 'projects', 'Dự án');
    }

    // Always create email-derived tasks through kernel.task.create_from_source so tainted=true and
    // source_ref={ type: 'mail.thread', id: thread.id } propagate to AI assignee wakeups (ADR-0029/P03).
    const created = await ctx.run<{ taskId: string }>('kernel.task.create_from_source', {
      sourceType: 'mail.thread',
      sourceId: thread.id,
      title,
      description,
      titleFromSource: input.title === undefined,
      positionId: input.assigneePositionId ?? null,
      due: input.due ?? null,
    });
    const taskId = created.taskId;
    let projectId: string | null = null;

    if (input.projectId) {
      // Enforces target Project membership & non-archived ACL under caller's own user RLS context;
      // any refusal rolls back the entire transaction including kernel.task.create_from_source.
      const added = await ctx.run<{ projectId: string; taskId: string; added: boolean }>('projects.task.add', {
        projectId: input.projectId,
        taskId,
      });
      projectId = added.projectId;
      if (input.priority && input.priority !== 'none') {
        await ctx.run('projects.task.set_metadata', {
          projectId,
          taskId,
          priority: input.priority,
        });
      }
    }

    const { link } = await upsertThreadLink(ctx, {
      mailboxId: thread.mailbox_id,
      threadId: thread.id,
      targetKind: 'task',
      targetId: taskId,
      createdBy: userId,
    });

    ctx.audit({
      mailboxId: thread.mailbox_id,
      threadId: thread.id,
      projectId,
      taskId,
      linkId: link.id,
    });

    return zMailCrossAppCreateTaskResult.parse({
      threadId: thread.id,
      taskId,
      projectId,
      link,
    });
  },
});

export const mailCrossAppLinkCrm = defineCommand({
  name: 'mail.cross_app.link_crm',
  input: zMailCrossAppLinkCrmInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MEMBERS,
  handler: async (ctx, input): Promise<MailCrossAppLinkCrmResult> => {
    const { userId } = requireHumanMailUser(ctx);
    await requireTargetAppEnabled(ctx, 'crm', 'CRM');

    const thread = await ctx.trx
      .selectFrom('ludy_mail.thread')
      .select(['id', 'mailbox_id', 'subject', 'snippet'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.threadId)
      .executeTakeFirst();

    if (!thread) {
      throw new DomainError('MAIL_THREAD_NOT_FOUND', 404, 'Không tìm thấy chuỗi email');
    }

    await requireMailboxAccess(ctx, thread.mailbox_id, 'write');

    // Enforce target CRM Contact/Deal existence and caller visibility via CRM queries (zero cross-module SQL).
    let canonicalTargetId: string;
    let partyId: string;
    let dealId: string | null = null;

    if (input.targetKind === 'crm_party') {
      const contactLookup = await ctx.query<{ id: string }>('crm.contact.get', { partyId: input.targetId });
      if (contactLookup.status !== 'ok') {
        throw new DomainError('MODULE_OFF', 404, 'Ứng dụng CRM đang tắt cho tổ chức này', { module: 'crm' });
      }
      canonicalTargetId = contactLookup.value.id;
      partyId = contactLookup.value.id;
    } else {
      const dealLookup = await ctx.query<{ id: string; partyId: string }>('crm.deal.get', { dealId: input.targetId });
      if (dealLookup.status !== 'ok') {
        throw new DomainError('MODULE_OFF', 404, 'Ứng dụng CRM đang tắt cho tổ chức này', { module: 'crm' });
      }
      canonicalTargetId = dealLookup.value.id;
      partyId = dealLookup.value.partyId;
      dealId = dealLookup.value.id;
    }

    const { link, alreadyLinked } = await upsertThreadLink(ctx, {
      mailboxId: thread.mailbox_id,
      threadId: thread.id,
      targetKind: input.targetKind,
      targetId: canonicalTargetId,
      createdBy: userId,
    });

    let activityId: string | null = null;
    if (input.logActivity && !alreadyLinked) {
      const deepLink = threadDeepLink(thread.mailbox_id, thread.id);
      const subjectLabel = cleanSingleLine(thread.subject || 'Chuỗi email', 140) || 'Chuỗi email';
      const summaryParts = [
        ...(thread.snippet.trim() ? [cleanSingleLine(thread.snippet, 400)] : []),
        `Liên kết từ Ludy Mail: ${deepLink}`,
      ];
      const activity = await ctx.run<{ id: string }>('crm.activity.create', {
        partyId,
        ...(dealId ? { dealId } : {}),
        kind: 'note',
        channel: 'other',
        title: `Email: ${subjectLabel}`.slice(0, 200),
        summary: summaryParts.join('\n').slice(0, 2000),
      });
      activityId = activity.id;
    }

    ctx.audit({
      mailboxId: thread.mailbox_id,
      threadId: thread.id,
      targetKind: input.targetKind,
      targetId: canonicalTargetId,
      partyId,
      dealId,
      alreadyLinked,
      activityId,
      linkId: link.id,
    });

    return zMailCrossAppLinkCrmResult.parse({
      threadId: thread.id,
      targetKind: input.targetKind,
      targetId: canonicalTargetId,
      partyId,
      dealId,
      alreadyLinked,
      activityId,
      link,
    });
  },
});

export const mailCrossAppSendAttachmentToFinance = defineCommand({
  name: 'mail.cross_app.send_attachment_to_finance',
  input: zMailCrossAppSendAttachmentToFinanceCommandInput,
  // Calls kernel.file.ingest (R2 external -> QUEUES.extract ['provider:ai']).
  risk: 'R2',
  sideEffect: 'external',
  access: MEMBERS,
  handler: async (ctx, input): Promise<MailCrossAppSendAttachmentToFinanceResult> => {
    const { userId } = requireHumanMailUser(ctx);
    await requireTargetAppEnabled(ctx, 'finance', 'Tài chính');

    const att = await ctx.trx
      .selectFrom('ludy_mail.message_attachment')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.attachmentId)
      .forUpdate()
      .executeTakeFirst();

    if (!att) {
      throw new DomainError('MAIL_ATTACHMENT_NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm');
    }

    await requireMailboxAccess(ctx, att.mailbox_id, 'write');

    const msg = await ctx.trx
      .selectFrom('ludy_mail.message')
      .select(['id', 'thread_id'])
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', att.mailbox_id)
      .where('id', '=', att.message_id)
      .where(NOT_DETACHED_TOMBSTONE)
      .executeTakeFirst();

    if (!msg) {
      throw new DomainError('MAIL_MESSAGE_NOT_FOUND', 404, 'Không tìm thấy thư chứa tệp đính kèm');
    }

    // Idempotent fast-path: attachment was already handed over to Finance.
    if (att.finance_file_id !== null) {
      const { link } = await upsertThreadLink(ctx, {
        mailboxId: att.mailbox_id,
        threadId: msg.thread_id,
        targetKind: 'finance_document',
        targetId: att.finance_file_id,
        createdBy: userId,
      });
      return zMailCrossAppSendAttachmentToFinanceResult.parse({
        attachmentId: att.id,
        threadId: msg.thread_id,
        fileId: att.finance_file_id,
        alreadySent: true,
        duplicate: true,
        tainted: true,
        link,
      });
    }

    const expectedSha = att.sha256.toLowerCase();
    const expectedDestKey = fileKey(ctx.orgId, expectedSha);
    if (input.sha256.toLowerCase() !== expectedSha || input.storageKey !== expectedDestKey) {
      throw new DomainError(
        'MAIL_ATTACHMENT_INTEGRITY_MISMATCH',
        422,
        'Khóa lưu trữ hoặc mã băm SHA-256 của tệp đính kèm không khớp',
      );
    }

    // Guard against silently stamping a non-document file (e.g., import, sign_document, sign_sealed, agreement,
    // hr_evidence) that shares the same SHA-256 bytes: kernel.file.ingest exempts source='email' from
    // FILE_SOURCE_CONFLICT/FILE_IS_IMPORT so inbound mail batches do not fail, so we verify here before and after.
    const preExistingFile = await ctx.trx
      .selectFrom('ludy_kernel.file')
      .select(['id', 'source', 'promoted_at', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('sha256', '=', expectedSha)
      .executeTakeFirst();

    if (preExistingFile) {
      const isDocumentCompatible =
        preExistingFile.source === 'upload' ||
        preExistingFile.source === 'email' ||
        preExistingFile.promoted_at !== null ||
        preExistingFile.source === 'social' ||
        preExistingFile.source === 'expense_receipt';
      if (!isDocumentCompatible || preExistingFile.erased_at !== null) {
        throw new DomainError(
          'FILE_SOURCE_CONFLICT',
          409,
          'Tệp này đã tồn tại với mục đích khác trong tổ chức nên không thể chuyển sang Tài chính',
        );
      }
    }

    // Single write path via kernel.file.ingest (never writes directly to finance tables).
    // Preserves createdBy = ctx.actor.userId (four-eyes authorship) and queues Finance's extraction/approval pipeline.
    const filed = await ctx.run<{ fileId: string; duplicate: boolean }>('kernel.file.ingest', {
      filename: att.filename.slice(0, 255),
      contentType: att.content_type.slice(0, 100),
      sizeBytes: Number(att.size_bytes),
      sha256: expectedSha,
      storageKey: expectedDestKey,
      generation: input.generation,
      source: 'email',
      ...(input.legalEntityId ? { legalEntityId: input.legalEntityId } : {}),
    });

    if (filed.duplicate) {
      const ingestedRow = await ctx.trx
        .selectFrom('ludy_kernel.file')
        .select(['source', 'promoted_at', 'erased_at'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', filed.fileId)
        .executeTakeFirst();
      const acceptedByFinance =
        ingestedRow !== undefined &&
        ingestedRow.erased_at === null &&
        (ingestedRow.source === 'upload' || ingestedRow.source === 'email' || ingestedRow.promoted_at !== null);
      if (!acceptedByFinance) {
        throw new DomainError(
          'FILE_SOURCE_CONFLICT',
          409,
          'Tệp này đã tồn tại với mục đích khác trong tổ chức nên không thể chuyển sang Tài chính',
        );
      }
    }

    await ctx.trx
      .updateTable('ludy_mail.message_attachment')
      .set({ finance_file_id: filed.fileId })
      .where('org_id', '=', ctx.orgId)
      .where('mailbox_id', '=', att.mailbox_id)
      .where('id', '=', att.id)
      .execute();

    const { link } = await upsertThreadLink(ctx, {
      mailboxId: att.mailbox_id,
      threadId: msg.thread_id,
      targetKind: 'finance_document',
      targetId: filed.fileId,
      createdBy: userId,
    });

    ctx.audit({
      mailboxId: att.mailbox_id,
      threadId: msg.thread_id,
      attachmentId: att.id,
      fileId: filed.fileId,
      duplicate: filed.duplicate,
      linkId: link.id,
    });

    return zMailCrossAppSendAttachmentToFinanceResult.parse({
      attachmentId: att.id,
      threadId: msg.thread_id,
      fileId: filed.fileId,
      alreadySent: false,
      duplicate: filed.duplicate,
      tainted: true,
      link,
    });
  },
});

export const crossAppQueries = [
  mailThreadLinks,
  mailCrossAppCrmMatches,
  mailCrossAppAttachmentForFinance,
] as const;

export const crossAppCommands = [
  mailCrossAppForwardToChat,
  mailCrossAppCreateTask,
  mailCrossAppLinkCrm,
  mailCrossAppSendAttachmentToFinance,
] as const;
