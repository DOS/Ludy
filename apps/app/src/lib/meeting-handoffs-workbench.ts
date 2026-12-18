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

function stripUnsafeChars(value: string, preserveNewline: boolean): string {
  let out = '';
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (preserveNewline && ch === '\n') {
      out += '\n';
      continue;
    }
    // Convert tabs (and line breaks in single-line mode) to spaces so adjacent words never concatenate.
    if (ch === '\t' || (!preserveNewline && (ch === '\n' || ch === '\r'))) {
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
  if (!value) return '';
  return stripUnsafeChars(value, false).replace(/\s+/gu, ' ').trim();
}

/** Sanitizes multiline plain text while keeping intentional line breaks and removing control/bidi characters. */
export function sanitizeHandoffMultiline(value: string | null | undefined): string {
  if (!value) return '';
  const normalized = value.replace(/\r\n?/g, '\n');
  const cleaned = stripUnsafeChars(normalized, true);
  return cleaned
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/gu, ''))
    .join('\n')
    .trim();
}

/** Formats an ISO calendar date (`YYYY-MM-DD`) as `DD/MM/YYYY`, or returns sanitized text otherwise. */
export function formatHandoffDay(isoDay: string): string {
  const clean = sanitizeHandoffInline(isoDay);
  const match = ISO_DAY_RE.exec(clean);
  return match ? `${match[3]}/${match[2]}/${match[1]}` : clean;
}

/**
 * Copies non-empty plain text using existing `copyText` (Clipboard API first, then `execCommand('copy')`
 * on a temporary off-screen readonly textarea).
 */
