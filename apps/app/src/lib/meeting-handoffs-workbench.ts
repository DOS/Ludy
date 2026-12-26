// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic helpers for the Operational Handoffs & Decision-Conflict Triage Workbench (#9859):
// control/bidi-safe plain-text formatters for CRM deal updates, decision-conflict triage summaries,
// payment-promise memos, client-safe portal update drafts, and timestamped SOP procedures;
// character-limit counters, conflict review progress/filtering, payment-promise pause previews,
// procedure step/speaker filtering (preserving 1-based step numbering), and clipboard copy with fallback.
import type { DecisionConflict, ProcedureStep } from '@ludy/kernel-contract';
import { copyText } from './minutes-link.ts';

export const CHAR_LIMIT_WARNING_RATIO = 0.85;

export interface CharLimitStatus {
  used: number;
  max: number;
  remaining: number;
  nearLimit: boolean;
  atLimit: boolean;
}

export interface PortalDraftStats {
  lines: number;
  words: number;
  chars: number;
}

export type ConflictFilterMode = 'all' | 'unreviewed';

export interface ConflictReviewSummary {
  reviewed: number;
  total: number;
  unreviewed: number;
  allReviewed: boolean;
}

export interface IndexedDecisionConflict {
  index: number;
  conflict: DecisionConflict;
  reviewed: boolean;
}

export type PayPromisePauseEffectKind = 'no_customer' | 'already_covered' | 'extends_pause' | 'new_pause';

export interface PayPromisePauseEffect {
  kind: PayPromisePauseEffectKind;
  currentPausedUntil: string | null;
  targetPausedUntil: string;
}

export interface ProcedureSpeakerCount {
  who: string;
  count: number;
}

export interface ProcedureStepSummary {
  totalSteps: number;
  speakers: ProcedureSpeakerCount[];
}

export interface NumberedProcedureStep {
  stepNumber: number;
  step: ProcedureStep;
}

const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

// Invisible format (`\p{Cf}`: soft hyphen, zero-width space/joiners, word joiner, BOM, interlinear
// annotation anchors, tag characters, ...) and filler characters that render blank but can hide or split text.
const INVISIBLE_FORMAT_RE = /^(?:\p{Cf}|\u034F|\u17B4|\u17B5|[\u115F\u1160\u180E\u2800\u3164\uFFA0\u{E0000}-\u{E007F}])$/u;
const EXTENDED_PICTOGRAPHIC_RE = /^\p{Extended_Pictographic}$/u;
const EMOJI_MODIFIER_RE = /^(?:[\u{1F3FB}-\u{1F3FF}]|\uFE0F)$/u;
const ZWJ = '\u200D';
const BLACK_FLAG = '\u{1F3F4}';
const CANCEL_TAG = '\u{E007F}';
// URLs keep their UUID path segments so copied links stay working.
const URL_TOKEN_RE = /(https?:\/\/[^\s<>()[\]]+)/iu;

const UUID_SRC = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
// A UUID local part followed by a domain; a trailing sentence period stays outside the match.
const UUID_EMAIL_SRC = `${UUID_SRC}(?:\\+[^\\s@<>()\\[\\],;]*)?@[\\p{L}\\p{N}._-]*[\\p{L}\\p{N}]`;
const RAW_UUID_RE = new RegExp(UUID_SRC, 'giu');
const RAW_UUID_EMAIL_RE = new RegExp(UUID_EMAIL_SRC, 'giu');
const WRAPPED_UUID_RE = new RegExp(`[(\\[<]\\s*(?:${UUID_EMAIL_SRC}|${UUID_SRC})\\s*[)\\]>]`, 'giu');

interface ParsedIsoDay {
  iso: string;
  year: number;
  month: number;
  day: number;
  yearStr: string;
  monthStr: string;
  dayStr: string;
}

