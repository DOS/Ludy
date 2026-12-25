// SPDX-License-Identifier: AGPL-3.0-only
// Pure view-state projection from TraySpec for the Ludy Desktop Home window (ludy-desktop://ui/home.html, #8280/#8420/#8536).
import type { TrayIcon, TrayItemId, TraySpec } from '../../tray-model.ts';
import type { MacMicAccessStatus } from '../macos.ts';

export type { MacMicAccessStatus };

export const MAX_HOME_UPCOMING_EVENTS = 5;
export const MAX_HOME_RECENT_MEETINGS = 5;
export const MAX_RECENT_LENGTH_SECONDS = 24 * 3600;
export const MAX_RECORDED_AT_MS = 253_402_300_799_999; // 9999-12-31T23:59:59.999Z
export const MAX_COUNTDOWN_MINUTES = 9999 * 60;
const MAX_DATE_MS = 8_640_000_000_000_000;
const MAX_SCAN_ITEMS = 10_000;
const MAX_EVENT_ID_CHARS = 64;
const MAX_EVENT_TITLE_CHARS = 160;
const MAX_JOIN_HOST_CHARS = 100;
const MAX_COUNTDOWN_LABEL_CHARS = 64;
const MAX_STATUS_LINE_CHARS = 240;
const MAX_ACTION_LABEL_CHARS = 120;
const MAX_DATE_STR_CHARS = 64;
const MAX_DUE_DATE_CHARS = 32;
const MAX_PREP_DECISIONS = 3;
const MAX_PREP_ACTIONS = 3;
const MAX_PREP_TEXT_CHARS = 140;
const DEFAULT_UPCOMING_TITLE = 'Sự kiện lịch';
const DEFAULT_RECENT_TITLE = 'Cuộc họp';
const IMMINENT_BEFORE_MS = 5 * 60 * 1000;
const IMMINENT_AFTER_MS = 2 * 60 * 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WRAPPED_UUID_RE =
  /\(\s*[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\s*\)|\[\s*[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\s*\]|\{\s*[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\s*\}/gi;
const EMBEDDED_UUID_RE =
  /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])/gi;
const CONTROL_WHITESPACE_RE = /[\t\n\r\v\f\u0085\u2028\u2029]+/g;
// Strip C0/C1 controls, Unicode format chars (\p{Cf}) except emoji ZWJ (\u200D), and invisible filler/tag chars (#11364).
const CONTROL_AND_INVISIBLE_RE =
  /(?:(?!\u200D)[\p{Cc}\p{Cf}\u00AD\u115F\u1160\u180E\u200B\u200C\u2060\u2800\u3164\uFEFF\uFFA0\uFFF9-\uFFFB\u{E0000}-\u{E007F}]|\u034F|\u17B4|\u17B5)+/gu;
// Keep ZWJ (\u200D) only inside valid emoji pictographic sequences; strip edge, repeated, and non-emoji ZWJ.
const NON_EMOJI_ZWJ_RE =
  /(?<!\p{Extended_Pictographic}[\p{Emoji_Modifier}\uFE0F]?)\u200D|\u200D(?!\p{Extended_Pictographic})/gu;
const COMBINING_OR_JOINER_RE = /\p{Mn}|\p{Mc}|\p{Me}|\p{Emoji_Modifier}|\uFE0E|\uFE0F|\u200D/u;
const GRAPHEME_SEGMENTER =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null;

function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  try {
    return !Array.isArray(value);
  } catch {
    return false;
  }
}

function tryProp(obj: unknown, key: string): { ok: boolean; value: unknown } {
  if (!obj || typeof obj !== 'object') return { ok: true, value: undefined };
  try {
    return { ok: true, value: (obj as Record<string, unknown>)[key] };
  } catch {
    return { ok: false, value: undefined };
  }
}

function safeProp(obj: unknown, key: string): unknown {
  return tryProp(obj, key).value;
}

function safeArray(value: unknown): readonly unknown[] | null {
  try {
    return Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function safeArrayLength(arr: readonly unknown[]): number {
  try {
    const len = arr.length;
    return typeof len === 'number' && Number.isFinite(len) && len > 0 ? Math.min(Math.floor(len), MAX_SCAN_ITEMS) : 0;
  } catch {
    return 0;
  }
}

function safeArrayAt(arr: readonly unknown[], index: number): unknown {
  try {
    return arr[index];
  } catch {
    return undefined;
  }
}

function isValidClockMs(nowMs: unknown): nowMs is number {
  return typeof nowMs === 'number' && Number.isFinite(nowMs) && Math.abs(nowMs) <= MAX_DATE_MS;
}

function stripLoneSurrogates(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < raw.length ? raw.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += raw[i]! + raw[i + 1]!;
        i += 1;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      continue;
    }
    out += raw[i]!;
  }
  return out;
}

function countCodePoints(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
    }
    count += 1;
  }
  return count;
}

function normalizeInlineText(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  const collapsed = stripLoneSurrogates(raw)
    .replace(CONTROL_WHITESPACE_RE, ' ')
    .replace(CONTROL_AND_INVISIBLE_RE, '')
    .replace(NON_EMOJI_ZWJ_RE, '')
    .replace(/\s+/gu, ' ')
    .trim();
  if (collapsed.length === 0) return '';
  return collapsed.normalize('NFC');
}

function truncateInlineText(normalized: string, limit: number): string {
  if (normalized.length === 0 || limit <= 0) return '';
  // Fast path: UTF-16 length is always >= Unicode code-point count.
  if (normalized.length <= limit) return normalized;

  if (GRAPHEME_SEGMENTER) {
    let out = '';
    let used = 0;
    let truncated = false;
    for (const { segment } of GRAPHEME_SEGMENTER.segment(normalized)) {
      const remaining = limit - used;
      if (segment.length > remaining * 2) {
        truncated = true;
        break;
      }
      const segCp = countCodePoints(segment);
      if (segCp > remaining) {
        truncated = true;
        break;
      }
      out += segment;
      used += segCp;
    }
    if (!truncated) return normalized;
    return stripLoneSurrogates(out).replace(NON_EMOJI_ZWJ_RE, '').trim();
  }

  const codePoints: string[] = [];
  let hasMore = false;
  for (const cp of normalized) {
    if (codePoints.length > limit) {
      hasMore = true;
      break;
    }
    codePoints.push(cp);
  }
  if (!hasMore && codePoints.length <= limit) return normalized;
  let end = Math.min(limit, codePoints.length);
  while (end > 0) {
    const dropped = codePoints[end];
    const prev = codePoints[end - 1];
    if ((dropped !== undefined && COMBINING_OR_JOINER_RE.test(dropped)) || prev === '\u200D') {
      end -= 1;
      continue;
    }
    break;
  }
  return stripLoneSurrogates(codePoints.slice(0, end).join('')).replace(NON_EMOJI_ZWJ_RE, '').trim();
}

