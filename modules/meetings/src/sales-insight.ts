// SPDX-License-Identifier: AGPL-3.0-only
// Sales call insights for a meeting linked to an open deal (#4920, L26, ADR-0049):
//   meetings.sales_insight.status   recorder only (non-recorders get 404); checks open linked deal (via crm.deal.get / crm.stage.list, never mutating CRM), transcript present, not transcribing, and Vy readiness.
//   meetings.sales_insight.facts    route-only audited read of transcript segments (with IDs), deal context and mapped internal/customer names for talk-share calculation.
//   meetings.sales_insight.start    recorder only; locks meeting/media (#3187), starts ephemeral member_vy run under meetings.sales_insight (randomUUID subject) and marks audio used.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { TRANSCRIPT_SEGMENTS_MAX, zSalesInsightStatus, zMeetingRef, type SalesInsightStatus } from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { vyReason } from './ask.ts';
import { lockMeetingMedia, markAudioUsed } from './media-record.ts';
import { memberNames } from './results.ts';
import { dayText, vnDay } from './retention.ts';
import { attendeeNames } from './speaker.ts';
import { isSummaryEnabled } from './summary-run.ts';
import { clockNow, openMeeting, ROLES, stripUnsafeUnicode, userOf } from './transcript.ts';

export const SALES_INSIGHT_FEATURE = 'meetings.sales_insight';

const MEETING_LINKS_SCAN_MAX = 50;
const LINKED_PARTIES_MAX = 200;
const TRIM_WHITESPACE_CHARS = ' \t\n\r\f\v\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
const WHITESPACE_RUN_RE = /[\s\u0085]+/gu;

type Trx = QueryContext['trx'];

// Strips lone surrogates, control chars (\p{Cc}), format/bidi/zero-width invisibles (\p{Cf}), tag chars, and CGJ, normalizes to NFC, and collapses whitespace before Set deduplication.
export function cleanSpeakerName(raw: string): string {
  return stripUnsafeUnicode(raw).replace(WHITESPACE_RUN_RE, ' ').trim();
}

// Clamps transcript timestamp seconds to a finite non-negative number.
export function clampNonNegativeSeconds(raw: unknown): number {
  if (typeof raw === 'string' && raw.trim() === '') return 0;
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : Number.NaN;
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n;
}

// Maps non-null vyReason(ctx) refusals to registered domain errors (fail closed).
export function assertSalesInsightVyAllowed(reason: Awaited<ReturnType<typeof vyReason>>): void {
  if (reason === null) return;
  if (reason === 'off') throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here');
  if (reason === 'forbidden') throw new DomainError('VY_NOT_ALLOWED', 403, 'You do not have permission to use Vy');
  if (reason === 'paused' || reason === 'budget') {
    throw new DomainError('AI_BUDGET_EXHAUSTED', 422, 'Vy is paused or out of monthly AI budget');
  }
  throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here');
}

export interface SalesInsightSegmentFact {
  id: string;
  startSeconds: number;
  endSeconds: number;
  speakerLabel: string;
  text: string;
}

export interface SalesInsightFactsRead {
  meetingId: string;
  language: 'vi' | 'en';
  deal: { id: string; title: string; stage: string };
  segments: SalesInsightSegmentFact[];
  speakerMapping: {
    internalNames: string[];
    customerNames: string[];
  };
}

type LinkedDealResult =
  | { ok: true; deal: { id: string; title: string; stage: string; partyId: string } }
  | { ok: false; reason: 'no_crm' | 'no_deal' | 'deal_closed' };

