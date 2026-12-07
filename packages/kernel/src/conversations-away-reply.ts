// SPDX-License-Identifier: AGPL-3.0-only
// Deterministic away auto-reply evaluation (#6830, owner decision 2026-12-06).
// Pure functions with zero I/O and zero AI calls: every gate is checked deterministically
// before queueing one fixed, owner/admin-approved away message outside working hours.
import {
  AWAY_REPLY_ALLOWED_CHANNELS,
  AWAY_REPLY_DEFAULT_END_MINUTE,
  AWAY_REPLY_DEFAULT_START_MINUTE,
  AWAY_REPLY_DEFAULT_TIMEZONE,
  AWAY_REPLY_DEFAULT_WORK_DAYS,
  type AwayReplyChannel,
  type ConversationAwayReply,
} from '@ludy/kernel-contract';

export const VIETNAM_TIMEZONE = 'Asia/Ho_Chi_Minh';

// Away auto-reply platform windows: Messenger MUST use the 24h standard window (never Meta's 7d HUMAN_AGENT tag,
// which Meta prohibits for automated messages); Zalo OA allows 48h after customer inbound.
export const AWAY_REPLY_WINDOW_HOURS: Readonly<Record<AwayReplyChannel, number>> = {
  facebook_page: 24,
  zalo_oa: 48,
};
// Only fire an away auto-reply for fresh inbound messages (never for stale messages or history backfills).
export const AWAY_REPLY_STALE_MS = 15 * 60_000;
const HOUR_MS = 3_600_000;

const ALLOWED_CHANNEL_SET: ReadonlySet<string> = new Set(AWAY_REPLY_ALLOWED_CHANNELS);

const WEEKDAY_MAP: Readonly<Record<string, number>> = {
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
  Sun: 7,
};

export interface AwayReplySettingRow {
  away_reply_enabled: boolean;
  away_reply_text: string | null;
  away_reply_approved_at: Date | null;
  away_reply_approved_by: string | null;
  away_reply_timezone: string;
  away_reply_work_days: number[];
  away_reply_start_minute: number;
  away_reply_end_minute: number;
  away_reply_channels: string[];
}

export function defaultAwayReplySetting(): ConversationAwayReply {
  return {
    enabled: false,
    text: null,
    approved: false,
    approvedAt: null,
    approvedBy: null,
    timezone: AWAY_REPLY_DEFAULT_TIMEZONE,
    workDays: [...AWAY_REPLY_DEFAULT_WORK_DAYS],
    startMinute: AWAY_REPLY_DEFAULT_START_MINUTE,
    endMinute: AWAY_REPLY_DEFAULT_END_MINUTE,
    channels: [...AWAY_REPLY_ALLOWED_CHANNELS],
  };
}

export function formatAwayReplySetting(row: AwayReplySettingRow | undefined): ConversationAwayReply {
  if (!row) return defaultAwayReplySetting();
  const approved = row.away_reply_approved_at !== null && row.away_reply_approved_by !== null && row.away_reply_text !== null;
  const channels = row.away_reply_channels.filter((c): c is AwayReplyChannel => ALLOWED_CHANNEL_SET.has(c));
  return {
    enabled: row.away_reply_enabled,
    text: row.away_reply_text,
    approved,
    approvedAt: approved && row.away_reply_approved_at ? row.away_reply_approved_at.toISOString() : null,
    approvedBy: approved ? row.away_reply_approved_by : null,
    timezone: row.away_reply_timezone || AWAY_REPLY_DEFAULT_TIMEZONE,
    workDays: [...row.away_reply_work_days].sort((a, b) => a - b),
    startMinute: row.away_reply_start_minute,
    endMinute: row.away_reply_end_minute,
    channels,
  };
}