function stripUnsafeChars(value: string, preserveNewline: boolean): string {
  const wellFormed = value.toWellFormed().replace(/\r\n?/g, '\n');
  const chars = Array.from(wellFormed);
  let out = '';
  let prevKept = '';
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i]!;
    const code = ch.codePointAt(0) ?? 0;
    // Keep a valid subdivision flag (black flag + tag letters + cancel tag), e.g. England; other tags are stripped.
    if (ch === BLACK_FLAG) {
      let j = i + 1;
      while (j < chars.length && j - i <= 6 && /^[\u{E0030}-\u{E0039}\u{E0061}-\u{E007A}]$/u.test(chars[j]!)) j += 1;
      if (j - i - 1 >= 3 && j - i - 1 <= 6 && chars[j] === CANCEL_TAG) {
        out += chars.slice(i, j + 1).join('');
        prevKept = ch;
        i = j;
        continue;
      }
    }
    // Variation selectors: keep VS16 only after an emoji or keycap base; strip every other selector.
    if (/^[\uFE00-\uFE0F\u{E0100}-\u{E01EF}]$/u.test(ch)) {
      if (ch === '\uFE0F' && (EXTENDED_PICTOGRAPHIC_RE.test(prevKept) || (/^[0-9#*]$/u.test(prevKept) && chars[i + 1] === '\u20E3'))) {
        out += ch;
        prevKept = ch;
      }
      continue;
    }
    // Keep a zero-width joiner only inside an emoji ZWJ sequence (pictograph [+ modifier/VS16] ZWJ pictograph).
    if (ch === ZWJ) {
      const next = chars[i + 1] ?? '';
      if (
        (EXTENDED_PICTOGRAPHIC_RE.test(prevKept) || EMOJI_MODIFIER_RE.test(prevKept)) &&
        EXTENDED_PICTOGRAPHIC_RE.test(next)
      ) {
        out += ch;
        prevKept = ch;
      }
      continue;
    }
    if (INVISIBLE_FORMAT_RE.test(ch)) continue;
    if (
      ch === '\n' ||
      code === 0x000b ||
      code === 0x000c ||
      code === 0x0085 ||
      code === 0x2028 ||
      code === 0x2029
    ) {
      out += preserveNewline ? '\n' : ' ';
      prevKept = ' ';
      continue;
    }
    // Convert tabs to spaces so adjacent words never concatenate.
    if (ch === '\t') {
      out += ' ';
      prevKept = ' ';
      continue;
    }
    // Strip ASCII/C1 control characters (bidi controls/isolates are `\p{Cf}` and were skipped above).
    const isControl = code < 0x20 || (code >= 0x7f && code <= 0x9f);
    if (!isControl) {
      out += ch;
      prevKept = ch;
    }
  }
  return out;
}

/**
 * Sanitizes single-line plain text: removes control/bidi/invisible format characters (keeping emoji ZWJ
 * sequences), collapses whitespace, and normalizes to NFC.
 */
export function sanitizeHandoffInline(value: string | null | undefined): string {
  if (typeof value !== 'string' || value === '') return '';
  return stripUnsafeChars(value, false).replace(/\s+/gu, ' ').trim().normalize('NFC');
}

/**
 * Sanitizes multiline plain text while keeping intentional line breaks: removes control/bidi/invisible
 * format characters (keeping emoji ZWJ sequences and subdivision flags) and normalizes to NFC.
 */
export function sanitizeHandoffMultiline(value: string | null | undefined): string {
  if (typeof value !== 'string' || value === '') return '';
  const cleaned = stripUnsafeChars(value, true);
  return cleaned
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/gu, ''))
    .join('\n')
    .trim()
    .normalize('NFC');
}

function scrubUuidText(value: string): string {
  return value
    .split(URL_TOKEN_RE)
    .map((part, index) =>
      index % 2 === 1 ? part : part.replace(WRAPPED_UUID_RE, '').replace(RAW_UUID_EMAIL_RE, '').replace(RAW_UUID_RE, ''),
    )
    .join('');
}

/** Sanitizes inline text and removes raw, parenthesized, and UUID-local-part email identifiers. */
function cleanInlineText(value: unknown): string {
  const clean = sanitizeHandoffInline(typeof value === 'string' ? value : null);
  if (clean === '') return '';
  const scrubbed = scrubUuidText(clean);
  return scrubbed === clean ? clean : scrubbed.replace(/\s+/gu, ' ').trim();
}

