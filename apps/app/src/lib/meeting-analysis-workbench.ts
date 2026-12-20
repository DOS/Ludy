// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic client-side helpers for the Meeting Detail Post-Meeting AI Analysis Workbench (#9841):
// filtering, counts, plain-text/Markdown formatting, safe clipboard copy with fallback, and atomic bulk carry-to-notes planning
// across Commitments, Open Points, Agenda Adherence, and Sales Call Insights. Zero extra RPCs and zero HTML output.
import {
  NOTES_BODY_MAX,
  type AdherenceItem,
  type CommitmentsAnswer,
  type OpenPoint,
  type OpenPointsAnswer,
  type SalesInsightAnswer,
  type SalesInsightDeal,
  type SalesInsightItem,
  type SalesInsightNextStep,
} from '@ludy/kernel-contract';
import { scrubIds } from './meeting-series-workbench.ts';
import { copyTextWithFallback } from './project-calendar-ics.ts';
import { appendNoteLine, noteLineFor } from './series-notes.ts';

type CommitmentSpeaker = CommitmentsAnswer['speakers'][number];
type CommitmentLine = CommitmentSpeaker['lines'][number];

export const COMMITMENT_KIND_FILTERS = ['all', 'action', 'decision'] as const;
export type CommitmentKindFilter = (typeof COMMITMENT_KIND_FILTERS)[number];

export const OPEN_POINT_KIND_FILTERS = ['all', 'question', 'decision'] as const;
export type OpenPointKindFilter = (typeof OPEN_POINT_KIND_FILTERS)[number];

export const ADHERENCE_FILTERS = ['all', 'notHeard', 'covered'] as const;
export type AdherenceFilter = (typeof ADHERENCE_FILTERS)[number];

export const SALES_INSIGHT_SECTION_FILTERS = ['all', 'needs', 'concerns', 'buyingSignals', 'nextSteps'] as const;
export type SalesInsightSectionFilter = (typeof SALES_INSIGHT_SECTION_FILTERS)[number];

interface CommitmentCounts {
  all: number;
  action: number;
  decision: number;
  speakers: Array<{ label: string; count: number }>;
}

interface OpenPointsCounts {
  all: number;
  question: number;
  decision: number;
}

export interface IndexedOpenPoint {
  kind: 'question' | 'decision';
  index: number;
  key: string;
  point: OpenPoint;
}

interface CarryAllOpenPointsPlan {
  nextBody: string;
  addedLines: string[];
  addedKeys: string[];
  alreadyPresentKeys: string[];
  skippedKeys: string[];
  hitLimit: boolean;
}

interface AdherenceSummary {
  total: number;
  covered: number;
  notHeard: number;
}

interface SalesInsightCounts {
  all: number;
  needs: number;
  concerns: number;
  buyingSignals: number;
  nextSteps: number;
}

const RAW_UUID_PATTERN = /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])/gi;
const LINE_BREAK_PATTERN = /[\t\n\r\v\f\u0085\u2028\u2029]/g;
const UNSAFE_UNICODE_PATTERN = /[\p{Cc}\p{Cf}\p{Cs}\u{E0000}-\u{E007F}]/gu;

function safeArray<T>(value: readonly T[] | null | undefined): readonly T[] {
  return Array.isArray(value) ? (value as readonly T[]) : [];
}

/**
 * Strips ASCII/C1 control chars, Unicode format/bidi/ZWJ/tag chars, line/paragraph separators, and lone UTF-16 surrogates
 * (preserving valid surrogate-pair code points such as single emoji), then normalizes Vietnamese text to NFC.
 */
export function stripUnsafeChars(value: string | null | undefined): string {
  if (typeof value !== 'string' || value === '') return '';
  return value
    .replace(LINE_BREAK_PATTERN, ' ')
    .replace(UNSAFE_UNICODE_PATTERN, '')
    .normalize('NFC');
}

