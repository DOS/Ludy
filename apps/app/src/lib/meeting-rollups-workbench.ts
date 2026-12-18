// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic helpers for Cross-Meeting Rollups Copy & Filter Workbench (#9772):
// Customer Voice and Project Status diacritic-insensitive quick-filtering, Rules term chip aggregation,
// section counts, and sanitized plain-text report copy (stripping raw UUIDs, ASCII/C1 control chars,
// and Unicode bidi overrides). Zero AI and zero extra RPCs.
import type {
  CustomerVoiceAnswer,
  CustomerVoiceTermsRow,
  CustomerVoiceTheme,
  ProjectStatusAnswer,
  ProjectStatusPoint,
  ProjectStatusRow,
} from '@ludy/kernel-contract';
import { foldSearchText, scrubIds } from './meeting-series-workbench.ts';

export const PROJECT_STATUS_VY_SECTIONS = ['all', 'decided', 'risk', 'open'] as const;
export const PROJECT_STATUS_RULES_SECTIONS = ['all', 'timeline', 'open'] as const;
export type ProjectStatusSection =
  | (typeof PROJECT_STATUS_VY_SECTIONS)[number]
  | (typeof PROJECT_STATUS_RULES_SECTIONS)[number];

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

/** Strips ASCII/C1 control chars, Unicode bidi overrides, and raw UUIDs, then normalizes whitespace. */
export function sanitizeRollupText(value: string | null | undefined): string {
  if (!value) return '';
  const cleaned = stripUnsafeChars(value).replace(RAW_UUID_PATTERN, '');
  return scrubIds(cleaned);
}

function queryWordsOf(query: string): string[] {
  return foldSearchText(query)
    .split(' ')
    .filter((word) => word !== '');
}

/** Filters Customer Voice Vy themes across theme text and cited meeting titles (diacritic-insensitive). */
export function filterCustomerVoiceThemes(
  themes: readonly CustomerVoiceTheme[],
  query: string,
): CustomerVoiceTheme[] {
  const words = queryWordsOf(query);
  if (words.length === 0) return [...themes];
  return themes.filter((theme) => {
    const hay = `${foldSearchText(theme.text)} ${theme.meetings.map((m) => foldSearchText(m.title)).join(' ')}`;
    return words.every((word) => hay.includes(word));
  });
}

/** Aggregates distinct tracked keywords across Customer Voice Rules rows, sorted by total hits desc then meeting count desc. */
export function customerVoiceTermSummary(
  rows: readonly CustomerVoiceTermsRow[],
): Array<{ term: string; totalHits: number; meetingCount: number }> {
  const byTerm = new Map<string, { term: string; totalHits: number; meetingCount: number; firstSeen: number }>();
  let order = 0;
  for (const row of rows) {
    const seenInRow = new Set<string>();
    for (const hit of row.hits) {
      const existing = byTerm.get(hit.term);
      if (existing) {
        existing.totalHits += hit.count;
        if (!seenInRow.has(hit.term)) {
          existing.meetingCount += 1;
          seenInRow.add(hit.term);
        }
      } else {
        byTerm.set(hit.term, { term: hit.term, totalHits: hit.count, meetingCount: 1, firstSeen: order });
        seenInRow.add(hit.term);
        order += 1;
      }
    }
  }
  return [...byTerm.values()]
    .sort((a, b) => b.totalHits - a.totalHits || b.meetingCount - a.meetingCount || a.firstSeen - b.firstSeen)
    .map(({ term, totalHits, meetingCount }) => ({ term, totalHits, meetingCount }));
}

/** Filters Customer Voice Rules rows by optional selected term pill and diacritic-insensitive query across title + hit terms. */
export function filterCustomerVoiceTermRows(
  rows: readonly CustomerVoiceTermsRow[],
  query: string,
  selectedTerm: string | null,
): CustomerVoiceTermsRow[] {
  const scoped =
    selectedTerm === null ? rows : rows.filter((row) => row.hits.some((hit) => hit.term === selectedTerm));
  const words = queryWordsOf(query);
  if (words.length === 0) return [...scoped];
  return scoped.filter((row) => {
    const hay = `${foldSearchText(row.title)} ${row.hits.map((hit) => foldSearchText(hit.term)).join(' ')}`;
    return words.every((word) => hay.includes(word));
  });
}

