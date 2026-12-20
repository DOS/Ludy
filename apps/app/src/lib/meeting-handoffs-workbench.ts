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
  let out = '';
  for (const ch of wellFormed) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      ch === '\n' ||
      code === 0x000b ||
      code === 0x000c ||
      code === 0x0085 ||
      code === 0x2028 ||
      code === 0x2029
    ) {
      out += preserveNewline ? '\n' : ' ';
      continue;
    }
    // Convert tabs to spaces so adjacent words never concatenate.
    if (ch === '\t') {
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

/** Sanitizes single-line plain text by removing control/bidi characters and collapsing whitespace. */
export function sanitizeHandoffInline(value: string | null | undefined): string {
  if (typeof value !== 'string' || value === '') return '';
  return stripUnsafeChars(value, false).replace(/\s+/gu, ' ').trim();
}

/** Sanitizes multiline plain text while keeping intentional line breaks and removing control/bidi characters. */
export function sanitizeHandoffMultiline(value: string | null | undefined): string {
  if (typeof value !== 'string' || value === '') return '';
  const cleaned = stripUnsafeChars(value, true);
  return cleaned
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/gu, ''))
    .join('\n')
    .trim();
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
  if (typeof text !== 'string' || text.trim() === '') return false;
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
  if (typeof bodyMd !== 'string' || bodyMd === '') return { lines: 0, words: 0, chars: 0 };
  const normalized = bodyMd.replace(/\r\n?/g, '\n');
  const chars = normalized.length;
  const trimmed = normalized.trim();
  if (trimmed === '') return { lines: 0, words: 0, chars };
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
  const cleanStep = sanitizeHandoffInline(input.step);
  const cleanNote = sanitizeHandoffMultiline(input.note);
  if (cleanStep === '' && cleanNote === '') return '';

  const fieldLines: string[] = [];

  const dealTitle = sanitizeHandoffInline(input.dealTitle);
  const dealStage = sanitizeHandoffInline(input.dealStage);
  if (dealTitle !== '') {
    const dealLabel = sanitizeHandoffInline(input.labels.deal);
    if (dealLabel !== '') {
      const dealText = dealStage !== '' ? `${dealTitle} (${dealStage})` : dealTitle;
      fieldLines.push(`${dealLabel}: ${dealText}`);
    }
  }

  if (cleanStep !== '') {
    const stepLabel = sanitizeHandoffInline(input.labels.step);
    if (stepLabel !== '') {
      fieldLines.push(`${stepLabel}: ${cleanStep}`);
    }
    const cleanDue = input.dueOn ? formatHandoffDay(input.dueOn) : '';
    if (cleanDue !== '') {
      const dueLabel = sanitizeHandoffInline(input.labels.due);
      if (dueLabel !== '') {
        const cleanDueItem = sanitizeHandoffInline(input.dueItem);
        const dueText = cleanDueItem !== '' ? `${cleanDue} (${cleanDueItem})` : cleanDue;
        fieldLines.push(`${dueLabel}: ${dueText}`);
      }
    }
  }

  if (cleanNote !== '') {
    const noteLabel = sanitizeHandoffInline(input.labels.note);
    if (noteLabel !== '') {
      fieldLines.push(`${noteLabel}:\n${cleanNote}`);
    }
  }

  if (fieldLines.length === 0) return '';
  const heading = sanitizeHandoffInline(input.labels.heading);
  return heading !== '' ? [heading, ...fieldLines].join('\n') : fieldLines.join('\n');
}

// --- 2. Pre-Publish Decision Conflict ---

