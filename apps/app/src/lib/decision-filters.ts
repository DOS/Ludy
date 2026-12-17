// SPDX-License-Identifier: AGPL-3.0-only
// The filters of the decision register (Meetings #6257) and what they ask the server: kept apart from the screen so the rule is one pure function.
import { DECISIONS_PAGE_DEFAULT, vietnamToday, type DecisionAskInput, type DecisionRegisterInput, type DecisionRegisterRow } from '@ludy/kernel-contract';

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

const DAY_MS = 86_400_000;
const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function shiftIsoDay(isoDay: string, deltaDays: number): string {
  const ms = Date.parse(`${isoDay}T00:00:00Z`);
  return new Date(ms + deltaDays * DAY_MS).toISOString().slice(0, 10);
}

/** Computes Vietnam-calendar (Asia/Ho_Chi_Minh) inclusive [from, to] ISO days for a Decision Register date preset. */
export function decisionDatePresetRange(
  preset: DecisionDatePreset,
  now: Date = new Date(),
): { from: string; to: string } {
  const today = vietnamToday(now);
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

/** Returns the matching Decision Register date preset when `from`/`to` exactly match one for `now`, else null.
 * Pass `preferred` so dates where presets overlap (e.g. day 7 or day 30 of a quarter) keep the user's chosen chip active.
 */
export function activeDecisionDatePreset(
  from: string,
  to: string,
  now: Date = new Date(),
  preferred?: DecisionDatePreset | null,
): DecisionDatePreset | null {
  if (from === '' || to === '') return null;
  if (preferred) {
    const preferredRange = decisionDatePresetRange(preferred, now);
    if (preferredRange.from === from && preferredRange.to === to) return preferred;
  }
  for (const preset of ['7d', '30d', 'this_quarter'] as const) {
    const range = decisionDatePresetRange(preset, now);
    if (range.from === from && range.to === to) return preset;
  }
  return null;
}

function formatHeldOn(heldOn: string, locale: 'vi' | 'en'): string {
  if (locale === 'vi') {
    const m = ISO_DAY_RE.exec(heldOn);
    if (m) return `${m[3]}/${m[2]}/${m[1]}`;
  }
  return heldOn;
}

/** Formats visible RLS-authorized decision rows as clean plain text for Zalo/email recap. */
export function formatDecisionListPlainText(
  rows: readonly Pick<DecisionRegisterRow, 'heldOn' | 'meetingTitle' | 'text'>[],
  locale: 'vi' | 'en' = 'vi',
): string {
  if (rows.length === 0) return '';
  return rows
    .map((row) => {
      const date = formatHeldOn(row.heldOn, locale);
      const title = row.meetingTitle.replace(/\s+/gu, ' ').trim();
      const body = row.text.replace(/\r\n?/g, '\n').trim().replaceAll('\n', '\n  ');
      return title !== '' ? `- [${date}] ${title}: ${body}` : `- [${date}] ${body}`;
    })
    .join('\n');
}

/** Copies plain text to the clipboard; returns false when unavailable or denied. */
export async function copyDecisionsText(
  text: string,
  clipboard: Pick<Clipboard, 'writeText'> | undefined,
): Promise<boolean> {
  if (text === '' || !clipboard?.writeText) return false;
  try {
    await clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

// Only the active scope filters, shared by the register list and "Hỏi Vy về các quyết định".
export function decisionScope(filters: ScopeFilters): Omit<DecisionAskInput, 'question'> {
  return {
    ...(filters.seriesId !== '' ? { seriesId: filters.seriesId } : {}),
    ...(filters.dealId !== '' ? { dealId: filters.dealId } : {}),
    ...(filters.projectId !== '' ? { projectId: filters.projectId } : {}),
    ...(filters.from !== '' ? { from: filters.from } : {}),
    ...(filters.to !== '' ? { to: filters.to } : {}),
  };
}

// What the server is asked: only the filters that are set, so an empty box is no filter.
export function decisionInput(filters: Filters, page: number): DecisionRegisterInput {
  return {
    ...(filters.q.trim() !== '' ? { q: filters.q.trim() } : {}),
    ...decisionScope(filters),
    limit: DECISIONS_PAGE_DEFAULT,
    offset: page * DECISIONS_PAGE_DEFAULT,
  };
}
