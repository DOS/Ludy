// SPDX-License-Identifier: AGPL-3.0-only
// The "minutes draft ready" notice (#3730) and rich render-time post-meeting summary email (#13619, Refs #13392 Slice 3, ADR-0049):
// when Vy's summary run of a meeting is stored as ready (either clicked by the recorder or auto-chained post-call),
// the recorder gets one in-app notice, one browser push (when enabled), and one email. Outbox events, notifications, and
// mail_message.payload hold ids, org, path, and language ONLY, never a word of the summary or meeting title.
// Rich content (Summary, Decisions, Action Items) is stored for at most 36 hours in ludy_meetings.summary_mail_preview
// and fetched at mail-render time inside the sealed read-only member_briefing context via meetings.summary_ready.mail_content.
// When the recorder explicitly opts in via meetings.summary_mail.set (defaults OFF), active non-viewer internal org attendees
// (meeting_reader rows) also receive the summary email while respecting each attendee's own meetings.summary_ready mute.
// External guests NEVER receive automatic emails; they require explicit 1-tap human approval via meetings.followup.send.
import { sql } from 'kysely';
import { batchCreateMailMessages, createMailMessage, notifyMembers, outboxEvent, uploaderEntity } from '@ludy/kernel';
import {
  SUMMARY_MAIL_PREVIEW_CAPS,
  SUMMARY_READY_EVENT,
  SUMMARY_READY_KIND,
  SUMMARY_READY_MAIL_CONTENT_COMMAND,
  SUMMARY_READY_MAIL_SOURCE,
  SUMMARY_READY_MAIL_TEMPLATE,
  followupIsExternalAddress,
  followupOwnDomainsOf,
  isMailAddress,
  zPostCallSummaryReady,
  zSummaryMailPreviewActionItem,
  zSummaryMailSettingEmpty,
  zSummaryMailSettingSet,
  zSummaryMailSettingState,
  zSummaryReadyDispatch,
  zSummaryReadyEvent,
  zSummaryReadyMail,
  zSummaryReadyMailContent,
  zSummaryReadyMailContentInput,
  zSummaryReadyRef,
  type SummaryMailPreviewActionItem,
  type SummaryMailSettingState,
  type SummaryReadyMailContent,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery } from '@ludy/kernel-runtime';
import { ROLES, clockNow, openMeeting, userOf } from './transcript.ts';

// Fixed one-line mail subjects: never carry a meeting title or draft text.
const SUBJECT = { vi: 'Bản nháp biên bản đã sẵn sàng để bạn xem', en: 'Your minutes draft is ready for review' } as const;
const ATTENDEE_SUBJECT = { vi: 'Tóm tắt cuộc họp đã sẵn sàng', en: 'Meeting summary is ready' } as const;
const ORG_DOMAIN_MEMBER_LIMIT = 200;
const ORG_NAME_MAX = 200;
const GRAPHEME_SEGMENTER = new Intl.Segmenter('en', { granularity: 'grapheme' });
const INLINE_BREAK_RE = /[\r\n\t\v\f\u0085\u2028\u2029]+/g;
// Strip controls (\p{Cc}), format/BiDi/zero-width (\p{Cf}), lone surrogates (\p{Cs}), invisible fillers,
// interlinear annotation controls, and Unicode Tags. U+034F (CGJ) stays outside [...] for lint.
const ORG_UNSAFE_RE =
  /(?:[\p{Cc}\p{Cf}\p{Cs}\u115f\u1160\u180e\u2800\u3164\uffa0\ufff9-\ufffb\u{e0000}-\u{e007f}]|\u034f)+/gu;
const MULTI_SPACE_RE = /[ \u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]+/g;
const EMAIL_UNSAFE_RE = /[\p{Cc}\p{Cf}\p{Cs}]/u;

function clampGraphemeSafe(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) return text;
  let out = '';
  for (const { segment } of GRAPHEME_SEGMENTER.segment(text)) {
    if (out.length + segment.length > maxUnits) break;
    out += segment;
  }
  return out.trimEnd();
}

function sanitizeOrgPart(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(INLINE_BREAK_RE, ' ')
    .replace(ORG_UNSAFE_RE, '')
    .normalize('NFC')
    .replace(MULTI_SPACE_RE, ' ')
    .trim();
  return clampGraphemeSafe(cleaned, ORG_NAME_MAX);
}

