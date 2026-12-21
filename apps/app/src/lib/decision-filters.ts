// SPDX-License-Identifier: AGPL-3.0-only
// The filters of the decision register (Meetings #6257) and what they ask the server: kept apart from the screen so the rule is one pure function.
import {
  DECISIONS_OFFSET_MAX,
  DECISIONS_PAGE_DEFAULT,
  vietnamToday,
  type DecisionAskInput,
  type DecisionRegisterInput,
  type DecisionRegisterRow,
} from '@ludy/kernel-contract';

export interface Filters {
  q: string;
  seriesId: string;
  dealId: string;
  projectId: string;
  from: string;
  to: string;
}
export type ScopeFilters = Pick<Filters, 'seriesId' | 'dealId' | 'projectId' | 'from' | 'to'>;
export const NO_FILTERS: Filters = { q: '', seriesId: '', dealId: '', projectId: '', from: '', to: '' };

export type DecisionDatePreset = '7d' | '30d' | 'this_quarter';

const DECISION_DATE_PRESETS: readonly DecisionDatePreset[] = ['7d', '30d', 'this_quarter'];
const DAY_MS = 86_400_000;
// Safe UTC+7 4-digit year bounds so vietnamToday(now) and shiftIsoDay(today, -29) stay in 0001-01-01..9999-12-31.
const MIN_SAFE_VN_NOW_MS = Date.parse('0001-01-30T00:00:00.000+07:00');
const MAX_SAFE_VN_NOW_MS = Date.parse('9999-12-31T23:59:59.999+07:00');
const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MAX_ISO_DAY_CHARS = 64;
const DECISIONS_QUERY_MAX_CHARS = 200;
const MAX_QUERY_SCAN_CODE_POINTS = 16_384;
const GRAPHEME_SEGMENTER = new Intl.Segmenter('und', { granularity: 'grapheme' });

function isControlCode(code: number): boolean {
  return code <= 0x001f || (code >= 0x007f && code <= 0x009f);
}

function isBidiOrInvisibleOrSurrogate(code: number): boolean {
  return (
    code === 0x00ad ||
    code === 0x034f ||
    code === 0x061c ||
    code === 0x115f ||
    code === 0x1160 ||
    code === 0x17b4 ||
    code === 0x17b5 ||
    (code >= 0x180b && code <= 0x180e) ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x206f) ||
    code === 0x2800 ||
    code === 0x3164 ||
    (code >= 0xd800 && code <= 0xdfff) ||
    code === 0xfeff ||
    code === 0xffa0 ||
    (code >= 0xfff9 && code <= 0xfffb) ||
    (code >= 0x1d173 && code <= 0x1d17a) ||
    (code >= 0xe0000 && code <= 0xe007f)
  );
}

function isWhitespaceCode(code: number): boolean {
  return (
    code === 0x0020 ||
    (code >= 0x0009 && code <= 0x000d) ||
    code === 0x0085 ||
    code === 0x00a0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000
  );
}

function hasUnsafeRawChars(value: string): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0);
    if (code === undefined) continue;
    if (isControlCode(code) || isBidiOrInvisibleOrSurrogate(code) || code === 0x2028 || code === 0x2029) {
      return true;
    }
  }
  return false;
}

function scrubInlineText(raw: unknown, maxScanCodePoints?: number): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  let cleaned = '';
  let scanned = 0;
  let pendingSpace = false;

  for (const ch of raw) {
    if (maxScanCodePoints !== undefined && scanned >= maxScanCodePoints) break;
    scanned += 1;
    const code = ch.codePointAt(0);
    if (code === undefined) continue;
    if (isBidiOrInvisibleOrSurrogate(code)) continue;
    if (isWhitespaceCode(code)) {
      if (cleaned !== '') pendingSpace = true;
      continue;
    }
    if (isControlCode(code)) continue;
    if (pendingSpace) {
      cleaned += ' ';
      pendingSpace = false;
    }
    cleaned += ch;
  }

  return cleaned === '' ? '' : cleaned.normalize('NFC');
}

function scrubMultilineText(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  const normalizedEol = raw.replace(/\r\n?/g, '\n');
  let out = '';

  for (const ch of normalizedEol) {
    const code = ch.codePointAt(0);
    if (code === undefined) continue;
    if (code === 0x000a || code === 0x0085 || code === 0x2028 || code === 0x2029) {
      out += '\n';
      continue;
    }
    if (code === 0x0009) {
      out += ' ';
      continue;
    }
    if (isControlCode(code) || isBidiOrInvisibleOrSurrogate(code)) continue;
    out += ch;
  }

  if (out === '') return '';
  return out.normalize('NFC').trim();
}