/** Sanitizes inline text for plain-text export, filtering, and deduplication: strips unsafe Unicode and raw UUIDs, normalizes NFC, and collapses inline whitespace. */
export function sanitizeInlineText(value: string | null | undefined): string {
  if (typeof value !== 'string' || value === '') return '';
  const cleaned = stripUnsafeChars(value).replace(RAW_UUID_PATTERN, '');
  return scrubIds(cleaned);
}

function safeFormatTime(formatTime: unknown, seconds: unknown): string {
  if (typeof formatTime !== 'function') return '';
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return '';
  const safeSeconds = seconds === 0 ? 0 : seconds;
  try {
    const raw = (formatTime as (value: number) => unknown)(safeSeconds);
    return typeof raw === 'string' ? sanitizeInlineText(raw) : '';
  } catch {
    return '';
  }
}

function safeLabel(fn: unknown, ...args: unknown[]): string {
  if (typeof fn !== 'function') return '';
  try {
    const raw = (fn as (...callArgs: unknown[]) => unknown)(...args);
    return typeof raw === 'string' ? sanitizeInlineText(raw) : '';
  } catch {
    return '';
  }
}

function clampPercent(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  if (value <= 0) return 0;
  if (value >= 100) return 100;
  return Math.round(value);
}

/** Copies non-empty plain text via navigator.clipboard with execCommand textarea fallback. */
export async function copyAnalysisText(text: string): Promise<boolean> {
  if (typeof text !== 'string' || stripUnsafeChars(text).trim() === '') return false;
  try {
    return Boolean(await copyTextWithFallback(text));
  } catch {
    return false;
  }
}

// --- 1. Commitments ---

/** Computes total, per-kind (action = commitment, decision), and per-speaker counts with NFC speaker deduplication. */
export function summarizeCommitments(speakers: readonly CommitmentSpeaker[]): CommitmentCounts {
  let all = 0;
  let action = 0;
  let decision = 0;
  const perSpeaker = new Map<string, number>();
  for (const speaker of safeArray(speakers)) {
    if (!speaker || typeof speaker !== 'object') continue;
    const validLines = safeArray(speaker.lines).filter((line): line is CommitmentLine => Boolean(line && typeof line === 'object'));
    const label = sanitizeInlineText(speaker.label);
    const count = validLines.length;
    if (label !== '') {
      perSpeaker.set(label, (perSpeaker.get(label) ?? 0) + count);
    }
    all += count;
    for (const line of validLines) {
      if (line.kind === 'commitment') action += 1;
      else if (line.kind === 'decision') decision += 1;
    }
  }
  return {
    all,
    action,
    decision,
    speakers: [...perSpeaker.entries()].map(([label, count]) => ({ label, count })),
  };
}

/** Filters commitment groups by kind (`all | action | decision`) and optional NFC-normalized speaker label while preserving each group's transcript label for jump matching. */
export function filterCommitments(
  speakers: readonly CommitmentSpeaker[],
  kindFilter: CommitmentKindFilter,
  speakerFilter: string | null,
): CommitmentSpeaker[] {
  const effectiveKind: CommitmentKindFilter =
    kindFilter === 'action' || kindFilter === 'decision' ? kindFilter : 'all';
  const normalizedSpeakerFilter = typeof speakerFilter === 'string' ? sanitizeInlineText(speakerFilter) : '';
  const filterBySpeaker = normalizedSpeakerFilter !== '';

  const out: CommitmentSpeaker[] = [];
  for (const speaker of safeArray(speakers)) {
    if (!speaker || typeof speaker !== 'object') continue;
    const normalizedLabel = sanitizeInlineText(speaker.label);
    if (filterBySpeaker && normalizedLabel !== normalizedSpeakerFilter) continue;
    const validLines = safeArray(speaker.lines).filter((line): line is CommitmentLine => Boolean(line && typeof line === 'object'));
    const lines =
      effectiveKind === 'all'
        ? validLines
        : validLines.filter((line) => (effectiveKind === 'action' ? line.kind === 'commitment' : line.kind === 'decision'));
    if (lines.length === 0) continue;
    const rawLabel = typeof speaker.label === 'string' ? speaker.label : '';
    out.push({ label: rawLabel, lines: [...lines] });
  }
  return out;
}