/** Sanitizes multiline text and removes raw, parenthesized, and UUID-local-part email identifiers per line. */
function cleanMultilineText(value: unknown): string {
  const clean = sanitizeHandoffMultiline(typeof value === 'string' ? value : null);
  if (clean === '') return '';
  return clean
    .split('\n')
    .map((line) => {
      const scrubbed = scrubUuidText(line);
      if (scrubbed === line) return line;
      return scrubbed.replace(/(\S)[ \t]{2,}/gu, '$1 ').replace(/[ \t]+$/gu, '');
    })
    .join('\n')
    .trim();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Reads a static label string defensively (missing labels object, getters that throw, non-strings). */
function readLabel(labels: unknown, key: string): string {
  if (!isRecord(labels)) return '';
  try {
    const raw = labels[key];
    return typeof raw === 'string' ? sanitizeHandoffInline(raw) : '';
  } catch {
    return '';
  }
}

/** Invokes a label/format callback defensively; a missing or throwing callback yields `''`. */
function callText<T>(fn: unknown, arg: T): string {
  if (typeof fn !== 'function') return '';
  try {
    const result: unknown = (fn as (value: T) => unknown)(arg);
    return typeof result === 'string' ? sanitizeHandoffInline(result) : '';
  } catch {
    return '';
  }
}

function readField(record: unknown, key: string): unknown {
  if (!isRecord(record)) return undefined;
  try {
    return record[key];
  } catch {
    return undefined;
  }
}

/** Collects distinct non-negative integer indices from a Set or other iterable; anything else yields none. */
function toIndexSet(checkedIndices: unknown): Set<number> {
  const out = new Set<number>();
  if (checkedIndices === null || checkedIndices === undefined || typeof checkedIndices === 'string') return out;
  const iterator = (checkedIndices as { [Symbol.iterator]?: unknown })[Symbol.iterator];
  if (typeof iterator !== 'function') return out;
  try {
    for (const idx of checkedIndices as Iterable<unknown>) {
      if (typeof idx === 'number' && Number.isInteger(idx) && idx >= 0) out.add(idx);
    }
  } catch {
    // A throwing iterator counts only the indices read before it failed.
  }
  return out;
}

function parseStrictIsoDay(raw: string | null | undefined): ParsedIsoDay | null {
  const clean = sanitizeHandoffInline(raw);
  const match = ISO_DAY_RE.exec(clean);
  if (!match) return null;
  const yearStr = match[1]!;
  const monthStr = match[2]!;
  const dayStr = match[3]!;
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const probe = new Date(0);
  probe.setUTCFullYear(year, month - 1, day);
  probe.setUTCHours(0, 0, 0, 0);
  if (!Number.isFinite(probe.getTime())) return null;
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) {
    return null;
  }
  return {
    iso: `${yearStr}-${monthStr}-${dayStr}`,
    year,
    month,
    day,
    yearStr,
    monthStr,
    dayStr,
  };
}

/**
 * Formats a valid Gregorian ISO calendar date (`YYYY-MM-DD`) as `DD/MM/YYYY`, rejects impossible ISO dates
 * by returning `''`, and returns sanitized text for non-ISO date strings.
 */
export function formatHandoffDay(isoDay: string): string {
  const clean = sanitizeHandoffInline(isoDay);
  const parsed = parseStrictIsoDay(clean);
  if (parsed !== null) {
    return `${parsed.dayStr}/${parsed.monthStr}/${parsed.yearStr}`;
  }
  return ISO_DAY_RE.test(clean) ? '' : clean;
}

/**
 * Copies non-empty plain text using existing `copyText` (Clipboard API first, then `execCommand('copy')`
 * on a temporary off-screen readonly textarea with focus restoration and error isolation).
 */
export async function copyHandoffText(text: string): Promise<boolean> {
  if (typeof text !== 'string' || sanitizeHandoffMultiline(text) === '') return false;
  try {
    return await copyHandoffTextUnsafe(text);
  } catch {
    return false;
  }
}

async function copyHandoffTextUnsafe(text: string): Promise<boolean> {
  let clipboard: { writeText(value: string): Promise<void> } | undefined;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      clipboard = navigator.clipboard;
    }
  } catch {
    clipboard = undefined;
  }
  const execCopy =
    typeof document !== 'undefined' &&
    typeof document.createElement === 'function' &&
    document.body &&
    typeof document.body.appendChild === 'function'
      ? () => {
          const previousFocus = document.activeElement as
            | (Element & { focus?: () => void; isConnected?: boolean })
            | null
            | undefined;
          const area = document.createElement('textarea');
          area.value = text;
          if (typeof area.setAttribute === 'function') area.setAttribute('readonly', '');
          area.style.position = 'fixed';
          area.style.left = '-9999px';
          area.style.top = '0';
          let appended = false;
          try {
            document.body.appendChild(area);
            appended = true;
            if (typeof area.focus === 'function') area.focus();
            if (typeof area.select === 'function') area.select();
            return typeof document.execCommand === 'function' && document.execCommand('copy') === true;
          } catch {
            return false;
          } finally {
            if (appended) {
              try {
                if (area.parentNode && typeof area.parentNode.removeChild === 'function') {
                  area.parentNode.removeChild(area);
                } else if (area.parentNode === undefined && typeof document.body.removeChild === 'function') {
                  document.body.removeChild(area);
                }
              } catch {
                // Ignore cleanup errors if the temporary node was already detached.
              }
            }
            if (
              previousFocus &&
              previousFocus !== area &&
              typeof previousFocus.focus === 'function' &&
              previousFocus.isConnected !== false
            ) {
              try {
                previousFocus.focus();
              } catch {
                // Ignore focus restoration errors on non-focusable or detached elements.
              }
            }
          }
        }
      : undefined;
  return copyText(text, { clipboard, execCopy });
}