function hasVisibleText(raw: string): boolean {
  for (const ch of raw) {
    const code = ch.codePointAt(0);
    if (code === undefined) continue;
    if (isControlCode(code) || isBidiOrInvisibleOrSurrogate(code) || isWhitespaceCode(code)) {
      continue;
    }
    return true;
  }
  return false;
}

function sanitizeIdentifier(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  let out = '';
  for (const ch of raw) {
    const code = ch.codePointAt(0);
    if (code === undefined) continue;
    if (isControlCode(code) || isBidiOrInvisibleOrSurrogate(code) || code === 0x2028 || code === 0x2029) {
      continue;
    }
    out += ch;
  }
  const cleaned = out.normalize('NFC').trim();
  return cleaned === '' ? undefined : cleaned;
}

function sanitizeQuery(raw: unknown): string | undefined {
  const cleaned = scrubInlineText(raw, MAX_QUERY_SCAN_CODE_POINTS);
  if (cleaned === '') return undefined;

  // Enforce both <= 200 UTF-16 code units (matching zDecisionRegisterInput) and <= 200 Unicode code points without splitting grapheme clusters.
  let out = '';
  for (const { segment } of GRAPHEME_SEGMENTER.segment(cleaned)) {
    if (out.length + segment.length > DECISIONS_QUERY_MAX_CHARS) break;
    out += segment;
    if (out.length >= DECISIONS_QUERY_MAX_CHARS) break;
  }

  const trimmed = out.trimEnd();
  return trimmed === '' ? undefined : trimmed;
}

function isDecisionDatePreset(value: unknown): value is DecisionDatePreset {
  return value === '7d' || value === '30d' || value === 'this_quarter';
}

function safeVietnamNow(now: unknown): Date {
  try {
    const ms = Date.prototype.getTime.call(now);
    if (Number.isFinite(ms) && ms >= MIN_SAFE_VN_NOW_MS && ms <= MAX_SAFE_VN_NOW_MS) {
      return new Date(ms);
    }
  } catch {
    // Non-Date input or throwing getter: fall back to current valid clock.
  }
  return new Date();
}

function parseIsoCalendarDay(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_ISO_DAY_CHARS) return null;
  if (hasUnsafeRawChars(raw)) return null;
  const trimmed = raw.trim();
  const match = ISO_DAY_RE.exec(trimmed);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return null;

  const probe = new Date(0);
  probe.setUTCFullYear(year, month - 1, day);
  probe.setUTCHours(0, 0, 0, 0);
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }

  return trimmed;
}

function shiftIsoDay(isoDay: string, deltaDays: number): string {
  const ms = Date.parse(`${isoDay}T00:00:00Z`);
  return new Date(ms + deltaDays * DAY_MS).toISOString().slice(0, 10);
}

function rangeForPresetOnToday(preset: DecisionDatePreset, today: string): { from: string; to: string } {
  if (preset === '7d') {
    return { from: shiftIsoDay(today, -6), to: today };
  }
  if (preset === '30d') {
    return { from: shiftIsoDay(today, -29), to: today };
  }
  const year = today.slice(0, 4);
  const month = Number(today.slice(5, 7));
  const quarterStartMonth = Math.floor((month - 1) / 3) * 3 + 1;
  return { from: `${year}-${String(quarterStartMonth).padStart(2, '0')}-01`, to: today };
}