/** Computes how many conflicts have been marked reviewed, ignoring out-of-range indices. */
export function summarizeConflictReview(total: number, checkedIndices: ReadonlySet<number>): ConflictReviewSummary {
  const safeTotal = typeof total === 'number' && Number.isFinite(total) ? Math.max(0, Math.floor(total)) : 0;
  let reviewed = 0;
  if (safeTotal > 0 && checkedIndices) {
    for (const idx of checkedIndices) {
      if (Number.isInteger(idx) && idx >= 0 && idx < safeTotal) {
        reviewed += 1;
      }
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

/** Filters conflicts by review status while preserving each item's original index. */
export function filterIndexedConflicts(
  conflicts: readonly DecisionConflict[],
  checkedIndices: ReadonlySet<number>,
  filter: ConflictFilterMode,
): IndexedDecisionConflict[] {
  const out: IndexedDecisionConflict[] = [];
  for (let index = 0; index < conflicts.length; index += 1) {
    const conflict = conflicts[index]!;
    const reviewed = checkedIndices.has(index);
    if (filter === 'unreviewed' && reviewed) continue;
    out.push({ index, conflict, reviewed });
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

/** Formats possible decision conflicts as plain text (draft line vs earlier line + date + reason). */
export function formatDecisionConflictsPlainText(input: FormatDecisionConflictsInput): string {
  if (input.conflicts.length === 0) return '';
  const draftLabel = sanitizeHandoffInline(input.labels.draft);
  const reasonLabel = sanitizeHandoffInline(input.labels.reason);
  const conflictBlocks: string[] = [];

  for (const conflict of input.conflicts) {
    const draft = sanitizeHandoffInline(conflict.draft);
    const earlierDate = sanitizeHandoffInline(conflict.earlierHeldOn);
    const earlier = sanitizeHandoffInline(conflict.earlier);
    const why = sanitizeHandoffInline(conflict.why);
    if (draft === '' && earlier === '' && why === '') continue;

    const itemLines: string[] = [];
    if (draft !== '') {
      itemLines.push(draftLabel !== '' ? `${draftLabel} ${draft}` : draft);
    }
    if (earlier !== '') {
      const earlierLabel = sanitizeHandoffInline(input.labels.earlier(earlierDate));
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
  const heading = sanitizeHandoffInline(input.labels.heading);
  return heading !== '' ? [heading, ...conflictBlocks].join('\n\n') : conflictBlocks.join('\n\n');
}

// --- 3. Payment Promise Reminder Pause ---

/** Computes the deterministic reminder-pause effect before the user clicks Apply. */
export function describePayPromisePauseEffect(
  party: { pausedUntil: string | null } | undefined,
  promisedOn: string,
): PayPromisePauseEffect {
  const parsedTarget = parseStrictIsoDay(promisedOn);
  const targetPausedUntil = parsedTarget?.iso ?? '';
  if (!party) {
    return { kind: 'no_customer', currentPausedUntil: null, targetPausedUntil };
  }
  const parsedCurrent = parseStrictIsoDay(party.pausedUntil);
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
  const cleanDate = formatHandoffDay(input.promisedOn);
  const cleanCited = sanitizeHandoffInline(input.citedLine);
  if (cleanDate === '' && cleanCited === '') return '';

  const fieldLines: string[] = [];
  const cleanCustomer = sanitizeHandoffInline(input.customerName);
  if (cleanCustomer !== '') {
    const customerLabel = sanitizeHandoffInline(input.labels.customer);
    if (customerLabel !== '') fieldLines.push(`${customerLabel}: ${cleanCustomer}`);
  }
  if (cleanDate !== '') {
    const promisedDateLabel = sanitizeHandoffInline(input.labels.promisedDate);
    if (promisedDateLabel !== '') fieldLines.push(`${promisedDateLabel}: ${cleanDate}`);
  }
  if (cleanCited !== '') {
    const citedLabel = sanitizeHandoffInline(input.labels.cited);
    if (citedLabel !== '') fieldLines.push(`${citedLabel}: ${cleanCited}`);
  }
  if (fieldLines.length === 0) return '';

  const heading = sanitizeHandoffInline(input.labels.heading);
  return heading !== '' ? [heading, ...fieldLines].join('\n') : fieldLines.join('\n');
}

// --- 4. Client Portal Update Draft ---

/** Formats the client-safe portal update draft (`title` + `bodyMd`) as plain text. */
export function formatPortalUpdatePlainText(input: { title: string; bodyMd: string }): string {
  const cleanTitle = sanitizeHandoffInline(input.title);
  const cleanBody = sanitizeHandoffMultiline(input.bodyMd);
  if (cleanTitle === '' && cleanBody === '') return '';
  return [cleanTitle, cleanBody].filter((part) => part !== '').join('\n\n');
}

// --- 5. Procedure / SOP Proposal ---

function normalizeProcedureSpeaker(who: string | null | undefined): string {
  const clean = sanitizeHandoffInline(who);
  return clean === '' ? '' : clean.normalize('NFC');
}

/** Summarizes total step count and distinct non-empty speakers in first-appearance order. */
export function summarizeProcedureSteps(steps: readonly ProcedureStep[]): ProcedureStepSummary {
  const speakerCounts = new Map<string, number>();
  for (const step of steps) {
    const who = normalizeProcedureSpeaker(step.who);
    if (who === '') continue;
    speakerCounts.set(who, (speakerCounts.get(who) ?? 0) + 1);
  }
  const speakers: ProcedureSpeakerCount[] = [];
  for (const [who, count] of speakerCounts) {
    speakers.push({ who, count });
  }
  return { totalSteps: steps.length, speakers };
}

/** Filters procedure steps by speaker while preserving each step's original 1-based step number. */
export function filterProcedureSteps(
  steps: readonly ProcedureStep[],
  speaker: string | null,
): NumberedProcedureStep[] {
  const normalizedFilter = speaker === null ? null : normalizeProcedureSpeaker(speaker);
  if (normalizedFilter === '') return [];
  const out: NumberedProcedureStep[] = [];
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index]!;
    if (normalizedFilter !== null && normalizeProcedureSpeaker(step.who) !== normalizedFilter) continue;
    out.push({ stepNumber: index + 1, step });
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

/** Formats a timestamped SOP procedure checklist (title + numbered steps + speaker + `[mm:ss]` cites). */
export function formatProcedurePlainText(input: FormatProcedureInput): string {
  const cleanTitle = sanitizeHandoffInline(input.title);
  const stepLines: string[] = [];

  for (const { stepNumber, step } of input.steps) {
    const cleanText = sanitizeHandoffInline(step.text);
    if (cleanText === '') continue;
    const meta: string[] = [];
    const cleanWho = normalizeProcedureSpeaker(step.who);
    if (cleanWho !== '') {
      const doneByText = sanitizeHandoffInline(input.labels.doneBy(cleanWho));
      if (doneByText !== '') meta.push(doneByText);
    }
    if (Array.isArray(step.cites) && step.cites.length > 0) {
      const timestamps: string[] = [];
      for (const seconds of step.cites) {
        if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) continue;
        const formatted = sanitizeHandoffInline(input.formatTime(seconds));
        if (formatted !== '') timestamps.push(`[${formatted}]`);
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