/**
 * Strips lone UTF-16 surrogates, C0/C1 control characters, Unicode bidi/format/filler/tag invisibles,
 * and non-emoji ZWJ while preserving valid emoji ZWJ sequences, normalizes line/paragraph separators
 * and whitespace to single ASCII spaces, applies NFC normalization, and truncates safely by grapheme
 * clusters without splitting surrogate pairs or leaving dangling ZWJ/combining marks (#10178/#10616/#11364).
 */
export function cleanInlineText(raw: string, max: number): string {
  if (typeof raw !== 'string' || typeof max !== 'number' || !Number.isFinite(max) || max <= 0) return '';
  const limit = Math.floor(max);
  if (limit <= 0) return '';
  const normalized = normalizeInlineText(raw);
  if (normalized.length === 0) return '';
  return truncateInlineText(normalized, limit);
}

function cleanPrepCopyText(raw: unknown, max: number): string {
  const normalized = normalizeInlineText(raw);
  if (normalized.length === 0) return '';
  const scrubbed = normalized
    .replace(WRAPPED_UUID_RE, ' ')
    .replace(EMBEDDED_UUID_RE, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (scrubbed.length === 0) return '';
  return truncateInlineText(scrubbed, max);
}

export interface HomeAgendaPrepActionItem {
  title: string;
  dueDate: string | null;
  overdue?: boolean | undefined;
}

export interface HomeAgendaPrep {
  agendaId: string;
  previousMeetingId: string;
  previousMeetingTitle: string;
  previousMeetingDate: string;
  decisions: string[];
  openActions: HomeAgendaPrepActionItem[];
}

export interface HomeAction {
  id: TrayItemId;
  label: string;
  enabled: boolean;
  tone: 'primary' | 'danger' | 'secondary';
}

export type HomeUpcomingCountdownKind = 'in-progress' | 'imminent' | 'upcoming';

export interface HomeUpcomingCountdown {
  readonly kind: HomeUpcomingCountdownKind;
  readonly label: string;
  readonly tone: 'ok' | 'warn' | 'info';
}

export interface HomeUpcomingEvent {
  id: string;
  title: string;
  startsAt: string;
  endsAt: string;
  joinHost: string | null;
  imminent?: boolean | undefined;
  countdown?: HomeUpcomingCountdown | undefined;
  prep?: HomeAgendaPrep | undefined;
}

export type HomeRecentMeetingStatus = 'uploaded' | 'processing' | 'completed' | 'error';

export type HomeRecentFilterId = 'all' | 'ready' | 'processing' | 'error';

export type HomeRecentStatusBucket = Exclude<HomeRecentFilterId, 'all'>;

export interface HomeRecentStatusCounts {
  all: number;
  ready: number;
  processing: number;
  error: number;
}

export interface HomeRecentFilterSpec {
  readonly id: HomeRecentFilterId;
  readonly label: string;
}

export const HOME_RECENT_FILTER_SPECS: readonly HomeRecentFilterSpec[] = [
  { id: 'all', label: 'Tất cả' },
  { id: 'ready', label: 'Sẵn sàng' },
  { id: 'processing', label: 'Đang xử lý' },
  { id: 'error', label: 'Lỗi' },
];

const VALID_HOME_RECENT_STATUSES: ReadonlySet<string> = new Set<HomeRecentMeetingStatus>([
  'uploaded',
  'processing',
  'completed',
  'error',
]);

const VALID_COUNTDOWN_KINDS: ReadonlySet<string> = new Set<HomeUpcomingCountdownKind>([
  'in-progress',
  'imminent',
  'upcoming',
]);

const VALID_COUNTDOWN_TONES: ReadonlySet<string> = new Set<HomeUpcomingCountdown['tone']>([
  'ok',
  'warn',
  'info',
]);

export interface HomeRecentMeeting {
  meetingId: string;
  title: string;
  recordedAtMs: number;
  lengthSeconds: number;
  status?: HomeRecentMeetingStatus | undefined;
}

export interface HomeSanitizedRecentMeeting {
  meetingId: string;
  title: string;
  recordedAtMs: number;
  lengthSeconds: number;
  status: HomeRecentMeetingStatus;
}

export interface HomeMacPermissions {
  microphone: MacMicAccessStatus;
  coreAudioSupported: boolean;
  helperInstalled: boolean;
}

export interface HomeDetectedMeeting {
  key: string;
  pid: number;
  appName: string;
  label: string;
  activeCall: boolean;
}

export interface HomeViewContext {
  agendaEnabled?: boolean | undefined;
  upcomingEvents?: readonly HomeUpcomingEvent[] | undefined;
  agendaPrep?: readonly HomeAgendaPrep[] | undefined;
  recentMeetings?: readonly HomeRecentMeeting[] | undefined;
  recentRefreshing?: boolean | undefined;
  macPermissions?: HomeMacPermissions | null | undefined;
  detectedMeeting?: HomeDetectedMeeting | null | undefined;
  nowMs?: number | undefined;
}

export interface HomeViewState {
  icon: TrayIcon;
  statusLines: string[];
  primaryActions: HomeAction[];
  secondaryActions: HomeAction[];
  agendaEnabled: boolean;
  upcomingEvents: HomeUpcomingEvent[];
  recentMeetings: HomeSanitizedRecentMeeting[];
  recentRefreshing: boolean;
  canRecord: boolean;
  macPermissions: HomeMacPermissions | null;
  detectedMeeting?: HomeDetectedMeeting;
}

const VALID_TRAY_ICONS: ReadonlySet<string> = new Set<TrayIcon>([
  'signed-out',
  'signed-in',
  'recording',
  'paused',
  'update',
  'error',
]);

const VALID_TRAY_ITEM_IDS: ReadonlySet<string> = new Set<TrayItemId>([
  'open',
  'sign-in',
  'cancel-sign-in',
  'sign-out',
  'record',
  'pause-record',
  'resume-record',
  'stop-record',
  'reconnect-capture',
  'retry-recordings',
  'delete-recordings',
  'quick-add',
  'settings',
  'reconnect-d3',
  'restart',
  'quit',
]);

const VALID_MAC_MIC_STATUSES: ReadonlySet<string> = new Set<MacMicAccessStatus>([
  'granted',
  'denied',
  'restricted',
  'not-determined',
  'unknown',
]);

const PRIMARY_ACTION_IDS: ReadonlySet<TrayItemId> = new Set([
  'sign-in',
  'record',
  'resume-record',
  'reconnect-capture',
  'reconnect-d3',
  'restart',
]);

const DANGER_ACTION_IDS: ReadonlySet<TrayItemId> = new Set([
  'stop-record',
  'delete-recordings',
]);

const PRIMARY_ORDER: readonly TrayItemId[] = [
  'resume-record',
  'stop-record',
  'record',
  'sign-in',
  'cancel-sign-in',
  'reconnect-capture',
  'reconnect-d3',
  'retry-recordings',
  'restart',
];

const PRIMARY_ORDER_INDEX: ReadonlyMap<TrayItemId, number> = new Map(
  PRIMARY_ORDER.map((id, index) => [id, index]),
);

const MINUTE_MS = 60_000;
const VIETNAM_UTC_OFFSET_MS = 7 * 60 * 60 * 1000;
const ISO_DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:[Zz]|([+-])(\d{2}):?(\d{2}))$/;