// Normalizes a PostgreSQL date column (which pg may return as a local-midnight Date or YYYY-MM-DD string) to YYYY-MM-DD.
export function normalizeCalendarDay(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`;
  }
  return value.slice(0, 10);
}

// Returns the Vietnam (Asia/Ho_Chi_Minh) calendar date as YYYY-MM-DD.
export function vietnamCalendarDay(now: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: VIETNAM_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

// Returns ISO weekday (1=Mon .. 7=Sun) and minute-of-day (0..1439) in the given IANA timezone.
export function localWeekdayAndMinute(now: Date, timeZone: string): { weekday: number; minuteOfDay: number } {
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
  } catch {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: VIETNAM_TIMEZONE,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
  }
  const parts = formatter.formatToParts(now);
  const weekdayPart = parts.find((p) => p.type === 'weekday')?.value ?? 'Mon';
  const hourRaw = Number(parts.find((p) => p.type === 'hour')?.value ?? '0');
  const minuteRaw = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  const hour = hourRaw === 24 ? 0 : hourRaw;
  return {
    weekday: WEEKDAY_MAP[weekdayPart] ?? 1,
    minuteOfDay: hour * 60 + minuteRaw,
  };
}

export function isWithinWorkingHours(
  now: Date,
  schedule: { timezone: string; workDays: readonly number[]; startMinute: number; endMinute: number },
): boolean {
  if (schedule.workDays.length === 0) return false;
  const { weekday, minuteOfDay } = localWeekdayAndMinute(now, schedule.timezone);
  return schedule.workDays.includes(weekday) && minuteOfDay >= schedule.startMinute && minuteOfDay < schedule.endMinute;
}

export type AwayReplySkipReason =
  | 'disabled'
  | 'no_text'
  | 'unapproved'
  | 'not_inbound'
  | 'not_direct'
  | 'from_bot'
  | 'history_sync'
  | 'stale_message'
  | 'not_new_message'
  | 'channel_not_allowed'
  | 'window_closed'
  | 'within_working_hours'
  | 'already_sent_today';

export interface AwayReplyGateInput {
  setting: ConversationAwayReply;
  provider: string;
  conversationKind: string;
  direction: 'in' | 'out';
  fromBot: boolean;
  isHistorySync: boolean;
  messageSentAt: Date;
  removed: boolean;
  edited: boolean;
  hiddenOnly: boolean;
  predatesResolution: boolean;
  replyWindowClosed: boolean;
  replyWindowUntil: Date | null;
  lastInboundAt: Date | null;
  awayReplyLastDay: Date | string | null;
  now: Date;
}

export type AwayReplyGateDecision =
  | { send: true; vnDay: string; text: string }
  | { send: false; reason: AwayReplySkipReason };

export function evaluateAwayReplyGate(input: AwayReplyGateInput): AwayReplyGateDecision {
  if (!input.setting.enabled) return { send: false, reason: 'disabled' };
  const text = input.setting.text?.trim() ?? '';
  if (text === '') return { send: false, reason: 'no_text' };
  if (!input.setting.approved || !input.setting.approvedAt || !input.setting.approvedBy) {
    return { send: false, reason: 'unapproved' };
  }
  if (input.direction !== 'in') return { send: false, reason: 'not_inbound' };
  if (input.conversationKind !== 'direct') return { send: false, reason: 'not_direct' };
  if (input.fromBot) return { send: false, reason: 'from_bot' };
  if (input.isHistorySync) return { send: false, reason: 'history_sync' };
  if (input.removed || input.edited || input.hiddenOnly || input.predatesResolution) {
    return { send: false, reason: 'not_new_message' };
  }
  if (!ALLOWED_CHANNEL_SET.has(input.provider) || !input.setting.channels.includes(input.provider as AwayReplyChannel)) {
    return { send: false, reason: 'channel_not_allowed' };
  }
  const channel = input.provider as AwayReplyChannel;
  const maxWindowMs = AWAY_REPLY_WINDOW_HOURS[channel] * HOUR_MS;
  const nowMs = input.now.getTime();
  if (input.replyWindowClosed || input.replyWindowUntil === null || input.lastInboundAt === null) {
    return { send: false, reason: 'window_closed' };
  }
  const effectiveWindowEndMs = Math.min(input.replyWindowUntil.getTime(), input.lastInboundAt.getTime() + maxWindowMs);
  if (effectiveWindowEndMs <= nowMs) {
    return { send: false, reason: 'window_closed' };
  }
  if (nowMs - input.messageSentAt.getTime() > AWAY_REPLY_STALE_MS) {
    return { send: false, reason: 'stale_message' };
  }
  if (isWithinWorkingHours(input.now, input.setting)) {
    return { send: false, reason: 'within_working_hours' };
  }
  const vnDay = vietnamCalendarDay(input.now);
  const lastDay = normalizeCalendarDay(input.awayReplyLastDay);
  if (lastDay !== null && lastDay === vnDay) {
    return { send: false, reason: 'already_sent_today' };
  }
  return { send: true, vnDay, text };
}