/** Counts total keyword hits across the given Customer Voice Rules rows. */
export function customerVoiceTotalHits(rows: readonly CustomerVoiceTermsRow[]): number {
  let total = 0;
  for (const row of rows) {
    for (const hit of row.hits) {
      total += hit.count;
    }
  }
  return total;
}

interface CustomerVoiceReportOptions {
  visibleThemes: readonly CustomerVoiceTheme[];
  visibleTerms: readonly CustomerVoiceTermsRow[];
  formatDate: (iso: string) => string;
  labels: {
    title: string;
    heading: string;
    meetingsRead: string;
    meetingsCount: (count: number) => string;
    termHit: (term: string, count: number) => string;
    cut?: string;
    dropped?: string;
  };
}

/**
 * Formats the visible Customer Voice rollup (Vy themes or Rules tracked-word rows) as sanitized plain text
 * with zero raw UUIDs, control characters, or bidi overrides. Returns empty string when nothing is visible.
 */
export function formatCustomerVoiceReport(
  answer: Pick<CustomerVoiceAnswer, 'by' | 'cut' | 'dropped'>,
  options: CustomerVoiceReportOptions,
): string {
  const { visibleThemes, visibleTerms, formatDate, labels } = options;
  const bodyLines: string[] = [];

  if (answer.by === 'vy') {
    let number = 0;
    for (const theme of visibleThemes) {
      const text = sanitizeRollupText(theme.text);
      if (text === '') continue;
      number += 1;
      const countLabel = sanitizeRollupText(labels.meetingsCount(theme.count));
      const titles = theme.meetings.map((m) => sanitizeRollupText(m.title)).filter((t) => t !== '');
      const meta =
        countLabel !== '' && titles.length > 0
          ? `${countLabel} (${titles.join(', ')})`
          : countLabel !== ''
            ? countLabel
            : titles.join(', ');
      bodyLines.push(meta !== '' ? `${number}. ${text}\n  ${meta}` : `${number}. ${text}`);
    }
  } else {
    for (const row of visibleTerms) {
      const title = sanitizeRollupText(row.title);
      const date = sanitizeRollupText(formatDate(row.heldAt));
      const hits = row.hits
        .map((hit) => {
          const term = sanitizeRollupText(hit.term);
          return term === '' ? '' : sanitizeRollupText(labels.termHit(term, hit.count));
        })
        .filter((h) => h !== '');
      if (title === '' && hits.length === 0) continue;
      const head = [title, date !== '' ? `(${date})` : ''].filter((part) => part !== '').join(' ');
      if (head !== '' && hits.length > 0) {
        bodyLines.push(`- ${head}: ${hits.join('; ')}`);
      } else if (head !== '') {
        bodyLines.push(`- ${head}`);
      } else {
        bodyLines.push(`- ${hits.join('; ')}`);
      }
    }
  }

  if (bodyLines.length === 0) return '';

  const sections: string[] = [];
  const headerLines = [
    sanitizeRollupText(labels.title),
    sanitizeRollupText(labels.heading),
    sanitizeRollupText(labels.meetingsRead),
  ].filter((line) => line !== '');
  if (headerLines.length > 0) sections.push(headerLines.join('\n'));
  sections.push(bodyLines.join('\n'));

  const caveats: string[] = [];
  if (answer.cut && labels.cut) {
    const cutLine = sanitizeRollupText(labels.cut);
    if (cutLine !== '') caveats.push(cutLine);
  }
  if (answer.dropped > 0 && labels.dropped) {
    const droppedLine = sanitizeRollupText(labels.dropped);
    if (droppedLine !== '') caveats.push(droppedLine);
  }
  if (caveats.length > 0) sections.push(caveats.join('\n'));

  return sections.join('\n\n');
}