/**
 * Sanitizes an org display name (falling back to slug) for summary-ready mail payloads:
 * strips controls, BiDi/format chars, lone surrogates, and invisible fillers, normalizes to NFC,
 * and clamps grapheme-safely to <= 200 UTF-16 code units without splitting surrogate pairs.
 */
export function sanitizeSummaryReadyOrgName(name: string | null | undefined, slug: string | null | undefined): string {
  const fromName = sanitizeOrgPart(name);
  if (fromName !== '') return fromName;
  return sanitizeOrgPart(slug);
}

/**
 * Trims and validates a recipient email address for summary-ready mail dispatch.
 * Rejects non-strings, empty/whitespace-only addresses, control/format/surrogate characters, and invalid RFC 5322 addresses.
 */
export function sanitizeSummaryReadyEmail(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  if (EMAIL_UNSAFE_RE.test(raw)) return null;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length === 0 || !isMailAddress(trimmed)) return null;
  return trimmed;
}

export const summaryReady = defineCommand({
  name: 'meetings.summary.ready',
  input: zSummaryReadyRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId.trim().toLowerCase() }),
  handler: async (ctx, input): Promise<{ queued: true }> => {
    const userId = userOf(ctx.actor).trim().toLowerCase();
    const meetingId = input.meetingId.trim().toLowerCase();
    const runId = input.runId.trim().toLowerCase();
    const now = clockNow(ctx);
    const meeting = await openMeeting(ctx.trx, ctx.orgId, meetingId, now);
    // Only the recorder asks for a run, and only the recorder may announce it.
    if (meeting.recorder_user_id.trim().toLowerCase() !== userId) {
      throw new DomainError('FORBIDDEN', 403, 'Only the meeting recorder is told that the draft is ready');
    }
    const row = await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select('language')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', meetingId)
      .executeTakeFirst();
    if (!row) throw new DomainError('NOT_FOUND', 404, 'Meeting not found');
    const lang = row.language === 'en' ? 'en' : 'vi';
    let sharePreviewWithInternal = false;
    if (input.preview) {
      const setting = await ctx.trx
        .selectFrom('ludy_meetings.summary_mail_setting')
        .select('send_to_internal_attendees')
        .where('org_id', '=', ctx.orgId)
        .where('user_id', '=', userId)
        .executeTakeFirst();
      const includeInternal = setting?.send_to_internal_attendees === true;
      const { rows: upsertRows } = await sql<{ stored: boolean }>`
        SELECT ludy_meetings.summary_mail_preview_upsert(
          ${ctx.orgId}::uuid,
          ${meetingId}::uuid,
          ${runId}::uuid,
          ${userId}::uuid,
          ${lang}::text,
          ${includeInternal}::boolean,
          ${input.preview.summary}::text,
          ${JSON.stringify(input.preview.decisions)}::jsonb,
          ${JSON.stringify(input.preview.actionItems)}::jsonb,
          pg_catalog.now() + interval '36 hours'
        ) AS stored`.execute(ctx.trx);
      sharePreviewWithInternal = includeInternal && upsertRows[0]?.stored === true;
    }
    await ctx.emit(
      'meetings.summary.ready',
      zSummaryReadyEvent.parse({
        meetingId,
        runId,
        recorderUserId: userId,
        language: lang,
        ...(sharePreviewWithInternal ? { includeInternalAttendees: true } : {}),
      }),
    );
    ctx.audit({ meetingId, runId });
    return { queued: true };
  },
});