/** Formats visible commitments grouped by speaker as plain text / Markdown with `[mm:ss]` timestamps. */
export function formatCommitmentsPlainText(
  speakers: readonly CommitmentSpeaker[],
  formatTime: (seconds: number) => string,
  labels: { title: string; commitment: string; decision: string },
): string {
  const safeLabels =
    labels && typeof labels === 'object' ? labels : { title: '', commitment: '', decision: '' };
  const speakerBlocks: string[] = [];
  for (const speaker of safeArray(speakers)) {
    if (!speaker || typeof speaker !== 'object') continue;
    const speakerName = sanitizeInlineText(speaker.label);
    const lines: string[] = [];
    for (const line of safeArray(speaker.lines)) {
      if (!line || typeof line !== 'object') continue;
      const text = sanitizeInlineText(line.text);
      if (text === '') continue;
      const rawKindLabel =
        line.kind === 'commitment'
          ? safeLabels.commitment
          : line.kind === 'decision'
            ? safeLabels.decision
            : '';
      const kindLabel = sanitizeInlineText(rawKindLabel);
      const time = safeFormatTime(formatTime, line.seconds);
      const kindPrefix = kindLabel !== '' ? `[${kindLabel}] ` : '';
      const timeSuffix = time !== '' ? ` [${time}]` : '';
      lines.push(`- ${kindPrefix}${text}${timeSuffix}`);
    }
    if (lines.length > 0) {
      speakerBlocks.push(speakerName !== '' ? [speakerName, ...lines].join('\n') : lines.join('\n'));
    }
  }
  if (speakerBlocks.length === 0) return '';
  const heading = sanitizeInlineText(safeLabels.title);
  return heading !== '' ? [heading, ...speakerBlocks].join('\n\n') : speakerBlocks.join('\n\n');
}

// --- 2. Open Points ---

/** Stable key for an open point item within a single answer (`question:0`, `decision:1`, ...). */
export function openPointKey(kind: 'question' | 'decision', index: number): string {
  return `${kind}:${index}`;
}

/** Counts total, question, and decision open points. */
export function summarizeOpenPoints(answer: Pick<OpenPointsAnswer, 'questions' | 'decisions'>): OpenPointsCounts {
  const question = safeArray(answer?.questions).filter((point) => Boolean(point && typeof point === 'object')).length;
  const decision = safeArray(answer?.decisions).filter((point) => Boolean(point && typeof point === 'object')).length;
  return { all: question + decision, question, decision };
}

/** Filters open points by kind (`all | question | decision`) while retaining stable per-kind indices. */
export function filterOpenPoints(
  answer: Pick<OpenPointsAnswer, 'questions' | 'decisions'>,
  filter: OpenPointKindFilter,
): { questions: IndexedOpenPoint[]; decisions: IndexedOpenPoint[] } {
  const questions: IndexedOpenPoint[] = [];
  if (filter !== 'decision') {
    const rawQuestions = safeArray(answer?.questions);
    for (let index = 0; index < rawQuestions.length; index += 1) {
      const point = rawQuestions[index];
      if (!point || typeof point !== 'object') continue;
      questions.push({
        kind: 'question',
        index,
        key: openPointKey('question', index),
        point,
      });
    }
  }
  const decisions: IndexedOpenPoint[] = [];
  if (filter !== 'question') {
    const rawDecisions = safeArray(answer?.decisions);
    for (let index = 0; index < rawDecisions.length; index += 1) {
      const point = rawDecisions[index];
      if (!point || typeof point !== 'object') continue;
      decisions.push({
        kind: 'decision',
        index,
        key: openPointKey('decision', index),
        point,
      });
    }
  }
  return { questions, decisions };
}