/** Counts total items in Project Status code-only rows (shown texts plus `more` overflow). */
export function countProjectStatusRowItems(rows: readonly ProjectStatusRow[]): number {
  let total = 0;
  for (const row of rows) {
    total += row.texts.length + row.more;
  }
  return total;
}

/** Counts searchable entries across a Project Status answer to decide whether to show the quick-filter (>= 2). */
export function projectStatusSearchableCount(answer: ProjectStatusAnswer): number {
  const openCount = answer.open.reduce((sum, row) => sum + Math.max(1, row.texts.length), 0);
  if (answer.by === 'vy') {
    return answer.decided.length + answer.risks.length + openCount;
  }
  const timelineCount = answer.timeline.reduce((sum, row) => sum + Math.max(1, row.texts.length), 0);
  return timelineCount + openCount;
}

/** Filters Project Status Vy points across point text and cited meeting titles (diacritic-insensitive). */
export function filterProjectStatusPoints(
  points: readonly ProjectStatusPoint[],
  query: string,
): ProjectStatusPoint[] {
  const words = queryWordsOf(query);
  if (words.length === 0) return [...points];
  return points.filter((point) => {
    const hay = `${foldSearchText(point.text)} ${point.meetings.map((m) => foldSearchText(m.title)).join(' ')}`;
    return words.every((word) => hay.includes(word));
  });
}

/**
 * Filters Project Status rows (`timeline` or `open`) with diacritic-insensitive matching across meeting title
 * and bullet texts. A meeting-title match keeps the full row (including `more`); otherwise matching bullet texts
 * are kept with `more: 0` because unshown items cannot be verified against the query.
 */
export function filterProjectStatusRows(
  rows: readonly ProjectStatusRow[],
  query: string,
): ProjectStatusRow[] {
  const words = queryWordsOf(query);
  if (words.length === 0) return [...rows];
  const matched: ProjectStatusRow[] = [];
  for (const row of rows) {
    const titleFolded = foldSearchText(row.title);
    if (words.every((word) => titleFolded.includes(word))) {
      matched.push(row);
      continue;
    }
    const matchingTexts = row.texts.filter((text) => {
      const hay = `${titleFolded} ${foldSearchText(text)}`;
      return words.every((word) => hay.includes(word));
    });
    if (matchingTexts.length > 0) {
      matched.push({ ...row, texts: matchingTexts, more: 0 });
    }
  }
  return matched;
}

interface ProjectStatusReportOptions {
  visibleDecided: readonly ProjectStatusPoint[];
  visibleRisks: readonly ProjectStatusPoint[];
  visibleTimeline: readonly ProjectStatusRow[];
  visibleOpen: readonly ProjectStatusRow[];
  formatDate: (iso: string) => string;
  labels: {
    title: string;
    heading: string;
    meetingsRead: string;
    decidedHeading: string;
    riskHeading: string;
    timelineHeading: string;
    openHeading: string;
    meetingsCount: (count: number) => string;
    more: (count: number) => string;
    cut?: string;
    dropped?: string;
  };
}

function formatPointsSection(
  heading: string,
  points: readonly ProjectStatusPoint[],
  formatDate: (iso: string) => string,
  meetingsCount: (count: number) => string,
): string | null {
  if (points.length === 0) return null;
  const lines: string[] = [];
  let number = 0;
  for (const point of points) {
    const text = sanitizeRollupText(point.text);
    if (text === '') continue;
    number += 1;
    const countLabel = sanitizeRollupText(meetingsCount(point.count));
    const meetingLabels = point.meetings
      .map((meeting) => {
        const title = sanitizeRollupText(meeting.title);
        const date = sanitizeRollupText(formatDate(meeting.heldAt));
        if (title !== '' && date !== '') return `${title} (${date})`;
        return title || date;
      })
      .filter((label) => label !== '');
    const meta =
      countLabel !== '' && meetingLabels.length > 0
        ? `${countLabel} (${meetingLabels.join(', ')})`
        : countLabel !== ''
          ? countLabel
          : meetingLabels.join(', ');
    lines.push(meta !== '' ? `${number}. ${text}\n  ${meta}` : `${number}. ${text}`);
  }
  if (lines.length === 0) return null;
  const cleanHeading = sanitizeRollupText(heading);
  return cleanHeading !== '' ? `${cleanHeading}:\n${lines.join('\n')}` : lines.join('\n');
}