/**
 * Computes deterministic character-limit usage against HTML `maxLength` / Zod `.max()` UTF-16 length
 * along with remaining count and near-limit warning threshold.
 */
export function getCharLimitStatus(
  value: string,
  max: number,
  warningRatio: number = CHAR_LIMIT_WARNING_RATIO,
): CharLimitStatus {
  const safeMax = typeof max === 'number' && Number.isFinite(max) ? Math.max(0, Math.floor(max)) : 0;
  const safeRatio =
    typeof warningRatio === 'number' && Number.isFinite(warningRatio)
      ? Math.min(1, Math.max(0, warningRatio))
      : CHAR_LIMIT_WARNING_RATIO;
  const used = typeof value === 'string' ? value.length : 0;
  const remaining = Math.max(0, safeMax - used);
  const atLimit = safeMax > 0 && used >= safeMax;
  const threshold = Math.ceil(safeMax * safeRatio);
  const nearLimit = safeMax > 0 && used >= threshold;
  return { used, max: safeMax, remaining, nearLimit, atLimit };
}

/** Counts lines, words, and characters in the Client Portal Markdown draft body. */
export function countPortalDraftStats(bodyMd: string): PortalDraftStats {
  if (typeof bodyMd !== 'string' || sanitizeHandoffMultiline(bodyMd) === '') return { lines: 0, words: 0, chars: 0 };
  const normalized = bodyMd.replace(/\r\n?/g, '\n');
  const chars = normalized.length;
  const trimmed = normalized.trim();
  const lines = normalized.split('\n').length;
  const words = trimmed.split(/\s+/u).length;
  return { lines, words, chars };
}

// --- 1. CRM Deal Update ---

export interface FormatDealUpdateInput {
  dealTitle: string;
  dealStage?: string | null | undefined;
  step: string;
  dueOn?: string | null | undefined;
  dueItem?: string | null | undefined;
  note: string;
  labels: {
    heading: string;
    deal: string;
    step: string;
    due: string;
    note: string;
  };
}

/** Formats a plain-text CRM deal update summary (`deal.title`, `step`, `dueOn`, `note`). */
export function formatDealUpdatePlainText(input: FormatDealUpdateInput): string {
  if (!isRecord(input)) return '';
  const labels = readField(input, 'labels');
  const cleanStep = cleanInlineText(readField(input, 'step'));
  const cleanNote = cleanMultilineText(readField(input, 'note'));
  if (cleanStep === '' && cleanNote === '') return '';

  const fieldLines: string[] = [];

  const dealTitle = cleanInlineText(readField(input, 'dealTitle'));
  const dealStage = cleanInlineText(readField(input, 'dealStage'));
  if (dealTitle !== '') {
    const dealLabel = readLabel(labels, 'deal');
    if (dealLabel !== '') {
      const dealText = dealStage !== '' ? `${dealTitle} (${dealStage})` : dealTitle;
      fieldLines.push(`${dealLabel}: ${dealText}`);
    }
  }

  if (cleanStep !== '') {
    const stepLabel = readLabel(labels, 'step');
    if (stepLabel !== '') {
      fieldLines.push(`${stepLabel}: ${cleanStep}`);
    }
    const dueOn = readField(input, 'dueOn');
    const cleanDue = typeof dueOn === 'string' && dueOn !== '' ? scrubUuidText(formatHandoffDay(dueOn)).trim() : '';
    if (cleanDue !== '') {
      const dueLabel = readLabel(labels, 'due');
      if (dueLabel !== '') {
        const cleanDueItem = cleanInlineText(readField(input, 'dueItem'));
        const dueText = cleanDueItem !== '' ? `${cleanDue} (${cleanDueItem})` : cleanDue;
        fieldLines.push(`${dueLabel}: ${dueText}`);
      }
    }
  }

  if (cleanNote !== '') {
    const noteLabel = readLabel(labels, 'note');
    if (noteLabel !== '') {
      fieldLines.push(`${noteLabel}:\n${cleanNote}`);
    }
  }

  if (fieldLines.length === 0) return '';
  const heading = readLabel(labels, 'heading');
  return heading !== '' ? [heading, ...fieldLines].join('\n') : fieldLines.join('\n');
}