/** Formats visible open points as clean plain text with `[mm:ss]` timestamps. */
export function formatOpenPointsPlainText(
  filtered: { questions: readonly IndexedOpenPoint[]; decisions: readonly IndexedOpenPoint[] },
  formatTime: (seconds: number) => string,
  labels: { title: string; questions: string; decisions: string },
): string {
  const safeLabels =
    labels && typeof labels === 'object' ? labels : { title: '', questions: '', decisions: '' };
  const sections: string[] = [];
  const formatGroup = (headingText: string, entries: readonly IndexedOpenPoint[] | null | undefined) => {
    const lines: string[] = [];
    for (const entry of safeArray(entries)) {
      if (!entry || typeof entry !== 'object' || !entry.point || typeof entry.point !== 'object') continue;
      const text = sanitizeInlineText(entry.point.text);
      if (text === '') continue;
      const time = safeFormatTime(formatTime, entry.point.seconds);
      lines.push(time !== '' ? `- ${text} [${time}]` : `- ${text}`);
    }
    if (lines.length === 0) return;
    const heading = sanitizeInlineText(headingText);
    sections.push(heading !== '' ? [heading, ...lines].join('\n') : lines.join('\n'));
  };
  formatGroup(safeLabels.questions, filtered?.questions);
  formatGroup(safeLabels.decisions, filtered?.decisions);
  if (sections.length === 0) return '';
  const title = sanitizeInlineText(safeLabels.title);
  return title !== '' ? [title, ...sections].join('\n\n') : sections.join('\n\n');
}

/**
 * Plans a sequential bulk carry of open points into the recorder's notes using `noteLineFor` + `appendNoteLine`.
 * Appends each uncarried line until all fit or `NOTES_BODY_MAX` is reached, stopping cleanly on the first line that
 * would exceed the cap so nothing is truncated and the caller can perform one atomic `notesSave`.
 */
export function planCarryAllOpenPoints(
  existingBody: string | null | undefined,
  entries: readonly IndexedOpenPoint[],
  formatNoteTitle: (kind: 'question' | 'decision', text: string) => string,
  formatTime: (seconds: number) => string,
  max: number = NOTES_BODY_MAX,
): CarryAllOpenPointsPlan {
  const safeBody = typeof existingBody === 'string' ? existingBody : '';
  const validMax = typeof max === 'number' && Number.isFinite(max) ? Math.floor(max) : 0;
  let body = safeBody;
  const presentLines = new Set<string>();
  for (const rawLine of safeBody.split(/\r?\n/)) {
    const normalized = sanitizeInlineText(rawLine);
    if (normalized !== '') presentLines.add(normalized);
  }
  const addedLines: string[] = [];
  const addedKeys: string[] = [];
  const alreadyPresentKeys: string[] = [];
  const skippedKeys: string[] = [];
  let hitLimit = false;

  for (const entry of safeArray(entries)) {
    if (!entry || typeof entry !== 'object' || !entry.point || typeof entry.point !== 'object') continue;
    const cleanText = sanitizeInlineText(entry.point.text);
    if (cleanText === '') continue;
    const title = safeLabel(formatNoteTitle, entry.kind, cleanText);
    if (title === '') continue;
    const time = safeFormatTime(formatTime, entry.point.seconds);
    const line = noteLineFor(title, time);
    const dedupKey = sanitizeInlineText(line);
    const entryKey = typeof entry.key === 'string' ? entry.key : '';
    if (presentLines.has(dedupKey)) {
      alreadyPresentKeys.push(entryKey);
      continue;
    }
    if (validMax <= 0 || hitLimit) {
      hitLimit = true;
      skippedKeys.push(entryKey);
      continue;
    }
    const next = appendNoteLine(body, line, validMax);
    if (next === null) {
      hitLimit = true;
      skippedKeys.push(entryKey);
      continue;
    }
    if (next === body) {
      presentLines.add(dedupKey);
      alreadyPresentKeys.push(entryKey);
      continue;
    }
    body = next;
    presentLines.add(dedupKey);
    addedLines.push(line);
    addedKeys.push(entryKey);
  }

  return {
    nextBody: body,
    addedLines,
    addedKeys,
    alreadyPresentKeys,
    skippedKeys,
    hitLimit,
  };
}