function formatRowsSection(
  heading: string,
  rows: readonly ProjectStatusRow[],
  formatDate: (iso: string) => string,
  moreLabel: (count: number) => string,
): string | null {
  if (rows.length === 0) return null;
  const lines: string[] = [];
  for (const row of rows) {
    const title = sanitizeRollupText(row.title);
    const date = sanitizeRollupText(formatDate(row.heldAt));
    const bullets = row.texts.map((text) => sanitizeRollupText(text)).filter((text) => text !== '');
    const more = row.more > 0 ? sanitizeRollupText(moreLabel(row.more)) : '';
    if (title === '' && bullets.length === 0 && more === '') continue;
    const head = [title, date !== '' ? `(${date})` : ''].filter((part) => part !== '').join(' ');
    const rowLines: string[] = head !== '' ? [`- ${head}`] : [];
    for (const bullet of bullets) {
      rowLines.push(`  * ${bullet}`);
    }
    if (more !== '') {
      rowLines.push(`  * ${more}`);
    }
    if (rowLines.length > 0) lines.push(rowLines.join('\n'));
  }
  if (lines.length === 0) return null;
  const cleanHeading = sanitizeRollupText(heading);
  return cleanHeading !== '' ? `${cleanHeading}:\n${lines.join('\n')}` : lines.join('\n');
}

/**
 * Formats the active/filtered Project Status view cleanly grouped by heading with meeting titles,
 * formatted dates, bullet texts, and `+N` overflow counts, with zero raw UUIDs or bidi/control chars.
 */
export function formatProjectStatusReport(
  answer: Pick<ProjectStatusAnswer, 'by' | 'cut' | 'dropped'>,
  options: ProjectStatusReportOptions,
): string {
  const { visibleDecided, visibleRisks, visibleTimeline, visibleOpen, formatDate, labels } = options;
  const bodySections: string[] = [];

  if (answer.by === 'vy') {
    const decided = formatPointsSection(labels.decidedHeading, visibleDecided, formatDate, labels.meetingsCount);
    if (decided) bodySections.push(decided);
    const risks = formatPointsSection(labels.riskHeading, visibleRisks, formatDate, labels.meetingsCount);
    if (risks) bodySections.push(risks);
  } else {
    const timeline = formatRowsSection(labels.timelineHeading, visibleTimeline, formatDate, labels.more);
    if (timeline) bodySections.push(timeline);
  }

  const open = formatRowsSection(labels.openHeading, visibleOpen, formatDate, labels.more);
  if (open) bodySections.push(open);

  if (bodySections.length === 0) return '';

  const sections: string[] = [];
  const headerLines = [
    sanitizeRollupText(labels.title),
    sanitizeRollupText(labels.heading),
    sanitizeRollupText(labels.meetingsRead),
  ].filter((line) => line !== '');
  if (headerLines.length > 0) sections.push(headerLines.join('\n'));
  sections.push(...bodySections);

  const caveats: string[] = [];
  if (answer.cut && labels.cut) {
    const cutLine = sanitizeRollupText(labels.cut);
    if (cutLine !== '') caveats.push(cutLine);
  }
  if (answer.dropped > 0 && labels.dropped) {
    const droppedLine = sanitizeRollupText(labels.dropped);
    if (droppedLine !== '') caveats.push(droppedLine);
  }
  if (caveats.length > 0) sections.push(caveats.join('\n'));

  return sections.join('\n\n');
}