async function linkedOpenDeal(ctx: { trx: Trx; orgId: string; query: QueryContext['query'] }, meetingId: string): Promise<LinkedDealResult> {
  const links = await ctx.trx
    .selectFrom('ludy_meetings.meeting_link')
    .select('deal_id')
    .where('org_id', '=', ctx.orgId)
    .where('meeting_id', '=', meetingId)
    .where('deal_id', 'is not', null)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(MEETING_LINKS_SCAN_MAX)
    .execute();
  const seenDeals = new Set<string>();
  const dealIds: string[] = [];
  for (const l of links) {
    const normalized = l.deal_id?.trim().toLowerCase();
    if (!normalized || seenDeals.has(normalized)) continue;
    seenDeals.add(normalized);
    dealIds.push(normalized);
  }
  if (dealIds.length === 0) return { ok: false, reason: 'no_deal' };

  let sawClosed = false;
  let openDeal: { id: string; title: string; stageId: string; partyId: string } | null = null;
  for (const dealId of dealIds) {
    let deal;
    try {
      deal = await ctx.query<{ id: string; title: string; stageId: string; stageKind: string; closedAt: string | null; partyId: string }>('crm.deal.get', { dealId });
    } catch (error: unknown) {
      if (error instanceof DomainError) {
        if (error.code === 'DEAL_NOT_FOUND' || error.code === 'NOT_FOUND') continue;
        if (error.code === 'MODULE_OFF' || error.code === 'FORBIDDEN') return { ok: false, reason: 'no_crm' };
      }
      throw error;
    }
    if (deal.status !== 'ok') return { ok: false, reason: 'no_crm' };
    if (deal.value.closedAt !== null || deal.value.stageKind !== 'open') {
      sawClosed = true;
      continue;
    }
    openDeal = { id: deal.value.id, title: deal.value.title, stageId: deal.value.stageId, partyId: deal.value.partyId };
    break;
  }

  if (!openDeal) return { ok: false, reason: sawClosed ? 'deal_closed' : 'no_deal' };
  const selected = openDeal;

  let stage = '';
  try {
    const stages = await ctx.query<Array<{ id: string; name: string }>>('crm.stage.list', {});
    if (stages.status === 'ok') {
      const targetStageId = selected.stageId.trim().toLowerCase();
      stage = stages.value.find((s) => s.id.trim().toLowerCase() === targetStageId)?.name ?? '';
    }
  } catch (error: unknown) {
    if (!(error instanceof DomainError && (error.code === 'MODULE_OFF' || error.code === 'FORBIDDEN'))) {
      throw error;
    }
  }
  return { ok: true, deal: { id: selected.id, title: selected.title, stage, partyId: selected.partyId } };
}

function noOpenDeal(reason: 'no_crm' | 'no_deal' | 'deal_closed'): DomainError {
  return reason === 'deal_closed'
    ? new DomainError('DEAL_CLOSED', 409, 'Cơ hội này đã đóng')
    : new DomainError('MEETING_NO_DEAL', 409, 'Cuộc họp này chưa liên kết với cơ hội nào');
}

async function recorderOf(
  ctx: { trx: Trx; orgId: string; now?: Date | undefined },
  meetingId: string,
  userId: string,
): Promise<{ language: 'vi' | 'en'; recorderUserId: string }> {
  const meeting = await openMeeting(ctx.trx, ctx.orgId, meetingId, clockNow(ctx));
  if (meeting.recorder_user_id.toLowerCase() !== userId.toLowerCase()) {
    throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
  }
  const row = await ctx.trx
    .selectFrom('ludy_meetings.meeting')
    .select('language')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', meetingId)
    .executeTakeFirst();
  if (!row) throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
  return { language: row.language === 'en' ? 'en' : 'vi', recorderUserId: meeting.recorder_user_id };
}

async function hasTranscriptLines(trx: Trx, orgId: string, meetingId: string): Promise<boolean> {
  const row = await trx
    .selectFrom('ludy_meetings.transcript_segment')
    .select(sql<number>`1`.as('present'))
    .where('org_id', '=', orgId)
    .where('meeting_id', '=', meetingId)
    .where('stage', 'in', ['draft', 'published'])
    .where(sql<boolean>`pg_catalog.btrim(text, ${TRIM_WHITESPACE_CHARS}) <> ''`)
    .limit(1)
    .executeTakeFirst();
  return row !== undefined;
}

async function transcriptLinesOf(trx: Trx, orgId: string, meetingId: string): Promise<SalesInsightSegmentFact[]> {
  const draftPresent = await trx
    .selectFrom('ludy_meetings.transcript_segment')
    .select(sql<number>`1`.as('present'))
    .where('org_id', '=', orgId)
    .where('meeting_id', '=', meetingId)
    .where('stage', '=', 'draft')
    .where(sql<boolean>`pg_catalog.btrim(text, ${TRIM_WHITESPACE_CHARS}) <> ''`)
    .limit(1)
    .executeTakeFirst();
  const stage = draftPresent ? 'draft' : 'published';
  const rows = await trx
    .selectFrom('ludy_meetings.transcript_segment')
    .select(['id', 'start_seconds', 'end_seconds', 'speaker_label', 'text'])
    .where('org_id', '=', orgId)
    .where('meeting_id', '=', meetingId)
    .where('stage', '=', stage)
    .where(sql<boolean>`pg_catalog.btrim(text, ${TRIM_WHITESPACE_CHARS}) <> ''`)
    .orderBy('start_seconds')
    .orderBy('id')
    .limit(TRANSCRIPT_SEGMENTS_MAX)
    .execute();
  return rows
    .filter((r) => r.text.trim() !== '')
    .map((r) => {
      const startSeconds = clampNonNegativeSeconds(r.start_seconds);
      const endSeconds = Math.max(startSeconds, clampNonNegativeSeconds(r.end_seconds));
      return {
        id: r.id,
        startSeconds,
        endSeconds,
        speakerLabel: r.speaker_label,
        text: r.text,
      };
    });
}

