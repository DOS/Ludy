// SPDX-License-Identifier: AGPL-3.0-only
// The "minutes draft ready" notice (#3730): when Vy's summary run of a meeting is stored as ready, the RECORDER (nobody else) gets one in-app notice and one email that the draft
// is waiting for their review. The notice holds no word of the draft and no title: the in-app line is a fixed text that opens the meeting through its subject, the mail
// holds a fixed line and the link, and the detail is empty. Not a decision, not an item, not a sentence of the summary is ever read here, and no copy of a title is made that a
// retention purge or an erasure would have to chase (as the follow-up mail's, #3016).
//
// meetings.summary.ready          the recorder's own command, run by the API right after the run's result was stored as ready (apps/kernel/src/member-vy-ports.ts, never an RPC route of
//                                 its own): checks the caller is the recorder of a meeting they read and writes one outbox event with ids and the language only. A failed run never calls it.
// meetings.post_call.summary_ready the worker's twin of it (#13392), for the summary that ran by itself after a recorded call: that run has no session of the recorder, so the system resolves the recorder
//                                 from the meeting itself (never from the caller) and writes the same event. A meeting that is gone, expired or whose recorder left writes nothing.
// meetings.summary.ready_notice   the worker's dispatch of that event, in the system's context (the API's role cannot write a notification for a person): reads the event itself, never
//                                 the job's copy, and writes one notice to the recorder, keyed by the run (one per finished run). A person who turned the kind off gets neither the in-app
//                                 line nor the mail: the mail is queued only when the in-app notice was written, so the one switch (the notification settings) covers both (and the push), and a second
//                                 dispatch for the same run writes and sends nothing.
//
// meetings.summary.ready and meetings.post_call.summary_ready trust the runId they are given: they are reached only from the API's own port (member-vy-ports.ts) and the worker's (meetings-transcribe.ts), never from an RPC route. If one is ever exposed, it must first check that the runId is a
// finished summary run of this meeting by this recorder.
//
// Browser push (#3736): the kind is listed in the kernel's PUSH_KINDS (packages/kernel/src/push.ts), so after this command ran the worker pushes the notice to the recorder's subscribed devices (a fixed line and the meeting's path, no
// text); a person who turned the kind off has no notice, so nothing is pushed: the one switch covers the in-app line, the mail and the push.
import { sql } from 'kysely';
import { createMailMessage, notifyMembers, outboxEvent, uploaderEntity } from '@ludy/kernel';
import {
  SUMMARY_READY_EVENT,
  SUMMARY_READY_KIND,
  SUMMARY_READY_MAIL_SOURCE,
  SUMMARY_READY_MAIL_TEMPLATE,
  isMailAddress,
  zPostCallSummaryReady,
  zSummaryReadyDispatch,
  zSummaryReadyEvent,
  zSummaryReadyMail,
  zSummaryReadyRef,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand } from '@ludy/kernel-runtime';
import { ROLES, clockNow, openMeeting, userOf } from './transcript.ts';

// The mail's subject, one line, fixed: no title.
const SUBJECT = { vi: 'Bản nháp biên bản đã sẵn sàng để bạn xem', en: 'Your minutes draft is ready for review' } as const;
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
    const meeting = await openMeeting(ctx.trx, ctx.orgId, meetingId, clockNow(ctx));
    // Only the recorder asks for a run, and only the recorder is told.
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
    await ctx.emit(
      'meetings.summary.ready',
      zSummaryReadyEvent.parse({ meetingId, runId, recorderUserId: userId, language: row.language }),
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
    if (ctx.actor.type !== 'system') throw new DomainError('FORBIDDEN', 403, 'Only a system actor may announce a post-call summary');
    const meetingId = input.meetingId.trim().toLowerCase();
    const runId = input.runId.trim().toLowerCase();
    // The same worker-only lookup the run itself was opened with: no row for a deleted or expired meeting or a recorder who is no longer a member.
    const { rows } = await sql<{ recorder_user_id: string }>`
      SELECT recorder_user_id FROM ludy_meetings.meeting_post_call_owner(${ctx.orgId}::uuid, ${meetingId}::uuid, false)`.execute(ctx.trx);
    const recorder = rows[0]?.recorder_user_id;
    if (!recorder) {
      ctx.audit({ meetingId, runId, queued: false });
      return { queued: false };
    }
    await ctx.emit(
      'meetings.summary.ready',
      zSummaryReadyEvent.parse({ meetingId, runId, recorderUserId: recorder.trim().toLowerCase(), language: input.language }),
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

    const sent = await notifyMembers(ctx, {
      kind: SUMMARY_READY_KIND,
      users: [recorderUserId],
      key: `summary:${readyRunId}`,
      subject: { type: 'meetings.meeting', id: readyMeetingId },
      // Nothing besides the subject: no title and no draft.
      detail: {},
      eventId,
      legalEntityId: await uploaderEntity(ctx, recorderUserId),
    });
    // Turned off, left the org, or told already for this run: no in-app line, so no mail either.
    if (sent === 0) return { notified: false, mailed: false };
    const org = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['slug', 'name'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirst();
    if (!org) {
      ctx.audit({ meetingId: readyMeetingId, runId: readyRunId, mailed: false });
      return { notified: true, mailed: false };
    }
    // The recorder's address while they are a member with an account that is not disabled (the worker's member_emails: no name, no other account column).
    const { rows } = await sql<{ email: string | null }>`SELECT email FROM ludy_kernel.member_emails(${[recorderUserId]}::uuid[])`.execute(ctx.trx);
    const email = sanitizeSummaryReadyEmail(rows[0]?.email);
    let mail: { status: string } | null = null;
    if (email !== null) {
      const orgSlug = typeof org.slug === 'string' ? org.slug.trim() : '';
      const orgName = sanitizeSummaryReadyOrgName(org.name, orgSlug);
      const mailPayload = zSummaryReadyMail.safeParse({
        lang: readyLanguage,
        org: orgName,
        path: `/${orgSlug}/meetings/${readyMeetingId}`,
      });
      if (mailPayload.success) {
        mail = await createMailMessage(ctx, {
          stream: 'transactional',
          source: SUMMARY_READY_MAIL_SOURCE,
          sourceId: readyMeetingId,
          templateKey: SUMMARY_READY_MAIL_TEMPLATE,
          to: email,
          subject: SUBJECT[readyLanguage],
          payload: mailPayload.data,
          status: 'queued',
        });
      }
    }
    const mailed = mail?.status === 'queued';
    // Ids and a flag only (#5018): owners and admins already see meeting existence and ids per ADR-0047 point 2, and no address or draft text goes into the audit row; the mail itself joins MAIL_SOURCES_LEFT_OUT so exports and finder results do not pair an attendees-only or deleted meeting link with to_address.
    ctx.audit({ meetingId: readyMeetingId, runId: readyRunId, mailed });
    return { notified: true, mailed };
  },
});

export const summaryReadyCommands = [summaryReady, postCallSummaryReady, summaryReadyNotice];
