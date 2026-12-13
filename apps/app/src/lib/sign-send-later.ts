// SPDX-License-Identifier: AGPL-3.0-only
// eSign Slice 81 (#8503): pure helpers for "Send later". The picked date and time are Vietnam time
// (Asia/Ho_Chi_Minh, UTC+7, no daylight saving). The kernel checks the same bounds again; these only
// spare the member a round trip.
import { SIGN_SCHEDULE_MAX_DAYS, SIGN_SCHEDULE_MIN_LEAD_MINUTES } from '@ludy/kernel-contract';
import { fromIctDateParts, toIctDateParts } from './sign-business-hours.ts';

export type SendLaterSlotError = 'invalid_format' | 'too_soon' | 'too_far' | 'after_expiry';

export type SendLaterSlotResult =
  | { ok: true; sendAtMs: number; sendAtIso: string }
  | { ok: false; error: SendLaterSlotError };

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME_RE = /^(\d{2}):(\d{2})$/;

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** The instant as an ISO string with the Vietnam offset, which the kernel accepts as is. */
export function toIctIsoWithOffset(timestampMs: number): string {
  const p = toIctDateParts(timestampMs);
  return `${String(p.year).padStart(4, '0')}-${pad2(p.month)}-${pad2(p.day)}T${pad2(p.hour)}:${pad2(p.minute)}:00+07:00`;
}

/** Validate a picked Vietnam date (YYYY-MM-DD) and time (HH:MM) against the schedule bounds. */
export function validateSendLaterSlot(
  dateInput: string,
  timeInput: string,
  nowMs: number,
  expiresAt: string | null | undefined,
): SendLaterSlotResult {
  const dateMatch = DATE_RE.exec(dateInput.trim());
  const timeMatch = TIME_RE.exec(timeInput.trim());
  if (!dateMatch || !timeMatch) return { ok: false, error: 'invalid_format' };
  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);
  const hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) {
    return { ok: false, error: 'invalid_format' };
  }
  const sendAtMs = fromIctDateParts(year, month, day, hour, minute, 0);
  const back = toIctDateParts(sendAtMs);
  if (back.year !== year || back.month !== month || back.day !== day || back.hour !== hour || back.minute !== minute) {
    return { ok: false, error: 'invalid_format' };
  }
  if (sendAtMs < nowMs + SIGN_SCHEDULE_MIN_LEAD_MINUTES * MINUTE_MS) return { ok: false, error: 'too_soon' };
  if (sendAtMs > nowMs + SIGN_SCHEDULE_MAX_DAYS * DAY_MS) return { ok: false, error: 'too_far' };
  if (expiresAt) {
    const expiresMs = Date.parse(expiresAt);
    if (Number.isFinite(expiresMs) && sendAtMs >= expiresMs) return { ok: false, error: 'after_expiry' };
  }
  return { ok: true, sendAtMs, sendAtIso: toIctIsoWithOffset(sendAtMs) };
}

/** A scheduled time is shown only on a draft; a sent or voided envelope never carries one. */
export function scheduledSendAtOf(envelope: { status: string; scheduledSendAt?: string | null | undefined }): string | null {
  if (envelope.status !== 'draft') return null;
  const value = envelope.scheduledSendAt ?? null;
  return value && Number.isFinite(Date.parse(value)) ? value : null;
}