export const postCallSummaryReady = defineCommand({
  name: 'meetings.post_call.summary_ready',
  input: zPostCallSummaryReady,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId.trim().toLowerCase() }),
  handler: async (ctx, input): Promise<{ queued: boolean }> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Only a system actor may announce a post-call summary');
    }
    const meetingId = input.meetingId.trim().toLowerCase();
    const runId = input.runId.trim().toLowerCase();
    // The same worker-only lookup the run itself was opened with: no row for a deleted or expired meeting or a recorder who is no longer a member.
    const { rows } = await sql<{ recorder_user_id: string }>`
      SELECT recorder_user_id FROM ludy_meetings.meeting_post_call_owner(${ctx.orgId}::uuid, ${meetingId}::uuid, false)`.execute(ctx.trx);
    const rawRecorder = rows[0]?.recorder_user_id;
    if (!rawRecorder) {
      ctx.audit({ meetingId, runId, queued: false });
      return { queued: false };
    }
    const recorder = rawRecorder.trim().toLowerCase();
    let sharePreviewWithInternal = false;
    if (input.preview) {
      const { rows: optRows } = await sql<{ opt_in: boolean }>`
        SELECT ludy_meetings.summary_mail_internal_opt_in(${ctx.orgId}::uuid, ${recorder}::uuid) AS opt_in`.execute(ctx.trx);
      const includeInternal = optRows[0]?.opt_in === true;
      const { rows: upsertRows } = await sql<{ stored: boolean }>`
        SELECT ludy_meetings.summary_mail_preview_upsert(
          ${ctx.orgId}::uuid,
          ${meetingId}::uuid,
          ${runId}::uuid,
          ${recorder}::uuid,
          ${input.language}::text,
          ${includeInternal}::boolean,
          ${input.preview.summary}::text,
          ${JSON.stringify(input.preview.decisions)}::jsonb,
          ${JSON.stringify(input.preview.actionItems)}::jsonb,
          pg_catalog.now() + interval '36 hours'
        ) AS stored`.execute(ctx.trx);
      sharePreviewWithInternal = includeInternal && upsertRows[0]?.stored === true;
    }
    await ctx.emit(
      'meetings.summary.ready',
      zSummaryReadyEvent.parse({
        meetingId,
        runId,
        recorderUserId: recorder,
        language: input.language,
        ...(sharePreviewWithInternal ? { includeInternalAttendees: true } : {}),
      }),
    );
    ctx.audit({ meetingId, runId, queued: true });
    return { queued: true };
  },
});

