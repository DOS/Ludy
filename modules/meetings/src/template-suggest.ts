// SPDX-License-Identifier: AGPL-3.0-only
// Suggesting the minutes template of a meeting from the meeting itself (#4772, plan docs/plan/meetings.md row L16). The recorder picks a template by hand today (meetings.minutes.set_template) and most people leave the
// general summary. This is the CODE FIRST half, with no model: for a meeting with a transcript that is still on the general summary, four signals read under the recorder's own row security vote for one of the four
// other built-in templates:
//   series   the previous meeting of its series (#3542) is on that template;
//   deal     a CRM deal is linked to it (a deal means a customer meeting);
//   title    the title has a word of that kind (a fixed, accent-folded list below: giao ban, 1:1, báo giá, nhà cung cấp, ...);
//   people   exactly two people (the recorder and one reader), only ever a corroboration of a one-to-one that another signal already voted for, never a reason on its own.
// Code suggests when exactly one template got votes. No vote, or two templates in conflict, is "cannot tell": the recorder may then click to have their own Vy read the transcript (the run below, the status and the
// start are the commitments' and open points' guards). The answer is a template code and fixed reason codes the app words; no text of the meeting or of a model is in it. A meeting has no project link (its links
// are a party, a deal and a calendar event), so a project is no signal. Nothing here writes: the recorder accepts with the existing meetings.minutes.set_template.
// The Vy run takes a random subject like the brief's and open points' runs: its result row holds counts only.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import {
  SUGGESTABLE_TEMPLATES,
  zSummaryRef,
  zSummaryStart,
  zSummaryStarted,
  zSummaryStatus,
  zTemplateSuggestion,
  type SuggestableTemplate,
  type TemplateReason,
  type TemplateSuggestion,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { vyReason } from './ask.ts';
import { lockMeetingMedia, markAudioUsed } from './media-record.ts';
import { plainName } from './plain-name.ts';
import { readingStage } from './reading-stage.ts';
import { dayText, vnDay } from './retention.ts';
import { isSummaryEnabled } from './summary-run.ts';
import { ROLES, userOf } from './transcript.ts';

export const TEMPLATE_SUGGEST_FEATURE = 'meetings.template_suggest';
type Trx = QueryContext['trx'];

const TRIM_WHITESPACE_CHARS = ' \t\n\r\f\v\u0085\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
const TITLE_CONTROL_WHITESPACE = /[\t\n\r\f\v\u0085]+/gu;
const TITLE_INVISIBLE_CHARS = /[\p{Cc}\p{Cf}]+/gu;
const SUGGESTABLE_TEMPLATE_SET: ReadonlySet<string> = new Set(SUGGESTABLE_TEMPLATES);

const notFound = () => new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');
const recorderOnly = () => new DomainError('FORBIDDEN', 403, 'Only the meeting recorder can ask Vy to suggest the minutes template');
const summaryOff = () => new DomainError('SUMMARY_OFF', 422, 'Vy is not turned on here');

export interface TemplateSuggestMeeting {
  id: string;
  recorder_user_id: string;
  title: string;
  summary_template: string;
  series_id: string | null;
  at: string;
}

// CommandContext carries a deterministic ctx.now; QueryContext has no ctx.now on the runtime,
// so honor a valid ctx.now whenever present and fall back to new Date() otherwise.
export function clockNow(ctx: { now?: Date } | Pick<QueryContext, 'trx' | 'orgId'>): Date {
  const now = 'now' in ctx ? ctx.now : undefined;
  return now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
}

/** Maps a non-null `vyReason(ctx)` refusal to the template-suggest DomainError code and HTTP status (fail closed). */
export function assertTemplateSuggestVyReason(vy: string | null): void {
  if (vy === null) return;
  switch (vy) {
    case 'forbidden':
      throw new DomainError('VY_NOT_ALLOWED', 403, 'You do not have permission to use Vy');
    case 'paused':
    case 'budget':
      throw new DomainError('AI_BUDGET_EXHAUSTED', 422, 'Vy is paused or out of monthly AI budget');
    case 'off':
    default:
      throw summaryOff();
  }
}

function asSuggestableTemplate(value: unknown): SuggestableTemplate | null {
  return typeof value === 'string' && SUGGESTABLE_TEMPLATE_SET.has(value) ? (value as SuggestableTemplate) : null;
}

