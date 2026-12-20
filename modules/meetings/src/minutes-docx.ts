// SPDX-License-Identifier: AGPL-3.0-only
// The published biên bản as a Word file (#4774, plan docs/plan/meetings.md L23), the module's side.
//
// meetings.minutes_docx.download   the file of the minutes a reader of the meeting may read: the published result (summary, decisions) and the published action items, laid out as the printable page does
//                                  and per the meeting's template (a built-in one, or the meeting's own copy of an organization's). A sensitive read: each one leaves an audit row naming the meeting, and
//                                  nothing of the text is in it.
//
// The reader rule is the minutes page's: the meeting is opened under the caller's own row security and its text period (a meeting the caller does not read, or whose text has gone, is a 404), and only rows
// whose stage is 'published' are selected, so a draft, a transcript, a private Vy result and a model's output never enter the file, whoever asks (the recorder included). With nothing published the answer is
// MINUTES_NOT_PUBLISHED (409), as the page shows "Bản nháp" and no content. The date, the people and the due dates come from the meeting and code (its start, its readers, the attendee matched, the date
// parsed), as on the page; names are display names only, never an email address. The place is the one typed on the page, not stored. No model is used and nothing is written.
import { sql } from 'kysely';
import {
  parseStoredSections,
  templateSections,
  textToSections,
  zMeetingSummaryTemplate,
  zMinutesDocx,
  zMinutesDocxInput,
  zMinutesVersionSegments,
  MINUTES_DOCX_MIME,
  type MeetingLanguage,
  type MeetingSummaryTemplate,
  type MinutesDocx,
  type MinutesVersionSegment,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { buildMinutesDocx, cleanLine, dueText, minutesFilename, vnMoment, type MinutesDoc, type MinutesDocSection, type VnMoment } from './minutes-docx-file.ts';
import { missingVersionKeys, versionIncomplete } from './minutes-version.ts';
import { dayText, vnDay } from './retention.ts';
import { ROLES, userOf } from './transcript.ts';
import { sourceSegments } from './minutes-segments.ts';

/** Maximum published action_item rows loaded per .docx export. */
export const DOCX_ACTION_ITEMS_MAX = 500;
/** Maximum meeting_reader rows loaded per .docx export. */
export const DOCX_READERS_MAX = 500;
/** Maximum user UUIDs queried per ludy_kernel.member_profiles batch. */
export const DOCX_MEMBER_PROFILES_BATCH = 200;

// A member with no display name (an email address is never a name) or no longer in the org.
const UNKNOWN_MEMBER: Record<MeetingLanguage, string> = {
  vi: 'Thành viên',
  en: 'Member',
};

const EN_SECTION_TITLES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  briefing: { progress: 'Results since the last meeting', issues: 'Problems and blockers', plan: 'Plan for the next period', requests: 'Requests and proposals' },
  customer: { needs: 'What the customer needs', discussed: 'What was discussed', feedback: 'Customer feedback and concerns', next_steps: 'Agreed next steps' },
  supplier: { supply: 'Supply status', terms: 'Prices and terms', issues: 'Problems and complaints', commitments: 'Supplier commitments' },
  one_on_one: { updates: 'Work updates', feedback: 'Feedback', support: 'Difficulties and support needed', goals: 'Next goals' },
};

const notFound = () => new DomainError('MEETING_NOT_FOUND', 404, 'Meeting not found');

export interface MinutesDocxMeetingRow {
  id: string;
  recorder_user_id: string;
  title: string;
  language: MeetingLanguage;
  visibility: string;
  started_at: Date | string | null;
  created_at: Date | string;
  ended_at: Date | string | null;
  summary_template: string;
  minutes_template_sections: unknown;
}

/** Deterministic clock helper compatible with QueryContext callers (honors finite ctx.now when provided). */
export function clockNow(ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date | undefined }): Date {
  return ctx.now instanceof Date && Number.isFinite(ctx.now.getTime()) ? ctx.now : new Date();
}

/**
 * Loads the meeting metadata needed by .docx export in a single tenant-scoped query under caller RLS,
 * failing closed with 404 MEETING_NOT_FOUND when unreadable, deleted, or past its text retention date.
 */
