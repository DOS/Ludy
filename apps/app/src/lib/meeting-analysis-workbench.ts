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

function stripUnsafeChars(value: string): string {
  let out = '';
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === '\t' || ch === '\n' || ch === '\r') {
      out += ' ';
      continue;
    }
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

function sanitizeInlineText(value: string | null | undefined): string {
  if (!value) return '';
  const cleaned = stripUnsafeChars(value).replace(RAW_UUID_PATTERN, '');
  return scrubIds(cleaned);
}

/** Copies non-empty plain text via navigator.clipboard with execCommand textarea fallback. */
export async function copyAnalysisText(text: string): Promise<boolean> {
  if (text.trim() === '') return false;
  return copyTextWithFallback(text);
}

// --- 1. Commitments ---

/** Computes total, per-kind (action = commitment, decision), and per-speaker counts. */
export function summarizeCommitments(speakers: readonly CommitmentSpeaker[]): CommitmentCounts {
  let all = 0;
  let action = 0;
  let decision = 0;
  const perSpeaker: Array<{ label: string; count: number }> = [];
  for (const speaker of speakers) {
    const count = speaker.lines.length;
    perSpeaker.push({ label: speaker.label, count });
    all += count;
    for (const line of speaker.lines) {
      if (line.kind === 'commitment') action += 1;
      else if (line.kind === 'decision') decision += 1;
    }
  }
  return { all, action, decision, speakers: perSpeaker };
}

/** Filters commitment groups by kind (`all | action | decision`) and optional speaker label. */
export function filterCommitments(
  speakers: readonly CommitmentSpeaker[],
  kindFilter: CommitmentKindFilter,
  speakerFilter: string | null,
): CommitmentSpeaker[] {
  const out: CommitmentSpeaker[] = [];
  for (const speaker of speakers) {
    if (speakerFilter !== null && speaker.label !== speakerFilter) continue;
    const lines =
      kindFilter === 'all'
        ? speaker.lines
        : speaker.lines.filter((line) => (kindFilter === 'action' ? line.kind === 'commitment' : line.kind === 'decision'));
    if (lines.length > 0) {
      out.push({ label: speaker.label, lines: [...lines] });
    }
  }
  return out;
}

/** Formats visible commitments grouped by speaker as plain text / Markdown with `[mm:ss]` timestamps. */
export function formatCommitmentsPlainText(
  speakers: readonly CommitmentSpeaker[],
  formatTime: (seconds: number) => string,
  labels: { title: string; commitment: string; decision: string },
): string {
  const speakerBlocks: string[] = [];
  for (const speaker of speakers) {
    const speakerName = sanitizeInlineText(speaker.label);
    const lines: string[] = [];
    for (const line of speaker.lines) {
      const text = sanitizeInlineText(line.text);
      if (text === '') continue;
      const kindLabel = sanitizeInlineText(line.kind === 'commitment' ? labels.commitment : labels.decision);
      const time = sanitizeInlineText(formatTime(line.seconds));
      const kindPrefix = kindLabel !== '' ? `[${kindLabel}] ` : '';
      const timeSuffix = time !== '' ? ` [${time}]` : '';
      lines.push(`- ${kindPrefix}${text}${timeSuffix}`);
    }
    if (lines.length > 0) {
      speakerBlocks.push(speakerName !== '' ? [speakerName, ...lines].join('\n') : lines.join('\n'));
    }
  }
  if (speakerBlocks.length === 0) return '';
  const heading = sanitizeInlineText(labels.title);
  return heading !== '' ? [heading, ...speakerBlocks].join('\n\n') : speakerBlocks.join('\n\n');
}

// --- 2. Open Points ---

/** Stable key for an open point item within a single answer (`question:0`, `decision:1`, ...). */
export function openPointKey(kind: 'question' | 'decision', index: number): string {
  return `${kind}:${index}`;
}

/** Counts total, question, and decision open points. */
export function summarizeOpenPoints(answer: Pick<OpenPointsAnswer, 'questions' | 'decisions'>): OpenPointsCounts {
  const question = answer.questions.length;
  const decision = answer.decisions.length;
  return { all: question + decision, question, decision };
}

/** Filters open points by kind (`all | question | decision`) while retaining stable per-kind indices. */
export function filterOpenPoints(
  answer: Pick<OpenPointsAnswer, 'questions' | 'decisions'>,
  filter: OpenPointKindFilter,
): { questions: IndexedOpenPoint[]; decisions: IndexedOpenPoint[] } {
  const questions =
    filter === 'decision'
      ? []
      : answer.questions.map((point, index) => ({
          kind: 'question' as const,
          index,
          key: openPointKey('question', index),
          point,
        }));
  const decisions =
    filter === 'question'
      ? []
      : answer.decisions.map((point, index) => ({
          kind: 'decision' as const,
          index,
          key: openPointKey('decision', index),
          point,
        }));
  return { questions, decisions };
}