function isValidGregorianDate(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth =
    month === 2
      ? isLeap
        ? 29
        : 28
      : month === 4 || month === 6 || month === 9 || month === 11
        ? 30
        : 31;
  return day <= daysInMonth;
}

/** Parses a strict YYYY-MM-DD Gregorian calendar date and returns the canonical key, or null if invalid (#10616). */
export function parseStrictIsoDay(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length !== 10) return null;
  const match = ISO_DATE_ONLY_RE.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  return isValidGregorianDate(year, month, day) ? trimmed : null;
}

/** Parses a strict ISO-8601 timestamp with explicit UTC/offset timezone and valid Gregorian date into epoch ms (#10616). */
export function parseStrictIsoTimestamp(raw: string): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const match = ISO_TIMESTAMP_RE.exec(trimmed);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!isValidGregorianDate(year, month, day)) return null;

  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  if (hour > 23 || minute > 59 || second > 59) return null;

  let offsetMs = 0;
  if (match[8] !== undefined && match[9] !== undefined && match[10] !== undefined) {
    const tzHour = Number(match[9]);
    const tzMinute = Number(match[10]);
    if (tzHour > 23 || tzMinute > 59) return null;
    const sign = match[8] === '+' ? 1 : -1;
    offsetMs = sign * (tzHour * 60 + tzMinute) * MINUTE_MS;
  }

  const ms = match[7] === undefined ? 0 : Number(match[7].slice(0, 3).padEnd(3, '0'));
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, ms);
  const utcMs = date.getTime() - offsetMs;
  return Number.isFinite(utcMs) ? utcMs : null;
}

function isValidStrictIsoDateOrTimestamp(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false;
  return parseStrictIsoDay(raw) !== null || parseStrictIsoTimestamp(raw) !== null;
}

