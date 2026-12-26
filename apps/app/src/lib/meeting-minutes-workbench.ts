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

const EXTENDED_PICTOGRAPHIC_RE = /^\p{Extended_Pictographic}$/u;
// What may close an emoji before a joiner: the emoji itself, an emoji presentation selector or a skin-tone modifier.
const EMOJI_TAIL_RE = /^(?:\p{Extended_Pictographic}|\uFE0F|\p{Emoji_Modifier})$/u;

/**
 * Invisible or blank-looking fillers that render as nothing (or as a space) but split a phone number or email into
 * pieces a contact-detail scan reads apart (#11342): soft hyphen, combining grapheme joiner, Hangul and Khmer fillers,
 * Mongolian vowel separator, zero-width space/non-joiner/joiner, word joiner and invisible operators, braille blank,
 * byte-order mark, interlinear annotation marks and the Unicode tag block.
 */
function isInvisibleFiller(code: number): boolean {
  return (
    code === 0x00ad ||
    code === 0x034f ||
    code === 0x115f ||
    code === 0x1160 ||
    code === 0x17b4 ||
    code === 0x17b5 ||
    code === 0x180e ||
    (code >= 0x200b && code <= 0x200d) ||
    (code >= 0x2060 && code <= 0x2064) ||
    code === 0x2800 ||
    code === 0x3164 ||
    code === 0xfeff ||
    code === 0xffa0 ||
    (code >= 0xfff9 && code <= 0xfffb) ||
    (code >= 0xe0000 && code <= 0xe007f)
  );
}

function stripUnsafeChars(value: string, preserveNewline: boolean): string {
  let out = '';
  const chars = Array.from(value.toWellFormed().normalize('NFC'));
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i] ?? '';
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
    if (isControl || isBidi) continue;
    if (isInvisibleFiller(code)) {
      // Keep a zero-width joiner only inside an emoji sequence (family, profession), where it is visible glue, never between letters or digits.
      const keepEmojiJoiner =
        code === 0x200d &&
        EMOJI_TAIL_RE.test(chars[i - 1] ?? '') &&
        EXTENDED_PICTOGRAPHIC_RE.test(chars[i + 1] ?? '');
      if (!keepEmojiJoiner) continue;
    }
    out += ch;
  }
  return out;
}

function sanitizeInline(value: unknown): string {
  if (typeof value !== 'string' || value === '') return '';
  return stripUnsafeChars(value, false).replace(/\s+/gu, ' ').trim();
}