/** Formats visible open points as clean plain text with `[mm:ss]` timestamps. */
export function formatOpenPointsPlainText(
  filtered: { questions: readonly IndexedOpenPoint[]; decisions: readonly IndexedOpenPoint[] },
  formatTime: (seconds: number) => string,
  labels: { title: string; questions: string; decisions: string },
): string {
  const sections: string[] = [];
  const formatGroup = (headingText: string, entries: readonly IndexedOpenPoint[]) => {
    const lines: string[] = [];
    for (const entry of entries) {
      const text = sanitizeInlineText(entry.point.text);
      if (text === '') continue;
      const time = sanitizeInlineText(formatTime(entry.point.seconds));
      lines.push(time !== '' ? `- ${text} [${time}]` : `- ${text}`);
    }
    if (lines.length === 0) return;
    const heading = sanitizeInlineText(headingText);
    sections.push(heading !== '' ? [heading, ...lines].join('\n') : lines.join('\n'));
  };
  formatGroup(labels.questions, filtered.questions);
  formatGroup(labels.decisions, filtered.decisions);
  if (sections.length === 0) return '';
  const title = sanitizeInlineText(labels.title);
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
  let body = safeBody;
  const presentLines = new Set(safeBody.split('\n').map((l) => l.trim()));
  const addedLines: string[] = [];
  const addedKeys: string[] = [];
  const alreadyPresentKeys: string[] = [];
  const skippedKeys: string[] = [];
  let hitLimit = false;

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    const cleanText = sanitizeInlineText(entry.point.text);
    if (cleanText === '') continue;
    const title = sanitizeInlineText(formatNoteTitle(entry.kind, cleanText));
    const line = noteLineFor(title, sanitizeInlineText(formatTime(entry.point.seconds)));
    if (presentLines.has(line)) {
      alreadyPresentKeys.push(entry.key);
      continue;
    }
    if (hitLimit) {
      skippedKeys.push(entry.key);
      continue;
    }
    const next = appendNoteLine(body, line, max);
    if (next === null) {
      hitLimit = true;
      skippedKeys.push(entry.key);
      continue;
    }
    body = next;
    presentLines.add(line);
    addedLines.push(line);
    addedKeys.push(entry.key);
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
  let covered = 0;
  for (const item of items) {
    if (item.covered) covered += 1;
  }
  return {
    total: items.length,
    covered,
    notHeard: items.length - covered,
  };
}

/** Filters agenda adherence items by coverage status (`all | notHeard | covered`). */
export function filterAdherenceItems(items: readonly AdherenceItem[], filter: AdherenceFilter): AdherenceItem[] {
  if (filter === 'all') return [...items];
  if (filter === 'covered') return items.filter((item) => item.covered);
  return items.filter((item) => !item.covered);
}

/** Formats the adherence check result (full or filtered) as plain text with `[mm:ss]` citations. */
export function formatAdherenceReportPlainText(
  items: readonly AdherenceItem[],
  formatTime: (seconds: number) => string,
  labels: { title: string; summary: string; covered: string; notHeard: string },
): string {
  const itemBlocks: string[] = [];
  for (const item of items) {
    const text = sanitizeInlineText(item.text);
    if (text === '') continue;
    const statusLabel = sanitizeInlineText(item.covered ? labels.covered : labels.notHeard);
    const lines = [statusLabel !== '' ? `- [${statusLabel}] ${text}` : `- ${text}`];
    for (const cite of item.cites) {
      const citeText = sanitizeInlineText(cite.text);
      const time = sanitizeInlineText(formatTime(cite.startSeconds));
      if (citeText === '' && time === '') continue;
      lines.push(time !== '' ? `  - [${time}] ${citeText}`.trimEnd() : `  - ${citeText}`);
    }
    itemBlocks.push(lines.join('\n'));
  }
  if (itemBlocks.length === 0) return '';
  const headerLines = [sanitizeInlineText(labels.title), sanitizeInlineText(labels.summary)].filter((line) => line !== '');
  return headerLines.length > 0 ? [headerLines.join('\n'), itemBlocks.join('\n')].join('\n\n') : itemBlocks.join('\n');
}

/** Formats only uncovered (`notHeard`) items as a plain-text checklist ready for the next meeting's agenda. */
export function formatUncoveredAgendaPlainText(
  items: readonly AdherenceItem[],
  labels: { title: string },
): string {
  const lines: string[] = [];
  for (const item of items) {
    if (item.covered) continue;
    const text = sanitizeInlineText(item.text);
    if (text !== '') lines.push(`- [ ] ${text}`);
  }
  if (lines.length === 0) return '';
  const heading = sanitizeInlineText(labels.title);
  return heading !== '' ? [heading, lines.join('\n')].join('\n\n') : lines.join('\n');
}

