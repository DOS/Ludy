// SPDX-License-Identifier: AGPL-3.0-only
// The biên bản page of a meeting (Meetings A4, #3162): what the page says, worked out in code from the meeting row and the PUBLISHED result. Nothing here comes from the model
// except the text of the sections, the conclusions and the action titles the recorder read and shared; the date, the attendees, the owners and the due dates come from the meeting
// (its start, its readers, the attendee code matched, the date code parsed), and the layout is the component's.
import { textToSections, type ActionItemView, type MeetingResults, type MeetingSummaryTemplate, type MeetingVisibility, type MinutesTemplateCopy, type MinutesVersion } from '@ludy/kernel-contract';

// A day and a time as Vietnamese offices write them, in Vietnam time whatever the browser's zone is.
export interface VnMoment {
  day: string;
  month: string;
  year: string;
  time: string;
}

const VN = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Ho_Chi_Minh', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_DATE_PREFIX_RE = /^(\d{4}-\d{2}-\d{2})(?:[TtZz ]|$)/;
const MAX_JS_DATE_MS = 8_640_000_000_000_000;
const LINE_BREAK_RE = /\r\n?|\u0085|\u2028|\u2029/g;
// Strip C0/C1 control chars, Unicode format/bidi/tag chars (\p{Cf}), lone surrogates (\p{Cs}), and invisible fillers.
const UNSAFE_ID_RE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\u034F\u115F\u1160\u180B-\u180E\u2800\u3164\uFFA0]/gu;
const UNSAFE_INLINE_RE = /[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u180B-\u180E\u2800\u3164\uFFA0]/gu;
const UNSAFE_MULTILINE_RE = /(?:(?!\n)\p{Cc}|[\p{Cf}\u034F\u115F\u1160\u180B-\u180E\u2800\u3164\uFFA0])/gu;

function fallbackVnMoment(): VnMoment {
  return { day: '--', month: '--', year: '----', time: '--:--' };
}

function scrubId(raw: string | null | undefined): string {
  if (typeof raw !== 'string' || raw === '') return '';
  return raw.replace(UNSAFE_ID_RE, '').normalize('NFC').trim();
}

function sanitizeInline(value: string | null | undefined): string {
  if (typeof value !== 'string' || value === '') return '';
  return value
    .replace(LINE_BREAK_RE, ' ')
    .replace(/[\n\t\v\f]/g, ' ')
    .replace(UNSAFE_INLINE_RE, '')
    .replace(/\s+/gu, ' ')
    .normalize('NFC')
    .trim();
}

function prepareMultiline(value: string): string {
  const cleaned = value
    .replace(LINE_BREAK_RE, '\n')
    .replace(/[\t\v\f]/g, ' ')
    .replace(UNSAFE_MULTILINE_RE, '')
    .normalize('NFC');
  const lines = cleaned.split('\n').map((line) => line.trimEnd());
  let start = 0;
  while (start < lines.length && lines[start]!.trim() === '') start += 1;
  let end = lines.length - 1;
  while (end >= start && lines[end]!.trim() === '') end -= 1;
  if (start > end) return '';
  return lines.slice(start, end + 1).join('\n').trim();
}

function sanitizeMultiline(value: string | null | undefined): string {
  if (typeof value !== 'string' || value === '') return '';
  // Skip strings containing only lone surrogates, invisible/control chars, or whitespace.
  if (sanitizeInline(value) === '') return '';
  return prepareMultiline(value.toWellFormed());
}

function sanitizeHeadingForMatch(value: string | null | undefined): string {
  if (typeof value !== 'string' || value === '') return '';
  if (sanitizeInline(value) === '') return '';
  return value
    .replace(LINE_BREAK_RE, ' ')
    .replace(/[\n\t\v\f]/g, ' ')
    .replace(UNSAFE_MULTILINE_RE, '')
    .normalize('NFC')
    .trim();
}

function parseGregorianIsoDay(raw: string | null | undefined): readonly [string, string, string] | null {
  const cleaned = sanitizeInline(raw);
  const match = ISO_DAY_RE.exec(cleaned);
  if (!match) return null;
  const [, yearStr, monthStr, dayStr] = match;
  if (!yearStr || !monthStr || !dayStr) return null;
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (year < 100) probe.setUTCFullYear(year, month - 1, day);
  if (
    Number.isNaN(probe.getTime()) ||
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  return [yearStr, monthStr, dayStr];
}

/** Parses an ISO timestamp into Vietnam wall-clock parts, returning null on empty, malformed, or impossible Gregorian dates. */
export function parseVnMoment(iso: string | null | undefined): VnMoment | null {
  const cleaned = sanitizeInline(iso);
  if (cleaned === '') return null;
  const datePrefix = ISO_DATETIME_DATE_PREFIX_RE.exec(cleaned);
  if (!datePrefix || !parseGregorianIsoDay(datePrefix[1])) return null;
  const ms = Date.parse(cleaned);
  if (!Number.isFinite(ms) || Math.abs(ms) > MAX_JS_DATE_MS) return null;
  const parsed = new Date(ms);
  if (Number.isNaN(parsed.getTime())) return null;
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = VN.formatToParts(parsed);
  } catch {
    return null;
  }
  let day = '';
  let month = '';
  let year = '';
  let hour = '';
  let minute = '';
  for (const part of parts) {
    switch (part.type) {
      case 'day':
        day = part.value;
        break;
      case 'month':
        month = part.value;
        break;
      case 'year':
        year = part.value;
        break;
      case 'hour':
        hour = part.value === '24' ? '00' : part.value;
        break;
      case 'minute':
        minute = part.value;
        break;
      default:
        break;
    }
  }
  if (day === '' || month === '' || year === '' || hour === '' || minute === '') return null;
  return { day, month, year, time: `${hour}:${minute}` };
}

