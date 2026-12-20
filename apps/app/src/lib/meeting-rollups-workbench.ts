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
const LINE_BREAK_PATTERN = /[\t\n\r\v\f\u0085\u2028\u2029]/g;
const UNSAFE_UNICODE_PATTERN = /[\p{Cc}\p{Cf}\p{Cs}\u{E0000}-\u{E007F}]/gu;
const INVALID_DATE_OUTPUT_PATTERN = /^(?:invalid date|nan)$/i;

function safeNonNegInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value));
}

function safeAddNonNegInt(total: number, delta: unknown): number {
  const safeTotal = safeNonNegInt(total);
  const safeDelta = safeNonNegInt(delta);
  if (safeDelta >= Number.MAX_SAFE_INTEGER - safeTotal) {
    return Number.MAX_SAFE_INTEGER;
  }
  return safeTotal + safeDelta;
}

function compareDescSafe(a: number, b: number): number {
  const safeA = safeNonNegInt(a);
  const safeB = safeNonNegInt(b);
  if (safeB !== safeA) return safeB > safeA ? 1 : -1;
  return 0;
}

function compareAscSafe(a: number, b: number): number {
  const safeA = safeNonNegInt(a);
  const safeB = safeNonNegInt(b);
  if (safeA !== safeB) return safeA < safeB ? -1 : 1;
  return 0;
}

function stripUnsafeChars(value: unknown): string {
  if (typeof value !== 'string' || value === '') return '';
  return value
    .replace(LINE_BREAK_PATTERN, ' ')
    .replace(UNSAFE_UNICODE_PATTERN, '')
    .normalize('NFC');
}

/** Strips ASCII/C1 control chars, Unicode format/bidi/tag chars, line/paragraph separators, lone UTF-16 surrogates, and raw UUIDs, then normalizes Vietnamese NFC and whitespace. */
export function sanitizeRollupText(value: string | null | undefined): string {
  if (typeof value !== 'string' || value === '') return '';
  const cleaned = stripUnsafeChars(value).replace(RAW_UUID_PATTERN, '');
  return scrubIds(cleaned);
}

function foldSafeText(value: unknown): string {
  return foldSearchText(stripUnsafeChars(value));
}

function safeFormatDate(formatDate: unknown, heldAt: unknown): string {
  const fallback = typeof heldAt === 'string' ? sanitizeRollupText(heldAt) : '';
  if (fallback === '' || INVALID_DATE_OUTPUT_PATTERN.test(fallback)) return '';
  if (typeof formatDate !== 'function') return fallback;
  try {
    const raw = (formatDate as (iso: string) => unknown)(fallback);
    if (typeof raw !== 'string') return fallback;
    const cleaned = sanitizeRollupText(raw);
    if (cleaned === '' || INVALID_DATE_OUTPUT_PATTERN.test(cleaned)) return fallback;
    return cleaned;
  } catch {
    return fallback;
  }
}

function safeLabelText(fn: unknown, ...args: unknown[]): string {
  if (typeof fn !== 'function') return '';
  try {
    const raw = (fn as (...callArgs: unknown[]) => unknown)(...args);
    return typeof raw === 'string' ? sanitizeRollupText(raw) : '';
  } catch {
    return '';
  }
}

function queryWordsOf(query: unknown): string[] {
  return foldSafeText(query)
    .split(' ')
    .filter((word) => word !== '');
}

/** Filters Customer Voice Vy themes across theme text and cited meeting titles (diacritic-insensitive). */
export function filterCustomerVoiceThemes(
  themes: readonly CustomerVoiceTheme[],
  query: string,
): CustomerVoiceTheme[] {
  if (!Array.isArray(themes)) return [];
  const valid = themes.filter((theme): theme is CustomerVoiceTheme => Boolean(theme && typeof theme === 'object'));
  const words = queryWordsOf(query);
  if (words.length === 0) return valid;
  return valid.filter((theme) => {
    const meetingTitles = Array.isArray(theme.meetings)
      ? theme.meetings.map((m) => (m && typeof m === 'object' ? foldSafeText(m.title) : '')).join(' ')
      : '';
    const hay = `${foldSafeText(theme.text)} ${meetingTitles}`;
    return words.every((word) => hay.includes(word));
  });
}

/** Aggregates distinct tracked keywords across Customer Voice Rules rows, sorted by total hits desc then meeting count desc. */
export function customerVoiceTermSummary(
  rows: readonly CustomerVoiceTermsRow[],
): Array<{ term: string; totalHits: number; meetingCount: number }> {
  if (!Array.isArray(rows)) return [];
  const byTerm = new Map<string, { term: string; totalHits: number; meetingCount: number; firstSeen: number }>();
  let order = 0;
  for (const row of rows) {
    if (!row || typeof row !== 'object' || !Array.isArray(row.hits)) continue;
    const seenInRow = new Set<string>();
    for (const hit of row.hits) {
      if (!hit || typeof hit !== 'object') continue;
      const term = sanitizeRollupText(hit.term);
      if (term === '') continue;
      const count = safeNonNegInt(hit.count);
      const existing = byTerm.get(term);
      if (existing) {
        existing.totalHits = safeAddNonNegInt(existing.totalHits, count);
        if (!seenInRow.has(term)) {
          existing.meetingCount = safeAddNonNegInt(existing.meetingCount, 1);
          seenInRow.add(term);
        }
      } else {
        byTerm.set(term, { term, totalHits: count, meetingCount: 1, firstSeen: order });
        seenInRow.add(term);
        order += 1;
      }
    }
  }
  return [...byTerm.values()]
    .sort(
      (a, b) =>
        compareDescSafe(a.totalHits, b.totalHits) ||
        compareDescSafe(a.meetingCount, b.meetingCount) ||
        compareAscSafe(a.firstSeen, b.firstSeen),
    )
    .map(({ term, totalHits, meetingCount }) => ({ term, totalHits, meetingCount }));
}