// --- 2. Pre-Publish Decision Conflict ---

/**
 * Computes how many conflicts have been marked reviewed, ignoring out-of-range, non-integer, and duplicate
 * indices (a non-iterable `checkedIndices` counts as none reviewed), so `reviewed <= total` always holds.
 */
export function summarizeConflictReview(total: number, checkedIndices: ReadonlySet<number>): ConflictReviewSummary {
  const safeTotal = typeof total === 'number' && Number.isFinite(total) ? Math.max(0, Math.floor(total)) : 0;
  let reviewed = 0;
  if (safeTotal > 0) {
    for (const idx of toIndexSet(checkedIndices)) {
      if (idx < safeTotal) reviewed += 1;
    }
  }
  const unreviewed = Math.max(0, safeTotal - reviewed);
  return {
    reviewed,
    total: safeTotal,
    unreviewed,
    allReviewed: safeTotal > 0 && unreviewed === 0,
  };
}

/** Filters conflicts by review status while preserving each item's original index; skips non-object entries. */
export function filterIndexedConflicts(
  conflicts: readonly DecisionConflict[],
  checkedIndices: ReadonlySet<number>,
  filter: ConflictFilterMode,
): IndexedDecisionConflict[] {
  if (!Array.isArray(conflicts)) return [];
  const checked = toIndexSet(checkedIndices);
  const out: IndexedDecisionConflict[] = [];
  for (let index = 0; index < conflicts.length; index += 1) {
    const conflict: unknown = conflicts[index];
    if (!isRecord(conflict)) continue;
    const reviewed = checked.has(index);
    if (filter === 'unreviewed' && reviewed) continue;
    out.push({ index, conflict: conflict as unknown as DecisionConflict, reviewed });
  }
  return out;
}

export interface FormatDecisionConflictsInput {
  conflicts: readonly DecisionConflict[];
  labels: {
    heading: string;
    draft: string;
    earlier: (date: string) => string;
    reason: string;
  };
}

/** Keeps valid ISO days as-is, blanks impossible ISO days (`2026-02-31`), and keeps sanitized non-ISO text. */
function cleanConflictDate(raw: unknown): string {
  const clean = cleanInlineText(raw);
  if (!ISO_DAY_RE.test(clean)) return clean;
  return parseStrictIsoDay(clean)?.iso ?? '';
}

/** Formats possible decision conflicts as plain text (draft line vs earlier line + date + reason). */
export function formatDecisionConflictsPlainText(input: FormatDecisionConflictsInput): string {
  if (!isRecord(input)) return '';
  const conflicts = readField(input, 'conflicts');
  if (!Array.isArray(conflicts) || conflicts.length === 0) return '';
  const labels = readField(input, 'labels');
  const draftLabel = readLabel(labels, 'draft');
  const reasonLabel = readLabel(labels, 'reason');
  const earlierLabelFn = readField(labels, 'earlier');
  const conflictBlocks: string[] = [];

  for (const conflict of conflicts as readonly unknown[]) {
    if (!isRecord(conflict)) continue;
    const draft = cleanInlineText(readField(conflict, 'draft'));
    const earlierDate = cleanConflictDate(readField(conflict, 'earlierHeldOn'));
    const earlier = cleanInlineText(readField(conflict, 'earlier'));
    const why = cleanInlineText(readField(conflict, 'why'));
    if (draft === '' && earlier === '' && why === '') continue;

    const itemLines: string[] = [];
    if (draft !== '') {
      itemLines.push(draftLabel !== '' ? `${draftLabel} ${draft}` : draft);
    }
    if (earlier !== '') {
      const earlierLabel = callText(earlierLabelFn, earlierDate);
      itemLines.push(earlierLabel !== '' ? `${earlierLabel} ${earlier}` : earlier);
    }
    if (why !== '') {
      itemLines.push(reasonLabel !== '' ? `${reasonLabel}: ${why}` : why);
    }
    const itemNumber = conflictBlocks.length + 1;
    conflictBlocks.push(
      itemLines.map((line, lineIndex) => (lineIndex === 0 ? `${itemNumber}. ${line}` : `   ${line}`)).join('\n'),
    );
  }

  if (conflictBlocks.length === 0) return '';
  const heading = readLabel(labels, 'heading');
  return heading !== '' ? [heading, ...conflictBlocks].join('\n\n') : conflictBlocks.join('\n\n');
}