export function vnMoment(iso: string): VnMoment {
  return parseVnMoment(iso) ?? fallbackVnMoment();
}

// "2026-11-14" as 14/11/2026; null or invalid Gregorian dates return null (the page prints a dotted line to fill by hand).
export function dueText(day: string | null): string | null {
  if (day === null) return null;
  const parsed = parseGregorianIsoDay(day);
  return parsed ? `${parsed[2]}/${parsed[1]}/${parsed[0]}` : null;
}

export interface MinutesSection {
  // The section's key on a template, null for the general summary's one block.
  key: string | null;
  // The heading an organization's template gives it, from the meeting's own copy (shown as text, never as markup); null for a built-in template, whose headings are the app's own words.
  title: string | null;
  text: string;
}
export interface MinutesAction {
  // Optional action item id used to match translated `item:<id>` segments (#8238).
  id?: string;
  title: string;
  // The attendee code matched, by name; null when none was matched (a dotted line, never the words the model heard).
  owner: string | null;
  due: string | null;
}
export interface MinutesModel {
  // Something was shared: false shows "Bản nháp" and no content at all.
  published: boolean;
  // The recorder has a newer draft the page does not show.
  newerDraft: boolean;
  from: VnMoment;
  to: VnMoment | null;
  recorder: string;
  attendees: string[];
  // An org-wide meeting with no reader rows: only the recorder is known, so the sheet prints a line for the other attendees to be written by hand (#7421).
  otherAttendees?: boolean;
  sections: MinutesSection[];
  conclusions: string[];
  // Original indices in published.decisions when blank/invisible entries were skipped, keeping decision:<index> lookups aligned.
  conclusionIndices?: readonly number[];
  actions: MinutesAction[];
}

export interface MinutesMeeting {
  startedAt: string | null;
  createdAt: string;
  endedAt: string | null;
  recorderUserId: string;
  readers: readonly string[];
  visibility?: MeetingVisibility;
  summaryTemplate: MeetingSummaryTemplate;
  // The meeting's own copy of an organization's template (#3578), null on a built-in one.
  minutesTemplate: MinutesTemplateCopy | null;
}

function normalizeSegmentKey(rawKey: string | null | undefined): string {
  const scrubbed = scrubId(rawKey);
  if (scrubbed === '') return '';
  const colonIdx = scrubbed.indexOf(':');
  if (colonIdx === -1) return scrubbed.toLowerCase();
  const prefix = scrubbed.slice(0, colonIdx).trim().toLowerCase();
  const rest = scrubId(scrubbed.slice(colonIdx + 1)).toLowerCase();
  return prefix !== '' && rest !== '' ? `${prefix}:${rest}` : '';
}