async function isTranscribing(ctx: { query: QueryContext['query'] }, meetingId: string): Promise<boolean> {
  const live = await ctx.query<{ live: boolean }>('kernel.member_vy.run.live', { feature: 'meetings.transcribe', subjectId: meetingId });
  return live.status !== 'ok' || live.value.live;
}

async function speakerMappingOf(ctx: QueryContext, meetingId: string, recorderUserId: string, dealPartyId: string): Promise<{ internalNames: string[]; customerNames: string[] }> {
  const attendees = await attendeeNames(ctx, meetingId, recorderUserId);
  const members = await memberNames(ctx);
  const partyLinks = await ctx.trx
    .selectFrom('ludy_meetings.meeting_link')
    .select('party_id')
    .where('org_id', '=', ctx.orgId)
    .where('meeting_id', '=', meetingId)
    .where('party_id', 'is not', null)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(MEETING_LINKS_SCAN_MAX)
    .execute();
  const internalNames = [...new Set([...attendees.map((p) => p.name), ...members.map((p) => p.name)].map(cleanSpeakerName).filter(Boolean))];
  const linkedPartyIds = partyLinks.flatMap((l) => (l.party_id ? [l.party_id] : []));
  const seenRoots = new Set<string>();
  const candidateRootIds: string[] = [];
  for (const rawId of [dealPartyId, ...linkedPartyIds]) {
    const normalized = rawId.trim().toLowerCase();
    if (normalized === '' || seenRoots.has(normalized)) continue;
    seenRoots.add(normalized);
    candidateRootIds.push(normalized);
  }
  if (candidateRootIds.length === 0) return { internalNames, customerNames: [] };

  const activeRoots = await ctx.trx
    .selectFrom('ludy_kernel.party')
    .select(['id', 'name'])
    .where('org_id', '=', ctx.orgId)
    .where('id', 'in', candidateRootIds)
    .where('erased_at', 'is', null)
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .limit(LINKED_PARTIES_MAX)
    .execute();
  const activeRootIds = activeRoots.map((p) => p.id);
  if (activeRootIds.length === 0) return { internalNames, customerNames: [] };

  const remainingLimit = Math.max(0, LINKED_PARTIES_MAX - activeRoots.length);
  const expandedParties =
    remainingLimit > 0
      ? await ctx.trx
          .selectFrom('ludy_kernel.party')
          .select('name')
          .where('org_id', '=', ctx.orgId)
          .where('erased_at', 'is', null)
          .where('id', 'not in', activeRootIds)
          .where((eb) => eb.or([eb('company_id', 'in', activeRootIds), eb('duplicate_of', 'in', activeRootIds)]))
          .orderBy('created_at', 'asc')
          .orderBy('id', 'asc')
          .limit(remainingLimit)
          .execute()
      : [];
  const customerNames = [
    ...new Set([...activeRoots.map((p) => p.name), ...expandedParties.map((p) => p.name)].map(cleanSpeakerName).filter(Boolean)),
  ];
  return { internalNames, customerNames };
}

