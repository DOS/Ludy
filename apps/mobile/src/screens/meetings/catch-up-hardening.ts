// SPDX-License-Identifier: AGPL-3.0-only
// Pure, Hermes-safe hardening helpers for the mobile Meetings CatchUpCard (#11357): strict
// user binding, numeric bounds, item dedupe, text scrubbing and the UTC+7 day fallback.

import { sanitizeHermesDisplayLine } from './hermes-unicode.ts';
import type { CatchUpAnswer, CatchUpYourItem } from './model.ts';

const VIETNAM_OFFSET_MS = 7 * 3_600_000;
const RETRY_AFTER_MAX_SECONDS = 3600;

export type SanitizedCatchUpItem = CatchUpYourItem & { renderKey: string };

/** Lower-cased, trimmed user id; '' for null, blank or non-string input (fail closed). */
export function normalizeCatchUpUserId(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

/** True only when both sides are non-blank and equal after normalization. */
export function isBoundCatchUpUser(bound: unknown, normalizedUserId: string): boolean {
  return normalizedUserId !== '' && normalizeCatchUpUserId(bound) === normalizedUserId;
}

/** Finite non-negative integer, or 0 for NaN, Infinity, negatives and non-numbers. */
export function safeCatchUpCount(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 0;
}

/** Rounds up and bounds a server retry-after hint to 1..3600 seconds; null when unusable. */
export function clampCatchUpRetryAfter(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return null;
  return Math.min(RETRY_AFTER_MAX_SECONDS, Math.max(1, Math.ceil(raw)));
}

/**
 * Scrubs every displayed/copied field with the Hermes-safe helper and drops later duplicates of
 * the same normalized `itemId` (blank ids fall back to their index so they are never merged).
 */
export function sanitizeCatchUpItems(
  items: readonly CatchUpYourItem[] | null | undefined,
): SanitizedCatchUpItem[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const out: SanitizedCatchUpItem[] = [];
  items.forEach((item, idx) => {
    if (!item || typeof item !== 'object') return;
    const normalizedId = typeof item.itemId === 'string' ? item.itemId.trim().toLowerCase() : '';
    const renderKey = normalizedId !== '' ? normalizedId : `idx-${idx}`;
    if (seen.has(renderKey)) return;
    seen.add(renderKey);
    const whenDate = sanitizeHermesDisplayLine(item.whenDate);
    out.push({
      ...item,
      renderKey,
      title: sanitizeHermesDisplayLine(item.title),
      who: sanitizeHermesDisplayLine(item.who),
      when: sanitizeHermesDisplayLine(item.when),
      whenDate: whenDate === '' ? null : whenDate,
    });
  });
  return out;
}

/** Scrubs Vy line text and bounds `dropped` and decision cite indexes; null stays null. */
export function sanitizeCatchUpAnswer(answer: CatchUpAnswer | null): CatchUpAnswer | null {
  if (!answer || answer.state !== 'written') return answer;
  return {
    ...answer,
    dropped: safeCatchUpCount(answer.dropped),
    lines: answer.lines.map((line) => ({
      ...line,
      text: sanitizeHermesDisplayLine(line.text),
      cite:
        line.cite.kind === 'decision'
          ? { ...line.cite, index: safeCatchUpCount(line.cite.index) }
          : line.cite,
    })),
  };
}

/** Vietnam calendar day (YYYY-MM-DD); UTC+7 shift when Intl timezone data is missing. */
export function todayVietnamIso(nowMs: number = Date.now()): string {
  try {
    const formatted = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Ho_Chi_Minh',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(nowMs));
    if (/^\d{4}-\d{2}-\d{2}$/.test(formatted)) return formatted;
  } catch {
    // Fallback below when Intl timezone formatting is unavailable.
  }
  // Minimal Hermes builds may lack timezone data: Vietnam has no DST, so shift UTC by +7 hours.
  return new Date(nowMs + VIETNAM_OFFSET_MS).toISOString().slice(0, 10);
}