/** Filters Customer Voice Rules rows by optional selected term pill and diacritic-insensitive query across title + hit terms. */
export function filterCustomerVoiceTermRows(
  rows: readonly CustomerVoiceTermsRow[],
  query: string,
  selectedTerm: string | null,
): CustomerVoiceTermsRow[] {
  if (!Array.isArray(rows)) return [];
  const validRows = rows.filter((row): row is CustomerVoiceTermsRow => Boolean(row && typeof row === 'object'));
  const normalizedSelected = typeof selectedTerm === 'string' ? sanitizeRollupText(selectedTerm) : '';
  const scoped =
    normalizedSelected === ''
      ? validRows
      : validRows.filter(
          (row) =>
            Array.isArray(row.hits) &&
            row.hits.some(
              (hit) => Boolean(hit && typeof hit === 'object') && sanitizeRollupText(hit.term) === normalizedSelected,
            ),
        );
  const words = queryWordsOf(query);
  if (words.length === 0) return scoped;
  return scoped.filter((row) => {
    const hitTerms = Array.isArray(row.hits)
      ? row.hits.map((hit) => (hit && typeof hit === 'object' ? foldSafeText(hit.term) : '')).join(' ')
      : '';
    const hay = `${foldSafeText(row.title)} ${hitTerms}`;
    return words.every((word) => hay.includes(word));
  });
}