// --- 3. Agenda Adherence ---

/** Summarizes total, covered, and not-heard agenda items without a score or percentage. */
export function summarizeAdherence(items: readonly AdherenceItem[]): AdherenceSummary {
  let total = 0;
  let covered = 0;
  for (const item of safeArray(items)) {
    if (!item || typeof item !== 'object') continue;
    total += 1;
    if (item.covered) covered += 1;
  }
  return {
    total,
    covered,
    notHeard: total - covered,
  };
}

/** Filters agenda adherence items by coverage status (`all | notHeard | covered`), defaulting unknown filters safely to `all`. */
export function filterAdherenceItems(items: readonly AdherenceItem[], filter: AdherenceFilter): AdherenceItem[] {
  const valid = safeArray(items).filter((item): item is AdherenceItem => Boolean(item && typeof item === 'object'));
  if (filter === 'covered') return valid.filter((item) => item.covered);
  if (filter === 'notHeard') return valid.filter((item) => !item.covered);
  return valid;
}

/** Formats the adherence check result (full or filtered) as plain text with `[mm:ss]` citations. */
export function formatAdherenceReportPlainText(
  items: readonly AdherenceItem[],
  formatTime: (seconds: number) => string,
  labels: { title: string; summary: string; covered: string; notHeard: string },
): string {
  const safeLabels =
    labels && typeof labels === 'object'
      ? labels
      : { title: '', summary: '', covered: '', notHeard: '' };
  const itemBlocks: string[] = [];
  for (const item of safeArray(items)) {
    if (!item || typeof item !== 'object') continue;
    const text = sanitizeInlineText(item.text);
    if (text === '') continue;
    const statusLabel = sanitizeInlineText(item.covered ? safeLabels.covered : safeLabels.notHeard);
    const lines = [statusLabel !== '' ? `- [${statusLabel}] ${text}` : `- ${text}`];
    for (const cite of safeArray(item.cites)) {
      if (!cite || typeof cite !== 'object') continue;
      const citeText = sanitizeInlineText(cite.text);
      const time = safeFormatTime(formatTime, cite.startSeconds);
      if (citeText === '' && time === '') continue;
      lines.push(time !== '' ? `  - [${time}] ${citeText}`.trimEnd() : `  - ${citeText}`);
    }
    itemBlocks.push(lines.join('\n'));
  }
  if (itemBlocks.length === 0) return '';
  const headerLines = [sanitizeInlineText(safeLabels.title), sanitizeInlineText(safeLabels.summary)].filter(
    (line) => line !== '',
  );
  return headerLines.length > 0 ? [headerLines.join('\n'), itemBlocks.join('\n')].join('\n\n') : itemBlocks.join('\n');
}

/** Formats only uncovered (`notHeard`) items as a plain-text checklist ready for the next meeting's agenda. */
export function formatUncoveredAgendaPlainText(
  items: readonly AdherenceItem[],
  labels: { title: string },
): string {
  const lines: string[] = [];
  for (const item of safeArray(items)) {
    if (!item || typeof item !== 'object') continue;
    if (item.covered) continue;
    const text = sanitizeInlineText(item.text);
    if (text !== '') lines.push(`- [ ] ${text}`);
  }
  if (lines.length === 0) return '';
  const heading = sanitizeInlineText(labels?.title);
  return heading !== '' ? [heading, lines.join('\n')].join('\n\n') : lines.join('\n');
}

// --- 4. Sales Call Insights ---

