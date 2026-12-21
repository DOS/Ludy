// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic helpers for Formal Minutes & Post-Meeting Distribution Workbench (#9744):
// active-mode (original/translated/bilingual) minutes plain-text formatting with edited place,
// concise deterministic Zalo/Group Chat recap formatting (contact-safe, UUID-safe, AI-taint-gated),
// follow-up email plain-text fallback formatting, and code-point line/character counting.
import {
  CHAT_RECAP_LINE_MAX,
  chatRecapLines,
  holdsContactDetail,
  type ActionItemView,
  type FollowupDraft,
  type FollowupStyle,
  type MeetingLanguage,
  type MeetingResults,
  type MinutesVersion,
} from '@ludy/kernel-contract';
import { applyMinutesVersion, type MinutesModel } from './minutes.ts';
import type { MinutesCopyItem } from './minutes-copy.ts';

export type FormalMinutesDisplayMode = 'original' | 'translated' | 'bilingual';

interface TextStats {
  lines: number;
  chars: number;
}

interface CopyMinutesAvailability {
  isRecorder: boolean;
  published: MeetingResults['published'] | null | undefined;
  draft: MeetingResults['draft'] | null | undefined;
  items: readonly ActionItemView[];
  transcriptUnread?: number | undefined;
}

interface FormalMinutesDraftFallback {
  summary: string | null | undefined;
  decisions: readonly string[];
  items: readonly MinutesCopyItem[];
  tainted?: boolean | undefined;
}

interface FormatFormalMinutesInput {
  company: string;
  title: string;
  place?: string | null | undefined;
  model: MinutesModel;
  translatedVersion?: MinutesVersion | null | undefined;
  displayMode?: FormalMinutesDisplayMode | undefined;
  locale?: MeetingLanguage | undefined;
  sectionTitleOf?: ((key: string) => string) | undefined;
  draftFallback?: FormalMinutesDraftFallback | undefined;
}

interface ConciseChatRecapInput {
  title: string;
  language?: MeetingLanguage | undefined;
  published: boolean;
  tainted?: boolean | undefined;
  summary?: string | null | undefined;
  decisions: readonly string[];
  items: readonly MinutesCopyItem[];
  shorter?: boolean | undefined;
}

interface FollowupEmailPlainTextInput {
  style: FollowupStyle;
  lang: MeetingLanguage;
  subject: string;
  greeting?: string | undefined;
  lead?: string | undefined;
  closing?: string | undefined;
  noteBody?: string | undefined;
  facts?: FollowupDraft['facts'] | undefined;
  secondary?: FollowupDraft['secondary'] | undefined;
  taintedUnreviewed?: boolean | undefined;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function stripUnsafeChars(value: string, preserveNewline: boolean): string {
  let out = '';
  for (const ch of value.toWellFormed()) {
    const code = ch.codePointAt(0) ?? 0;
    const isUnicodeLineSep = code === 0x0085 || code === 0x2028 || code === 0x2029;
    if (preserveNewline && (ch === '\n' || isUnicodeLineSep)) {
      out += '\n';
      continue;
    }
    // Convert tabs (and line breaks in single-line mode) to spaces so adjacent words never concatenate.
    if (ch === '\t' || (!preserveNewline && (ch === '\n' || ch === '\r' || isUnicodeLineSep))) {
      out += ' ';
      continue;
    }
    // Strip ASCII/C1 control characters and Unicode bidi control/isolate characters.
    const isControl = code < 0x20 || (code >= 0x7f && code <= 0x9f);
    const isBidi =
      code === 0x061c ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069);
    if (!isControl && !isBidi) {
      out += ch;
    }
  }
  return out;
}

function sanitizeInline(value: string | null | undefined): string {
  if (!value) return '';
  return stripUnsafeChars(value, false).replace(/\s+/gu, ' ').trim();
}

function sanitizeMultiline(value: string | null | undefined): string {
  if (!value) return '';
  const normalized = value.replace(/\r\n?|\u0085|\u2028|\u2029/g, '\n');
  const cleaned = stripUnsafeChars(normalized, true);
  return cleaned
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/gu, ''))
    .join('\n')
    .trim();
}

function isRawUuid(value: string): boolean {
  return UUID_RE.test(value.trim());
}

function safePersonName(value: string | null | undefined): string | null {
  const clean = sanitizeInline(value);
  if (clean === '' || isRawUuid(clean)) return null;
  return clean;
}