export async function copyHandoffText(text: string): Promise<boolean> {
  if (text.trim() === '') return false;
  const clipboard =
    typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function'
      ? navigator.clipboard
      : undefined;
  const execCopy =
    typeof document !== 'undefined' && typeof document.createElement === 'function' && document.body
      ? () => {
          const area = document.createElement('textarea');
          area.value = text;
          area.setAttribute('readonly', '');
          area.style.position = 'fixed';
          area.style.left = '-9999px';
          area.style.top = '0';
          document.body.appendChild(area);
          try {
            if (typeof area.focus === 'function') area.focus();
            if (typeof area.select === 'function') area.select();
            return typeof document.execCommand === 'function' && document.execCommand('copy');
          } finally {
            document.body.removeChild(area);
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
  const safeMax = Math.max(0, Math.floor(max));
  const used = value.length;
  const remaining = Math.max(0, safeMax - used);
  const atLimit = safeMax > 0 && used >= safeMax;
  const threshold = Math.ceil(safeMax * warningRatio);
  const nearLimit = safeMax > 0 && used >= threshold;
  return { used, max: safeMax, remaining, nearLimit, atLimit };
}

/** Counts lines, words, and characters in the Client Portal Markdown draft body. */
export function countPortalDraftStats(bodyMd: string): PortalDraftStats {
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

  const lines: string[] = [];
  const heading = sanitizeHandoffInline(input.labels.heading);
  if (heading !== '') lines.push(heading);

  const dealTitle = sanitizeHandoffInline(input.dealTitle);
  const dealStage = sanitizeHandoffInline(input.dealStage);
  if (dealTitle !== '') {
    const dealText = dealStage !== '' ? `${dealTitle} (${dealStage})` : dealTitle;
    lines.push(`${sanitizeHandoffInline(input.labels.deal)}: ${dealText}`);
  }

  if (cleanStep !== '') {
    lines.push(`${sanitizeHandoffInline(input.labels.step)}: ${cleanStep}`);
    const cleanDue = input.dueOn ? formatHandoffDay(input.dueOn) : '';
    if (cleanDue !== '') {
      const cleanDueItem = sanitizeHandoffInline(input.dueItem);
      const dueText = cleanDueItem !== '' ? `${cleanDue} (${cleanDueItem})` : cleanDue;
      lines.push(`${sanitizeHandoffInline(input.labels.due)}: ${dueText}`);
    }
  }

  if (cleanNote !== '') {
    lines.push(`${sanitizeHandoffInline(input.labels.note)}:\n${cleanNote}`);
  }

  return lines.join('\n');
}

// --- 2. Pre-Publish Decision Conflict ---

/** Computes how many conflicts have been marked reviewed, ignoring out-of-range indices. */
export function summarizeConflictReview(total: number, checkedIndices: ReadonlySet<number>): ConflictReviewSummary {
  const safeTotal = Math.max(0, Math.floor(total));
  let reviewed = 0;
  for (const idx of checkedIndices) {
    if (Number.isInteger(idx) && idx >= 0 && idx < safeTotal) {
      reviewed += 1;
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
  const blocks: string[] = [];
  const heading = sanitizeHandoffInline(input.labels.heading);
  if (heading !== '') blocks.push(heading);

  const draftLabel = sanitizeHandoffInline(input.labels.draft);
  const reasonLabel = sanitizeHandoffInline(input.labels.reason);

  input.conflicts.forEach((conflict, index) => {
    const draft = sanitizeHandoffInline(conflict.draft);
    const earlierDate = sanitizeHandoffInline(conflict.earlierHeldOn);
    const earlier = sanitizeHandoffInline(conflict.earlier);
    const why = sanitizeHandoffInline(conflict.why);
    const earlierLabel = sanitizeHandoffInline(input.labels.earlier(earlierDate));
    const lines = [
      `${index + 1}. ${draftLabel} ${draft}`,
      `   ${earlierLabel} ${earlier}`,
      ...(why !== '' ? [`   ${reasonLabel}: ${why}`] : []),
    ];
    blocks.push(lines.join('\n'));
  });

  return blocks.join('\n\n');
}

// --- 3. Payment Promise Reminder Pause ---

/** Computes the deterministic reminder-pause effect before the user clicks Apply. */
export function describePayPromisePauseEffect(
  party: { pausedUntil: string | null } | undefined,
  promisedOn: string,
): PayPromisePauseEffect {
  if (!party) {
    return { kind: 'no_customer', currentPausedUntil: null, targetPausedUntil: promisedOn };
  }
  if (party.pausedUntil !== null && party.pausedUntil >= promisedOn) {
    return { kind: 'already_covered', currentPausedUntil: party.pausedUntil, targetPausedUntil: promisedOn };
  }
  if (party.pausedUntil !== null) {
    return { kind: 'extends_pause', currentPausedUntil: party.pausedUntil, targetPausedUntil: promisedOn };
  }
  return { kind: 'new_pause', currentPausedUntil: null, targetPausedUntil: promisedOn };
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

  const lines: string[] = [];
  const heading = sanitizeHandoffInline(input.labels.heading);
  if (heading !== '') lines.push(heading);

  const cleanCustomer = sanitizeHandoffInline(input.customerName);
  if (cleanCustomer !== '') {
    lines.push(`${sanitizeHandoffInline(input.labels.customer)}: ${cleanCustomer}`);
  }
  if (cleanDate !== '') {
    lines.push(`${sanitizeHandoffInline(input.labels.promisedDate)}: ${cleanDate}`);
  }
  if (cleanCited !== '') {
    lines.push(`${sanitizeHandoffInline(input.labels.cited)}: ${cleanCited}`);
  }
  return lines.join('\n');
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

/** Summarizes total step count and distinct non-empty speakers in first-appearance order. */
export function summarizeProcedureSteps(steps: readonly ProcedureStep[]): ProcedureStepSummary {
  const speakerCounts = new Map<string, number>();
  for (const step of steps) {
    const who = step.who?.trim() ?? '';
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
  const out: NumberedProcedureStep[] = [];
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index]!;
    if (speaker !== null && (step.who?.trim() ?? '') !== speaker) continue;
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
    const cleanWho = sanitizeHandoffInline(step.who);
    if (cleanWho !== '') {
      meta.push(sanitizeHandoffInline(input.labels.doneBy(cleanWho)));
    }
    if (step.cites.length > 0) {
      const timestamps = step.cites.map((seconds) => `[${sanitizeHandoffInline(input.formatTime(seconds))}]`).join(' ');
      if (timestamps !== '') meta.push(timestamps);
    }
    stepLines.push(meta.length > 0 ? `${stepNumber}. ${cleanText} (${meta.join(' | ')})` : `${stepNumber}. ${cleanText}`);
  }

  if (cleanTitle === '' && stepLines.length === 0) return '';
  if (cleanTitle === '') return stepLines.join('\n');
  if (stepLines.length === 0) return cleanTitle;
  return `${cleanTitle}\n\n${stepLines.join('\n')}`;
}