export async function readMinutesDocxMeeting(
  ctx: Pick<QueryContext, 'trx' | 'orgId'> & { now?: Date | undefined },
  meetingId: string,
): Promise<MinutesDocxMeetingRow> {
  const meeting = await ctx.trx
    .selectFrom('ludy_meetings.meeting')
    .select([
      'id',
      'recorder_user_id',
      sql<string | null>`text_retention_date::text`.as('text_day'),
      'title',
      'language',
      'visibility',
      'started_at',
      'created_at',
      'ended_at',
      'summary_template',
      'minutes_template_sections',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', meetingId)
    .executeTakeFirst();
  if (!meeting || (meeting.text_day !== null && dayText(meeting.text_day) <= vnDay(clockNow(ctx)))) {
    throw notFound();
  }
  return {
    id: meeting.id,
    recorder_user_id: meeting.recorder_user_id,
    title: meeting.title,
    language: meeting.language === 'en' ? 'en' : 'vi',
    visibility: meeting.visibility,
    started_at: meeting.started_at,
    created_at: meeting.created_at,
    ended_at: meeting.ended_at,
    summary_template: meeting.summary_template,
    minutes_template_sections: meeting.minutes_template_sections,
  };
}

/**
 * Safely parses a stored minutes_version.body payload (JSON string or already-decoded JSONB)
 * through zMinutesVersionSegments, failing closed with 409 MINUTES_VERSION_INCOMPLETE on malformed payloads.
 */
export function parseMinutesVersionSegments(body: unknown): MinutesVersionSegment[] {
  let raw: unknown = body;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw) as unknown;
    } catch {
      throw new DomainError(
        'MINUTES_VERSION_INCOMPLETE',
        409,
        'The translated minutes version is malformed; translate and publish the whole text again',
      );
    }
  }
  const parsed = zMinutesVersionSegments.safeParse(raw);
  if (!parsed.success) {
    throw new DomainError(
      'MINUTES_VERSION_INCOMPLETE',
      409,
      'The translated minutes version is malformed or incomplete; translate and publish the whole text again',
    );
  }
  return parsed.data;
}

/**
 * Builds a deterministic segment map from version segments, dropping whitespace-only entries
 * before completeness checks so blank segments cannot satisfy missingVersionKeys.
 * When duplicate keys appear, the first non-blank segment wins.
 */
export function buildVersionSegmentMap(segments: ReadonlyArray<{ key: string; text: string }>): Map<string, string> {
  const map = new Map<string, string>();
  for (const segment of segments) {
    const text = segment.text.trim();
    if (text === '') continue;
    if (!map.has(segment.key)) {
      map.set(segment.key, text);
    }
  }
  return map;
}

/** Deduplicates recorder + reader user IDs case-insensitively while preserving recorder-first order. */
export function dedupeUserIds(recorderUserId: string, readerUserIds: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (raw: string) => {
    const id = raw.trim();
    const key = id.toLowerCase();
    if (key === '' || seen.has(key)) return;
    seen.add(key);
    out.push(id);
  };
  push(recorderUserId);
  for (const id of readerUserIds) push(id);
  return out;
}

/** Loads cleaned display names via ludy_kernel.member_profiles in bounded chunks, keyed by lowercase user ID. */
export async function loadMemberDisplayNames(
  trx: QueryContext['trx'],
  userIds: readonly string[],
  batchSize: number = DOCX_MEMBER_PROFILES_BATCH,
): Promise<Map<string, string>> {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const raw of userIds) {
    const id = raw.trim();
    const key = id.toLowerCase();
    if (key === '' || seen.has(key)) continue;
    seen.add(key);
    unique.push(id);
  }
  const names = new Map<string, string>();
  const step = Number.isInteger(batchSize) && batchSize > 0 ? batchSize : DOCX_MEMBER_PROFILES_BATCH;
  for (let i = 0; i < unique.length; i += step) {
    const chunk = unique.slice(i, i + step);
    const { rows } = await sql<{ user_id: string; display_name: string | null }>`SELECT user_id, display_name FROM ludy_kernel.member_profiles(${chunk}::uuid[])`.execute(trx);
    // A name as the page shows it: one line, whitespace collapsed (the speaker label's length rule is not applied, so a long name is not lost).
    for (const r of rows) {
      names.set(r.user_id.trim().toLowerCase(), cleanLine(r.display_name ?? '').replace(/\s+/gu, ' ').trim());
    }
  }
  return names;
}

/** Prototype-safe lookup for localized section headings. */
export function sectionHeadingTitle(
  template: string,
  lang: MeetingLanguage,
  key: string,
  defs: ReadonlyArray<{ key: string; title: string }>,
): string {
  if (template !== 'custom' && lang === 'en' && Object.hasOwn(EN_SECTION_TITLES, template)) {
    const titles = EN_SECTION_TITLES[template];
    if (titles !== undefined && Object.hasOwn(titles, key)) {
      const title = titles[key];
      if (title !== undefined) return title;
    }
  }
  return defs.find((d) => d.key === key)?.title ?? key;
}

function parseFiniteDate(value: Date | string | null | undefined): Date | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