function sanitizeMultiline(value: unknown): string {
  if (typeof value !== 'string' || value === '') return '';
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

function safePersonName(value: unknown): string | null {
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

function asArray<T>(value: readonly T[] | null | undefined): readonly T[] {
  return Array.isArray(value) ? value : [];
}

function isRecord<T>(value: T): value is T & Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Truncates `value` to at most `max` Unicode code points, normalizing unpaired surrogates and composing to NFC first
 * so Vietnamese text typed in decomposed form (NFD) is counted like the server counts it and never split mid-diacritic.
 */
export function cutCodePoints(value: string, max: number): string {
  if (typeof value !== 'string') return '';
  if (!Number.isFinite(max) || max <= 0) return '';
  const limit = Math.floor(max);
  if (limit <= 0) return '';
  const wellFormed = value.toWellFormed().normalize('NFC');
  const chars = Array.from(wellFormed);
  if (chars.length <= limit) return wellFormed;
  if (limit === 1) return '…';
  return `${chars.slice(0, limit - 1).join('').trimEnd()}…`;
}

/** Counts lines and Unicode code points for editable recap/copy previews. */
export function countLinesAndChars(text: string): TextStats {
  if (typeof text !== 'string') return { lines: 0, chars: 0 };
  const normalized = text.toWellFormed().normalize('NFC').replace(/\r\n?|\u0085|\u2028|\u2029/g, '\n');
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
  if (!isRecord(input)) return false;
  const items = asArray(input.items).filter(isRecord);
  const published = isRecord(input.published) ? input.published : null;
  const draft = isRecord(input.draft) ? input.draft : null;
  const visibleTitle = (item: ActionItemView): boolean => sanitizeInline(item.title) !== '';
  // Mirrors buildMinutes: the minutes are the published ones when a published result exists or a published item has a title.
  const publishedItems = items.filter((i) => i.stage === 'published');
  if (published !== null || publishedItems.some(visibleTitle)) {
    return hasVisibleResult(published) || publishedItems.some(visibleTitle);
  }
  if (input.isRecorder !== true) return false;
  const draftItems = items.filter((i) => i.stage === 'draft');
  const hasUnreadOrInvalidTranscript =
    input.transcriptUnread !== undefined &&
    (!Number.isFinite(input.transcriptUnread) || input.transcriptUnread !== 0);
  const hasUnreviewedAiDraft =
    Boolean(draft?.tainted) || draftItems.some((i) => i.tainted) || hasUnreadOrInvalidTranscript;
  if (hasUnreviewedAiDraft) return false;
  // Same content test as the draft fallback of formatFormalMinutesPlainText, so Copy is never offered for an empty text.
  return hasVisibleResult(draft) || draftItems.some(visibleTitle);
}

function hasVisibleResult(result: { summary?: unknown; decisions?: unknown } | null): boolean {
  if (result === null) return false;
  const summary = sanitizeMultiline(result.summary);
  if (summary !== '' && summary !== '-' && sanitizeInline(summary) !== '') return true;
  return Array.isArray(result.decisions) && result.decisions.some((d: unknown) => sanitizeInline(d) !== '');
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
  for (const section of asArray(sections)) {
    if (!isRecord(section)) continue;
    const body = sanitizeMultiline(section.text);
    if (body === '') continue;
    if (section.key !== null) {
      const explicitTitle = sanitizeInline(section.title);
      const heading = explicitTitle !== '' ? explicitTitle : safeSectionTitle(sectionTitleOf, section.key);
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

function safeSectionTitle(sectionTitleOf: ((key: string) => string) | undefined, key: string): string {
  if (typeof sectionTitleOf !== 'function') return '';
  try {
    return sanitizeInline(sectionTitleOf(key));
  } catch {
    // A failing label lookup (missing translation, bad template key) leaves the section untitled rather than losing the minutes.
    return '';
  }
}

/**
 * Formats formal meeting minutes as clean plain text respecting the active display mode
 * (`original`, `translated`, or `bilingual`), edited `place`, and resolved member names
 * without leaking raw UUIDs or bidi/control characters.
 */
export function formatFormalMinutesPlainText(input: FormatFormalMinutesInput): string {
  if (!isRecord(input) || !isRecord(input.model)) return '';
  const { model, translatedVersion = null, displayMode = 'original' } = input;
  const draftFallback = isRecord(input.draftFallback) ? input.draftFallback : undefined;
  if (!model.published) {
    if (!draftFallback || draftFallback.tainted) return '';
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

  const from = isRecord(model.from) ? model.from : null;
  const fromTime = sanitizeInline(from?.time);
  const fromDay = sanitizeInline(from?.day);
  const fromMonth = sanitizeInline(from?.month);
  const fromYear = sanitizeInline(from?.year);
  // Without every part of the start moment the line would read "Từ , ngày  tháng  năm ": leave it out instead.
  if (fromTime !== '' && fromDay !== '' && fromMonth !== '' && fromYear !== '') {
    const toTime = isRecord(model.to) ? sanitizeInline(model.to.time) : '';
    const clock =
      toTime !== ''
        ? labels.timeRange(fromTime, toTime, fromDay, fromMonth, fromYear)
        : labels.timeStart(fromTime, fromDay, fromMonth, fromYear);
    headerLines.push(`${labels.time}: ${clock}`);
  }

  const cleanPlace = sanitizeInline(input.place);
  if (cleanPlace !== '') headerLines.push(`${labels.place}: ${cleanPlace}`);

  // One line per person: a reader with the same name as the recorder or an earlier reader (any case, NFC/NFD) is listed once, the first time.
  const seenAttendees = new Set<string>();
  const cleanAttendees: string[] = [];
  asArray(model.attendees).forEach((name, idx) => {
    const safe = safePersonName(name);
    if (safe === null) return;
    const key = safe.normalize('NFC').toLocaleLowerCase('vi');
    if (seenAttendees.has(key)) return;
    seenAttendees.add(key);
    cleanAttendees.push(idx === 0 ? `${safe} (${labels.recorder})` : safe);
  });
  if (cleanAttendees.length > 0) {
    headerLines.push(`${labels.attendees}: ${cleanAttendees.join(', ')}`);
  }
  blocks.push(headerLines.join('\n'));

  if (!model.published && draftFallback) {
    const rawDraftSummary = sanitizeMultiline(draftFallback.summary);
    const draftSummary = rawDraftSummary === '-' ? '' : rawDraftSummary;
    const draftDecisions = asArray(draftFallback.decisions)
      .map((d) => sanitizeInline(d))
      .filter((d) => d !== '');
    const draftActions = asArray(draftFallback.items)
      .filter(isRecord)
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
  const translatedConclusions = translated ? asArray(translated.conclusions) : [];
  asArray(activeModel.conclusions).forEach((conclusion, idx) => {
    const clean = sanitizeInline(conclusion);
    if (clean === '') return;
    const ordinal = conclusionLines.length + 1;
    if (effectiveMode === 'bilingual' && translated) {
      const tr = sanitizeInline(translatedConclusions[idx]);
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
  const translatedActions = translated ? asArray(translated.actions) : [];
  asArray(activeModel.actions).forEach((action, idx) => {
    if (!isRecord(action)) return;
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
      const trAction = translatedActions[idx];
      const trTitle = isRecord(trAction) ? sanitizeInline(trAction.title) : '';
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
  if (!isRecord(input)) return '';
  if (!input.published && input.tainted) return '';
  const lang: MeetingLanguage = input.language === 'en' ? 'en' : 'vi';
  const draftTag = lang === 'en' ? '(Draft)' : '(Bản nháp)';

  const cleanDecisions = asArray(input.decisions).map((d) => sanitizeInline(d)).filter((d) => d !== '');
  const cleanItems = asArray(input.items)
    .map((item, idx) => {
      if (!isRecord(item)) return null;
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
      // The cut can join or expose what the whole line did not read as contact details: check the line that is sent.
      const line = cutCodePoints(cleanSummary, CHAT_RECAP_LINE_MAX - 2);
      if (line !== '' && !holdsContactDetail(line)) bullets.push(`• ${line}`);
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

function formatFollowupFactsBlock(facts: FollowupDraft['facts'] | null | undefined, lang: MeetingLanguage): string {
  if (!isRecord(facts)) return '';
  const labels = EMAIL_LABELS[lang];
  const parts: string[] = [];
  const summary = sanitizeMultiline(facts.summary);
  if (summary !== '' && summary !== '-') {
    parts.push(summary);
  }
  const decisions = asArray(facts.decisions).map((d) => sanitizeInline(d)).filter((d) => d !== '');
  if (decisions.length > 0) {
    parts.push(`${labels.decisions}:\n${decisions.map((d) => `- ${d}`).join('\n')}`);
  }
  const items = asArray(facts.items)
    .filter(isRecord)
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
  if (!isRecord(input) || input.taintedUnreviewed) return '';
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

  if (isRecord(input.facts)) {
    const factsText = formatFollowupFactsBlock(input.facts, lang);
    if (factsText !== '') sections.push(factsText);
  }
  if (isRecord(input.secondary)) {
    const secondaryLang: MeetingLanguage = input.secondary.lang === 'en' ? 'en' : 'vi';
    const secondaryText = formatFollowupFactsBlock(input.secondary.facts, secondaryLang);
    if (secondaryText !== '') {
      sections.push(`${labels.translation}:\n${secondaryText}`);
    }
  }
  sections.push(cleanClosing);
  return sections.join('\n\n');
}