/** Computes total and per-section counts for a sales call insights answer. */
export function summarizeSalesInsight(
  answer: Pick<SalesInsightAnswer, 'needs' | 'concerns' | 'buyingSignals' | 'nextSteps'>,
): SalesInsightCounts {
  const needs = safeArray(answer?.needs).filter((item) => Boolean(item && typeof item === 'object')).length;
  const concerns = safeArray(answer?.concerns).filter((item) => Boolean(item && typeof item === 'object')).length;
  const buyingSignals = safeArray(answer?.buyingSignals).filter((item) => Boolean(item && typeof item === 'object')).length;
  const nextSteps = safeArray(answer?.nextSteps).filter((item) => Boolean(item && typeof item === 'object')).length;
  return {
    all: needs + concerns + buyingSignals + nextSteps,
    needs,
    concerns,
    buyingSignals,
    nextSteps,
  };
}

/** Filters sales call insight sections (`all | needs | concerns | buyingSignals | nextSteps`), defaulting unknown filters safely to `all`. */
export function filterSalesInsightSections(
  answer: Pick<SalesInsightAnswer, 'needs' | 'concerns' | 'buyingSignals' | 'nextSteps'>,
  filter: SalesInsightSectionFilter,
): {
  needs: SalesInsightItem[];
  concerns: SalesInsightItem[];
  buyingSignals: SalesInsightItem[];
  nextSteps: SalesInsightNextStep[];
} {
  const effectiveFilter: SalesInsightSectionFilter =
    filter === 'needs' || filter === 'concerns' || filter === 'buyingSignals' || filter === 'nextSteps'
      ? filter
      : 'all';
  const allNeeds = safeArray(answer?.needs).filter((item): item is SalesInsightItem => Boolean(item && typeof item === 'object'));
  const allConcerns = safeArray(answer?.concerns).filter((item): item is SalesInsightItem => Boolean(item && typeof item === 'object'));
  const allBuyingSignals = safeArray(answer?.buyingSignals).filter((item): item is SalesInsightItem => Boolean(item && typeof item === 'object'));
  const allNextSteps = safeArray(answer?.nextSteps).filter((item): item is SalesInsightNextStep => Boolean(item && typeof item === 'object'));
  return {
    needs: effectiveFilter === 'all' || effectiveFilter === 'needs' ? [...allNeeds] : [],
    concerns: effectiveFilter === 'all' || effectiveFilter === 'concerns' ? [...allConcerns] : [],
    buyingSignals: effectiveFilter === 'all' || effectiveFilter === 'buyingSignals' ? [...allBuyingSignals] : [],
    nextSteps: effectiveFilter === 'all' || effectiveFilter === 'nextSteps' ? [...allNextSteps] : [],
  };
}