function readProp(source: object, key: string): unknown {
  try {
    return (source as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

/** Computes Vietnam-calendar (Asia/Ho_Chi_Minh) inclusive [from, to] ISO days for a Decision Register date preset. */
export function decisionDatePresetRange(
  preset: DecisionDatePreset,
  now: Date = new Date(),
): { from: string; to: string } {
  if (!isDecisionDatePreset(preset)) {
    return { from: '', to: '' };
  }
  const today = vietnamToday(safeVietnamNow(now));
  return rangeForPresetOnToday(preset, today);
}

/** Returns the matching Decision Register date preset when `from`/`to` exactly match one for `now`, else null.
 * Pass `preferred` so dates where presets overlap (e.g. day 7 or day 30 of a quarter) keep the user's chosen chip active.
 */
export function activeDecisionDatePreset(
  from: string,
  to: string,
  now: Date = new Date(),
  preferred?: DecisionDatePreset | null,
): DecisionDatePreset | null {
  const fromDay = parseIsoCalendarDay(from);
  const toDay = parseIsoCalendarDay(to);
  if (fromDay === null || toDay === null || fromDay > toDay) return null;

  const today = vietnamToday(safeVietnamNow(now));
  if (isDecisionDatePreset(preferred)) {
    const preferredRange = rangeForPresetOnToday(preferred, today);
    if (preferredRange.from === fromDay && preferredRange.to === toDay) return preferred;
  }
  for (const preset of DECISION_DATE_PRESETS) {
    const range = rangeForPresetOnToday(preset, today);
    if (range.from === fromDay && range.to === toDay) return preset;
  }
  return null;
}

function formatHeldOn(heldOn: unknown, locale: 'vi' | 'en'): string {
  const cleaned = scrubInlineText(heldOn);
  if (cleaned === '') return '';
  if (locale === 'vi') {
    const validDay = parseIsoCalendarDay(cleaned);
    if (validDay !== null) {
      return `${validDay.slice(8, 10)}/${validDay.slice(5, 7)}/${validDay.slice(0, 4)}`;
    }
  }
  return cleaned;
}

/** Formats visible RLS-authorized decision rows as clean plain text for Zalo/email recap. */
export function formatDecisionListPlainText(
  rows: readonly Pick<DecisionRegisterRow, 'heldOn' | 'meetingTitle' | 'text'>[],
  locale: 'vi' | 'en' = 'vi',
): string {
  if (!Array.isArray(rows) || rows.length === 0) return '';
  const safeLocale: 'vi' | 'en' = locale === 'en' ? 'en' : 'vi';
  const lines: string[] = [];

  for (let i = 0; i < rows.length; i += 1) {
    let rawHeldOn: unknown;
    let rawMeetingTitle: unknown;
    let rawText: unknown;
    try {
      const row = rows[i];
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
      rawHeldOn = row.heldOn;
      rawMeetingTitle = row.meetingTitle;
      rawText = row.text;
    } catch {
      continue;
    }

    const body = scrubMultilineText(rawText).replaceAll('\n', '\n  ');
    if (body === '') continue;

    const date = formatHeldOn(rawHeldOn, safeLocale);
    const title = scrubInlineText(rawMeetingTitle);
    const prefix = date !== '' ? `- [${date}] ` : '- ';
    lines.push(title !== '' ? `${prefix}${title}: ${body}` : `${prefix}${body}`);
  }

  return lines.join('\n');
}

/** Copies plain text to the clipboard; returns false when unavailable or denied. */
export async function copyDecisionsText(
  text: string,
  clipboard: Pick<Clipboard, 'writeText'> | undefined,
): Promise<boolean> {
  if (typeof text !== 'string' || !hasVisibleText(text)) return false;
  let writeText: unknown;
  try {
    writeText = clipboard?.writeText;
  } catch {
    return false;
  }
  if (typeof writeText !== 'function') return false;
  try {
    await (writeText as (data: string) => Promise<void>).call(clipboard, text);
    return true;
  } catch {
    return false;
  }
}

// Only the active scope filters, shared by the register list and "Hỏi Vy về các quyết định".
export function decisionScope(filters: ScopeFilters): Omit<DecisionAskInput, 'question'> {
  if (!filters || typeof filters !== 'object') return {};

  const seriesId = sanitizeIdentifier(readProp(filters, 'seriesId'));
  const dealId = sanitizeIdentifier(readProp(filters, 'dealId'));
  const projectId = sanitizeIdentifier(readProp(filters, 'projectId'));
  let from = parseIsoCalendarDay(readProp(filters, 'from')) ?? undefined;
  let to = parseIsoCalendarDay(readProp(filters, 'to')) ?? undefined;

  if (from !== undefined && to !== undefined && from > to) {
    from = undefined;
    to = undefined;
  }

  return {
    ...(seriesId !== undefined ? { seriesId } : {}),
    ...(dealId !== undefined ? { dealId } : {}),
    ...(projectId !== undefined ? { projectId } : {}),
    ...(from !== undefined ? { from } : {}),
    ...(to !== undefined ? { to } : {}),
  };
}

const MAX_OFFSET_PAGE = Math.ceil(DECISIONS_OFFSET_MAX / DECISIONS_PAGE_DEFAULT);

function clampOffset(page: number): number {
  if (typeof page !== 'number' || !Number.isFinite(page) || page <= 0) return 0;
  const safePage = Math.floor(page);
  if (safePage <= 0) return 0;
  if (safePage >= MAX_OFFSET_PAGE) return DECISIONS_OFFSET_MAX;
  return Math.min(safePage * DECISIONS_PAGE_DEFAULT, DECISIONS_OFFSET_MAX);
}

// What the server is asked: only the filters that are set, so an empty box is no filter.
export function decisionInput(filters: Filters, page: number): DecisionRegisterInput {
  const q = filters && typeof filters === 'object' ? sanitizeQuery(readProp(filters, 'q')) : undefined;
  return {
    ...(q !== undefined ? { q } : {}),
    ...decisionScope(filters),
    limit: DECISIONS_PAGE_DEFAULT,
    offset: clampOffset(page),
  };
}
