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
} from '@ludy/kernel-contract';
import { DomainError, defineQuery } from '@ludy/kernel-runtime';
import { buildMinutesDocx, cleanLine, dueText, minutesFilename, vnMoment, type MinutesDoc, type MinutesDocSection } from './minutes-docx-file.ts';
import { missingVersionKeys, versionIncomplete } from './minutes-version.ts';
import { ROLES, openMeeting, userOf } from './transcript.ts';
import { sourceSegments } from './minutes-segments.ts';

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

export const minutesDocxDownload = defineQuery({
  name: 'meetings.minutes_docx.download',
  input: zMinutesDocxInput,
  access: ROLES,
  sensitive: true,
  target: (input) => ({ type: 'meetings.meeting', id: input.meetingId }),
  handler: async (ctx, input): Promise<MinutesDocx> => {
    userOf(ctx.actor);
    const open = await openMeeting(ctx.trx, ctx.orgId, input.meetingId);
    const meeting = await ctx.trx
      .selectFrom('ludy_meetings.meeting')
      .select(['title', 'language', 'visibility', 'started_at', 'created_at', 'ended_at', 'summary_template', 'minutes_template_sections'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.meetingId)
      .executeTakeFirstOrThrow();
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
      .execute();
    if (!result && items.length === 0) throw new DomainError('MINUTES_NOT_PUBLISHED', 409, 'The recorder has not shared the minutes yet');

    const originalLang: MeetingLanguage = meeting.language === 'en' ? 'en' : 'vi';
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
      const parsedSegments = zMinutesVersionSegments.parse(version.body);
      versionSegments = new Map(parsedSegments.map((s) => [s.key, s.text]));
      // A version that lacks a part of the published minutes (one stored before the publish required the whole text, or by any path that did not) is refused, never printed with the part missing:
      // the file would say "no decisions" or leave an action item out (#5784). The recorder publishes the version again.
      const missing = missingVersionKeys(sourceSegments(result, items), new Set(versionSegments.keys()));
      if (missing.length > 0) throw versionIncomplete(missing, 409);
    }

    // The people: the recorder first, then the readers, and the owner of each item, by display name.
    const readers = await ctx.trx.selectFrom('ludy_meetings.meeting_reader').select('user_id').where('org_id', '=', ctx.orgId).where('meeting_id', '=', input.meetingId).orderBy('created_at').orderBy('id').execute();
    const people = [open.recorder_user_id, ...readers.map((r) => r.user_id).filter((id) => id !== open.recorder_user_id)];
    const wanted = [...new Set([...people, ...items.flatMap((i) => (i.who_parsed ? [i.who_parsed] : []))])];
    const names = new Map<string, string>();
    if (wanted.length > 0) {
      const { rows } = await sql<{ user_id: string; display_name: string | null }>`SELECT user_id, display_name FROM ludy_kernel.member_profiles(${wanted}::uuid[])`.execute(ctx.trx);
      // A name as the page shows it: one line, whitespace collapsed (the speaker label's length rule is not applied, so a long name is not lost).
      for (const r of rows) names.set(r.user_id, cleanLine(r.display_name ?? '').replace(/\s+/gu, ' ').trim());
    }
    const nameOf = (userId: string) => names.get(userId) || UNKNOWN_MEMBER[targetLang];

    const parsedTemplate = zMeetingSummaryTemplate.safeParse(meeting.summary_template);
    const template: MeetingSummaryTemplate = parsedTemplate.success ? parsedTemplate.data : 'general';
    const copy = template === 'custom' && meeting.minutes_template_sections !== null ? parseStoredSections(meeting.minutes_template_sections) : null;
    const defs = templateSections(template, copy);
    const buildSections = (summaryText: string, lang: MeetingLanguage): MinutesDocSection[] => {
      if (summaryText.trim() === '') return [];
      const parsed = textToSections(template, summaryText, copy);
      const headingTitle = (key: string) => (template !== 'custom' && lang === 'en' ? EN_SECTION_TITLES[template]?.[key] : undefined) ?? defs.find((d) => d.key === key)?.title ?? key;
      // Text not in the template's form (the template changed since it was shared, or a second-language version translated headings) is shown whole, as it was shared.
      return parsed
        ? parsed
            .filter((s) => s.text !== '')
            .map((s, i) => ({ heading: `${i + 1}. ${headingTitle(s.key)}`, text: s.text }))
        : summaryText.trim() === '-'
          ? []
          : [{ heading: null, text: summaryText }];
    };

    const rawDecisions = result && Array.isArray(result.decisions) ? (result.decisions as unknown[]) : [];
    const translatedDecisions = (segMap: Map<string, string>) =>
      rawDecisions.flatMap((_, idx) => {
        const translated = segMap.get(`decision:${idx}`);
        return typeof translated === 'string' && translated.trim() !== '' ? [translated] : [];
      });
    const originalDecisions = rawDecisions.filter((d): d is string => typeof d === 'string' && d.trim() !== '');
    const originalActions = items.map((i) => ({ title: i.title, owner: i.who_parsed ? nameOf(i.who_parsed) : null, due: dueText(i.when_parsed) }));

    const singleTranslated = !bilingual && versionSegments !== null;
    const sections = buildSections(singleTranslated ? (versionSegments.get('summary') ?? '') : (result?.summary ?? ''), targetLang);
    const conclusions = singleTranslated ? translatedDecisions(versionSegments) : originalDecisions;
    const actions = singleTranslated
      ? items.flatMap((i) => {
          const translatedTitle = versionSegments.get(`item:${i.id}`);
          return translatedTitle !== undefined && translatedTitle.trim() !== ''
            ? [{ title: translatedTitle, owner: i.who_parsed ? nameOf(i.who_parsed) : null, due: dueText(i.when_parsed) }]
            : [];
        })
      : originalActions;
    const secondary =
      bilingual && versionSegments !== null
        ? {
            language: otherLang,
            sections: buildSections(versionSegments.get('summary') ?? '', otherLang),
            conclusions: translatedDecisions(versionSegments),
            actionTitles: items.map((i) => versionSegments.get(`item:${i.id}`)?.trim() ?? ''),
          }
        : undefined;
    const company = await ctx.trx.selectFrom('ludy_kernel.tenant').select('name').where('org_id', '=', ctx.orgId).executeTakeFirst();
    const startedAt = new Date((meeting.started_at ?? meeting.created_at) as Date | string);
    const from = vnMoment(startedAt);
    const doc: MinutesDoc = {
      language: targetLang,
      company: company?.name ?? '',
      title: meeting.title,
      from,
      to: meeting.ended_at ? vnMoment(new Date(meeting.ended_at as Date | string)) : null,
      place: input.place,
      attendees: people.map(nameOf),
      // An org-wide meeting with no reader rows: only the recorder is known, so the sheet leaves a line for the other attendees (#7421).
      ...(meeting.visibility === 'org' && people.length === 1 ? { otherAttendees: true } : {}),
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