/** Returns the YYYY-MM-DD calendar date in Vietnam time (UTC+7, no DST) for a UTC timestamp (#9717). */
export function vietnamDateKey(nowMs: number): string | null {
  if (!isValidClockMs(nowMs)) return null;
  const vn = new Date(nowMs + VIETNAM_UTC_OFFSET_MS);
  if (Number.isNaN(vn.getTime())) return null;
  const year = vn.getUTCFullYear();
  if (year < 1 || year > 9999) return null;
  const y = String(year).padStart(4, '0');
  const m = String(vn.getUTCMonth() + 1).padStart(2, '0');
  const d = String(vn.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** Reports whether a prep action due date is strictly before today's date in Vietnam time (UTC+7, #9717/#10616). */
export function isPrepActionOverdue(dueDate: string | null | undefined, nowMs: number | undefined): boolean {
  if (typeof dueDate !== 'string' || !dueDate || !isValidClockMs(nowMs)) return false;
  const todayKey = vietnamDateKey(nowMs);
  if (!todayKey) return false;

  const dayKey = parseStrictIsoDay(dueDate);
  if (dayKey !== null) {
    return dayKey < todayKey;
  }

  const parsedMs = parseStrictIsoTimestamp(dueDate);
  if (parsedMs === null) return false;
  const dueKey = vietnamDateKey(parsedMs);
  return dueKey !== null && dueKey < todayKey;
}

/** Formats compact Vietnamese summary counts (e.g. "2 việc · 1 quyết định") for a collapsed prep card header (#9717/#10616/#11364). */
export function formatPrepSummaryCounts(prep: Pick<HomeAgendaPrep, 'openActions' | 'decisions'>): string {
  if (!isRecord(prep)) return '';
  let actionCount = 0;
  const openActions = safeArray(safeProp(prep, 'openActions'));
  if (openActions) {
    const len = safeArrayLength(openActions);
    for (let i = 0; i < len && actionCount < MAX_PREP_ACTIONS; i += 1) {
      const action = safeArrayAt(openActions, i);
      if (!isRecord(action)) continue;
      const rawTitle = safeProp(action, 'title');
      if (typeof rawTitle === 'string' && cleanInlineText(rawTitle, MAX_PREP_TEXT_CHARS) !== '') {
        actionCount += 1;
      }
    }
  }
  let decisionCount = 0;
  const decisions = safeArray(safeProp(prep, 'decisions'));
  if (decisions) {
    const len = safeArrayLength(decisions);
    for (let i = 0; i < len && decisionCount < MAX_PREP_DECISIONS; i += 1) {
      const decision = safeArrayAt(decisions, i);
      if (typeof decision === 'string' && cleanInlineText(decision, MAX_PREP_TEXT_CHARS) !== '') {
        decisionCount += 1;
      }
    }
  }
  const parts: string[] = [];
  if (actionCount > 0) parts.push(`${actionCount} việc`);
  if (decisionCount > 0) parts.push(`${decisionCount} quyết định`);
  return parts.join(' · ');
}

function formatVietnamDisplayDate(raw: string): string {
  const dayKey = parseStrictIsoDay(raw);
  if (dayKey !== null) {
    const [y, m, d] = dayKey.split('-');
    return `${d}/${m}/${y}`;
  }
  const parsedMs = parseStrictIsoTimestamp(raw);
  if (parsedMs === null) return '';
  const vnKey = vietnamDateKey(parsedMs);
  if (!vnKey) return '';
  const [y, m, d] = vnKey.split('-');
  return `${d}/${m}/${y}`;
}

// Preserves caller-provided overdue when dueDate is missing/invalid or nowMs is non-finite (#10178/#10616).
function resolvePrepActionOverdue(
  dueDate: string | null | undefined,
  existingOverdue: boolean | undefined,
  nowMs: number | undefined,
): boolean {
  if (isValidClockMs(nowMs) && isValidStrictIsoDateOrTimestamp(dueDate)) {
    return isPrepActionOverdue(dueDate, nowMs);
  }
  return existingOverdue === true;
}

function clonePrepSafely(prep: Record<string, unknown>, openActions: HomeAgendaPrepActionItem[]): HomeAgendaPrep {
  const rawAgendaId = safeProp(prep, 'agendaId');
  const rawPrevId = safeProp(prep, 'previousMeetingId');
  const rawPrevTitle = safeProp(prep, 'previousMeetingTitle');
  const rawPrevDate = safeProp(prep, 'previousMeetingDate');
  const rawDecisions = safeArray(safeProp(prep, 'decisions'));
  const decisions: string[] = [];
  if (rawDecisions) {
    const len = safeArrayLength(rawDecisions);
    for (let i = 0; i < len; i += 1) {
      const entry = safeArrayAt(rawDecisions, i);
      if (typeof entry === 'string') decisions.push(entry);
    }
  }
  return {
    agendaId: typeof rawAgendaId === 'string' ? rawAgendaId : '',
    previousMeetingId: typeof rawPrevId === 'string' ? rawPrevId : '',
    previousMeetingTitle: typeof rawPrevTitle === 'string' ? rawPrevTitle : '',
    previousMeetingDate: typeof rawPrevDate === 'string' ? rawPrevDate : '',
    decisions,
    openActions,
  };
}

function recomputePrepOverdue(prep: HomeAgendaPrep, nowMs: number): HomeAgendaPrep {
  if (!isRecord(prep)) return prep;
  const openActionsProp = tryProp(prep, 'openActions');
  if (!openActionsProp.ok) {
    return clonePrepSafely(prep, []);
  }
  const rawActions = safeArray(openActionsProp.value);
  if (!rawActions) {
    return clonePrepSafely(prep, []);
  }
  const len = safeArrayLength(rawActions);
  if (len === 0) return prep;

  const hasValidNow = isValidClockMs(nowMs);
  let nextActions: HomeAgendaPrepActionItem[] | null = null;
  const validPrefix: HomeAgendaPrepActionItem[] = [];

  for (let i = 0; i < len; i += 1) {
    const action = safeArrayAt(rawActions, i);
    if (!isRecord(action)) {
      if (!nextActions) {
        nextActions = validPrefix.slice();
      }
      continue;
    }

    const titleProp = tryProp(action, 'title');
    const dueDateProp = tryProp(action, 'dueDate');
    const overdueProp = tryProp(action, 'overdue');
    const titleOk = titleProp.ok && typeof titleProp.value === 'string';
    const dueDateOk = dueDateProp.ok && (dueDateProp.value === null || typeof dueDateProp.value === 'string');
    const safeTitle = titleOk ? (titleProp.value as string) : '';
    const safeDueDate = typeof dueDateProp.value === 'string' ? dueDateProp.value : null;
    const prevOverdue = overdueProp.ok && overdueProp.value === true;
    const nextOverdue = hasValidNow ? resolvePrepActionOverdue(safeDueDate, prevOverdue, nowMs) : prevOverdue;

    if (titleOk && dueDateOk && overdueProp.ok && nextOverdue === prevOverdue) {
      const typedAction = action as unknown as HomeAgendaPrepActionItem;
      if (nextActions) {
        nextActions.push(typedAction);
      } else {
        validPrefix.push(typedAction);
      }
      continue;
    }

    if (!nextActions) {
      nextActions = validPrefix.slice();
    }
    nextActions.push({
      title: safeTitle,
      dueDate: safeDueDate,
      ...(nextOverdue ? { overdue: true } : {}),
    });
  }

  if (!nextActions) return prep;
  return clonePrepSafely(prep, nextActions);
}

/**
 * Formats a Pre-Meeting Prep card into clean Vietnamese plain text for 1-click clipboard copy (#9855/#10616/#11364).
 * Scrubs raw UUIDs, deduplicates normalized decision/action lines, marks overdue open actions using Vietnam time (UTC+7),
 * and returns '' when no valid actions or decisions remain.
 */
export function formatHomePrepForCopy(
  prep: HomeAgendaPrep,
  nowMs: number | undefined = undefined,
): string {
  if (!isRecord(prep)) return '';

  const actionLines: string[] = [];
  const seenActionLines = new Set<string>();
  const rawActions = safeArray(safeProp(prep, 'openActions'));
  if (rawActions) {
    const len = safeArrayLength(rawActions);
    for (let i = 0; i < len && actionLines.length < MAX_PREP_ACTIONS; i += 1) {
      const action = safeArrayAt(rawActions, i);
      if (!isRecord(action)) continue;
      const actionTitle = cleanPrepCopyText(safeProp(action, 'title'), MAX_PREP_TEXT_CHARS);
      if (!actionTitle) continue;
      const rawDueDate = safeProp(action, 'dueDate');
      const cleanedDueDate =
        typeof rawDueDate === 'string' ? cleanInlineText(rawDueDate, MAX_DUE_DATE_CHARS) : '';
      const validDueDate = isValidStrictIsoDateOrTimestamp(cleanedDueDate) ? cleanedDueDate : null;
      const dueLabel = validDueDate ? formatVietnamDisplayDate(validDueDate) : '';
      const rawOverdue = safeProp(action, 'overdue');
      const overdue = resolvePrepActionOverdue(validDueDate, rawOverdue === true, nowMs);
      const metaParts: string[] = [];
      if (dueLabel) metaParts.push(`Hạn ${dueLabel}`);
      if (overdue) metaParts.push('Quá hạn');
      const line = metaParts.length > 0 ? `- ${actionTitle} (${metaParts.join(', ')})` : `- ${actionTitle}`;
      const dedupeKey = line.toLowerCase();
      if (seenActionLines.has(dedupeKey)) continue;
      seenActionLines.add(dedupeKey);
      actionLines.push(line);
    }
  }

  const decisionLines: string[] = [];
  const seenDecisionLines = new Set<string>();
  const rawDecisions = safeArray(safeProp(prep, 'decisions'));
  if (rawDecisions) {
    const len = safeArrayLength(rawDecisions);
    for (let i = 0; i < len && decisionLines.length < MAX_PREP_DECISIONS; i += 1) {
      const cleaned = cleanPrepCopyText(safeArrayAt(rawDecisions, i), MAX_PREP_TEXT_CHARS);
      if (cleaned === '') continue;
      const line = `- ${cleaned}`;
      const dedupeKey = line.toLowerCase();
      if (seenDecisionLines.has(dedupeKey)) continue;
      seenDecisionLines.add(dedupeKey);
      decisionLines.push(line);
    }
  }

  if (actionLines.length === 0 && decisionLines.length === 0) return '';

  const title = cleanPrepCopyText(safeProp(prep, 'previousMeetingTitle'), MAX_PREP_TEXT_CHARS) || DEFAULT_RECENT_TITLE;
  const rawPrevDate = safeProp(prep, 'previousMeetingDate');
  const cleanedPrevDate =
    typeof rawPrevDate === 'string'
      ? cleanInlineText(rawPrevDate, MAX_DATE_STR_CHARS)
      : '';
  const prevDate = cleanedPrevDate ? formatVietnamDisplayDate(cleanedPrevDate) : '';
  const sections: string[] = [prevDate ? `Chuẩn bị họp: ${title} (${prevDate})` : `Chuẩn bị họp: ${title}`];

  if (actionLines.length > 0) {
    sections.push(`Việc còn dở:\n${actionLines.join('\n')}`);
  }
  if (decisionLines.length > 0) {
    sections.push(`Quyết định buổi trước:\n${decisionLines.join('\n')}`);
  }

  return sections.join('\n\n');
}

/** Maps a keyboard digit key ('1'..'4') to the matching Home recent-meeting filter pill (#9855). */
export function resolveHomeRecentFilterKey(key: string): HomeRecentFilterId | null {
  if (key === '1') return 'all';
  if (key === '2') return 'ready';
  if (key === '3') return 'processing';
  if (key === '4') return 'error';
  return null;
}

/** Re-evaluates countdown, imminent, and prep overdue flags for upcoming events at a given timestamp without IPC (#9855/#10178/#11364). */
export function recomputeUpcomingEventCountdowns(
  events: readonly HomeUpcomingEvent[],
  nowMs: number,
): HomeUpcomingEvent[] {
  const arr = safeArray(events);
  if (!arr) return [];
  const hasValidNow = isValidClockMs(nowMs);
  const out: HomeUpcomingEvent[] = [];
  const len = safeArrayLength(arr);
  for (let i = 0; i < len && out.length < MAX_HOME_UPCOMING_EVENTS; i += 1) {
    const event = safeArrayAt(arr, i);
    if (!isRecord(event)) continue;
    const rawId = safeProp(event, 'id');
    const id = typeof rawId === 'string' ? rawId : '';
    const rawTitle = safeProp(event, 'title');
    const title = typeof rawTitle === 'string' ? rawTitle : DEFAULT_UPCOMING_TITLE;
    const rawStartsAt = safeProp(event, 'startsAt');
    const startsAt = typeof rawStartsAt === 'string' ? rawStartsAt : '';
    const rawEndsAt = safeProp(event, 'endsAt');
    const endsAt = typeof rawEndsAt === 'string' ? rawEndsAt : '';
    const rawJoinHost = safeProp(event, 'joinHost');
    const joinHost = typeof rawJoinHost === 'string' ? rawJoinHost : null;
    const rawImminent = safeProp(event, 'imminent');
    const rawCountdown = safeProp(event, 'countdown');
    const rawPrep = safeProp(event, 'prep');

    const imminent = hasValidNow ? isImminent(startsAt, nowMs) : rawImminent === true;
    const countdown = hasValidNow
      ? formatUpcomingCountdown(startsAt, endsAt, nowMs)
      : sanitizeUpcomingCountdown(rawCountdown);
    const prep = isRecord(rawPrep)
      ? recomputePrepOverdue(rawPrep as unknown as HomeAgendaPrep, nowMs)
      : undefined;
    out.push({
      id,
      title,
      startsAt,
      endsAt,
      joinHost,
      ...(imminent ? { imminent: true } : {}),
      ...(countdown ? { countdown } : {}),
      ...(prep ? { prep } : {}),
    });
  }
  return out;
}

function isImminentMs(startsAtMs: number | null, nowMs: number | undefined): boolean {
  if (!isValidClockMs(nowMs) || startsAtMs === null) return false;
  const deltaMs = startsAtMs - nowMs;
  return Number.isFinite(deltaMs) && deltaMs <= IMMINENT_BEFORE_MS && deltaMs >= -IMMINENT_AFTER_MS;
}

function isImminent(startsAt: string, nowMs: number | undefined): boolean {
  if (!isValidClockMs(nowMs) || typeof startsAt !== 'string' || startsAt.length === 0) {
    return false;
  }
  return isImminentMs(parseStrictIsoTimestamp(startsAt), nowMs);
}

function formatUpcomingCountdownFromMs(
  startsAtMs: number | null,
  endsAtMs: number | null,
  nowMs: number | undefined,
): HomeUpcomingCountdown | null {
  if (!isValidClockMs(nowMs) || startsAtMs === null) return null;
  const hasValidEnd = endsAtMs !== null && endsAtMs > startsAtMs;

  if (nowMs >= startsAtMs) {
    if (hasValidEnd && nowMs < endsAtMs) {
      return { kind: 'in-progress', label: 'Đang diễn ra', tone: 'ok' };
    }
    return null;
  }

  const deltaMs = startsAtMs - nowMs;
  if (!Number.isFinite(deltaMs) || deltaMs <= 0) return null;
  if (deltaMs < MINUTE_MS) {
    return { kind: 'imminent', label: 'Sắp bắt đầu', tone: 'warn' };
  }

  const minutes = Math.min(MAX_COUNTDOWN_MINUTES, Math.ceil(deltaMs / MINUTE_MS));
  const label =
    minutes < 60
      ? `Còn ${minutes} phút`
      : minutes % 60 === 0
        ? `Còn ${Math.floor(minutes / 60)} giờ`
        : `Còn ${Math.floor(minutes / 60)} giờ ${minutes % 60} phút`;

  if (deltaMs <= IMMINENT_BEFORE_MS) {
    return { kind: 'imminent', label, tone: 'warn' };
  }
  return { kind: 'upcoming', label, tone: 'info' };
}

/**
 * Formats a deterministic countdown badge for an upcoming or active calendar event:
 * - Started and not yet ended -> "Đang diễn ra" (ok)
 * - Starting in under 1 minute -> "Sắp bắt đầu" (warn)
 * - Starting in 1 to 5 minutes -> "Còn X phút" (warn)
 * - Starting in more than 5 minutes -> "Còn X phút" or "Còn X giờ ..." (info, clamped to finite safe bounds)
 * - Already ended or invalid timestamps -> null
 */
export function formatUpcomingCountdown(
  startsAt: string,
  endsAt: string,
  nowMs: number | undefined,
): HomeUpcomingCountdown | null {
  if (!isValidClockMs(nowMs) || typeof startsAt !== 'string' || startsAt.length === 0) {
    return null;
  }
  const startsAtMs = parseStrictIsoTimestamp(startsAt);
  if (startsAtMs === null) return null;
  const endsAtMs = typeof endsAt === 'string' && endsAt.length > 0 ? parseStrictIsoTimestamp(endsAt) : null;
  return formatUpcomingCountdownFromMs(startsAtMs, endsAtMs, nowMs);
}

function sanitizeUpcomingCountdown(raw: unknown): HomeUpcomingCountdown | null {
  if (!isRecord(raw)) return null;
  const kind = safeProp(raw, 'kind');
  const tone = safeProp(raw, 'tone');
  if (typeof kind !== 'string' || !VALID_COUNTDOWN_KINDS.has(kind)) return null;
  if (typeof tone !== 'string' || !VALID_COUNTDOWN_TONES.has(tone)) return null;
  const rawLabel = safeProp(raw, 'label');
  const label = typeof rawLabel === 'string' ? cleanInlineText(rawLabel, MAX_COUNTDOWN_LABEL_CHARS) : '';
  if (!label) return null;
  return {
    kind: kind as HomeUpcomingCountdownKind,
    label,
    tone: tone as HomeUpcomingCountdown['tone'],
  };
}

/** Maps a recent meeting server status into one of the three Home filter status buckets. */
export function categorizeHomeRecentStatus(status: HomeRecentMeetingStatus | undefined): HomeRecentStatusBucket {
  if (status === 'completed') return 'ready';
  if (status === 'error') return 'error';
  return 'processing';
}

/** Counts recent meetings across All, Ready, Processing (including uploaded), and Error buckets. */
export function countHomeRecentMeetings(meetings: readonly Pick<HomeRecentMeeting, 'status'>[]): HomeRecentStatusCounts {
  const counts: HomeRecentStatusCounts = {
    all: 0,
    ready: 0,
    processing: 0,
    error: 0,
  };
  const arr = safeArray(meetings);
  if (!arr) return counts;
  const len = safeArrayLength(arr);
  for (let i = 0; i < len; i += 1) {
    const item = safeArrayAt(arr, i);
    if (!isRecord(item)) continue;
    const rawStatus = safeProp(item, 'status');
    const bucket = categorizeHomeRecentStatus(
      typeof rawStatus === 'string' ? (rawStatus as HomeRecentMeetingStatus) : undefined,
    );
    counts.all += 1;
    counts[bucket] += 1;
  }
  return counts;
}

/** Filters recent meetings by the selected Home triage status filter. */
export function filterHomeRecentMeetings<T extends Pick<HomeRecentMeeting, 'status'>>(
  meetings: readonly T[],
  filter: HomeRecentFilterId,
): T[] {
  const arr = safeArray(meetings);
  if (!arr) return [];
  const out: T[] = [];
  const len = safeArrayLength(arr);
  for (let i = 0; i < len; i += 1) {
    const item = safeArrayAt(arr, i);
    if (!isRecord(item)) continue;
    if (filter === 'all') {
      out.push(item as unknown as T);
      continue;
    }
    const rawStatus = safeProp(item, 'status');
    const bucket = categorizeHomeRecentStatus(
      typeof rawStatus === 'string' ? (rawStatus as HomeRecentMeetingStatus) : undefined,
    );
    if (bucket === filter) out.push(item as unknown as T);
  }
  return out;
}

function sanitizeDetectedMeeting(raw: unknown): HomeDetectedMeeting | null {
  if (!isRecord(raw)) return null;
  const rawPid = safeProp(raw, 'pid');
  if (typeof rawPid !== 'number' || !Number.isInteger(rawPid) || rawPid < 1 || rawPid > 0xffffffff) return null;
  const rawKey = safeProp(raw, 'key');
  const key = typeof rawKey === 'string' ? cleanInlineText(rawKey, 64) : '';
  if (!key) return null;
  const rawAppName = safeProp(raw, 'appName');
  const appName = typeof rawAppName === 'string' ? cleanInlineText(rawAppName, 80) : '';
  if (!appName) return null;
  const rawLabel = safeProp(raw, 'label');
  const label = (typeof rawLabel === 'string' ? cleanInlineText(rawLabel, 120) : '') || appName;
  const activeCall = safeProp(raw, 'activeCall') === true;
  return {
    key,
    pid: rawPid,
    appName,
    label,
    activeCall,
  };
}

function sanitizeMacPermissions(raw: unknown): HomeMacPermissions | null {
  if (!isRecord(raw)) return null;
  const rawMic = safeProp(raw, 'microphone');
  const rawCoreAudio = safeProp(raw, 'coreAudioSupported');
  const rawHelper = safeProp(raw, 'helperInstalled');
  const hasValidShape =
    typeof rawMic === 'string' || typeof rawCoreAudio === 'boolean' || typeof rawHelper === 'boolean';
  if (!hasValidShape) return null;
  const microphone: MacMicAccessStatus =
    typeof rawMic === 'string' && VALID_MAC_MIC_STATUSES.has(rawMic) ? (rawMic as MacMicAccessStatus) : 'unknown';
  return {
    microphone,
    coreAudioSupported: rawCoreAudio === true,
    helperInstalled: rawHelper === true,
  };
}

function sanitizeAgendaPrep(
  items: unknown,
  nowMs: number | undefined,
  allowedAgendaIds?: ReadonlySet<string>,
): Map<string, HomeAgendaPrep> {
  const out = new Map<string, HomeAgendaPrep>();
  const maxItems = allowedAgendaIds
    ? Math.min(MAX_HOME_UPCOMING_EVENTS, allowedAgendaIds.size)
    : MAX_HOME_UPCOMING_EVENTS;
  const arr = safeArray(items);
  if (!arr || maxItems <= 0) return out;
  const len = safeArrayLength(arr);
  for (let i = 0; i < len && out.size < maxItems; i += 1) {
    const item = safeArrayAt(arr, i);
    if (!isRecord(item)) continue;
    const rawAgendaId = safeProp(item, 'agendaId');
    const rawPrevId = safeProp(item, 'previousMeetingId');
    if (typeof rawAgendaId !== 'string' || typeof rawPrevId !== 'string') continue;
    const agendaId = rawAgendaId.trim().toLowerCase();
    if (allowedAgendaIds && !allowedAgendaIds.has(agendaId)) continue;
    const previousMeetingId = rawPrevId.trim().toLowerCase();
    if (!UUID_RE.test(agendaId) || !UUID_RE.test(previousMeetingId) || out.has(agendaId)) continue;
    const rawPrevTitle = safeProp(item, 'previousMeetingTitle');
    const previousMeetingTitle =
      typeof rawPrevTitle === 'string'
        ? cleanInlineText(rawPrevTitle, MAX_PREP_TEXT_CHARS)
        : '';
    if (previousMeetingTitle === '') continue;
    const rawPrevDate = safeProp(item, 'previousMeetingDate');
    const cleanedPrevDate =
      typeof rawPrevDate === 'string'
        ? cleanInlineText(rawPrevDate, MAX_DATE_STR_CHARS)
        : '';
    const previousMeetingDate = isValidStrictIsoDateOrTimestamp(cleanedPrevDate) ? cleanedPrevDate : '';
    const decisions: string[] = [];
    const rawDecisions = safeArray(safeProp(item, 'decisions'));
    if (rawDecisions) {
      const dLen = safeArrayLength(rawDecisions);
      for (let j = 0; j < dLen && decisions.length < MAX_PREP_DECISIONS; j += 1) {
        const d = safeArrayAt(rawDecisions, j);
        if (typeof d !== 'string') continue;
        const cleaned = cleanInlineText(d, MAX_PREP_TEXT_CHARS);
        if (cleaned !== '') decisions.push(cleaned);
      }
    }
    const openActions: HomeAgendaPrepActionItem[] = [];
    const rawActions = safeArray(safeProp(item, 'openActions'));
    if (rawActions) {
      const aLen = safeArrayLength(rawActions);
      for (let j = 0; j < aLen && openActions.length < MAX_PREP_ACTIONS; j += 1) {
        const a = safeArrayAt(rawActions, j);
        if (!isRecord(a)) continue;
        const rawTitle = safeProp(a, 'title');
        if (typeof rawTitle !== 'string') continue;
        const title = cleanInlineText(rawTitle, MAX_PREP_TEXT_CHARS);
        if (title === '') continue;
        const rawDueDate = safeProp(a, 'dueDate');
        const cleanedDueDate = typeof rawDueDate === 'string' ? cleanInlineText(rawDueDate, MAX_DUE_DATE_CHARS) : '';
        const dueDate = isValidStrictIsoDateOrTimestamp(cleanedDueDate) ? cleanedDueDate : null;
        const rawOverdue = safeProp(a, 'overdue');
        const overdue = resolvePrepActionOverdue(dueDate, rawOverdue === true, nowMs);
        openActions.push({ title, dueDate, ...(overdue ? { overdue: true } : {}) });
      }
    }
    if (decisions.length === 0 && openActions.length === 0) continue;
    out.set(agendaId, {
      agendaId,
      previousMeetingId,
      previousMeetingTitle,
      previousMeetingDate,
      decisions,
      openActions,
    });
  }
  return out;
}

function sanitizeUpcomingEvents(
  events: unknown,
  nowMs: number | undefined,
): HomeUpcomingEvent[] {
  const arr = safeArray(events);
  if (!arr) return [];
  const hasNow = isValidClockMs(nowMs);
  const out: HomeUpcomingEvent[] = [];
  const seenIds = new Set<string>();
  const len = safeArrayLength(arr);
  for (let i = 0; i < len && out.length < MAX_HOME_UPCOMING_EVENTS; i += 1) {
    const event = safeArrayAt(arr, i);
    if (!isRecord(event)) continue;
    const rawId = safeProp(event, 'id');
    if (typeof rawId !== 'string') continue;
    const cleanedId = cleanInlineText(rawId, MAX_EVENT_ID_CHARS);
    if (cleanedId.length === 0) continue;
    const id = UUID_RE.test(cleanedId) ? cleanedId.toLowerCase() : cleanedId;
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    const rawTitle = safeProp(event, 'title');
    const cleanedTitle = typeof rawTitle === 'string' ? cleanInlineText(rawTitle, MAX_EVENT_TITLE_CHARS) : '';
    const title = cleanedTitle.length > 0 ? cleanedTitle : DEFAULT_UPCOMING_TITLE;
    const rawStartsAt = safeProp(event, 'startsAt');
    const cleanedStartsAt =
      typeof rawStartsAt === 'string' ? cleanInlineText(rawStartsAt, MAX_DATE_STR_CHARS) : '';
    const startsAtMs = cleanedStartsAt !== '' ? parseStrictIsoTimestamp(cleanedStartsAt) : null;
    const startsAt = startsAtMs !== null ? cleanedStartsAt : '';
    const rawEndsAt = safeProp(event, 'endsAt');
    const cleanedEndsAt = typeof rawEndsAt === 'string' ? cleanInlineText(rawEndsAt, MAX_DATE_STR_CHARS) : '';
    const endsAtMs = cleanedEndsAt !== '' ? parseStrictIsoTimestamp(cleanedEndsAt) : null;
    const endsAt = endsAtMs !== null ? cleanedEndsAt : '';
    const rawImminent = safeProp(event, 'imminent');
    const imminent = hasNow ? isImminentMs(startsAtMs, nowMs) : rawImminent === true;
    const countdown = hasNow
      ? formatUpcomingCountdownFromMs(startsAtMs, endsAtMs, nowMs)
      : sanitizeUpcomingCountdown(safeProp(event, 'countdown'));
    const rawJoinHost = safeProp(event, 'joinHost');
    const cleanedJoinHost = typeof rawJoinHost === 'string' ? cleanInlineText(rawJoinHost, MAX_JOIN_HOST_CHARS) : '';
    out.push({
      id,
      title,
      startsAt,
      endsAt,
      joinHost: cleanedJoinHost.length > 0 ? cleanedJoinHost : null,
      ...(imminent ? { imminent: true } : {}),
      ...(countdown ? { countdown } : {}),
    });
  }
  return out;
}

function sanitizeRecentMeetings(meetings: unknown): HomeSanitizedRecentMeeting[] {
  const arr = safeArray(meetings);
  if (!arr) return [];
  const out: HomeSanitizedRecentMeeting[] = [];
  const seen = new Set<string>();
  const len = safeArrayLength(arr);
  for (let i = 0; i < len && out.length < MAX_HOME_RECENT_MEETINGS; i += 1) {
    const item = safeArrayAt(arr, i);
    if (!isRecord(item)) continue;
    const rawMeetingId = safeProp(item, 'meetingId');
    if (typeof rawMeetingId !== 'string') continue;
    const meetingId = rawMeetingId.trim().toLowerCase();
    if (!UUID_RE.test(meetingId) || seen.has(meetingId)) continue;
    seen.add(meetingId);
    const rawTitle = safeProp(item, 'title');
    const cleanedTitle = typeof rawTitle === 'string' ? cleanInlineText(rawTitle, MAX_EVENT_TITLE_CHARS) : '';
    const title = cleanedTitle.length > 0 ? cleanedTitle : DEFAULT_RECENT_TITLE;
    const rawRecordedAt = safeProp(item, 'recordedAtMs');
    const recordedAtMs =
      typeof rawRecordedAt === 'number' && Number.isFinite(rawRecordedAt) && rawRecordedAt > 0
        ? Math.min(MAX_RECORDED_AT_MS, Math.floor(rawRecordedAt))
        : 0;
    const rawLength = safeProp(item, 'lengthSeconds');
    const lengthSeconds =
      typeof rawLength === 'number' && Number.isFinite(rawLength) && rawLength > 0
        ? Math.min(MAX_RECENT_LENGTH_SECONDS, Math.round(rawLength))
        : 0;
    const rawStatus = safeProp(item, 'status');
    const status: HomeRecentMeetingStatus =
      typeof rawStatus === 'string' && VALID_HOME_RECENT_STATUSES.has(rawStatus)
        ? (rawStatus as HomeRecentMeetingStatus)
        : 'uploaded';
    out.push({ meetingId, title, recordedAtMs, lengthSeconds, status });
  }
  return out;
}

export function buildHomeViewState(spec: TraySpec, context: HomeViewContext = {}): HomeViewState {
  const safeSpec = isRecord(spec) ? spec : null;
  const safeContext = isRecord(context) ? context : null;
  const rawIcon = safeSpec ? safeProp(safeSpec, 'icon') : undefined;
  const hasValidIcon = typeof rawIcon === 'string' && VALID_TRAY_ICONS.has(rawIcon);
  const icon: TrayIcon = hasValidIcon ? (rawIcon as TrayIcon) : 'signed-out';
  const isSignedOut = icon === 'signed-out';

  const statusLines: string[] = [];
  const primaryActions: HomeAction[] = [];
  const secondaryActions: HomeAction[] = [];
  const seenActionIds = new Set<TrayItemId>();
  let canRecord = false;

  const rawItems = safeSpec && hasValidIcon ? safeArray(safeProp(safeSpec, 'items')) : null;
  if (rawItems) {
    const len = safeArrayLength(rawItems);
    for (let i = 0; i < len; i += 1) {
      const item = safeArrayAt(rawItems, i);
      if (!isRecord(item)) continue;
      const kind = safeProp(item, 'kind');
      if (kind === 'status') {
        const rawLabel = safeProp(item, 'label');
        const label = typeof rawLabel === 'string' ? cleanInlineText(rawLabel, MAX_STATUS_LINE_CHARS) : '';
        if (label !== '') statusLines.push(label);
        continue;
      }
      if (kind !== 'action') continue;
      const rawId = safeProp(item, 'id');
      if (typeof rawId !== 'string' || !VALID_TRAY_ITEM_IDS.has(rawId)) continue;
      const id = rawId as TrayItemId;
      const rawLabel = safeProp(item, 'label');
      const label = typeof rawLabel === 'string' ? cleanInlineText(rawLabel, MAX_ACTION_LABEL_CHARS) : '';
      if (label === '') continue;
      if (seenActionIds.has(id)) continue;
      seenActionIds.add(id);
      const enabled = safeProp(item, 'enabled') === true;
      if (!isSignedOut && id === 'record' && enabled) canRecord = true;
      const tone: HomeAction['tone'] = DANGER_ACTION_IDS.has(id)
        ? 'danger'
        : PRIMARY_ACTION_IDS.has(id)
          ? 'primary'
          : 'secondary';
      const action: HomeAction = { id, label, enabled, tone };
      if (PRIMARY_ORDER_INDEX.has(id)) {
        primaryActions.push(action);
      } else {
        secondaryActions.push(action);
      }
    }
  }

  primaryActions.sort(
    (a, b) =>
      (PRIMARY_ORDER_INDEX.get(a.id) ?? Number.MAX_SAFE_INTEGER) -
      (PRIMARY_ORDER_INDEX.get(b.id) ?? Number.MAX_SAFE_INTEGER),
  );

  const rawNowMs = safeContext ? safeProp(safeContext, 'nowMs') : undefined;
  const nowMs = typeof rawNowMs === 'number' ? rawNowMs : undefined;
  const agendaEnabled = isSignedOut ? false : Boolean(safeContext && safeProp(safeContext, 'agendaEnabled') === true);
  const upcomingEvents = agendaEnabled
    ? sanitizeUpcomingEvents(safeContext ? safeProp(safeContext, 'upcomingEvents') : undefined, nowMs)
    : [];
  const rawAgendaPrep = agendaEnabled && safeContext ? safeArray(safeProp(safeContext, 'agendaPrep')) : null;
  if (agendaEnabled && upcomingEvents.length > 0 && rawAgendaPrep && safeArrayLength(rawAgendaPrep) > 0) {
    const displayedAgendaIds = new Set<string>();
    for (const ev of upcomingEvents) {
      if (UUID_RE.test(ev.id)) displayedAgendaIds.add(ev.id);
    }
    if (displayedAgendaIds.size > 0) {
      const prepByAgendaId = sanitizeAgendaPrep(rawAgendaPrep, nowMs, displayedAgendaIds);
      for (const ev of upcomingEvents) {
        const prep = prepByAgendaId.get(ev.id);
        if (prep) ev.prep = prep;
      }
    }
  }
  const recentMeetings = isSignedOut
    ? []
    : sanitizeRecentMeetings(safeContext ? safeProp(safeContext, 'recentMeetings') : undefined);
  const recentRefreshing = isSignedOut
    ? false
    : Boolean(safeContext && safeProp(safeContext, 'recentRefreshing') === true);
  const macPermissions = safeContext ? sanitizeMacPermissions(safeProp(safeContext, 'macPermissions')) : null;
  const detectedMeeting =
    isSignedOut || !canRecord
      ? null
      : sanitizeDetectedMeeting(safeContext ? safeProp(safeContext, 'detectedMeeting') : undefined);

  return {
    icon,
    statusLines,
    primaryActions,
    secondaryActions,
    agendaEnabled,
    upcomingEvents,
    recentMeetings,
    recentRefreshing,
    canRecord,
    macPermissions,
    ...(detectedMeeting ? { detectedMeeting } : {}),
  };
}