/**
 * Resolves valid, non-inverted Vietnam-time moments for the document header.
 * Falls back started_at -> created_at -> fallbackNow, and emits to: null when ended_at is missing,
 * non-finite, or earlier than the resolved start time.
 */
export function resolveMeetingMoments(
  times: {
    started_at: Date | string | null | undefined;
    created_at: Date | string | null | undefined;
    ended_at: Date | string | null | undefined;
  },
  fallbackNow: Date,
): { from: VnMoment; to: VnMoment | null } {
  const safeFallback = Number.isFinite(fallbackNow.getTime()) ? fallbackNow : new Date();
  const startedAt = parseFiniteDate(times.started_at) ?? parseFiniteDate(times.created_at) ?? safeFallback;
  const endedAt = parseFiniteDate(times.ended_at);
  const to = endedAt !== null && endedAt.getTime() >= startedAt.getTime() ? vnMoment(endedAt) : null;
  return { from: vnMoment(startedAt), to };
}

export const minutesDocxDownload = defineQuery({
  name: 'meetings.minutes_docx.download',
  input: zMinutesDocxInput,
  access: ROLES,
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<MinutesDocx> => {
    userOf(ctx.actor);
    const now = clockNow(ctx);
    const meeting = await readMinutesDocxMeeting({ trx: ctx.trx, orgId: ctx.orgId, now }, input.meetingId);
    // Published rows only, whoever asks: the recorder's row security would also show their draft, so the stage is asked for here.
    const result = await ctx.trx
      .selectFrom('ludy_meetings.meeting_result')
      .select(['summary', 'decisions'])
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .where('stage', '=', 'published')
      .executeTakeFirst();
    const items = await ctx.trx
      .selectFrom('ludy_meetings.action_item')
      .select(['id', 'title', 'who_parsed', sql<string | null>`when_parsed::text`.as('when_parsed')])
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .where('stage', '=', 'published')
      .orderBy('transcript_seconds')
      .orderBy('created_at')
      .orderBy('id')
      .limit(DOCX_ACTION_ITEMS_MAX + 1)
      .execute();
    if (items.length > DOCX_ACTION_ITEMS_MAX) {
      throw new DomainError(
        'MINUTES_TOO_LARGE',
        409,
        `The published minutes exceed the ${DOCX_ACTION_ITEMS_MAX} action-item limit for Word export`,
      );
    }
    if (!result && items.length === 0) throw new DomainError('MINUTES_NOT_PUBLISHED', 409, 'The recorder has not shared the minutes yet');

    const originalLang: MeetingLanguage = meeting.language;
    const bilingual = input.bilingual === true;
    const otherLang: MeetingLanguage = originalLang === 'vi' ? 'en' : 'vi';
    const targetLang: MeetingLanguage = bilingual ? originalLang : (input.language ?? originalLang);
    const versionLang: MeetingLanguage | null = bilingual ? otherLang : targetLang !== originalLang ? targetLang : null;
    let versionSegments: Map<string, string> | null = null;
    if (versionLang !== null) {
      const version = await ctx.trx
        .selectFrom('ludy_meetings.minutes_version')
        .select(['language', 'body'])
        .where('org_id', '=', ctx.orgId)
        .where('meeting_id', '=', input.meetingId)
        .where('language', '=', versionLang)
        .executeTakeFirst();
      if (!version) {
        throw new DomainError('MINUTES_VERSION_NOT_FOUND', 404, 'Chưa có bản dịch biên bản được đăng cho ngôn ngữ này');
      }
      const parsedSegments = parseMinutesVersionSegments(version.body);
      versionSegments = buildVersionSegmentMap(parsedSegments);
      // A version that lacks a part of the published minutes (one stored before the publish required the whole text, or by any path that did not) is refused, never printed with the part missing:
      // the file would say "no decisions" or leave an action item out (#5784). The recorder publishes the version again.
      const missing = missingVersionKeys(sourceSegments(result, items), new Set(versionSegments.keys()));
      if (missing.length > 0) throw versionIncomplete(missing, 409);
    }

    // The people: the recorder first, then the readers, and the owner of each item, by display name.
    const rawReaders = await ctx.trx
      .selectFrom('ludy_meetings.meeting_reader')
      .select('user_id')
      .where('org_id', '=', ctx.orgId)
      .where('meeting_id', '=', input.meetingId)
      .orderBy('created_at')
      .orderBy('id')
      .limit(DOCX_READERS_MAX + 1)
      .execute();
    const readersTruncated = rawReaders.length > DOCX_READERS_MAX;
    const readers = readersTruncated ? rawReaders.slice(0, DOCX_READERS_MAX) : rawReaders;
    const people = dedupeUserIds(meeting.recorder_user_id, readers.map((r) => r.user_id));
    const names = await loadMemberDisplayNames(ctx.trx, [
      ...people,
      ...items.flatMap((i) => (i.who_parsed ? [i.who_parsed] : [])),
    ]);
    const nameOf = (userId: string) => names.get(userId.trim().toLowerCase()) || UNKNOWN_MEMBER[targetLang];

    const parsedTemplate = zMeetingSummaryTemplate.safeParse(meeting.summary_template);
    const template: MeetingSummaryTemplate = parsedTemplate.success ? parsedTemplate.data : 'general';
    const copy = template === 'custom' && meeting.minutes_template_sections !== null ? parseStoredSections(meeting.minutes_template_sections) : null;
    const defs = templateSections(template, copy);
    const buildSections = (summaryText: string, lang: MeetingLanguage): MinutesDocSection[] => {
      if (summaryText.trim() === '') return [];
      const parsed = textToSections(template, summaryText, copy);
      // Text not in the template's form (the template changed since it was shared, or a second-language version translated headings) is shown whole, as it was shared.
      return parsed
        ? parsed
            .filter((s) => s.text !== '')
            .map((s, i) => ({ heading: `${i + 1}. ${sectionHeadingTitle(template, lang, s.key, defs)}`, text: s.text }))
        : summaryText.trim() === '-'
          ? []
          : [{ heading: null, text: summaryText }];
    };

    const rawDecisions = result && Array.isArray(result.decisions) ? (result.decisions as unknown[]) : [];
    const translatedDecisions = (segMap: Map<string, string>) =>
      rawDecisions.flatMap((decision, idx) => {
        if (typeof decision !== 'string' || decision.trim() === '') return [];
        const translated = segMap.get(`decision:${idx}`);
        return typeof translated === 'string' && translated.trim() !== '' ? [translated] : [];
      });
    const originalDecisions = rawDecisions.filter((d): d is string => typeof d === 'string' && d.trim() !== '');
    const originalActions = items.map((i) => ({ title: i.title, owner: i.who_parsed ? nameOf(i.who_parsed) : null, due: dueText(i.when_parsed) }));

    const hasOriginalSummary = typeof result?.summary === 'string' && result.summary.trim() !== '';
    const singleMap = !bilingual ? versionSegments : null;
    const sections = buildSections(singleMap ? (hasOriginalSummary ? (singleMap.get('summary') ?? '') : '') : (result?.summary ?? ''), targetLang);
    const conclusions = singleMap ? translatedDecisions(singleMap) : originalDecisions;
    const actions = singleMap
      ? items.flatMap((i) => {
          const translatedTitle = singleMap.get(`item:${i.id}`);
          return translatedTitle !== undefined && translatedTitle.trim() !== ''
            ? [{ title: translatedTitle, owner: i.who_parsed ? nameOf(i.who_parsed) : null, due: dueText(i.when_parsed) }]
            : [];
        })
      : originalActions;
    const biMap = bilingual ? versionSegments : null;
    const secondary =
      biMap !== null
        ? {
            language: otherLang,
            sections: buildSections(hasOriginalSummary ? (biMap.get('summary') ?? '') : '', otherLang),
            conclusions: translatedDecisions(biMap),
            actionTitles: items.map((i) => biMap.get(`item:${i.id}`)?.trim() ?? ''),
          }
        : undefined;
    const company = await ctx.trx.selectFrom('ludy_kernel.tenant').select('name').where('org_id', '=', ctx.orgId).executeTakeFirst();
    const { from, to } = resolveMeetingMoments(meeting, now);
    const doc: MinutesDoc = {
      language: targetLang,
      company: company?.name ?? '',
      title: meeting.title,
      from,
      to,
      place: input.place,
      attendees: people.map(nameOf),
      // An org-wide meeting with no reader rows, or a meeting whose reader list exceeds DOCX_READERS_MAX: leave a line for the other attendees (#7421).
      ...(readersTruncated || (meeting.visibility === 'org' && people.length === 1) ? { otherAttendees: true } : {}),
      sections,
      conclusions,
      actions,
      ...(secondary ? { secondary } : {}),
    };
    const bytes = buildMinutesDocx(doc);
    return zMinutesDocx.parse({
      filename: minutesFilename(meeting.title, `${from.year}-${from.month}-${from.day}`, targetLang, bilingual),
      mimeType: MINUTES_DOCX_MIME,
      bytes: bytes.length,
      contentBase64: Buffer.from(bytes).toString('base64'),
    });
  },
});

export const minutesDocxQueries = [minutesDocxDownload];