// --- 4. Sales Call Insights ---

/** Computes total and per-section counts for a sales call insights answer. */
export function summarizeSalesInsight(
  answer: Pick<SalesInsightAnswer, 'needs' | 'concerns' | 'buyingSignals' | 'nextSteps'>,
): SalesInsightCounts {
  const needs = (answer.needs ?? []).length;
  const concerns = (answer.concerns ?? []).length;
  const buyingSignals = (answer.buyingSignals ?? []).length;
  const nextSteps = (answer.nextSteps ?? []).length;
  return {
    all: needs + concerns + buyingSignals + nextSteps,
    needs,
    concerns,
    buyingSignals,
    nextSteps,
  };
}

/** Filters sales call insight sections (`all | needs | concerns | buyingSignals | nextSteps`). */
export function filterSalesInsightSections(
  answer: Pick<SalesInsightAnswer, 'needs' | 'concerns' | 'buyingSignals' | 'nextSteps'>,
  filter: SalesInsightSectionFilter,
): {
  needs: SalesInsightItem[];
  concerns: SalesInsightItem[];
  buyingSignals: SalesInsightItem[];
  nextSteps: SalesInsightNextStep[];
} {
  const allNeeds = answer.needs ?? [];
  const allConcerns = answer.concerns ?? [];
  const allBuyingSignals = answer.buyingSignals ?? [];
  const allNextSteps = answer.nextSteps ?? [];
  return {
    needs: filter === 'all' || filter === 'needs' ? [...allNeeds] : [],
    concerns: filter === 'all' || filter === 'concerns' ? [...allConcerns] : [],
    buyingSignals: filter === 'all' || filter === 'buyingSignals' ? [...allBuyingSignals] : [],
    nextSteps: filter === 'all' || filter === 'nextSteps' ? [...allNextSteps] : [],
  };
}

/** Formats a plain-text Sales Brief with deal metadata, customer talk share, and visible insight sections with owners and timestamps. */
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
  const blocks: string[] = [];
  const headerLines: string[] = [];
  const title = sanitizeInlineText(labels.title);
  if (title !== '') headerLines.push(title);

  const deal = answer.deal ?? fallbackDeal ?? null;
  if (deal) {
    const dealTitle = sanitizeInlineText(deal.title);
    const dealStage = sanitizeInlineText(deal.stage) || sanitizeInlineText(labels.stageFallback);
    if (dealTitle !== '') {
      const line = sanitizeInlineText(labels.dealLine(dealTitle, dealStage));
      if (line !== '') headerLines.push(line);
    }
  }

  if (answer.customerTalkShare) {
    const ts = answer.customerTalkShare;
    const mapped = sanitizeInlineText(labels.talkShareMapped(ts.customerPercent, ts.internalPercent));
    const speakerNames = ts.customerSpeakers.map((s) => sanitizeInlineText(s)).filter((s) => s !== '').join(', ');
    const speakersLine =
      speakerNames !== ''
        ? sanitizeInlineText(labels.talkShareSpeakers(speakerNames, formatTime(ts.customerSeconds), formatTime(ts.totalSeconds)))
        : '';
    const talkLine = [mapped, speakersLine].filter((part) => part !== '').join(' ');
    if (talkLine !== '') headerLines.push(talkLine);
  } else {
    const unmapped = sanitizeInlineText(labels.talkShareUnmapped);
    if (unmapped !== '') headerLines.push(unmapped);
  }

  if (headerLines.length > 0) blocks.push(headerLines.join('\n'));

  const visible = filterSalesInsightSections(answer, filter);
  const formatCitations = (citations: readonly { seconds: number }[]): string => {
    const times = citations.map((c) => sanitizeInlineText(formatTime(c.seconds))).filter((t) => t !== '');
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

  pushItems(labels.sections.needs, visible.needs);
  pushItems(labels.sections.concerns, visible.concerns);
  pushItems(labels.sections.buyingSignals, visible.buyingSignals);

  if (visible.nextSteps.length > 0) {
    const lines: string[] = [];
    for (const step of visible.nextSteps) {
      const text = sanitizeInlineText(step.text);
      if (text === '') continue;
      const owner = sanitizeInlineText(step.owner);
      const ownerPart = owner !== '' ? ` (${sanitizeInlineText(labels.ownerLabel(owner))})` : '';
      lines.push(`- ${text}${ownerPart}${formatCitations(step.citations)}`);
    }
    if (lines.length > 0) {
      const heading = sanitizeInlineText(labels.sections.nextSteps);
      blocks.push(heading !== '' ? [heading, ...lines].join('\n') : lines.join('\n'));
    }
  }

  return blocks.join('\n\n');
}