// Loads the meeting metadata needed by template-suggest handlers in one query,
// failing closed with 404 MEETING_NOT_FOUND when unreadable, deleted, or past its text retention date relative to `now`.
export async function readTemplateSuggestMeeting(
  ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date },
  meetingId: string,
  now: Date = clockNow(ctx),
): Promise<TemplateSuggestMeeting> {
  const meeting = await ctx.trx
    .selectFrom('ludy_meetings.meeting')
    .select([
      'id',
      'recorder_user_id',
      'title',
      'summary_template',
      'series_id',
      sql<string>`coalesce(started_at, created_at)::text`.as('at'),
      sql<string | null>`text_retention_date::text`.as('text_day'),
    ])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', meetingId)
    .executeTakeFirst();
  if (!meeting || (meeting.text_day !== null && dayText(meeting.text_day) <= vnDay(now))) {
    throw notFound();
  }
  return {
    id: meeting.id,
    recorder_user_id: meeting.recorder_user_id,
    title: meeting.title,
    summary_template: meeting.summary_template,
    series_id: meeting.series_id,
    at: meeting.at,
  };
}

// The words of a title that name a kind of meeting, in the accent-folded form plainName gives. A word counts whole (not inside another word). Short and fixed: a word code is unsure of is left out, and the
// recorder can still ask Vy.
const TITLE_WORDS: Readonly<Record<SuggestableTemplate, readonly string[]>> = {
  briefing: ['giao ban', 'stand up', 'standup', 'stand-up', 'daily', 'weekly', 'sprint', 'hop tuan'],
  one_on_one: ['1:1', '1on1', '1 on 1', 'one on one', 'one-on-one', 'mot kem mot', 'gap rieng'],
  customer: ['khach hang', 'bao gia', 'demo', 'tu van', 'ban hang', 'sales', 'customer', 'client'],
  supplier: ['nha cung cap', 'ncc', 'nhap hang', 'dat hang', 'giao hang', 'cung ung', 'nguyen lieu', 'supplier', 'vendor'],
};
const escapeRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const TITLE_PATTERNS: ReadonlyArray<readonly [SuggestableTemplate, RegExp]> = SUGGESTABLE_TEMPLATES.map((template) => [template, new RegExp(`(?:^|[^a-z0-9])(?:${TITLE_WORDS[template].map(escapeRegex).join('|')})(?:$|[^a-z0-9])`)] as const);

/** The templates whose words a title holds, in the order of SUGGESTABLE_TEMPLATES. */
export function titleTemplates(title: string): SuggestableTemplate[] {
  if (typeof title !== 'string') return [];
  const cleaned = title.replace(TITLE_CONTROL_WHITESPACE, ' ').replace(TITLE_INVISIBLE_CHARS, '');
  const folded = plainName(cleaned);
  if (folded === '') return [];
  return TITLE_PATTERNS.filter(([, pattern]) => pattern.test(folded)).map(([template]) => template);
}

export interface TemplateSignals {
  // The template the previous meeting of the series is on, when there is one and it is a suggestable built-in.
  seriesTemplate: SuggestableTemplate | null;
  hasDeal: boolean;
  title: string;
  // The recorder and the people who may read the meeting.
  people: number;
}

/**
 * Code's vote: exactly one template with a vote is a suggestion with its reasons; none, or two in conflict, is "cannot tell". The number of people only adds a reason to a one-to-one another signal chose.
 */
export function suggestTemplateFrom(signals: TemplateSignals): { state: 'suggested'; template: SuggestableTemplate; reasons: TemplateReason[] } | { state: 'unknown'; template: null; reasons: [] } {
  const votes = new Map<SuggestableTemplate, TemplateReason[]>();
  const vote = (template: SuggestableTemplate, reason: TemplateReason) => votes.set(template, [...(votes.get(template) ?? []), reason]);
  const seriesTemplate = asSuggestableTemplate(signals.seriesTemplate);
  if (seriesTemplate !== null) vote(seriesTemplate, 'series');
  if (signals.hasDeal === true) vote('customer', 'deal');
  for (const template of titleTemplates(signals.title)) vote(template, 'title');
  if (votes.size !== 1) return { state: 'unknown', template: null, reasons: [] };
  const [template, reasons] = [...votes][0] as [SuggestableTemplate, TemplateReason[]];
  if (template === 'one_on_one' && Number.isSafeInteger(signals.people) && signals.people === 2) reasons.push('people');
  return { state: 'suggested', template, reasons };
}

const notApplicable = (meetingId: string): TemplateSuggestion => zTemplateSuggestion.parse({ meetingId, state: 'not_applicable', template: null, reasons: [] });