// --- 3. Payment Promise Reminder Pause ---

/** Computes the deterministic reminder-pause effect before the user clicks Apply. */
export function describePayPromisePauseEffect(
  party: { pausedUntil: string | null } | undefined,
  promisedOn: string,
): PayPromisePauseEffect {
  const parsedTarget = parseStrictIsoDay(typeof promisedOn === 'string' ? promisedOn : null);
  const targetPausedUntil = parsedTarget?.iso ?? '';
  if (!isRecord(party)) {
    return { kind: 'no_customer', currentPausedUntil: null, targetPausedUntil };
  }
  const pausedUntil = readField(party, 'pausedUntil');
  const parsedCurrent = parseStrictIsoDay(typeof pausedUntil === 'string' ? pausedUntil : null);
  if (parsedCurrent === null) {
    return { kind: 'new_pause', currentPausedUntil: null, targetPausedUntil };
  }
  if (parsedTarget === null || parsedCurrent.iso >= parsedTarget.iso) {
    return { kind: 'already_covered', currentPausedUntil: parsedCurrent.iso, targetPausedUntil };
  }
  return { kind: 'extends_pause', currentPausedUntil: parsedCurrent.iso, targetPausedUntil };
}

export interface FormatPayPromiseInput {
  customerName?: string | null | undefined;
  promisedOn: string;
  citedLine: string;
  labels: {
    heading: string;
    customer: string;
    promisedDate: string;
    cited: string;
  };
}

/** Formats a plain-text payment-promise memo (customer name, promised date, cited line). */
export function formatPayPromisePlainText(input: FormatPayPromiseInput): string {
  if (!isRecord(input)) return '';
  const labels = readField(input, 'labels');
  const promisedOn = readField(input, 'promisedOn');
  const cleanDate = typeof promisedOn === 'string' ? scrubUuidText(formatHandoffDay(promisedOn)).trim() : '';
  const cleanCited = cleanInlineText(readField(input, 'citedLine'));
  if (cleanDate === '' && cleanCited === '') return '';

  const fieldLines: string[] = [];
  const cleanCustomer = cleanInlineText(readField(input, 'customerName'));
  if (cleanCustomer !== '') {
    const customerLabel = readLabel(labels, 'customer');
    if (customerLabel !== '') fieldLines.push(`${customerLabel}: ${cleanCustomer}`);
  }
  if (cleanDate !== '') {
    const promisedDateLabel = readLabel(labels, 'promisedDate');
    if (promisedDateLabel !== '') fieldLines.push(`${promisedDateLabel}: ${cleanDate}`);
  }
  if (cleanCited !== '') {
    const citedLabel = readLabel(labels, 'cited');
    if (citedLabel !== '') fieldLines.push(`${citedLabel}: ${cleanCited}`);
  }
  if (fieldLines.length === 0) return '';

  const heading = readLabel(labels, 'heading');
  return heading !== '' ? [heading, ...fieldLines].join('\n') : fieldLines.join('\n');
}

// --- 4. Client Portal Update Draft ---

/** Formats the client-safe portal update draft (`title` + `bodyMd`) as plain text. */
export function formatPortalUpdatePlainText(input: { title: string; bodyMd: string }): string {
  if (!isRecord(input)) return '';
  const cleanTitle = cleanInlineText(readField(input, 'title'));
  const cleanBody = cleanMultilineText(readField(input, 'bodyMd'));
  if (cleanTitle === '' && cleanBody === '') return '';
  return [cleanTitle, cleanBody].filter((part) => part !== '').join('\n\n');
}

// --- 5. Procedure / SOP Proposal ---

function normalizeProcedureSpeaker(who: unknown): string {
  return sanitizeHandoffInline(typeof who === 'string' ? who : null);
}