// Recorder-only readiness check: non-recorders always get 404 (MEETING_NOT_FOUND).
export const salesInsightStatus = defineQuery({
  name: 'meetings.sales_insight.status',
  input: zMeetingRef,
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<SalesInsightStatus> => {
    const userId = userOf(ctx.actor);
    await recorderOf(ctx, input.meetingId, userId);
    const linked = await linkedOpenDeal(ctx, input.meetingId);
    const unavailable = (reason: NonNullable<SalesInsightStatus['reason']>, deal: SalesInsightStatus['deal']): SalesInsightStatus =>
      zSalesInsightStatus.parse({ meetingId: input.meetingId, available: false, enabled: false, reason, deal });
    if (!linked.ok) return unavailable(linked.reason, null);
    const dealSummary = { id: linked.deal.id, title: linked.deal.title, stage: linked.deal.stage };
    if (await isTranscribing(ctx, input.meetingId)) return unavailable('transcribe_running', dealSummary);
    if (!(await hasTranscriptLines(ctx.trx, ctx.orgId, input.meetingId))) return unavailable('no_transcript', dealSummary);
    const reason = !isSummaryEnabled() ? ('off' as const) : await vyReason(ctx);
    return zSalesInsightStatus.parse({
      meetingId: input.meetingId,
      available: true,
      enabled: reason === null,
      reason,
      deal: dealSummary,
    });
  },
});

// Audited route-only read of transcript lines (with segment IDs), deal summary and speaker names for the recorder.
export const salesInsightFacts = defineQuery({
  name: 'meetings.sales_insight.facts',
  input: zMeetingRef,
  access: ROLES,
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<SalesInsightFactsRead> => {
    const userId = userOf(ctx.actor);
    const { language, recorderUserId } = await recorderOf(ctx, input.meetingId, userId);
    if (!isSummaryEnabled()) {
      throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here');
    }
    assertSalesInsightVyAllowed(await vyReason(ctx));
    const linked = await linkedOpenDeal(ctx, input.meetingId);
    if (!linked.ok) throw noOpenDeal(linked.reason);
    if (await isTranscribing(ctx, input.meetingId)) {
      throw new DomainError('TRANSCRIBE_RUNNING', 409, 'This meeting is still being transcribed; wait for it to finish');
    }
    const segments = await transcriptLinesOf(ctx.trx, ctx.orgId, input.meetingId);
    if (segments.length === 0) throw new DomainError('TRANSCRIPT_EMPTY', 422, 'There is no transcript to read yet');
    const speakerMapping = await speakerMappingOf(ctx, input.meetingId, recorderUserId, linked.deal.partyId);
    return {
      meetingId: input.meetingId,
      language,
      deal: { id: linked.deal.id, title: linked.deal.title, stage: linked.deal.stage },
      segments,
      speakerMapping,
    };
  },
});

// Starts the recorder's own Vy run under meetings.sales_insight; non-recorder receives 404, no-open-deal refused before any run starts.
export const salesInsightStart = defineCommand({
  name: 'meetings.sales_insight.start',
  input: zMeetingRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    await recorderOf(ctx, input.meetingId, userId);
    if (!isSummaryEnabled()) throw new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here');
    const linked = await linkedOpenDeal(ctx, input.meetingId);
    if (!linked.ok) throw noOpenDeal(linked.reason);
    await lockMeetingMedia(ctx, input.meetingId);
    const locked = await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select(['id', 'recorder_user_id', sql<string | null>`text_retention_date::text`.as('text_day')])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.meetingId)
      .forShare()
      .executeTakeFirst();
    if (
      !locked ||
      locked.recorder_user_id.toLowerCase() !== userId.toLowerCase() ||
      (locked.text_day !== null && dayText(locked.text_day) <= vnDay(clockNow(ctx)))
    ) {
      throw new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
    }
    const lockedLinked = await linkedOpenDeal(ctx, input.meetingId);
    if (!lockedLinked.ok) throw noOpenDeal(lockedLinked.reason);
    if (await isTranscribing(ctx, input.meetingId)) {
      throw new DomainError('TRANSCRIBE_RUNNING', 409, 'This meeting is still being transcribed; wait for it to finish');
    }
    if (!(await hasTranscriptLines(ctx.trx, ctx.orgId, input.meetingId))) {
      throw new DomainError('TRANSCRIPT_EMPTY', 422, 'There is no transcript to read yet');
    }
    const started = await ctx.run<{ runId: string }>('kernel.member_vy.run.start', {
      feature: SALES_INSIGHT_FEATURE,
      subjectType: SALES_INSIGHT_FEATURE,
      subjectId: randomUUID(),
    });
    await markAudioUsed(ctx, input.meetingId);
    ctx.audit({ meetingId: input.meetingId, runId: started.runId, dealId: lockedLinked.deal.id });
    return { meetingId: input.meetingId, runId: started.runId };
  },
});

export const salesInsightCommands = [salesInsightStart];
export const salesInsightQueries = [salesInsightStatus, salesInsightFacts];