// Checks once whether the active reading stage ('draft' while any draft line exists, else 'published') holds at least one non-blank segment.
// Never uses FOR SHARE because transcript_segment_update RLS rejects FOR SHARE on stage = 'published' rows.
async function hasNonBlankTranscript(trx: Trx, orgId: string, meetingId: string): Promise<boolean> {
  const stage = await readingStage(trx, orgId, meetingId);
  const any = await trx
    .selectFrom('ludy_meetings.transcript_segment')
    .select('id')
    .where('org_id', '=', orgId)
    .where('meeting_id', '=', meetingId)
    .where('stage', '=', stage)
    .where(sql<boolean>`pg_catalog.btrim(text, ${TRIM_WHITESPACE_CHARS}) <> ''`)
    .limit(1)
    .executeTakeFirst();
  return any !== undefined;
}

// Code's answer for one meeting (see the header). Only the recorder of a meeting with a transcript that is still on the general summary gets anything but "not applicable".
export const templateSuggest = defineQuery({
  name: 'meetings.template.suggest',
  input: zSummaryRef,
  access: ROLES,
  handler: async (ctx, input): Promise<TemplateSuggestion> => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    const meeting = await readTemplateSuggestMeeting(ctx, input.meetingId, now);
    if (meeting.recorder_user_id !== userId) return notApplicable(input.meetingId);
    if (meeting.summary_template !== 'general') return notApplicable(input.meetingId);
    const hasTranscript = await hasNonBlankTranscript(ctx.trx, ctx.orgId, input.meetingId);
    if (!hasTranscript) return notApplicable(input.meetingId);
    const answer = await codeAnswerOf(ctx, meeting, hasTranscript, now);
    if (answer === null) return notApplicable(input.meetingId);
    return zTemplateSuggestion.parse({ meetingId: input.meetingId, ...answer });
  },
});

// Code's own answer for a meeting the caller records: null when it does not apply (a template other than the general summary, or no transcript), else the vote. Shared by the query and the
// start of Vy's run, so the two cannot disagree about when Vy is needed.
async function codeAnswerOf(
  ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date },
  meeting: TemplateSuggestMeeting,
  hasTranscript: boolean,
  now: Date = clockNow(ctx),
) {
  if (meeting.summary_template !== 'general' || !hasTranscript) return null;
  const answer = suggestTemplateFrom({
    seriesTemplate: await seriesTemplateOf(ctx.trx, ctx.orgId, meeting.id, meeting.series_id, meeting.at, now),
    hasDeal:
      (await ctx.trx
        .selectFrom('ludy_meetings.meeting_link')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('meeting_id', '=', meeting.id)
        .where('deal_id', 'is not', null)
        .limit(1)
        .executeTakeFirst()) !== undefined,
    title: meeting.title,
    people: await peopleOf(ctx.trx, ctx.orgId, meeting.id, meeting.recorder_user_id),
  });
  return answer;
}