/** Formats a plain-text Sales Brief with deal metadata, bounded customer talk share, and visible insight sections with owners and timestamps. */
export function formatSalesBriefPlainText(
  answer: Pick<SalesInsightAnswer, 'deal' | 'customerTalkShare' | 'needs' | 'concerns' | 'buyingSignals' | 'nextSteps'>,
  filter: SalesInsightSectionFilter,
  formatTime: (seconds: number) => string,
  labels: {
    title: string;
    dealLine: (dealTitle: string, stage: string) => string;
    stageFallback: string;
    talkShareMapped: (customer: number, internal: number) => string;
    talkShareSpeakers: (speakers: string, duration: string, total: string) => string;
    talkShareUnmapped: string;
    sections: {
      needs: string;
      concerns: string;
      buyingSignals: string;
      nextSteps: string;
    };
    ownerLabel: (owner: string) => string;
  },
  fallbackDeal?: SalesInsightDeal | null,
): string {
  if (!answer || typeof answer !== 'object' || !labels || typeof labels !== 'object') return '';

  const blocks: string[] = [];
  const headerLines: string[] = [];
  const title = sanitizeInlineText(labels.title);
  if (title !== '') headerLines.push(title);

  const deal =
    answer.deal && typeof answer.deal === 'object'
      ? answer.deal
      : fallbackDeal && typeof fallbackDeal === 'object'
        ? fallbackDeal
        : null;
  if (deal) {
    const dealTitle = sanitizeInlineText(deal.title);
    const dealStage = sanitizeInlineText(deal.stage) || sanitizeInlineText(labels.stageFallback);
    if (dealTitle !== '') {
      const line = safeLabel(labels.dealLine, dealTitle, dealStage);
      if (line !== '') headerLines.push(line);
    }
  }

  const ts = answer.customerTalkShare && typeof answer.customerTalkShare === 'object' ? answer.customerTalkShare : null;
  const customerPercent = ts ? clampPercent(ts.customerPercent) : null;
  const internalPercent = ts ? clampPercent(ts.internalPercent) : null;
  if (ts && customerPercent !== null && internalPercent !== null) {
    const mapped = safeLabel(labels.talkShareMapped, customerPercent, internalPercent);
    const speakerNames = safeArray(ts.customerSpeakers)
      .map((s) => sanitizeInlineText(s))
      .filter((s) => s !== '')
      .join(', ');
    const customerDuration = safeFormatTime(formatTime, ts.customerSeconds);
    const totalDuration = safeFormatTime(formatTime, ts.totalSeconds);
    const speakersLine =
      speakerNames !== '' && customerDuration !== '' && totalDuration !== ''
        ? safeLabel(labels.talkShareSpeakers, speakerNames, customerDuration, totalDuration)
        : '';
    const talkLine = [mapped, speakersLine].filter((part) => part !== '').join(' ');
    if (talkLine !== '') headerLines.push(talkLine);
  } else {
    const unmapped = sanitizeInlineText(labels.talkShareUnmapped);
    if (unmapped !== '') headerLines.push(unmapped);
  }

  if (headerLines.length > 0) blocks.push(headerLines.join('\n'));

  const visible = filterSalesInsightSections(answer, filter);
  const safeSections =
    labels.sections && typeof labels.sections === 'object'
      ? labels.sections
      : { needs: '', concerns: '', buyingSignals: '', nextSteps: '' };

  const formatCitations = (citations: readonly { seconds: number }[] | null | undefined): string => {
    const times = safeArray(citations)
      .map((c) => (c && typeof c === 'object' ? safeFormatTime(formatTime, c.seconds) : ''))
      .filter((t) => t !== '');
    return times.length > 0 ? ` [${times.join(', ')}]` : '';
  };

  const pushItems = (sectionHeading: string, items: readonly SalesInsightItem[]) => {
    const lines: string[] = [];
    for (const item of items) {
      const text = sanitizeInlineText(item.text);
      if (text === '') continue;
      lines.push(`- ${text}${formatCitations(item.citations)}`);
    }
    if (lines.length === 0) return;
    const heading = sanitizeInlineText(sectionHeading);
    blocks.push(heading !== '' ? [heading, ...lines].join('\n') : lines.join('\n'));
  };

  pushItems(safeSections.needs, visible.needs);
  pushItems(safeSections.concerns, visible.concerns);
  pushItems(safeSections.buyingSignals, visible.buyingSignals);

  if (visible.nextSteps.length > 0) {
    const lines: string[] = [];
    for (const step of visible.nextSteps) {
      const text = sanitizeInlineText(step.text);
      if (text === '') continue;
      const owner = sanitizeInlineText(step.owner);
      const ownerLabelText = owner !== '' ? safeLabel(labels.ownerLabel, owner) : '';
      const ownerPart = ownerLabelText !== '' ? ` (${ownerLabelText})` : '';
      lines.push(`- ${text}${ownerPart}${formatCitations(step.citations)}`);
    }
    if (lines.length > 0) {
      const heading = sanitizeInlineText(safeSections.nextSteps);
      blocks.push(heading !== '' ? [heading, ...lines].join('\n') : lines.join('\n'));
    }
  }

  return blocks.join('\n\n');
}