function parseValidIsoDay(value: string): readonly [string, string, string] | null {
  const match = ISO_DAY_RE.exec(value);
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

function formatDueDate(item: Pick<MinutesCopyItem, 'whenDate' | 'when'>, lang: MeetingLanguage): string | null {
  const iso = sanitizeInline(item.whenDate);
  const parsed = parseValidIsoDay(iso);
  if (parsed) {
    const [year, month, day] = parsed;
    return lang === 'vi' ? `${day}/${month}/${year}` : `${year}-${month}-${day}`;
  }
  const spoken = sanitizeInline(item.when);
  return spoken !== '' ? spoken : null;
}

/** Truncates `value` to at most `max` Unicode code points, normalizing unpaired surrogates first. */
export function cutCodePoints(value: string, max: number): string {
  if (!Number.isFinite(max) || max <= 0) return '';
  const limit = Math.floor(max);
  if (limit <= 0) return '';
  const wellFormed = value.toWellFormed();
  const chars = Array.from(wellFormed);
  if (chars.length <= limit) return wellFormed;
  if (limit === 1) return '…';
  return `${chars.slice(0, limit - 1).join('').trimEnd()}…`;
}

/** Counts lines and Unicode code points for editable recap/copy previews. */
export function countLinesAndChars(text: string): TextStats {
  const normalized = text.toWellFormed().replace(/\r\n?|\u0085|\u2028|\u2029/g, '\n');
  const chars = Array.from(normalized).length;
  const lines = normalized.trim() === '' ? 0 : normalized.split('\n').length;
  return { lines, chars };
}

/**
 * True when the caller may 1-click copy formal minutes:
 * - Both readers and recorders when published results exist.
 * - Recorders only when a reviewed/manual unpublished draft exists.
 * - Blocked whenever an unpublished draft has unreviewed AI-tainted content or unread/invalid transcript counts.
 */
export function canCopyFormalMinutes(input: CopyMinutesAvailability): boolean {
  const hasPublished = input.published != null || input.items.some((i) => i.stage === 'published');
  if (hasPublished) return true;
  if (!input.isRecorder) return false;
  const hasUnreadOrInvalidTranscript =
    input.transcriptUnread !== undefined &&
    (!Number.isFinite(input.transcriptUnread) || input.transcriptUnread !== 0);
  const hasUnreviewedAiDraft =
    Boolean(input.draft?.tainted) ||
    input.items.some((i) => i.stage === 'draft' && i.tainted) ||
    hasUnreadOrInvalidTranscript;
  if (hasUnreviewedAiDraft) return false;
  return input.draft != null || input.items.some((i) => i.stage === 'draft');
}

const MINUTES_LABELS = {
  vi: {
    heading: 'BIÊN BẢN CUỘC HỌP',
    draftTag: '(Bản nháp)',
    subject: 'V/v',
    time: 'Thời gian',
    timeRange: (from: string, to: string, day: string, month: string, year: string) =>
      `Từ ${from} đến ${to}, ngày ${day} tháng ${month} năm ${year}`,
    timeStart: (from: string, day: string, month: string, year: string) =>
      `Từ ${from}, ngày ${day} tháng ${month} năm ${year}`,
    place: 'Địa điểm',
    attendees: 'Thành phần tham dự',
    recorder: 'Người ghi biên bản',
    content: 'I. NỘI DUNG CUỘC HỌP',
    conclusions: 'II. KẾT LUẬN',
    actions: 'III. CÔNG VIỆC CẦN THỰC HIỆN',
    translationHeading: 'Bản dịch',
    due: 'Hạn',
  },
  en: {
    heading: 'MEETING MINUTES',
    draftTag: '(Draft)',
    subject: 'Re',
    time: 'Time',
    timeRange: (from: string, to: string, day: string, month: string, year: string) =>
      `From ${from} to ${to}, ${day}/${month}/${year}`,
    timeStart: (from: string, day: string, month: string, year: string) =>
      `From ${from}, ${day}/${month}/${year}`,
    place: 'Place',
    attendees: 'Attendees',
    recorder: 'Minute taker',
    content: 'I. CONTENT OF THE MEETING',
    conclusions: 'II. CONCLUSIONS',
    actions: 'III. ACTION ITEMS',
    translationHeading: 'Translation',
    due: 'Due',
  },
} as const;

function formatMinutesSections(
  sections: readonly MinutesModel['sections'][number][],
  sectionTitleOf?: ((key: string) => string) | undefined,
): string[] {
  const lines: string[] = [];
  let sectionNum = 0;
  for (const section of sections) {
    const body = sanitizeMultiline(section.text);
    if (body === '') continue;
    if (section.key !== null) {
      const explicitTitle = sanitizeInline(section.title);
      const heading = explicitTitle !== '' ? explicitTitle : sanitizeInline(sectionTitleOf?.(section.key));
      if (heading !== '') {
        sectionNum += 1;
        lines.push(`${sectionNum}. ${heading}\n${body}`);
        continue;
      }
    }
    lines.push(body);
  }
  return lines;
}

/**
 * Formats formal meeting minutes as clean plain text respecting the active display mode
 * (`original`, `translated`, or `bilingual`), edited `place`, and resolved member names
 * without leaking raw UUIDs or bidi/control characters.
 */
export function formatFormalMinutesPlainText(input: FormatFormalMinutesInput): string {
  const { model, translatedVersion = null, displayMode = 'original' } = input;
  if (!model.published) {
    if (!input.draftFallback || input.draftFallback.tainted) return '';
  }

  const effectiveMode: FormalMinutesDisplayMode = model.published && translatedVersion ? displayMode : 'original';
  const targetLang: MeetingLanguage =
    effectiveMode === 'translated' && translatedVersion?.language === 'en'
      ? 'en'
      : effectiveMode === 'translated' && translatedVersion?.language === 'vi'
        ? 'vi'
        : input.locale === 'en'
          ? 'en'
          : 'vi';
  const labels = MINUTES_LABELS[targetLang];

  const blocks: string[] = [];
  const headerLines: string[] = [];
  const cleanCompany = sanitizeInline(input.company);
  if (cleanCompany !== '') headerLines.push(cleanCompany.toUpperCase());
  headerLines.push(model.published ? labels.heading : `${labels.heading} ${labels.draftTag}`);
  const cleanTitle = sanitizeInline(input.title);
  if (cleanTitle !== '') headerLines.push(`${labels.subject}: ${cleanTitle}`);

  const fromTime = sanitizeInline(model.from.time);
  const fromDay = sanitizeInline(model.from.day);
  const fromMonth = sanitizeInline(model.from.month);
  const fromYear = sanitizeInline(model.from.year);
  const toTime = model.to ? sanitizeInline(model.to.time) : '';
  const clock =
    model.to && toTime !== ''
      ? labels.timeRange(fromTime, toTime, fromDay, fromMonth, fromYear)
      : labels.timeStart(fromTime, fromDay, fromMonth, fromYear);
  headerLines.push(`${labels.time}: ${clock}`);

  const cleanPlace = sanitizeInline(input.place);
  if (cleanPlace !== '') headerLines.push(`${labels.place}: ${cleanPlace}`);

  const cleanAttendees = model.attendees
    .map((name, idx) => {
      const safe = safePersonName(name);
      if (safe === null) return null;
      return idx === 0 ? `${safe} (${labels.recorder})` : safe;
    })
    .filter((entry): entry is string => entry !== null);
  if (cleanAttendees.length > 0) {
    headerLines.push(`${labels.attendees}: ${cleanAttendees.join(', ')}`);
  }
  blocks.push(headerLines.join('\n'));

  if (!model.published && input.draftFallback) {
    const rawDraftSummary = sanitizeMultiline(input.draftFallback.summary);
    const draftSummary = rawDraftSummary === '-' ? '' : rawDraftSummary;
    const draftDecisions = input.draftFallback.decisions
      .map((d) => sanitizeInline(d))
      .filter((d) => d !== '');
    const draftActions = input.draftFallback.items
      .map((item) => {
        const title = sanitizeInline(item.title);
        if (title === '') return null;
        const meta: string[] = [];
        const owner = safePersonName(item.who);
        if (owner !== null) meta.push(owner);
        const due = formatDueDate(item, targetLang);
        if (due !== null) meta.push(`${labels.due}: ${due}`);
        return meta.length > 0 ? `${title} (${meta.join(' | ')})` : title;
      })
      .filter((line): line is string => line !== null);

    if (draftSummary === '' && draftDecisions.length === 0 && draftActions.length === 0) {
      return '';
    }
    if (draftSummary !== '') {
      blocks.push(`${labels.content}\n${draftSummary}`);
    }
    if (draftDecisions.length > 0) {
      blocks.push(`${labels.conclusions}\n${draftDecisions.map((d, i) => `${i + 1}. ${d}`).join('\n')}`);
    }
    if (draftActions.length > 0) {
      blocks.push(`${labels.actions}\n${draftActions.map((line, i) => `${i + 1}. ${line}`).join('\n')}`);
    }
    return blocks.join('\n\n');
  }

  const translated = translatedVersion ? applyMinutesVersion(model, translatedVersion) : null;
  const activeModel = effectiveMode === 'translated' && translated ? translated : model;

  const contentLines = formatMinutesSections(activeModel.sections, input.sectionTitleOf);
  if (effectiveMode === 'bilingual' && translated) {
    const translatedLines = formatMinutesSections(translated.sections, input.sectionTitleOf);
    if (translatedLines.length > 0) {
      contentLines.push(`[${labels.translationHeading}]\n${translatedLines.join('\n\n')}`);
    }
  }
  if (contentLines.length > 0) {
    blocks.push(`${labels.content}\n${contentLines.join('\n\n')}`);
  }

  const conclusionLines: string[] = [];
  activeModel.conclusions.forEach((conclusion, idx) => {
    const clean = sanitizeInline(conclusion);
    if (clean === '') return;
    const ordinal = conclusionLines.length + 1;
    if (effectiveMode === 'bilingual' && translated) {
      const tr = sanitizeInline(translated.conclusions[idx]);
      if (tr !== '' && tr !== clean) {
        conclusionLines.push(`${ordinal}. ${clean}\n   ${tr}`);
        return;
      }
    }
    conclusionLines.push(`${ordinal}. ${clean}`);
  });
  if (conclusionLines.length > 0) {
    blocks.push(`${labels.conclusions}\n${conclusionLines.join('\n')}`);
  }

  const actionLines: string[] = [];
  activeModel.actions.forEach((action, idx) => {
    const cleanTitle = sanitizeInline(action.title);
    if (cleanTitle === '') return;
    const ordinal = actionLines.length + 1;
    const meta: string[] = [];
    const owner = safePersonName(action.owner);
    if (owner !== null) meta.push(owner);
    const due = sanitizeInline(action.due);
    if (due !== '') meta.push(`${labels.due}: ${due}`);
    const baseLine = meta.length > 0 ? `${ordinal}. ${cleanTitle} (${meta.join(' | ')})` : `${ordinal}. ${cleanTitle}`;
    if (effectiveMode === 'bilingual' && translated) {
      const trTitle = sanitizeInline(translated.actions[idx]?.title);
      if (trTitle !== '' && trTitle !== cleanTitle) {
        actionLines.push(`${baseLine}\n   ${trTitle}`);
        return;
      }
    }
    actionLines.push(baseLine);
  });
  if (actionLines.length > 0) {
    blocks.push(`${labels.actions}\n${actionLines.join('\n')}`);
  }

  if (contentLines.length === 0 && conclusionLines.length === 0 && actionLines.length === 0) {
    return '';
  }

  return blocks.join('\n\n');
}

/**
 * Formats a concise deterministic Zalo/Group Chat recap from already-loaded meeting results.
 * Works 100% with AI off, blocks unreviewed AI-tainted drafts, omits raw UUIDs, and enforces
 * the same contact-detail rule (`holdsContactDetail`) as `meeting-chat-recap.tsx`.
 */
export function formatConciseChatRecapPlainText(input: ConciseChatRecapInput): string {
  if (!input.published && input.tainted) return '';
  const lang: MeetingLanguage = input.language === 'en' ? 'en' : 'vi';
  const draftTag = lang === 'en' ? '(Draft)' : '(Bản nháp)';

  const cleanDecisions = input.decisions.map((d) => sanitizeInline(d)).filter((d) => d !== '');
  const cleanItems = input.items
    .map((item, idx) => {
      const title = sanitizeInline(item.title);
      if (title === '') return null;
      const rawOwner = safePersonName(item.who);
      // Omit owner values that are contact details (e.g. fallback member emails) rather than dropping the task or leaking an email.
      const safeOwner = rawOwner !== null && !holdsContactDetail(rawOwner) ? rawOwner : '';
      const due = formatDueDate(item, lang) ?? '';
      return {
        id: `item-${idx}`,
        title,
        who: safeOwner,
        when: due,
      };
    })
    .filter((item): item is { id: string; title: string; who: string; when: string } => item !== null);

  const built = chatRecapLines(
    { decisions: cleanDecisions, items: cleanItems },
    input.shorter === true,
  );
  const bullets = [...built.lines];

  if (bullets.length === 0) {
    const cleanSummary = sanitizeInline(input.summary);
    if (cleanSummary !== '' && cleanSummary !== '-' && !holdsContactDetail(cleanSummary)) {
      bullets.push(`• ${cutCodePoints(cleanSummary, CHAT_RECAP_LINE_MAX - 2)}`);
    }
  }
  if (bullets.length === 0) return '';

  const cleanTitle = sanitizeInline(input.title);
  if (cleanTitle !== '' && !holdsContactDetail(cleanTitle)) {
    const header = input.published ? cleanTitle : `${cleanTitle} ${draftTag}`;
    return [header, ...bullets].join('\n');
  }
  return bullets.join('\n');
}

const EMAIL_LABELS = {
  vi: {
    subject: 'Tiêu đề',
    decisions: 'Các quyết định',
    items: 'Việc cần làm',
    owner: 'Người phụ trách',
    due: 'Hạn',
    translation: 'Bản dịch kèm theo',
  },
  en: {
    subject: 'Subject',
    decisions: 'Decisions',
    items: 'Action items',
    owner: 'Owner',
    due: 'Due',
    translation: 'Included translation',
  },
} as const;

function formatFollowupFactsBlock(facts: FollowupDraft['facts'], lang: MeetingLanguage): string {
  const labels = EMAIL_LABELS[lang];
  const parts: string[] = [];
  const summary = sanitizeMultiline(facts.summary);
  if (summary !== '' && summary !== '-') {
    parts.push(summary);
  }
  const decisions = facts.decisions.map((d) => sanitizeInline(d)).filter((d) => d !== '');
  if (decisions.length > 0) {
    parts.push(`${labels.decisions}:\n${decisions.map((d) => `- ${d}`).join('\n')}`);
  }
  const items = facts.items
    .map((item) => {
      const title = sanitizeInline(item.title);
      if (title === '') return null;
      const meta: string[] = [];
      const owner = safePersonName(item.who);
      if (owner !== null) meta.push(`${labels.owner}: ${owner}`);
      const due = sanitizeInline(item.when);
      if (due !== '') meta.push(`${labels.due}: ${due}`);
      return meta.length > 0 ? `- ${title} (${meta.join(', ')})` : `- ${title}`;
    })
    .filter((line): line is string => line !== null);
  if (items.length > 0) {
    parts.push(`${labels.items}:\n${items.join('\n')}`);
  }
  return parts.join('\n\n');
}

/**
 * Formats the current Follow-up Email composer state (`Subject: ...` + body) as clean plain text
 * so owners without outbound SMTP configured can copy and paste into Gmail/Outlook.
 * Blocks unreviewed Vy-generated text until the human ticks the review confirmation.
 */
export function formatFollowupEmailPlainText(input: FollowupEmailPlainTextInput): string {
  if (input.taintedUnreviewed) return '';
  const lang: MeetingLanguage = input.lang === 'en' ? 'en' : 'vi';
  const labels = EMAIL_LABELS[lang];
  const cleanSubject = sanitizeInline(input.subject);
  if (cleanSubject === '') return '';

  const sections: string[] = [`${labels.subject}: ${cleanSubject}`];

  if (input.style === 'personal_note') {
    const cleanBody = sanitizeMultiline(input.noteBody);
    if (cleanBody === '') return '';
    sections.push(cleanBody);
    return sections.join('\n\n');
  }

  const cleanGreeting = sanitizeInline(input.greeting);
  const cleanLead = sanitizeMultiline(input.lead);
  const cleanClosing = sanitizeMultiline(input.closing);
  if (cleanGreeting === '' || cleanLead === '' || cleanClosing === '') return '';

  sections.push(cleanGreeting);
  sections.push(cleanLead);

  if (input.facts) {
    const factsText = formatFollowupFactsBlock(input.facts, lang);
    if (factsText !== '') sections.push(factsText);
  }
  if (input.secondary) {
    const secondaryLang: MeetingLanguage = input.secondary.lang === 'en' ? 'en' : 'vi';
    const secondaryText = formatFollowupFactsBlock(input.secondary.facts, secondaryLang);
    if (secondaryText !== '') {
      sections.push(`${labels.translation}:\n${secondaryText}`);
    }
  }
  sections.push(cleanClosing);
  return sections.join('\n\n');
}