export function buildMinutes(meeting: MinutesMeeting, results: MeetingResults, nameOf: (userId: string) => string): MinutesModel {
  const published = results.published;
  const recorderId = scrubId(meeting.recorderUserId);
  const seenIds = new Set<string>();
  const readerIds: string[] = [];
  if (recorderId !== '') {
    seenIds.add(recorderId.toLowerCase());
  }
  for (const rawReaderId of meeting.readers) {
    const readerId = scrubId(rawReaderId);
    if (readerId === '') continue;
    const key = readerId.toLowerCase();
    if (seenIds.has(key)) continue;
    seenIds.add(key);
    readerIds.push(readerId);
  }

  let sections: MinutesSection[] = [];
  if (published) {
    const summaryForParse = prepareMultiline(published.summary);
    if (summaryForParse !== '' && summaryForParse !== '-' && sanitizeInline(summaryForParse) !== '') {
      const copy = meeting.summaryTemplate === 'custom' ? meeting.minutesTemplate : null;
      const matchCopySections = copy
        ? copy.sections
            .map((section) => ({ ...section, title: sanitizeHeadingForMatch(section.title) }))
            .filter((section) => section.title !== '')
        : null;
      const titleByKey = new Map<string, string>();
      if (copy) {
        for (const section of copy.sections) {
          const renderedTitle = sanitizeInline(section.title);
          if (renderedTitle !== '') titleByKey.set(section.key, renderedTitle);
        }
      }
      const parsed = textToSections(meeting.summaryTemplate, summaryForParse, matchCopySections);
      // Text not in the template's form (the template changed since it was shared) is shown whole, as it was shared.
      if (parsed) {
        for (const s of parsed) {
          const text = sanitizeMultiline(s.text);
          if (text === '') continue;
          const rawTitle = titleByKey.get(s.key) ?? '';
          sections.push({ key: s.key, title: rawTitle !== '' ? rawTitle : null, text });
        }
      } else {
        const fallbackText = sanitizeMultiline(summaryForParse);
        if (fallbackText !== '' && fallbackText !== '-') {
          sections = [{ key: null, title: null, text: fallbackText }];
        }
      }
    }
  }

  const rawItems = published || results.items.some((i) => i.stage === 'published') ? results.items.filter((i) => i.stage === 'published') : [];
  const owner = (i: ActionItemView): string | null => {
    const whoId = scrubId(i.whoUserId);
    if (whoId === '') return null;
    const label = sanitizeInline(nameOf(whoId));
    return label !== '' ? label : null;
  };
  const actions: MinutesAction[] = [];
  for (const i of rawItems) {
    const title = sanitizeInline(i.title);
    if (title === '') continue;
    const id = scrubId(i.id);
    actions.push({ ...(id !== '' ? { id } : {}), title, owner: owner(i), due: dueText(i.whenDate) });
  }
  const conclusions: string[] = [];
  const conclusionIndices: number[] = [];
  let skippedConclusion = false;
  if (published) {
    published.decisions.forEach((rawDecision, idx) => {
      const cleaned = sanitizeInline(rawDecision);
      if (cleaned === '') {
        skippedConclusion = true;
        return;
      }
      conclusions.push(cleaned);
      conclusionIndices.push(idx);
    });
  }
  const rawRecorderLabel = sanitizeInline(nameOf(recorderId));
  const recorder = rawRecorderLabel !== '' ? rawRecorderLabel : sanitizeInline(nameOf('')) || '-';
  // Keep recorder fixed at index 0 because MinutesSheet labels attendees[0] as the recorder.
  const attendees: string[] = [recorder];
  for (const readerId of readerIds) {
    const label = sanitizeInline(nameOf(readerId));
    if (label !== '') attendees.push(label);
  }

  return {
    published: published !== null || actions.length > 0,
    newerDraft: results.isRecorder && (results.draft !== null || results.items.some((i) => i.stage === 'draft')),
    from: parseVnMoment(meeting.startedAt) ?? parseVnMoment(meeting.createdAt) ?? fallbackVnMoment(),
    to: parseVnMoment(meeting.endedAt),
    recorder,
    attendees,
    ...(meeting.visibility === 'org' && readerIds.length === 0 ? { otherAttendees: true } : {}),
    sections,
    conclusions,
    ...(skippedConclusion ? { conclusionIndices } : {}),
    actions,
  };
}

/** Projects a published shared `minutes_version` onto a `MinutesModel`, keeping all meeting facts (time, attendees, owners, due dates) from the meeting row (#8238). */
export function applyMinutesVersion(model: MinutesModel, version: MinutesVersion): MinutesModel {
  const byKey = new Map<string, string>();
  const positionalItems: string[] = [];
  const positionalIndexByKey = new Map<string, number>();

  for (const segment of version.segments) {
    const key = normalizeSegmentKey(segment.key);
    if (key === '') continue;
    const text = key === 'summary' ? sanitizeMultiline(segment.text) : sanitizeInline(segment.text);
    if (text === '') continue;
    byKey.set(key, text);
    if (key.startsWith('item:')) {
      const existingIdx = positionalIndexByKey.get(key);
      if (existingIdx !== undefined) {
        positionalItems[existingIdx] = text;
      } else {
        positionalIndexByKey.set(key, positionalItems.length);
        positionalItems.push(text);
      }
    }
  }

  const summaryText = byKey.get('summary') ?? '';
  return {
    ...model,
    sections: summaryText === '' ? model.sections : [{ key: null, title: null, text: summaryText }],
    conclusions: model.conclusions.map((orig, i) => {
      const sourceIndex = model.conclusionIndices?.[i] ?? i;
      return byKey.get(`decision:${sourceIndex}`) ?? orig;
    }),
    actions: model.actions.map((a, i) => {
      const normalizedId = scrubId(a.id).toLowerCase();
      const byId = normalizedId !== '' ? byKey.get(`item:${normalizedId}`) : undefined;
      const fallback = normalizedId === '' ? positionalItems[i] : undefined;
      const translated = byId ?? fallback ?? a.title;
      return { ...a, title: translated };
    }),
  };
}