/** Summarizes valid step count and distinct non-empty speakers in first-appearance order. */
export function summarizeProcedureSteps(steps: readonly ProcedureStep[]): ProcedureStepSummary {
  if (!Array.isArray(steps)) return { totalSteps: 0, speakers: [] };
  const speakerCounts = new Map<string, number>();
  let totalSteps = 0;
  for (const step of steps as readonly unknown[]) {
    if (!isRecord(step)) continue;
    totalSteps += 1;
    const who = normalizeProcedureSpeaker(readField(step, 'who'));
    if (who === '') continue;
    speakerCounts.set(who, (speakerCounts.get(who) ?? 0) + 1);
  }
  const speakers: ProcedureSpeakerCount[] = [];
  for (const [who, count] of speakerCounts) {
    speakers.push({ who, count });
  }
  return { totalSteps, speakers };
}

/** Filters procedure steps by speaker while preserving each step's original 1-based step number. */
export function filterProcedureSteps(
  steps: readonly ProcedureStep[],
  speaker: string | null,
): NumberedProcedureStep[] {
  if (!Array.isArray(steps)) return [];
  const normalizedFilter = speaker === null || speaker === undefined ? null : normalizeProcedureSpeaker(speaker);
  if (normalizedFilter === '') return [];
  const out: NumberedProcedureStep[] = [];
  for (let index = 0; index < steps.length; index += 1) {
    const step: unknown = steps[index];
    if (!isRecord(step)) continue;
    if (normalizedFilter !== null && normalizeProcedureSpeaker(readField(step, 'who')) !== normalizedFilter) continue;
    out.push({ stepNumber: index + 1, step: step as unknown as ProcedureStep });
  }
  return out;
}

export interface FormatProcedureInput {
  title: string;
  steps: readonly NumberedProcedureStep[];
  formatTime: (seconds: number) => string;
  labels: {
    doneBy: (who: string) => string;
  };
}

/**
 * Formats a timestamped SOP procedure checklist (title + numbered steps + speaker + `[mm:ss]` cites).
 * A `stepNumber` that is not a positive integer falls back to the entry's 1-based position, and repeated
 * formatted timestamps within one step are listed once.
 */
export function formatProcedurePlainText(input: FormatProcedureInput): string {
  if (!isRecord(input)) return '';
  const cleanTitle = cleanInlineText(readField(input, 'title'));
  const entries = readField(input, 'steps');
  const formatTime = readField(input, 'formatTime');
  const doneBy = readField(readField(input, 'labels'), 'doneBy');
  const stepLines: string[] = [];

  const list: readonly unknown[] = Array.isArray(entries) ? entries : [];
  for (let position = 0; position < list.length; position += 1) {
    const entry = list[position];
    const step = readField(entry, 'step');
    if (!isRecord(step)) continue;
    const cleanText = cleanInlineText(readField(step, 'text'));
    if (cleanText === '') continue;
    const rawNumber = readField(entry, 'stepNumber');
    const stepNumber =
      typeof rawNumber === 'number' && Number.isSafeInteger(rawNumber) && rawNumber > 0 ? rawNumber : position + 1;
    const meta: string[] = [];
    const cleanWho = scrubUuidText(normalizeProcedureSpeaker(readField(step, 'who'))).replace(/\s+/gu, ' ').trim();
    if (cleanWho !== '') {
      const doneByText = callText(doneBy, cleanWho);
      if (doneByText !== '') meta.push(doneByText);
    }
    const cites = readField(step, 'cites');
    if (Array.isArray(cites) && cites.length > 0) {
      const timestamps: string[] = [];
      const seen = new Set<string>();
      for (const seconds of cites as readonly unknown[]) {
        if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) continue;
        const formatted = callText(formatTime, seconds);
        if (formatted === '' || seen.has(formatted)) continue;
        seen.add(formatted);
        timestamps.push(`[${formatted}]`);
      }
      if (timestamps.length > 0) meta.push(timestamps.join(' '));
    }
    stepLines.push(meta.length > 0 ? `${stepNumber}. ${cleanText} (${meta.join(' | ')})` : `${stepNumber}. ${cleanText}`);
  }

  if (cleanTitle === '' && stepLines.length === 0) return '';
  if (cleanTitle === '') return stepLines.join('\n');
  if (stepLines.length === 0) return cleanTitle;
  return `${cleanTitle}\n\n${stepLines.join('\n')}`;
}