/** Counts total keyword hits across the given Customer Voice Rules rows. */
export function customerVoiceTotalHits(rows: readonly CustomerVoiceTermsRow[]): number {
  if (!Array.isArray(rows)) return 0;
  let total = 0;
  for (const row of rows) {
    if (!row || typeof row !== 'object' || !Array.isArray(row.hits)) continue;
    for (const hit of row.hits) {
      if (!hit || typeof hit !== 'object') continue;
      if (sanitizeRollupText(hit.term) === '') continue;
      total = safeAddNonNegInt(total, hit.count);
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
  if (!answer || typeof answer !== 'object' || !options || typeof options !== 'object') return '';
  const { visibleThemes, visibleTerms, formatDate, labels } = options;
  if (!labels || typeof labels !== 'object') return '';
  const bodyLines: string[] = [];

  if (answer.by === 'vy') {
    let number = 0;
    const themes = Array.isArray(visibleThemes) ? visibleThemes : [];
    for (const theme of themes) {
      if (!theme || typeof theme !== 'object') continue;
      const text = sanitizeRollupText(theme.text);
      if (text === '') continue;
      number += 1;
      const countLabel = safeLabelText(labels.meetingsCount, safeNonNegInt(theme.count));
      const meetings = Array.isArray(theme.meetings) ? theme.meetings : [];
      const titles = meetings
        .map((m) => (m && typeof m === 'object' ? sanitizeRollupText(m.title) : ''))
        .filter((t) => t !== '');
      const meta =
        countLabel !== '' && titles.length > 0
          ? `${countLabel} (${titles.join(', ')})`
          : countLabel !== ''
            ? countLabel
            : titles.join(', ');
      bodyLines.push(meta !== '' ? `${number}. ${text}\n  ${meta}` : `${number}. ${text}`);
    }
  } else {
    const terms = Array.isArray(visibleTerms) ? visibleTerms : [];
    for (const row of terms) {
      if (!row || typeof row !== 'object') continue;
      const title = sanitizeRollupText(row.title);
      const date = safeFormatDate(formatDate, row.heldAt);
      const rawHits = Array.isArray(row.hits) ? row.hits : [];
      const hits = rawHits
        .map((hit) => {
          if (!hit || typeof hit !== 'object') return '';
          const term = sanitizeRollupText(hit.term);
          return term === '' ? '' : safeLabelText(labels.termHit, term, safeNonNegInt(hit.count));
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
  if (answer.cut === true && labels.cut) {
    const cutLine = sanitizeRollupText(labels.cut);
    if (cutLine !== '') caveats.push(cutLine);
  }
  if (safeNonNegInt(answer.dropped) > 0 && labels.dropped) {
    const droppedLine = sanitizeRollupText(labels.dropped);
    if (droppedLine !== '') caveats.push(droppedLine);
  }
  if (caveats.length > 0) sections.push(caveats.join('\n'));

  return sections.join('\n\n');
}

function countValidTexts(texts: unknown): number {
  if (!Array.isArray(texts)) return 0;
  let count = 0;
  for (const text of texts) {
    if (typeof text === 'string') count += 1;
  }
  return count;
}

/** Counts total items in Project Status code-only rows (shown texts plus `more` overflow). */
export function countProjectStatusRowItems(rows: readonly ProjectStatusRow[]): number {
  if (!Array.isArray(rows)) return 0;
  let total = 0;
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    total = safeAddNonNegInt(total, countValidTexts(row.texts));
    total = safeAddNonNegInt(total, row.more);
  }
  return total;
}

function countSearchableRows(rows: unknown): number {
  if (!Array.isArray(rows)) return 0;
  let total = 0;
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    total = safeAddNonNegInt(total, Math.max(1, countValidTexts(row.texts)));
  }
  return total;
}

/** Counts searchable entries across a Project Status answer to decide whether to show the quick-filter (>= 2). */
export function projectStatusSearchableCount(answer: ProjectStatusAnswer): number {
  if (!answer || typeof answer !== 'object') return 0;
  const openCount = countSearchableRows(answer.open);
  if (answer.by === 'vy') {
    const decidedCount = Array.isArray(answer.decided)
      ? answer.decided.filter((point) => Boolean(point && typeof point === 'object')).length
      : 0;
    const risksCount = Array.isArray(answer.risks)
      ? answer.risks.filter((point) => Boolean(point && typeof point === 'object')).length
      : 0;
    return safeAddNonNegInt(safeAddNonNegInt(decidedCount, risksCount), openCount);
  }
  const timelineCount = countSearchableRows(answer.timeline);
  return safeAddNonNegInt(timelineCount, openCount);
}

/** Filters Project Status Vy points across point text and cited meeting titles (diacritic-insensitive). */
export function filterProjectStatusPoints(
  points: readonly ProjectStatusPoint[],
  query: string,
): ProjectStatusPoint[] {
  if (!Array.isArray(points)) return [];
  const valid = points.filter((point): point is ProjectStatusPoint => Boolean(point && typeof point === 'object'));
  const words = queryWordsOf(query);
  if (words.length === 0) return valid;
  return valid.filter((point) => {
    const meetingTitles = Array.isArray(point.meetings)
      ? point.meetings.map((m) => (m && typeof m === 'object' ? foldSafeText(m.title) : '')).join(' ')
      : '';
    const hay = `${foldSafeText(point.text)} ${meetingTitles}`;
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
  if (!Array.isArray(rows)) return [];
  const valid = rows.filter((row): row is ProjectStatusRow => Boolean(row && typeof row === 'object'));
  const words = queryWordsOf(query);
  if (words.length === 0) return valid;
  const matched: ProjectStatusRow[] = [];
  for (const row of valid) {
    const titleFolded = foldSafeText(row.title);
    if (words.every((word) => titleFolded.includes(word))) {
      matched.push(row);
      continue;
    }
    const texts = Array.isArray(row.texts) ? row.texts : [];
    const matchingTexts = texts.filter((text) => {
      if (typeof text !== 'string') return false;
      const hay = `${titleFolded} ${foldSafeText(text)}`;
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
  if (!Array.isArray(points) || points.length === 0) return null;
  const lines: string[] = [];
  let number = 0;
  for (const point of points) {
    if (!point || typeof point !== 'object') continue;
    const text = sanitizeRollupText(point.text);
    if (text === '') continue;
    number += 1;
    const countLabel = safeLabelText(meetingsCount, safeNonNegInt(point.count));
    const meetings = Array.isArray(point.meetings) ? point.meetings : [];
    const meetingLabels = meetings
      .map((meeting) => {
        if (!meeting || typeof meeting !== 'object') return '';
        const title = sanitizeRollupText(meeting.title);
        const date = safeFormatDate(formatDate, meeting.heldAt);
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
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const lines: string[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const title = sanitizeRollupText(row.title);
    const date = safeFormatDate(formatDate, row.heldAt);
    const texts = Array.isArray(row.texts) ? row.texts : [];
    const bullets = texts.map((text) => sanitizeRollupText(text)).filter((text) => text !== '');
    const moreCount = safeNonNegInt(row.more);
    const more = moreCount > 0 ? safeLabelText(moreLabel, moreCount) : '';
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
  if (!answer || typeof answer !== 'object' || !options || typeof options !== 'object') return '';
  const { visibleDecided, visibleRisks, visibleTimeline, visibleOpen, formatDate, labels } = options;
  if (!labels || typeof labels !== 'object') return '';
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
  if (answer.cut === true && labels.cut) {
    const cutLine = sanitizeRollupText(labels.cut);
    if (cutLine !== '') caveats.push(cutLine);
  }
  if (safeNonNegInt(answer.dropped) > 0 && labels.dropped) {
    const droppedLine = sanitizeRollupText(labels.dropped);
    if (droppedLine !== '') caveats.push(droppedLine);
  }
  if (caveats.length > 0) sections.push(caveats.join('\n'));

  return sections.join('\n\n');
}