// The built-in template the previous readable, unexpired meeting of the series is on, when it is one of the four.
async function seriesTemplateOf(
  trx: Trx,
  orgId: string,
  meetingId: string,
  seriesId: string | null,
  at: string,
  now: Date,
): Promise<SuggestableTemplate | null> {
  if (seriesId === null) return null;
  const previous = await trx
    .selectFrom('ludy_meetings.meeting')
    .select('summary_template')
    .where('org_id', '=', orgId)
    .where('series_id', '=', seriesId)
    .where('id', '<>', meetingId)
    .where(sql<boolean>`coalesce(started_at, created_at) < ${at}::timestamptz`)
    // A meeting whose text period has ended is gone for every reader, as for the current one; the nightly purge may not have run yet.
    .where(sql<boolean>`(text_retention_date IS NULL OR text_retention_date > ${vnDay(now)}::date)`)
    .orderBy(sql`coalesce(started_at, created_at)`, 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst();
  return asSuggestableTemplate(previous?.summary_template);
}

// The recorder and the people who may read the meeting, counted once each.
async function peopleOf(trx: Trx, orgId: string, meetingId: string, recorderId: string): Promise<number> {
  const readers = await trx
    .selectFrom('ludy_meetings.meeting_reader')
    .select(sql<string>`count(distinct user_id)::text`.as('n'))
    .where('org_id', '=', orgId)
    .where('meeting_id', '=', meetingId)
    .where('user_id', '<>', recorderId)
    .executeTakeFirst();
  const count =
    typeof readers?.n === 'string' && readers.n.trim() !== ''
      ? Number(readers.n)
      : typeof readers?.n === 'number'
        ? readers.n
        : Number.NaN;
  if (!Number.isSafeInteger(count) || count < 0) return 1;
  return count >= Number.MAX_SAFE_INTEGER ? Number.MAX_SAFE_INTEGER : 1 + count;
}

// Starts the recorder's own Vy run that suggests a template when code could not tell: the recorder only, with the deployment's switch on, Vy allowed and a non-blank transcript to read, not while this meeting is being transcribed. The kernel's
// run.start then checks vy.use, the kill switches, the global ai switch and the budget, and makes the member's Vy and this run. Nothing is read or sent here.
export const templateSuggestStart = defineCommand({
  name: 'meetings.template_suggest.start',
  input: zSummaryStart,
  risk: 'R1',
  sideEffect: 'internal',
  access: ROLES,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const now = clockNow(ctx);
    if (!isSummaryEnabled()) throw summaryOff();
    const preMeeting = await readTemplateSuggestMeeting(ctx, input.meetingId, now);
    if (preMeeting.recorder_user_id !== userId) throw recorderOnly();
    assertTemplateSuggestVyReason(await vyReason(ctx));
    // The meeting's media lock and a FOR SHARE hold on the meeting, as the summary's, the chapters' and the commitments' start take them (#3187).
    await lockMeetingMedia(ctx, input.meetingId);
    const locked = await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select([
        'id',
        'recorder_user_id',
        'title',
        'summary_template',
        'series_id',
        sql<string>`coalesce(started_at, created_at)::text`.as('at'),
        sql<string | null>`text_retention_date::text`.as('text_day'),
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.meetingId)
      .forShare()
      .executeTakeFirst();
    if (!locked) {
      // FOR SHARE evaluates both meeting_read and meeting_update RLS (which requires recorder_user_id = ctx_user_id()).
      // Distinguish a concurrent recorder transfer on a still-readable, unexpired meeting (403) from delete/expiry/unreadable (404).
      const readable = await ctx.trx
        .selectFrom('ludy_meetings.meeting')
        .select(['recorder_user_id', sql<string | null>`text_retention_date::text`.as('text_day')])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.meetingId)
        .executeTakeFirst();
      if (
        readable &&
        (readable.text_day === null || dayText(readable.text_day) > vnDay(now)) &&
        readable.recorder_user_id !== userId
      ) {
        throw recorderOnly();
      }
      throw notFound();
    }
    if (locked.text_day !== null && dayText(locked.text_day) <= vnDay(now)) {
      throw notFound();
    }
    if (locked.recorder_user_id !== userId) {
      throw recorderOnly();
    }
    const live = await ctx.query<{ live: boolean }>('kernel.member_vy.run.live', { feature: 'meetings.transcribe', subjectId: input.meetingId });
    if (live.status !== 'ok' || live.value.live) throw new DomainError('TRANSCRIBE_RUNNING', 409, 'This meeting is still being transcribed; wait for it to finish');
    const hasTranscript = await hasNonBlankTranscript(ctx.trx, ctx.orgId, input.meetingId);
    if (!hasTranscript) throw new DomainError('TRANSCRIPT_EMPTY', 422, 'There is no transcript to read yet');
    // Vy is for when code cannot tell: a meeting that already has a suggestion (or is not on the general summary) spends nothing here.
    const lockedMeeting: TemplateSuggestMeeting = {
      id: locked.id,
      recorder_user_id: locked.recorder_user_id,
      title: locked.title,
      summary_template: locked.summary_template,
      series_id: locked.series_id,
      at: locked.at,
    };
    const code = await codeAnswerOf(ctx, lockedMeeting, hasTranscript, now);
    if (code === null || code.state === 'suggested') throw new DomainError('TEMPLATE_SUGGEST_NOT_NEEDED', 409, 'Code already suggests a template for this meeting, or the meeting is not on the general summary');
    const started = await ctx.run<{ runId: string }>('kernel.member_vy.run.start', { feature: TEMPLATE_SUGGEST_FEATURE, subjectType: TEMPLATE_SUGGEST_FEATURE, subjectId: randomUUID() });
    // The answer rests on the transcript of the recording: it is in use from here on (#3187), under the media lock a replacement takes.
    await markAudioUsed(ctx, input.meetingId);
    ctx.audit({ meetingId: input.meetingId, runId: started.runId });
    return zSummaryStarted.parse({ meetingId: input.meetingId, runId: started.runId });
  },
});

// Whether this deployment lets the recorder's Vy suggest a template, for the button.
export const templateSuggestStatus = defineQuery({
  name: 'meetings.template_suggest.status',
  input: zSummaryRef,
  access: ROLES,
  handler: async (ctx, input) => {
    const userId = userOf(ctx.actor);
    const meeting = await readTemplateSuggestMeeting(ctx, input.meetingId);
    const reason = meeting.recorder_user_id !== userId ? ('not_recorder' as const) : await vyReason(ctx);
    return zSummaryStatus.parse({ meetingId: input.meetingId, enabled: reason === null, reason });
  },
});

export const templateSuggestCommands = [templateSuggestStart];
export const templateSuggestQueries = [templateSuggest, templateSuggestStatus];
