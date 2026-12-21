// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic plain-text minutes formatter for 1-click copy inside the Quick-Send Minutes sheet (#8747).
// Works 100% with AI off using only already-loaded meeting results and action items.
import type { MeetingLanguage } from '@ludy/kernel-contract';

export interface MinutesCopyItem {
  title: string;
  who?: string | null | undefined;
  when?: string | null | undefined;
  whenDate?: string | null | undefined;
}

export interface MinutesCopyInput {
  title: string;
  language?: MeetingLanguage | (string & {}) | undefined;
  published: boolean;
  summary: string | null | undefined;
  decisions: readonly string[];
  items: readonly MinutesCopyItem[];
}

const LABELS = {
  vi: {
    draftTag: '(Bản nháp)',
    summary: 'Tóm tắt',
    decisions: 'Quyết định',
    items: 'Việc cần làm',
    due: 'Hạn',
  },
  en: {
    draftTag: '(Draft)',
    summary: 'Summary',
    decisions: 'Decisions',
    items: 'Action items',
    due: 'Due',
  },
} as const;

const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const EN_BCP47_RE = /^en(?:$|[-_])/i;
const LINE_BREAK_RE = /\r\n?|\u0085|\u2028|\u2029/g;
// Strip C0/C1 control chars, Unicode format/bidi/tag chars (\p{Cf}), lone surrogates (\p{Cs}), and invisible fillers.
const UNSAFE_INLINE_RE = /[\p{Cc}\p{Cf}\p{Cs}\u034F\u115F\u1160\u180B-\u180E\u2800\u3164\uFFA0]/gu;
const UNSAFE_MULTILINE_RE = /(?:(?!\n)\p{Cc}|[\p{Cf}\p{Cs}\u034F\u115F\u1160\u180B-\u180E\u2800\u3164\uFFA0])/gu;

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

function sanitizeMultiline(value: string | null | undefined): string {
  if (typeof value !== 'string' || value === '') return '';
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

function resolveCopyLanguage(language: string | null | undefined): MeetingLanguage {
  const clean = sanitizeInline(language);
  return EN_BCP47_RE.test(clean) ? 'en' : 'vi';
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

function formatDue(item: MinutesCopyItem, lang: MeetingLanguage): string | null {
  const parsed = parseGregorianIsoDay(item.whenDate);
  if (parsed) {
    const [year, month, day] = parsed;
    return lang === 'vi' ? `${day}/${month}/${year}` : `${year}-${month}-${day}`;
  }
  const when = sanitizeInline(item.when);
  return when !== '' ? when : null;
}

export function formatMinutesPlainText(input: MinutesCopyInput): string {
  const lang = resolveCopyLanguage(input.language);
  const labels = LABELS[lang];
  const headingTitle = sanitizeInline(input.title);
  const blocks: string[] = [];

  if (headingTitle !== '') {
    blocks.push(input.published ? headingTitle : `${headingTitle} ${labels.draftTag}`);
  }

  const summary = sanitizeMultiline(input.summary);
  if (summary !== '') {
    blocks.push(`${labels.summary}:\n${summary}`);
  }

  const decisions = input.decisions.map((d) => sanitizeInline(d)).filter((d) => d !== '');
  if (decisions.length > 0) {
    blocks.push(`${labels.decisions}:\n${decisions.map((d, i) => `${i + 1}. ${d}`).join('\n')}`);
  }

  const formattedItems = input.items
    .map((item) => {
      const title = sanitizeInline(item.title);
      if (title === '') return null;
      const meta: string[] = [];
      const who = sanitizeInline(item.who);
      if (who !== '') meta.push(who);
      const due = formatDue(item, lang);
      if (due !== null) meta.push(`${labels.due}: ${due}`);
      return meta.length > 0 ? `${title} (${meta.join(' · ')})` : title;
    })
    .filter((line): line is string => line !== null);

  if (formattedItems.length > 0) {
    blocks.push(`${labels.items}:\n${formattedItems.map((line, i) => `${i + 1}. ${line}`).join('\n')}`);
  }

  return blocks.join('\n\n');
}