export const summaryReadyNotice = defineCommand({
  name: 'meetings.summary.ready_notice',
  input: zSummaryReadyDispatch,
  // A mail is queued (an effect outside Ludy), so the command is R2 as the weekly status mail is; it runs only in the system's context.
  risk: 'R2',
  sideEffect: 'external',
  access: 'system',
  handler: async (ctx, input): Promise<{ notified: boolean; mailed: boolean }> => {
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới báo bản nháp biên bản đã sẵn sàng');
    // The meeting is not read again: meeting rows answer a person only, not the system's context. A meeting deleted since the event leaves a link that opens to not found, once.
    const eventId = input.eventId.trim().toLowerCase();
    const event = await outboxEvent(ctx, eventId);
    if (!event || event.type !== SUMMARY_READY_EVENT) return { notified: false, mailed: false };
    const parsedEvent = zSummaryReadyEvent.safeParse(event.payload);
    if (!parsedEvent.success) return { notified: false, mailed: false };
    const ready = parsedEvent.data;
    const readyMeetingId = ready.meetingId.trim().toLowerCase();
    const readyRunId = ready.runId.trim().toLowerCase();
    const recorderUserId = ready.recorderUserId.trim().toLowerCase();
    const readyLanguage = ready.language;

    const recorderEntity = await uploaderEntity(ctx, recorderUserId);
    const sent = await notifyMembers(ctx, {
      kind: SUMMARY_READY_KIND,
      users: [recorderUserId],
      key: `summary:${readyRunId}`,
      subject: { type: 'meetings.meeting', id: readyMeetingId },
      // Nothing besides the subject: no title and no draft.
      detail: {},
      eventId,
      legalEntityId: recorderEntity,
    });

    // Only notify/email internal org attendees when BOTH the preview was created with sharing enabled AND the recorder's opt-in is still ON now.
    let includeInternal = false;
    if (ready.includeInternalAttendees === true) {
      const { rows: optRows } = await sql<{ opt_in: boolean }>`
        SELECT ludy_meetings.summary_mail_internal_opt_in(${ctx.orgId}::uuid, ${recorderUserId}::uuid) AS opt_in`.execute(ctx.trx);
      includeInternal = optRows[0]?.opt_in === true;
    }

    // Turned off, left the org, or told already for this run (and no internal opt-in to process): no in-app line, so no mail either.
    if (sent === 0 && !includeInternal) return { notified: false, mailed: false };
    const org = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['slug', 'name'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    if (!org) {
      if (sent > 0) ctx.audit({ meetingId: readyMeetingId, runId: readyRunId, mailed: false });
      return { notified: sent > 0, mailed: false };
    }

    const orgSlug = typeof org.slug === 'string' ? org.slug.trim() : '';
    const orgName = sanitizeSummaryReadyOrgName(org.name, orgSlug);
    const path = `/${orgSlug}/meetings/${readyMeetingId}`;

    let recorderMailed = false;
    if (sent > 0) {
      // The recorder's address while they are a member with an account that is not disabled (the worker's member_emails: no name, no other account column).
      const { rows } = await sql<{ email: string | null }>`SELECT email FROM ludy_kernel.member_emails(${[recorderUserId]}::uuid[])`.execute(ctx.trx);
      const email = sanitizeSummaryReadyEmail(rows[0]?.email);
      if (email !== null) {
        const mailPayload = zSummaryReadyMail.safeParse({
          lang: readyLanguage,
          org: orgName,
          path,
          runId: readyRunId,
          recipientUserId: recorderUserId,
        });
        if (mailPayload.success) {
          const mail = await createMailMessage(ctx, {
            stream: 'transactional',
            source: SUMMARY_READY_MAIL_SOURCE,
            sourceId: readyMeetingId,
            templateKey: SUMMARY_READY_MAIL_TEMPLATE,
            to: email,
            subject: SUBJECT[readyLanguage],
            payload: mailPayload.data,
            status: 'queued',
          });
          recorderMailed = mail?.status === 'queued';
        }
      }
    }

    let internalAttendeesMailed = 0;
    if (includeInternal) {
      const { rows: attendeeRows } = await sql<{ user_id: string }>`
        SELECT user_id FROM ludy_meetings.meeting_internal_attendees(${ctx.orgId}::uuid, ${readyMeetingId}::uuid)`.execute(ctx.trx);
      const attendeeIds = [
        ...new Set(
          attendeeRows
            .map((row) => (typeof row.user_id === 'string' ? row.user_id.trim().toLowerCase() : ''))
            .filter((id) => id !== '' && id !== recorderUserId),
        ),
      ];
      if (attendeeIds.length > 0) {
        // Derive org corporate domains from OTHER active non-viewer org members (excluding the tested attendee's own
        // address so a single outside-company member cannot self-validate their own domain; free-mail domains are always
        // excluded by followupOwnDomainsOf / followupIsExternalAddress and never receive automatic emails).
        const orgMembers = await ctx.trx
          .selectFrom('ludy_kernel.tenant_member')
          .select('user_id')
          .where('org_id', '=', ctx.orgId)
          .where('role', 'in', ['owner', 'admin', 'member'])
          .orderBy('created_at')
          .orderBy('user_id')
          .limit(ORG_DOMAIN_MEMBER_LIMIT)
          .execute();
        const orgMemberIds = [...new Set([...orgMembers.map((m) => m.user_id.trim().toLowerCase()), ...attendeeIds])];
        const { rows: allEmailRows } = await sql<{ user_id: string; email: string | null }>`
          SELECT user_id, email FROM ludy_kernel.member_emails(${orgMemberIds}::uuid[])`.execute(ctx.trx);
        const emailByUser = new Map<string, string>();
        const memberEmailEntries: Array<{ userId: string; email: string }> = [];
        for (const r of allEmailRows) {
          const uid = typeof r.user_id === 'string' ? r.user_id.trim().toLowerCase() : '';
          const clean = sanitizeSummaryReadyEmail(r.email);
          if (uid !== '' && clean !== null) {
            emailByUser.set(uid, clean);
            memberEmailEntries.push({ userId: uid, email: clean });
          }
        }
        const internalEligibleIds = attendeeIds.filter((uid) => {
          const attEmail = emailByUser.get(uid);
          if (attEmail === undefined) return false;
          const peerEmails = memberEmailEntries.filter((e) => e.userId !== uid).map((e) => e.email);
          const orgDomains = followupOwnDomainsOf(peerEmails);
          return !followupIsExternalAddress(attEmail, orgDomains);
        });
        if (internalEligibleIds.length > 0) {
          // Serialize concurrent summary-ready runs for the same meeting before checking for existing
          // attendee summary mails so regenerating a summary in flight never queues duplicates (#13619).
          const attendeeMailLockKey = `meetings.summary_ready_attendee_mail:${ctx.orgId.toLowerCase()}:${readyMeetingId.toLowerCase()}`;
          await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${attendeeMailLockKey}, 0))`.execute(ctx.trx);
          // Queue summary emails ONLY for internal attendees (never send them the recorder's "your draft is ready to edit"
          // in-app/push notice while minutes are unpublished), respecting each attendee's meetings.summary_ready mute and
          // deduplicating per (org, meeting, recipientUserId) so regenerating a summary never spams attendees twice.
          const { rows: toMailRows } = await sql<{ user_id: string }>`
            SELECT m.user_id
              FROM ludy_kernel.tenant_member m
             WHERE m.org_id = ${ctx.orgId}::uuid
               AND m.user_id = ANY(${internalEligibleIds}::uuid[])
               AND NOT EXISTS (
                 SELECT 1 FROM ludy_kernel.notification_mute x
                  WHERE x.org_id = m.org_id AND x.user_id = m.user_id AND x.kind = ${SUMMARY_READY_KIND}
               )
               AND NOT EXISTS (
                 SELECT 1 FROM ludy_kernel.mail_message mm
                  WHERE mm.org_id = ${ctx.orgId}::uuid
                    AND mm.source = ${SUMMARY_READY_MAIL_SOURCE}
                    AND mm.source_id = ${readyMeetingId}::uuid
                    AND mm.status IN ('queued', 'sending', 'sent', 'delivered', 'ambiguous')
                    AND mm.payload ->> 'recipientUserId' = m.user_id::text
               )`.execute(ctx.trx);
          const toMailIds = toMailRows.map((r) => r.user_id.trim().toLowerCase()).filter((id) => id !== '');
          if (toMailIds.length > 0) {
            const attendeeMails: Parameters<typeof batchCreateMailMessages>[1][number][] = [];
            for (const attendeeId of toMailIds) {
              const attEmail = emailByUser.get(attendeeId);
              if (!attEmail) continue;
              const attPayload = zSummaryReadyMail.safeParse({
                lang: readyLanguage,
                org: orgName,
                path,
                runId: readyRunId,
                recipientUserId: attendeeId,
              });
              if (!attPayload.success) continue;
              attendeeMails.push({
                stream: 'transactional',
                source: SUMMARY_READY_MAIL_SOURCE,
                sourceId: readyMeetingId,
                templateKey: SUMMARY_READY_MAIL_TEMPLATE,
                to: attEmail,
                subject: ATTENDEE_SUBJECT[readyLanguage],
                payload: attPayload.data,
                status: 'queued',
              });
            }
            if (attendeeMails.length > 0) {
              const queued = await batchCreateMailMessages(ctx, attendeeMails);
              internalAttendeesMailed = queued.filter((m) => m.status === 'queued').length;
            }
          }
        }
      }
    }

    if (sent === 0 && internalAttendeesMailed === 0) {
      return { notified: false, mailed: false };
    }
    // Ids and flags/counts only (#5018): no address or draft text goes into the audit row; the mail joins MAIL_SOURCES_LEFT_OUT.
    ctx.audit({
      meetingId: readyMeetingId,
      runId: readyRunId,
      mailed: recorderMailed,
      ...(internalAttendeesMailed > 0 ? { internalAttendeesMailed } : {}),
    });
    return { notified: sent > 0, mailed: recorderMailed };
  },
});

export const summaryReadyMailContent = defineQuery({
  name: SUMMARY_READY_MAIL_CONTENT_COMMAND,
  input: zSummaryReadyMailContentInput,
  access: ROLES,
  memberBriefing: { reads: [] },
  handler: async (ctx, input): Promise<SummaryReadyMailContent> => {
    if (!ctx.memberBriefing) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ ngữ cảnh kết xuất email mới được chạy truy vấn này');
    }
    const memberUserId = ctx.memberBriefing.memberUserId.trim().toLowerCase();
    const meetingId = input.meetingId.trim().toLowerCase();
    const runId = input.runId.trim().toLowerCase();

    const preview = await ctx.trx
      .selectFrom('ludy_meetings.summary_mail_preview')
      .select(['recorder_user_id', 'language', 'summary', 'decisions', 'action_items'])
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', meetingId)
      .where('run_id', '=', runId)
      .executeTakeFirst();
    const meeting = await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select(['title', 'recorder_user_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', meetingId)
      .executeTakeFirst();

    if (!meeting) {
      return zSummaryReadyMailContent.parse({ available: false, fallbackLinkOnly: false });
    }
    const isRecorder = meeting.recorder_user_id.trim().toLowerCase() === memberUserId;
    if (!preview) {
      // Recorder degrades gracefully to link-only if preview was deleted/redacted/expired;
      // internal attendee fails closed (no email) if opt-in or reader access was revoked.
      return zSummaryReadyMailContent.parse({ available: false, fallbackLinkOnly: isRecorder });
    }

    const decisions: string[] = [];
    if (Array.isArray(preview.decisions)) {
      for (const raw of preview.decisions) {
        if (decisions.length >= SUMMARY_MAIL_PREVIEW_CAPS.decisionsMax) break;
        if (typeof raw === 'string' && raw.trim() !== '') {
          decisions.push(raw.trim().slice(0, SUMMARY_MAIL_PREVIEW_CAPS.decisionCharsMax));
        }
      }
    }
    const actionItems: SummaryMailPreviewActionItem[] = [];
    if (Array.isArray(preview.action_items)) {
      for (const raw of preview.action_items) {
        if (actionItems.length >= SUMMARY_MAIL_PREVIEW_CAPS.actionItemsMax) break;
        const parsed = zSummaryMailPreviewActionItem.safeParse(raw);
        if (parsed.success) actionItems.push(parsed.data);
      }
    }

    return zSummaryReadyMailContent.parse({
      available: true,
      meetingTitle: meeting.title.slice(0, 200),
      language: preview.language === 'en' ? 'en' : 'vi',
      isRecorder,
      summary: preview.summary.slice(0, SUMMARY_MAIL_PREVIEW_CAPS.summaryMax),
      decisions,
      actionItems,
    });
  },
});

export const summaryMailSettingGet = defineQuery({
  name: 'meetings.summary_mail.get',
  input: zSummaryMailSettingEmpty,
  access: ROLES,
  handler: async (ctx): Promise<SummaryMailSettingState> => {
    const userId = userOf(ctx.actor).trim().toLowerCase();
    const row = await ctx.trx
      .selectFrom('ludy_meetings.summary_mail_setting')
      .select('send_to_internal_attendees')
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', userId)
      .executeTakeFirst();
    return zSummaryMailSettingState.parse({
      sendToInternalAttendees: row?.send_to_internal_attendees === true,
    });
  },
});

export const summaryMailSettingSet = defineCommand({
  name: 'meetings.summary_mail.set',
  input: zSummaryMailSettingSet,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  handler: async (ctx, input): Promise<SummaryMailSettingState> => {
    const userId = userOf(ctx.actor).trim().toLowerCase();
    if (!input.sendToInternalAttendees) {
      await ctx.trx
        .deleteFrom('ludy_meetings.summary_mail_setting')
        .where('org_id', '=', ctx.orgId)
        .where('user_id', '=', userId)
        .execute();
      ctx.audit({ sendToInternalAttendees: false });
      return zSummaryMailSettingState.parse({ sendToInternalAttendees: false });
    }
    // Lock the member's own membership row FOR KEY SHARE so a concurrent member removal trigger cannot race with this save.
    const member = await ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select('user_id')
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', userId)
      .forKeyShare()
      .executeTakeFirst();
    if (member === undefined) {
      throw new DomainError('FORBIDDEN', 403, 'Bạn không còn là thành viên của tổ chức này');
    }
    const now = clockNow(ctx);
    await ctx.trx
      .insertInto('ludy_meetings.summary_mail_setting')
      .values({
        org_id: ctx.orgId,
        user_id: userId,
        send_to_internal_attendees: true,
        updated_at: now,
      })
      .onConflict((oc) =>
        oc.columns(['org_id', 'user_id']).doUpdateSet({
          send_to_internal_attendees: true,
          updated_at: now,
        }),
      )
      .execute();
    ctx.audit({ sendToInternalAttendees: true });
    return zSummaryMailSettingState.parse({ sendToInternalAttendees: true });
  },
});

export const summaryReadyCommands = [summaryReady, postCallSummaryReady, summaryReadyNotice, summaryMailSettingSet];
export const summaryReadyQueries = [summaryReadyMailContent, summaryMailSettingGet];
