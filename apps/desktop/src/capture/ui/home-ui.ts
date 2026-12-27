// SPDX-License-Identifier: AGPL-3.0-only
// Ludy Desktop Home window DOM controller (ludy-desktop://ui/home.html, #8280/#8420/#8536).
import type {
  HomeAction,
  HomeAgendaPrep,
  HomeAgendaPrepActionItem,
  HomeDetectedMeeting,
  HomeMacPermissions,
  HomeRecentFilterId,
  HomeRecentMeeting,
  HomeRecentMeetingStatus,
  HomeRecentStatusBucket,
  HomeRecentStatusCounts,
  HomeSanitizedRecentMeeting,
  HomeUpcomingCountdown,
  HomeUpcomingEvent,
  HomeViewState,
} from './home-model.ts';

type MacSettingsTarget = 'microphone' | 'audio-capture';

interface HomeBridge {
  homeInit(): Promise<HomeViewState | null>;
  homeAction(id: string): Promise<boolean>;
  homeRefreshAgenda(): Promise<unknown>;
  homeRefreshRecent?: () => Promise<unknown>;
  homeRecordEvent(eventId: string): Promise<boolean>;
  homeOpenPrepMeeting?(meetingId: string): Promise<boolean>;
  homeOpenRecentMeeting(meetingId: string): Promise<boolean>;
  homeRefreshPermissions(): Promise<unknown>;
  homeRequestMacMic(): Promise<boolean>;
  homeOpenMacSettings(target: MacSettingsTarget): Promise<boolean>;
  onHomeState(cb: (state: HomeViewState) => void): () => void;
}

const VIETNAM_UTC_OFFSET_MS = 7 * 60 * 60 * 1000;
const ISO_DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATE_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})(?:$|[Tt\s])/;
const ISO_DATE_TIME_PREFIX_RE = /^(\d{4})-(\d{2})-(\d{2})[Tt\s]/;
const ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:[Zz]|([+-])(\d{2}):?(\d{2}))$/;
const MAX_EVENT_TITLE_CHARS = 160;
const MAX_JOIN_HOST_CHARS = 100;
const MAX_COUNTDOWN_LABEL_CHARS = 64;
const MAX_STATUS_LINE_CHARS = 240;
const MAX_ACTION_LABEL_CHARS = 120;
const MAX_PREP_DISPLAY_ITEMS = 3;
const MAX_PREP_TEXT_CHARS = 140;
const MAX_DATE_STR_CHARS = 64;
const MAX_DUE_DATE_CHARS = 32;
const MAX_SHORT_DATE_FALLBACK_CHARS = 16;
export const MAX_RAW_TEXT_SCAN = 16_384;
export const MAX_RENDER_SCAN = 64;
export const MAX_COLLAPSED_AGENDA_IDS = 100;
const DOM_ID_UNSAFE_CHARS_RE = /[^A-Za-z0-9_-]+/g;
const MAX_DOM_ID_SUFFIX_CHARS = 64;
const MAX_SERIALIZE_DEPTH = 16;
const MAX_SERIALIZE_NODES = 2_048;
const DEFAULT_UPCOMING_TITLE = 'Sự kiện lịch';
const DEFAULT_RECENT_TITLE = 'Cuộc họp';
const UPDATER_OFF_PREFIX = 'Tự cập nhật: tắt';
const CONTROL_WHITESPACE_RE = /[\t\n\r\v\f\u0085\u2028\u2029]+/g;
// Strip C0/C1 controls, Unicode format chars (\p{Cf}) except emoji ZWJ (\u200D), Braille blank (U+2800),
// Mongolian Free Variation Selectors (U+180B..U+180D), and invisible filler/tag chars (#11690).
const CONTROL_AND_INVISIBLE_RE =
  /(?:(?!\u200D)[\p{Cc}\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180E\u2800\u3164\uFFA0\uFFF9-\uFFFB\u{E0000}-\u{E007F}])+/gu;
// Preserve ZWJ (\u200D) only inside valid emoji pictographic sequences; strip edge, repeated, and non-emoji ZWJ.
const NON_EMOJI_ZWJ_RE =
  /(?<!\p{Extended_Pictographic}[\p{Emoji_Modifier}\uFE0F]?)\u200D|\u200D(?!\p{Extended_Pictographic})/gu;
const VARIATION_SELECTOR_ONLY_RE = /^(?:[\uFE00-\uFE0F\u{E0100}-\u{E01EF}]|\s)+$/u;
const FALLBACK_CLUSTER_EXTEND_RE = /\p{Mn}|\p{Mc}|\p{Me}|\p{Emoji_Modifier}|[\uFE00-\uFE0F\u{E0100}-\u{E01EF}]|\u200D/u;
const REGIONAL_INDICATOR_RE = /[\u{1F1E6}-\u{1F1FF}]/u;
const MINUTE_MS = 60_000;
const IMMINENT_BEFORE_MS = 5 * 60 * 1000;
const IMMINENT_AFTER_MS = 2 * 60 * 1000;
const MAX_COUNTDOWN_TICK_MS = 2_147_483_647;
export const HOME_COUNTDOWN_TICK_MS = 30_000;

function pad2Local(n: number): string {
  return String(n).padStart(2, '0');
}

/** Deterministic Vietnam UTC+7 clock parts used when Intl/ICU formatting throws. */
function vietnamClockPartsLocal(ms: number): { day: string; month: string; hour: string; minute: string } | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null;
  const vn = new Date(ms + VIETNAM_UTC_OFFSET_MS);
  if (Number.isNaN(vn.getTime())) return null;
  return {
    day: pad2Local(vn.getUTCDate()),
    month: pad2Local(vn.getUTCMonth() + 1),
    hour: pad2Local(vn.getUTCHours()),
    minute: pad2Local(vn.getUTCMinutes()),
  };
}

function isNonBlankDomIdLocal(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && !/\s/.test(value);
}

function safeDomIdSuffixLocal(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const readable = raw.replace(DOM_ID_UNSAFE_CHARS_RE, '-').replace(/^-+|-+$/g, '').slice(0, MAX_DOM_ID_SUFFIX_CHARS);
  if (!readable) return '';
  // Short hash of the raw id keeps ids distinct when sanitizing or truncation would collide (a/b vs a-b).
  let hash = 5381;
  for (let i = 0; i < raw.length; i += 1) hash = ((hash * 33) ^ raw.charCodeAt(i)) >>> 0;
  return `${readable}-${hash.toString(36)}`;
}

const VALID_TRAY_ICONS: ReadonlySet<string> = new Set([
  'signed-out',
  'signed-in',
  'recording',
  'paused',
  'update',
  'error',
]);
const VALID_ACTION_TONES: ReadonlySet<string> = new Set(['primary', 'danger', 'secondary']);
const VALID_COUNTDOWN_KINDS: ReadonlySet<string> = new Set(['in-progress', 'imminent', 'upcoming']);
const VALID_COUNTDOWN_TONES: ReadonlySet<string> = new Set(['ok', 'warn', 'info']);
const VALID_MAC_MIC_STATUSES: ReadonlySet<string> = new Set([
  'granted',
  'denied',
  'restricted',
  'not-determined',
  'unknown',
]);

let cachedSegmenterCtor: unknown;
let cachedSegmenter: Intl.Segmenter | null = null;

function getGraphemeSegmenterLocal(): Intl.Segmenter | null {
  const ctor: unknown = typeof Intl !== 'undefined' ? (Intl as { Segmenter?: unknown }).Segmenter : undefined;
  if (typeof ctor !== 'function') return null;
  if (cachedSegmenter !== null && cachedSegmenterCtor === ctor) return cachedSegmenter;
  try {
    const SegmenterCtor = ctor as typeof Intl.Segmenter;
    cachedSegmenter = new SegmenterCtor(undefined, { granularity: 'grapheme' });
    cachedSegmenterCtor = ctor;
    return cachedSegmenter;
  } catch {
    return null;
  }
}

export function safeRead<T>(reader: () => T, fallback: T): T {
  try {
    return reader();
  } catch {
    return fallback;
  }
}

function safeProp(obj: unknown, key: string): unknown {
  if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) return undefined;
  return safeRead(() => (obj as Record<string, unknown>)[key], undefined);
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  return safeRead(() => !Array.isArray(value), false);
}

function safeReadArrayItems(value: unknown, maxScan = MAX_RENDER_SCAN): unknown[] {
  if (!safeRead(() => Array.isArray(value), false)) return [];
  const arr = value as readonly unknown[];
  const rawLen = safeRead(() => arr.length, 0);
  if (typeof rawLen !== 'number' || !Number.isFinite(rawLen) || rawLen <= 0) return [];
  const limit = Math.min(Math.floor(rawLen), maxScan);
  const out: unknown[] = [];
  for (let i = 0; i < limit; i += 1) {
    out.push(safeRead(() => arr[i], undefined));
  }
  return out;
}

function safeFocus(target: { focus?: unknown } | null | undefined): void {
  if (!target || typeof target !== 'object') return;
  const focusFn = safeProp(target, 'focus');
  if (typeof focusFn !== 'function') return;
  try {
    (focusFn as () => void).call(target);
  } catch {
    // Ignore detached or cross-realm focus errors.
  }
}

export function safeStringifyKey(value: unknown): string {
  const ancestors = new Set<object>();
  let remaining = MAX_SERIALIZE_NODES;

  const encode = (current: unknown, depth: number): string => {
    if (remaining <= 0) return '[Truncated]';
    remaining -= 1;

    if (current === null) return 'null';
    const kind = typeof current;
    if (kind === 'undefined') return 'undefined';
    if (kind === 'boolean') return current ? 'true' : 'false';
    if (kind === 'number') {
      if (Number.isNaN(current)) return 'NaN';
      if (current === Number.POSITIVE_INFINITY) return 'Infinity';
      if (current === Number.NEGATIVE_INFINITY) return '-Infinity';
      return Object.is(current, -0) ? '-0' : String(current);
    }
    if (kind === 'bigint') return `BigInt(${(current as bigint).toString()})`;
    if (kind === 'string') return JSON.stringify(sliceUtf16PrefixLocal(current as string, MAX_RAW_TEXT_SCAN));
    if (kind === 'symbol') return `Symbol(${JSON.stringify(safeRead(() => String(current), ''))})`;
    if (kind === 'function') return '[Function]';

    if (depth >= MAX_SERIALIZE_DEPTH) return '[MaxDepth]';
    const obj = current as object;
    if (ancestors.has(obj)) return '[Circular]';
    ancestors.add(obj);
    try {
      const isArr = safeRead(() => Array.isArray(obj), false);
      if (isArr) {
        const arr = obj as readonly unknown[];
        const len = safeRead(() => arr.length, -1);
        if (typeof len !== 'number' || !Number.isFinite(len) || len < 0) return '[UnreadableArray]';
        const capped = Math.min(Math.floor(len), MAX_RENDER_SCAN);
        const parts: string[] = [];
        for (let i = 0; i < capped; i += 1) {
          let item: unknown;
          let ok = true;
          try {
            item = arr[i];
          } catch {
            ok = false;
          }
          parts.push(ok ? encode(item, depth + 1) : '[Throws]');
        }
        if (len > capped) parts.push(`[+${len - capped}]`);
        return `[${parts.join(',')}]`;
      }

      const keys = safeRead(() => Object.keys(obj), null);
      if (keys === null) return '[UnreadableObject]';
      keys.sort();
      const cappedKeys = keys.slice(0, MAX_RENDER_SCAN);
      const entries: string[] = [];
      for (const key of cappedKeys) {
        let propVal: unknown;
        let ok = true;
        try {
          propVal = (obj as Record<string, unknown>)[key];
        } catch {
          ok = false;
        }
        if (ok && propVal === undefined) continue;
        entries.push(`${JSON.stringify(key)}:${ok ? encode(propVal, depth + 1) : '[Throws]'}`);
      }
      if (keys.length > cappedKeys.length) {
        entries.push(`__truncatedKeys:${keys.length - cappedKeys.length}`);
      }
      return `{${entries.join(',')}}`;
    } finally {
      ancestors.delete(obj);
    }
  };

  return safeRead(() => encode(value, 0), '[Unserializable]');
}

// Self-contained Vietnam UTC+7 overdue, prep-copy, sanitization & countdown helpers so home-ui.js has zero runtime imports under ludy-desktop://ui/ (#9717/#9855/#10302/#10743/#11690).
function sliceUtf16PrefixLocal(raw: string, maxUnits: number): string {
  if (raw.length <= maxUnits) return raw;
  let end = maxUnits;
  const lastCode = raw.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    const nextCode = raw.charCodeAt(end);
    if (nextCode >= 0xdc00 && nextCode <= 0xdfff) {
      end -= 1;
    }
  }
  return raw.slice(0, end);
}

function stripLoneSurrogatesLocal(raw: string): string {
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

function countCodePointsLocal(text: string): number {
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

function truncateGraphemeSafeLocal(normalized: string, limit: number): string {
  if (normalized.length === 0 || limit <= 0) return '';
  if (normalized.length <= limit) return normalized;

  const segmenter = getGraphemeSegmenterLocal();
  if (segmenter) {
    try {
      let out = '';
      let used = 0;
      let truncated = false;
      for (const { segment } of segmenter.segment(normalized)) {
        const remaining = limit - used;
        if (segment.length > remaining * 2) {
          truncated = true;
          break;
        }
        const segCp = countCodePointsLocal(segment);
        if (segCp > remaining) {
          truncated = true;
          break;
        }
        out += segment;
        used += segCp;
      }
      if (!truncated) return normalized;
      const finalText = stripLoneSurrogatesLocal(out).replace(NON_EMOJI_ZWJ_RE, '').trim();
      return finalText.length === 0 || VARIATION_SELECTOR_ONLY_RE.test(finalText) ? '' : finalText;
    } catch {
      // Fall through to cluster-aware code-point fallback if Intl.Segmenter.segment throws.
    }
  }

  const codePoints = Array.from(normalized);
  if (codePoints.length <= limit) return normalized;
  let out = '';
  let used = 0;
  let i = 0;
  while (i < codePoints.length) {
    const first = codePoints[i];
    if (first === undefined) break;
    let end = i + 1;
    if (REGIONAL_INDICATOR_RE.test(first)) {
      const next = codePoints[end];
      if (next !== undefined && REGIONAL_INDICATOR_RE.test(next)) {
        end += 1;
      }
    }
    while (end < codePoints.length) {
      const next = codePoints[end];
      if (next === undefined || !FALLBACK_CLUSTER_EXTEND_RE.test(next)) break;
      end += 1;
      if (next === '\u200D' && end < codePoints.length) {
        end += 1;
      }
    }
    const clusterLen = end - i;
    if (used + clusterLen > limit) break;
    for (let j = i; j < end; j += 1) {
      out += codePoints[j] ?? '';
    }
    used += clusterLen;
    i = end;
  }
  const finalText = stripLoneSurrogatesLocal(out).replace(NON_EMOJI_ZWJ_RE, '').trim();
  return finalText.length === 0 || VARIATION_SELECTOR_ONLY_RE.test(finalText) ? '' : finalText;
}

export function cleanInlineTextLocal(raw: string, max: number): string {
  if (typeof raw !== 'string' || typeof max !== 'number' || !Number.isFinite(max) || max <= 0) return '';
  const limit = Math.floor(max);
  if (limit <= 0) return '';
  const boundedRaw = sliceUtf16PrefixLocal(raw, MAX_RAW_TEXT_SCAN);
  const collapsed = stripLoneSurrogatesLocal(boundedRaw)
    .replace(CONTROL_WHITESPACE_RE, ' ')
    .replace(CONTROL_AND_INVISIBLE_RE, '')
    .replace(NON_EMOJI_ZWJ_RE, '')
    .replace(/\s+/gu, ' ')
    .trim();
  if (collapsed.length === 0 || VARIATION_SELECTOR_ONLY_RE.test(collapsed)) return '';
  const normalized = collapsed.normalize('NFC');
  if (normalized.length === 0 || VARIATION_SELECTOR_ONLY_RE.test(normalized)) return '';
  return truncateGraphemeSafeLocal(normalized, limit);
}

function isValidCalendarDateLocal(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 100 || month < 1 || month > 12 || day < 1) return false;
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

export function parseStrictIsoMsLocal(raw: string): number | null {
  if (typeof raw !== 'string') return null;
  const cleaned = cleanInlineTextLocal(raw, MAX_DATE_STR_CHARS);
  if (cleaned.length === 0) return null;
  const match = ISO_TIMESTAMP_RE.exec(cleaned);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!isValidCalendarDateLocal(year, month, day)) return null;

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
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second, ms) - offsetMs;
  return Number.isFinite(utcMs) ? utcMs : null;
}

/** Drops non-actionable updater-off developer lines from the Home status list when other status info exists. */
export function visibleHomeStatusLines(lines: readonly string[]): string[] {
  const rawLines = safeReadArrayItems(lines, MAX_RENDER_SCAN);
  if (rawLines.length === 0) return [];
  const cleaned: string[] = [];
  for (const line of rawLines) {
    if (typeof line !== 'string') continue;
    const safe = cleanInlineTextLocal(line, MAX_STATUS_LINE_CHARS);
    if (safe !== '') cleaned.push(safe);
  }
  const filtered = cleaned.filter((line) => !line.startsWith(UPDATER_OFF_PREFIX));
  return filtered.length > 0 ? filtered : cleaned;
}

export interface HomeDomElements {
  readonly dot: { dataset: Record<string, string | undefined> } | null;
  readonly statusSection: { setAttribute(name: string, value: string): void } | null;
  readonly statusList: HTMLElement;
  readonly primaryBox: HTMLElement;
  readonly secondaryBox: HTMLElement;
  readonly upcomingSection?: HTMLElement | null;
  readonly upcomingList?: HTMLElement | null;
  readonly upcomingEmpty?: HTMLElement | null;
  readonly recentSection?: HTMLElement | null;
  readonly recentFilters?: HTMLElement | null;
  readonly recentList?: HTMLElement | null;
  readonly recentEmpty?: HTMLElement | null;
  readonly recentRefreshBtn?: HTMLButtonElement | null;
  readonly macPermsSection?: HTMLElement | null;
  readonly macPermsList?: HTMLElement | null;
  readonly detectedSection?: HTMLElement | null;
  readonly detectedTitle?: HTMLElement | null;
  readonly detectedBadge?: HTMLElement | null;
  readonly detectedDetail?: HTMLElement | null;
  readonly detectedRecordBtn?: HTMLButtonElement | null;
  readonly detectedSnoozeBtn?: HTMLButtonElement | null;
}

export interface HomeCallbacks {
  onAction: (id: string) => void;
  /** Called once when the account disconnects or the signed-in org switches, so callers drop stale per-session state. */
  onSessionReset?: () => void;
  onRecordEvent?: (eventId: string) => void;
  onOpenPrepMeeting?: (meetingId: string) => void;
  onCopyPrep?: (text: string) => Promise<void>;
  onOpenRecentMeeting?: (meetingId: string) => void;
  onRequestMacMic?: () => void;
  onOpenMacSettings?: (target: MacSettingsTarget) => void;
}

function formatClock(iso: string): string {
  const ms = parseStrictIsoMsLocal(iso);
  if (ms === null) return '';
  try {
    return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    const parts = vietnamClockPartsLocal(ms);
    return parts ? `${parts.hour}:${parts.minute}` : '';
  }
}

function formatEventMeta(event: HomeUpcomingEvent): string {
  const start = formatClock(event.startsAt);
  const end = formatClock(event.endsAt);
  const timeRange = start && end ? `${start} - ${end}` : start || end;
  const joinHost =
    typeof event.joinHost === 'string' ? cleanInlineTextLocal(event.joinHost, MAX_JOIN_HOST_CHARS) : '';
  if (timeRange && joinHost) return `${timeRange} • ${joinHost}`;
  return timeRange || joinHost || '';
}

export function formatDurationVi(lengthSeconds: number): string {
  if (typeof lengthSeconds !== 'number' || !Number.isFinite(lengthSeconds) || lengthSeconds <= 0) return '';
  const roundedSeconds = Math.round(lengthSeconds);
  if (roundedSeconds <= 0) return '';
  if (roundedSeconds < 60) return `${roundedSeconds} giây`;
  const mins = Math.round(roundedSeconds / 60);
  if (mins < 60) return `${mins} phút`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours} giờ ${remMins} phút` : `${hours} giờ`;
}

function formatRecentMeta(item: HomeRecentMeeting): string {
  const parts: string[] = [];
  if (typeof item.recordedAtMs === 'number' && Number.isFinite(item.recordedAtMs) && item.recordedAtMs > 0) {
    const date = new Date(item.recordedAtMs);
    if (!Number.isNaN(date.getTime())) {
      let formatted = '';
      try {
        formatted = date.toLocaleString([], {
          day: '2-digit',
          month: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
        });
      } catch {
        const vn = vietnamClockPartsLocal(item.recordedAtMs);
        formatted = vn ? `${vn.day}/${vn.month} ${vn.hour}:${vn.minute}` : '';
      }
      if (formatted) parts.push(formatted);
    }
  }
  const duration = formatDurationVi(item.lengthSeconds);
  if (duration) parts.push(duration);
  return parts.join(' • ');
}

function renderButtons(
  container: HTMLElement,
  items: readonly HomeAction[],
  onAction: (id: string) => void,
  prevKey: string | null,
  doc: Pick<Document, 'createElement' | 'activeElement'>,
): string {
  const safeItems = Array.isArray(items) ? items.slice(0, MAX_RENDER_SCAN) : [];
  const nextKey = safeStringifyKey(safeItems);
  if (nextKey === prevKey) return prevKey;

  const active = safeRead(
    () => doc.activeElement as (HTMLElement & { dataset?: Record<string, string | undefined> }) | null,
    null,
  );
  const focusedActionId =
    active && safeRead(() => container.contains(active), false)
      ? safeRead(() => active.dataset?.actionId ?? null, null)
      : null;

  container.textContent = '';
  let refocusTarget: HTMLButtonElement | null = null;
  for (const item of safeItems) {
    if (!item || typeof item !== 'object') continue;
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.textContent = cleanInlineTextLocal(item.label, MAX_ACTION_LABEL_CHARS);
    btn.disabled = !item.enabled;
    btn.dataset.actionId = item.id;
    if (item.tone === 'primary') btn.className = 'primary';
    else if (item.tone === 'danger') btn.className = 'stop';
    btn.addEventListener('click', () => {
      onAction(item.id);
    });
    container.appendChild(btn);
    if (focusedActionId !== null && item.id === focusedActionId && item.enabled) {
      refocusTarget = btn;
    }
  }
  container.classList.toggle('hidden', safeItems.length === 0);
  safeFocus(refocusTarget);
  return nextKey;
}

function vietnamDateKeyLocal(nowMs: number): string | null {
  if (!Number.isFinite(nowMs)) return null;
  const vn = new Date(nowMs + VIETNAM_UTC_OFFSET_MS);
  if (Number.isNaN(vn.getTime())) return null;
  const y = String(vn.getUTCFullYear()).padStart(4, '0');
  const m = String(vn.getUTCMonth() + 1).padStart(2, '0');
  const d = String(vn.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function isPrepActionOverdueLocal(dueDate: string | null | undefined, nowMs: number | undefined): boolean {
  if (!dueDate || nowMs === undefined || !Number.isFinite(nowMs)) return false;
  const todayKey = vietnamDateKeyLocal(nowMs);
  if (!todayKey) return false;
  const trimmed = cleanInlineTextLocal(dueDate, MAX_DATE_STR_CHARS);
  if (!trimmed) return false;

  const ymd = ISO_DATE_ONLY_RE.exec(trimmed);
  if (ymd) {
    const year = Number(ymd[1]);
    const month = Number(ymd[2]);
    const day = Number(ymd[3]);
    if (!isValidCalendarDateLocal(year, month, day)) {
      return false;
    }
    return trimmed < todayKey;
  }

  const parsedMs = parseStrictIsoMsLocal(trimmed);
  if (parsedMs === null) return false;
  const dueKey = vietnamDateKeyLocal(parsedMs);
  return dueKey !== null && dueKey < todayKey;
}

function formatVietnamDisplayDateLocal(raw: string): string {
  const trimmed = cleanInlineTextLocal(raw, MAX_DATE_STR_CHARS);
  if (!trimmed) return '';
  const ymd = ISO_DATE_ONLY_RE.exec(trimmed);
  if (ymd) {
    const year = Number(ymd[1]);
    const month = Number(ymd[2]);
    const day = Number(ymd[3]);
    return isValidCalendarDateLocal(year, month, day) ? `${ymd[3]}/${ymd[2]}/${ymd[1]}` : '';
  }
  const parsedMs = parseStrictIsoMsLocal(trimmed);
  if (parsedMs === null) return '';
  const vnKey = vietnamDateKeyLocal(parsedMs);
  if (!vnKey) return '';
  const [y, m, d] = vnKey.split('-');
  return `${d}/${m}/${y}`;
}

function isPrepActionOverdueForUi(
  action: Pick<HomeAgendaPrepActionItem, 'dueDate' | 'overdue'>,
  nowMs: number | undefined,
): boolean {
  return action.overdue === true || isPrepActionOverdueLocal(action.dueDate, nowMs);
}

function formatHomePrepForCopyLocal(prep: HomeAgendaPrep, nowMs: number | undefined): string {
  const title = cleanInlineTextLocal(prep.previousMeetingTitle, MAX_PREP_TEXT_CHARS) || 'Cuộc họp';
  const cleanedPrevDate =
    typeof prep.previousMeetingDate === 'string'
      ? cleanInlineTextLocal(prep.previousMeetingDate, MAX_DATE_STR_CHARS)
      : '';
  const prevDate = cleanedPrevDate ? formatVietnamDisplayDateLocal(cleanedPrevDate) : '';
  const sections: string[] = [prevDate ? `Chuẩn bị họp: ${title} (${prevDate})` : `Chuẩn bị họp: ${title}`];

  const actionLines: string[] = [];
  for (const action of safeReadArrayItems(safeProp(prep, 'openActions'), MAX_RENDER_SCAN)) {
    if (actionLines.length >= MAX_PREP_DISPLAY_ITEMS) break;
    if (!isObjectRecord(action)) continue;
    const rawActionTitle = safeProp(action, 'title');
    if (typeof rawActionTitle !== 'string') continue;
    const actionTitle = cleanInlineTextLocal(rawActionTitle, MAX_PREP_TEXT_CHARS);
    if (!actionTitle) continue;
    const rawDueDate = safeProp(action, 'dueDate');
    const cleanedDueDate =
      typeof rawDueDate === 'string' ? cleanInlineTextLocal(rawDueDate, MAX_DUE_DATE_CHARS) : '';
    const dueLabel = cleanedDueDate ? formatVietnamDisplayDateLocal(cleanedDueDate) : '';
    const rawOverdue = safeProp(action, 'overdue');
    const overdue = isPrepActionOverdueForUi(
      { dueDate: cleanedDueDate || null, overdue: rawOverdue === true },
      nowMs,
    );
    const metaParts: string[] = [];
    if (dueLabel) metaParts.push(`Hạn ${dueLabel}`);
    if (overdue) metaParts.push('Quá hạn');
    actionLines.push(metaParts.length > 0 ? `- ${actionTitle} (${metaParts.join(', ')})` : `- ${actionTitle}`);
  }
  if (actionLines.length > 0) {
    sections.push(`Việc còn dở:\n${actionLines.join('\n')}`);
  }

  const decisionLines: string[] = [];
  for (const d of safeReadArrayItems(safeProp(prep, 'decisions'), MAX_RENDER_SCAN)) {
    if (decisionLines.length >= MAX_PREP_DISPLAY_ITEMS) break;
    if (typeof d !== 'string') continue;
    const cleaned = cleanInlineTextLocal(d, MAX_PREP_TEXT_CHARS);
    if (cleaned !== '') decisionLines.push(`- ${cleaned}`);
  }
  if (decisionLines.length > 0) {
    sections.push(`Quyết định buổi trước:\n${decisionLines.join('\n')}`);
  }

  return sections.join('\n\n');
}

function isImminentLocal(startsAt: string, nowMs: number | undefined): boolean {
  if (nowMs === undefined || !Number.isFinite(nowMs) || typeof startsAt !== 'string' || startsAt.length === 0) {
    return false;
  }
  const startsAtMs = parseStrictIsoMsLocal(startsAt);
  if (startsAtMs === null) return false;
  const deltaMs = startsAtMs - nowMs;
  return deltaMs <= IMMINENT_BEFORE_MS && deltaMs >= -IMMINENT_AFTER_MS;
}

function formatUpcomingCountdownLocal(
  startsAt: string,
  endsAt: string,
  nowMs: number | undefined,
): HomeUpcomingCountdown | null {
  if (nowMs === undefined || !Number.isFinite(nowMs) || typeof startsAt !== 'string' || startsAt.length === 0) {
    return null;
  }
  const startsAtMs = parseStrictIsoMsLocal(startsAt);
  if (startsAtMs === null) return null;
  const endsAtMs = typeof endsAt === 'string' && endsAt.length > 0 ? parseStrictIsoMsLocal(endsAt) : null;
  const hasValidEnd = endsAtMs !== null && endsAtMs > startsAtMs;

  if (nowMs >= startsAtMs) {
    if (hasValidEnd && nowMs < endsAtMs) {
      return { kind: 'in-progress', label: 'Đang diễn ra', tone: 'ok' };
    }
    return null;
  }

  const deltaMs = startsAtMs - nowMs;
  if (deltaMs < MINUTE_MS) {
    return { kind: 'imminent', label: 'Sắp bắt đầu', tone: 'warn' };
  }

  const minutes = Math.ceil(deltaMs / MINUTE_MS);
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

function resolveHomeRecentFilterKeyLocal(key: string): HomeRecentFilterId | null {
  if (key === '1') return 'all';
  if (key === '2') return 'ready';
  if (key === '3') return 'processing';
  if (key === '4') return 'error';
  return null;
}

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as {
    tagName?: unknown;
    isContentEditable?: unknown;
    getAttribute?: unknown;
  };
  if (safeRead(() => el.isContentEditable === true, false)) return true;
  const contentEditable = safeRead(() => {
    const getAttr = el.getAttribute;
    return typeof getAttr === 'function' ? (getAttr as (name: string) => unknown).call(el, 'contenteditable') : null;
  }, null);
  const normalizedCe = typeof contentEditable === 'string' ? contentEditable.toLowerCase() : null;
  if (normalizedCe === '' || normalizedCe === 'true' || normalizedCe === 'plaintext-only') return true;
  const tag = safeRead(() => (typeof el.tagName === 'string' ? el.tagName.toUpperCase() : ''), '');
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

function execCommandCopyFallback(text: string): boolean {
  const doc = (globalThis as { document?: Document }).document;
  if (!doc || typeof doc.createElement !== 'function' || typeof doc.execCommand !== 'function' || !doc.body) {
    return false;
  }
  const prevActive = safeRead(() => doc.activeElement as { focus?: () => void } | null, null);
  const textarea = doc.createElement('textarea');
  textarea.value = text;
  textarea.className = 'visually-hidden';
  textarea.readOnly = true;
  textarea.tabIndex = -1;
  textarea.setAttribute?.('aria-hidden', 'true');
  doc.body.appendChild(textarea);
  try {
    textarea.focus?.();
    textarea.select?.();
    return Boolean(doc.execCommand('copy'));
  } catch {
    return false;
  } finally {
    safeRead(() => {
      if (typeof textarea.remove === 'function') {
        textarea.remove();
      } else {
        doc.body.removeChild?.(textarea);
      }
    }, undefined);
    safeFocus(prevActive);
  }
}

export async function defaultCopyPrepText(text: string): Promise<void> {
  const clipboard = (
    globalThis as { navigator?: { clipboard?: { writeText?: (value: string) => Promise<void> } } }
  ).navigator?.clipboard;
  if (clipboard && typeof clipboard.writeText === 'function') {
    try {
      await clipboard.writeText(text);
      return;
    } catch {
      // Fall through to CSP-safe execCommand copy fallback when Electron permission handler denies clipboard-sanitized-write.
    }
  }
  if (!execCommandCopyFallback(text)) {
    throw new Error('Clipboard unavailable');
  }
}

function formatPrepSummaryCountsLocal(actionCount: number, decisionCount: number): string {
  const parts: string[] = [];
  if (actionCount > 0) parts.push(`${actionCount} việc`);
  if (decisionCount > 0) parts.push(`${decisionCount} quyết định`);
  return parts.join(' · ');
}

export function formatShortDate(raw: string): string {
  if (typeof raw !== 'string') return '';
  const cleaned = cleanInlineTextLocal(raw, MAX_DATE_STR_CHARS);
  if (!cleaned) return '';

  const ymd = ISO_DATE_ONLY_RE.exec(cleaned);
  if (ymd) {
    const year = Number(ymd[1]);
    const month = Number(ymd[2]);
    const day = Number(ymd[3]);
    return isValidCalendarDateLocal(year, month, day) ? `${ymd[3]}/${ymd[2]}` : '';
  }

  const isoPrefix = ISO_DATE_PREFIX_RE.exec(cleaned);
  if (isoPrefix) {
    const year = Number(isoPrefix[1]);
    const month = Number(isoPrefix[2]);
    const day = Number(isoPrefix[3]);
    if (!isValidCalendarDateLocal(year, month, day)) return '';
  }

  const parsedMs = parseStrictIsoMsLocal(cleaned);
  if (parsedMs !== null) {
    const vnKey = vietnamDateKeyLocal(parsedMs);
    if (!vnKey) return '';
    const [, m, d] = vnKey.split('-');
    return `${d}/${m}`;
  }
  if (ISO_DATE_TIME_PREFIX_RE.test(cleaned)) return '';

  return cleanInlineTextLocal(cleaned, MAX_SHORT_DATE_FALLBACK_CHARS);
}

function snapshotBoundedString(value: unknown): string | null {
  return typeof value === 'string' ? sliceUtf16PrefixLocal(value, MAX_RAW_TEXT_SCAN) : null;
}

function snapshotPrep(rawPrep: unknown): HomeAgendaPrep | undefined {
  if (!isObjectRecord(rawPrep)) return undefined;
  const rawAgendaId = snapshotBoundedString(safeProp(rawPrep, 'agendaId'));
  const rawPrevMeetingId = snapshotBoundedString(safeProp(rawPrep, 'previousMeetingId'));
  const rawPrevTitle = snapshotBoundedString(safeProp(rawPrep, 'previousMeetingTitle'));
  const rawPrevDate = snapshotBoundedString(safeProp(rawPrep, 'previousMeetingDate'));
  const decisions: string[] = [];
  for (const item of safeReadArrayItems(safeProp(rawPrep, 'decisions'), MAX_RENDER_SCAN)) {
    if (decisions.length >= MAX_PREP_DISPLAY_ITEMS) break;
    const bounded = snapshotBoundedString(item);
    if (bounded === null) continue;
    if (cleanInlineTextLocal(bounded, MAX_PREP_TEXT_CHARS) !== '') {
      decisions.push(bounded);
    }
  }
  const openActions: HomeAgendaPrepActionItem[] = [];
  for (const item of safeReadArrayItems(safeProp(rawPrep, 'openActions'), MAX_RENDER_SCAN)) {
    if (openActions.length >= MAX_PREP_DISPLAY_ITEMS) break;
    if (!isObjectRecord(item)) continue;
    const boundedTitle = snapshotBoundedString(safeProp(item, 'title'));
    if (boundedTitle === null || cleanInlineTextLocal(boundedTitle, MAX_PREP_TEXT_CHARS) === '') continue;
    const boundedDueDate = snapshotBoundedString(safeProp(item, 'dueDate'));
    const rawOverdue = safeProp(item, 'overdue');
    const entry: HomeAgendaPrepActionItem = {
      title: boundedTitle,
      dueDate: boundedDueDate,
      ...(rawOverdue === true ? { overdue: true } : rawOverdue === false ? { overdue: false } : {}),
    };
    openActions.push(entry);
  }
  return {
    agendaId: rawAgendaId ?? '',
    previousMeetingId: rawPrevMeetingId ?? '',
    previousMeetingTitle: rawPrevTitle ?? '',
    previousMeetingDate: rawPrevDate ?? '',
    decisions,
    openActions,
  };
}

export function buildPrepCard(
  prep: HomeAgendaPrep,
  collapsedAgendaIds: Set<string>,
  onOpenPrepMeeting: ((meetingId: string) => void) | undefined,
  doc: Pick<Document, 'createElement' | 'activeElement'>,
  nowOrMs: number | (() => number) = () => Date.now(),
  onCopyPrep?: (text: string) => Promise<void>,
): HTMLElement {
  const card = doc.createElement('div');
  card.className = 'home-prep-card';
  const safePrep = snapshotPrep(prep);
  if (!safePrep) {
    card.classList.toggle('hidden', true);
    return card;
  }
  const getNow = typeof nowOrMs === 'function' ? () => safeRead(() => nowOrMs(), Number.NaN) : () => nowOrMs;
  const renderNowMs = getNow();
  card.dataset.agendaId = safePrep.agendaId;

  const isCollapsed = collapsedAgendaIds.has(safePrep.agendaId);
  const safePrevTitle = cleanInlineTextLocal(safePrep.previousMeetingTitle, MAX_PREP_TEXT_CHARS) || DEFAULT_RECENT_TITLE;
  const visibleActions: Array<{ action: HomeAgendaPrepActionItem; title: string; overdue: boolean }> = [];
  for (const action of safePrep.openActions) {
    if (visibleActions.length >= MAX_PREP_DISPLAY_ITEMS) break;
    if (!action || typeof action !== 'object') continue;
    const title = cleanInlineTextLocal(action.title, MAX_PREP_TEXT_CHARS);
    if (!title) continue;
    visibleActions.push({
      action,
      title,
      overdue: isPrepActionOverdueForUi(action, renderNowMs),
    });
  }
  const visibleDecisions: string[] = [];
  for (const decision of safePrep.decisions) {
    if (visibleDecisions.length >= MAX_PREP_DISPLAY_ITEMS) break;
    const title = cleanInlineTextLocal(decision, MAX_PREP_TEXT_CHARS);
    if (title) visibleDecisions.push(title);
  }
  const overdueCount = visibleActions.filter((entry) => entry.overdue).length;
  const summaryCountsText = formatPrepSummaryCountsLocal(visibleActions.length, visibleDecisions.length);

  const toggle = doc.createElement('button');
  toggle.type = 'button';
  toggle.className = 'home-prep-toggle';
  toggle.dataset.prepToggleId = safePrep.agendaId;
  toggle.setAttribute?.('aria-expanded', isCollapsed ? 'false' : 'true');

  const toggleLabel = doc.createElement('span');
  toggleLabel.className = 'home-prep-heading';
  toggleLabel.textContent = 'Chuẩn bị họp';
  toggle.appendChild(toggleLabel);

  const prevDate = formatShortDate(safePrep.previousMeetingDate);
  const prevMeta = doc.createElement('span');
  prevMeta.className = 'home-prep-meta';
  prevMeta.textContent = prevDate ? `${safePrevTitle} · ${prevDate}` : safePrevTitle;
  prevMeta.classList.toggle('hidden', isCollapsed && summaryCountsText !== '');
  toggle.appendChild(prevMeta);

  let collapsedSummary: HTMLElement | null = null;
  if (summaryCountsText !== '') {
    collapsedSummary = doc.createElement('span');
    collapsedSummary.className = 'home-prep-summary';
    collapsedSummary.classList.toggle('hidden', !isCollapsed);

    const countsEl = doc.createElement('span');
    countsEl.className = 'home-prep-counts';
    countsEl.textContent = summaryCountsText;
    collapsedSummary.appendChild(countsEl);

    if (overdueCount > 0) {
      const collapsedOverdue = doc.createElement('span');
      collapsedOverdue.className = 'home-perm-badge home-prep-overdue-badge home-prep-collapsed-overdue';
      collapsedOverdue.dataset.tone = 'danger';
      collapsedOverdue.textContent = `${overdueCount} quá hạn`;
      collapsedSummary.appendChild(collapsedOverdue);
    }
    toggle.appendChild(collapsedSummary);
  }

  const body = doc.createElement('div');
  body.className = 'home-prep-body';
  body.classList.toggle('hidden', isCollapsed);
  const bodyIdSuffix = safeDomIdSuffixLocal(safePrep.agendaId);
  if (bodyIdSuffix) {
    body.id = `home-prep-body-${bodyIdSuffix}`;
    toggle.setAttribute?.('aria-controls', body.id);
  }
  const syncPrepBodyA11y = (collapsed: boolean): void => {
    if (collapsed) {
      body.setAttribute?.('aria-hidden', 'true');
      body.setAttribute?.('inert', '');
    } else {
      body.removeAttribute?.('aria-hidden');
      body.removeAttribute?.('inert');
    }
  };
  if (isCollapsed) syncPrepBodyA11y(true);

  toggle.addEventListener('click', () => {
    const nextCollapsed = !collapsedAgendaIds.has(safePrep.agendaId);
    if (nextCollapsed) {
      collapsedAgendaIds.delete(safePrep.agendaId);
      while (collapsedAgendaIds.size >= MAX_COLLAPSED_AGENDA_IDS) {
        const oldest = collapsedAgendaIds.values().next();
        if (oldest.done) break;
        collapsedAgendaIds.delete(oldest.value);
      }
      collapsedAgendaIds.add(safePrep.agendaId);
    } else {
      collapsedAgendaIds.delete(safePrep.agendaId);
    }
    if (nextCollapsed) {
      const active = safeRead(() => doc.activeElement as Node | null, null);
      if (
        active &&
        active !== (toggle as unknown) &&
        typeof body.contains === 'function' &&
        safeRead(() => body.contains(active), false)
      ) {
        safeFocus(toggle);
      }
    }
    toggle.setAttribute?.('aria-expanded', nextCollapsed ? 'false' : 'true');
    body.classList.toggle('hidden', nextCollapsed);
    syncPrepBodyA11y(nextCollapsed);
    if (collapsedSummary) {
      collapsedSummary.classList.toggle('hidden', !nextCollapsed);
      prevMeta.classList.toggle('hidden', nextCollapsed);
    }
  });

  if (visibleActions.length > 0) {
    const section = doc.createElement('div');
    section.className = 'home-prep-section';

    const label = doc.createElement('span');
    label.className = 'home-prep-label';
    label.textContent = 'Việc còn dở';
    section.appendChild(label);

    const ul = doc.createElement('ul');
    ul.className = 'home-prep-list';
    for (const { action, title, overdue } of visibleActions) {
      const itemLi = doc.createElement('li');
      itemLi.className = 'home-prep-row';
      if (overdue) itemLi.dataset.overdue = 'true';

      const text = doc.createElement('span');
      text.className = 'home-prep-text';
      text.textContent = title;
      itemLi.appendChild(text);

      const formattedDue = action.dueDate ? formatShortDate(action.dueDate) : '';
      if (formattedDue || overdue) {
        const dueGroup = doc.createElement('span');
        dueGroup.className = 'home-prep-due-group';

        if (overdue) {
          const overdueBadge = doc.createElement('span');
          overdueBadge.className = 'home-perm-badge home-prep-overdue-badge';
          overdueBadge.dataset.tone = 'danger';
          overdueBadge.textContent = 'Quá hạn';
          dueGroup.appendChild(overdueBadge);
        }

        if (formattedDue) {
          const due = doc.createElement('span');
          due.className = 'home-prep-due';
          due.textContent = `Hạn ${formattedDue}`;
          dueGroup.appendChild(due);
        }
        itemLi.appendChild(dueGroup);
      }
      ul.appendChild(itemLi);
    }
    section.appendChild(ul);
    body.appendChild(section);
  }

  if (visibleDecisions.length > 0) {
    const section = doc.createElement('div');
    section.className = 'home-prep-section';

    const label = doc.createElement('span');
    label.className = 'home-prep-label';
    label.textContent = 'Quyết định buổi trước';
    section.appendChild(label);

    const ul = doc.createElement('ul');
    ul.className = 'home-prep-list';
    for (const decision of visibleDecisions) {
      const itemLi = doc.createElement('li');
      itemLi.className = 'home-prep-row';

      const text = doc.createElement('span');
      text.className = 'home-prep-text';
      text.textContent = decision;
      itemLi.appendChild(text);

      ul.appendChild(itemLi);
    }
    section.appendChild(ul);
    body.appendChild(section);
  }

  const actionsRow = doc.createElement('div');
  actionsRow.className = 'home-card-actions';

  const copyBtn = doc.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'home-inline-btn home-prep-copy';
  copyBtn.textContent = 'Sao chép chuẩn bị';
  copyBtn.dataset.prepCopyId = safePrep.agendaId;
  copyBtn.setAttribute?.('aria-label', `Sao chép chuẩn bị: ${safePrevTitle}`);

  const openBtn = doc.createElement('button');
  openBtn.type = 'button';
  openBtn.className = 'home-inline-btn home-prep-open';
  openBtn.textContent = 'Mở trên Ludy';
  openBtn.dataset.prepMeetingId = safePrep.previousMeetingId;
  openBtn.setAttribute?.('aria-label', `Mở trên Ludy: ${safePrevTitle}`);
  openBtn.addEventListener('click', () => {
    onOpenPrepMeeting?.(safePrep.previousMeetingId);
  });

  const copyStatus = doc.createElement('p');
  copyStatus.className = 'hint home-prep-copy-status';
  copyStatus.classList.toggle('hidden', true);
  copyStatus.setAttribute?.('role', 'status');
  copyStatus.setAttribute?.('aria-live', 'polite');

  let copyInFlight = false;
  let copyOpSeq = 0;
  copyBtn.addEventListener('click', () => {
    // A detached button belongs to a stale render: never write its old prep text to the clipboard.
    if (safeRead(() => copyBtn.isConnected === false, false)) return;
    if (copyInFlight || copyBtn.disabled) return;
    const hadFocus = safeRead(() => doc.activeElement === copyBtn, false);
    copyInFlight = true;
    copyBtn.disabled = true;
    copyBtn.setAttribute?.('aria-busy', 'true');
    const seq = ++copyOpSeq;
    const write = onCopyPrep ?? defaultCopyPrepText;
    let copyPromise: Promise<void>;
    try {
      const text = formatHomePrepForCopyLocal(safePrep, getNow());
      copyPromise = Promise.resolve(write(text));
    } catch (err) {
      copyPromise = Promise.reject(err);
    }
    const finishCopy = (ok: boolean): void => {
      if (seq !== copyOpSeq) return;
      copyInFlight = false;
      if (copyBtn.isConnected !== false) {
        copyBtn.disabled = false;
        if (typeof copyBtn.removeAttribute === 'function') {
          copyBtn.removeAttribute('aria-busy');
        } else {
          copyBtn.setAttribute?.('aria-busy', 'false');
        }
        const docBody = safeRead(() => (doc as { body?: unknown }).body, undefined);
        const currentActive = safeRead(() => doc.activeElement, null);
        if (hadFocus && (currentActive === null || currentActive === docBody)) {
          safeFocus(copyBtn);
        }
      }
      if (copyStatus.isConnected !== false) {
        copyStatus.textContent = ok ? 'Đã sao chép' : 'Không sao chép được';
        copyStatus.classList.toggle('hidden', false);
      }
    };
    void copyPromise.then(
      () => finishCopy(true),
      () => finishCopy(false),
    );
  });

  actionsRow.appendChild(copyBtn);
  actionsRow.appendChild(openBtn);
  body.appendChild(actionsRow);
  body.appendChild(copyStatus);

  card.appendChild(toggle);
  card.appendChild(body);
  return card;
}

interface UpcomingRowHandle {
  event: HomeUpcomingEvent;
  titleRow: HTMLElement;
  titleEl: HTMLElement;
  badgeKey: string;
}

interface UpcomingRenderResult {
  key: string;
  vnDay: string | null;
  rows: UpcomingRowHandle[];
}

function appendUpcomingBadges(
  titleRow: HTMLElement,
  countdown: HomeUpcomingCountdown | null,
  imminent: boolean,
  doc: Pick<Document, 'createElement' | 'activeElement'>,
): void {
  const safeCountdownLabel =
    countdown && typeof countdown.label === 'string'
      ? cleanInlineTextLocal(countdown.label, MAX_COUNTDOWN_LABEL_CHARS)
      : '';
  if (countdown && safeCountdownLabel) {
    if (imminent && countdown.kind === 'imminent' && safeCountdownLabel !== 'Sắp bắt đầu') {
      const imminentBadge = doc.createElement('span');
      imminentBadge.className = 'home-perm-badge home-imminent-badge';
      imminentBadge.dataset.tone = 'warn';
      imminentBadge.textContent = 'Sắp bắt đầu';
      titleRow.appendChild(imminentBadge);
    }
    const countdownBadge = doc.createElement('span');
    countdownBadge.className =
      safeCountdownLabel === 'Sắp bắt đầu'
        ? 'home-perm-badge home-imminent-badge home-countdown-badge'
        : 'home-perm-badge home-countdown-badge';
    countdownBadge.dataset.tone = countdown.tone;
    countdownBadge.dataset.countdown = countdown.kind;
    countdownBadge.textContent = safeCountdownLabel;
    titleRow.appendChild(countdownBadge);
  } else if (imminent) {
    const badge = doc.createElement('span');
    badge.className = 'home-perm-badge home-imminent-badge';
    badge.dataset.tone = 'warn';
    badge.textContent = 'Sắp bắt đầu';
    titleRow.appendChild(badge);
  }
}

function findButtonByDataset(
  root: HTMLElement,
  key: 'prepToggleId' | 'prepCopyId' | 'prepMeetingId',
  value: string,
): HTMLElement | null {
  const dataset = (root as HTMLElement & { dataset?: Record<string, string | undefined> }).dataset;
  if (dataset?.[key] === value) return root;
  const children = Array.from(root.children ?? []) as HTMLElement[];
  for (const child of children) {
    const found = findButtonByDataset(child, key, value);
    if (found) return found;
  }
  return null;
}

function renderUpcoming(
  elements: HomeDomElements,
  state: HomeViewState,
  onRecordEvent: ((eventId: string) => void) | undefined,
  onOpenPrepMeeting: ((meetingId: string) => void) | undefined,
  onCopyPrep: ((text: string) => Promise<void>) | undefined,
  collapsedAgendaIds: Set<string>,
  prev: UpcomingRenderResult | null,
  doc: Pick<Document, 'createElement' | 'activeElement'>,
  nowMs: number,
  prepClock: number | (() => number) = nowMs,
): UpcomingRenderResult {
  const section = elements.upcomingSection;
  const list = elements.upcomingList;
  if (!section || !list) {
    return prev ?? { key: '', vnDay: null, rows: [] };
  }

  const upcomingEvents = Array.isArray(state.upcomingEvents) ? state.upcomingEvents.slice(0, MAX_RENDER_SCAN) : [];
  const hasPrep = upcomingEvents.some((ev) => Boolean(ev && typeof ev === 'object' && ev.prep !== undefined));
  const vnDay = hasPrep ? vietnamDateKeyLocal(nowMs) : null;
  const nextKey = safeStringifyKey({
    agendaEnabled: state.agendaEnabled,
    canRecord: state.canRecord,
    ...(hasPrep ? { vnDay } : {}),
    upcomingEvents,
  });
  if (prev && nextKey === prev.key) return prev;

  const active = safeRead(
    () => doc.activeElement as (HTMLElement & { dataset?: Record<string, string | undefined> }) | null,
    null,
  );
  const inList = Boolean(active && safeRead(() => list.contains(active), false));
  const focusedEventId = inList ? safeRead(() => active?.dataset?.eventId ?? null, null) : null;
  const focusedPrepToggleId = inList ? safeRead(() => active?.dataset?.prepToggleId ?? null, null) : null;
  const focusedPrepCopyId = inList ? safeRead(() => active?.dataset?.prepCopyId ?? null, null) : null;
  const focusedPrepMeetingId = inList ? safeRead(() => active?.dataset?.prepMeetingId ?? null, null) : null;

  section.classList.toggle('hidden', !state.agendaEnabled);
  list.textContent = '';
  if (!state.agendaEnabled) {
    elements.upcomingEmpty?.classList.toggle('hidden', true);
    return { key: nextKey, vnDay, rows: [] };
  }

  const isEmpty = upcomingEvents.length === 0;
  elements.upcomingEmpty?.classList.toggle('hidden', !isEmpty);
  let refocusTarget: HTMLElement | null = null;
  const rows: UpcomingRowHandle[] = [];

  for (const ev of upcomingEvents) {
    if (!ev || typeof ev !== 'object') continue;
    const li = doc.createElement('li');
    li.className = 'home-upcoming-item';

    const meta = doc.createElement('div');
    meta.className = 'home-upcoming-meta';

    const titleRow = doc.createElement('div');
    titleRow.className = 'home-upcoming-title-row';

    const safeEventTitle = cleanInlineTextLocal(ev.title, MAX_EVENT_TITLE_CHARS) || DEFAULT_UPCOMING_TITLE;
    const title = doc.createElement('span');
    title.className = 'home-upcoming-title';
    title.textContent = safeEventTitle;
    titleRow.appendChild(title);

    const countdown = ev.countdown ?? null;
    const imminent = Boolean(ev.imminent);
    appendUpcomingBadges(titleRow, countdown, imminent, doc);
    meta.appendChild(titleRow);

    const detailText = formatEventMeta(ev);
    if (detailText) {
      const detail = doc.createElement('span');
      detail.className = 'hint home-upcoming-detail';
      detail.textContent = detailText;
      meta.appendChild(detail);
    }

    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = 'primary home-upcoming-btn';
    btn.textContent = 'Ghi cuộc họp này';
    btn.disabled = !state.canRecord;
    btn.dataset.eventId = ev.id;
    btn.setAttribute?.('aria-label', `Ghi cuộc họp ${safeEventTitle}`);
    btn.addEventListener('click', () => {
      onRecordEvent?.(ev.id);
    });

    li.appendChild(meta);
    li.appendChild(btn);
    if (ev.prep) {
      const prepCard = buildPrepCard(ev.prep, collapsedAgendaIds, onOpenPrepMeeting, doc, prepClock, onCopyPrep);
      li.appendChild(prepCard);
      if (refocusTarget === null && focusedPrepToggleId !== null && ev.prep.agendaId === focusedPrepToggleId) {
        refocusTarget = findButtonByDataset(prepCard, 'prepToggleId', focusedPrepToggleId);
      } else if (refocusTarget === null && focusedPrepCopyId !== null && ev.prep.agendaId === focusedPrepCopyId) {
        refocusTarget = findButtonByDataset(prepCard, 'prepCopyId', focusedPrepCopyId);
      } else if (refocusTarget === null && focusedPrepMeetingId !== null && ev.prep.previousMeetingId === focusedPrepMeetingId) {
        refocusTarget = findButtonByDataset(prepCard, 'prepMeetingId', focusedPrepMeetingId);
      }
    }
    list.appendChild(li);

    rows.push({
      event: ev,
      titleRow,
      titleEl: title,
      badgeKey: safeStringifyKey({ countdown, imminent }),
    });

    if (focusedEventId !== null && ev.id === focusedEventId && state.canRecord) {
      refocusTarget = btn;
    }
  }

  safeFocus(refocusTarget);
  return { key: nextKey, vnDay, rows };
}

const RECENT_STATUS_SPECS: Record<
  HomeRecentMeetingStatus,
  { label: string; tone: 'neutral' | 'info' | 'ok' | 'danger' }
> = Object.assign(
  Object.create(null) as Record<
    HomeRecentMeetingStatus,
    { label: string; tone: 'neutral' | 'info' | 'ok' | 'danger' }
  >,
  {
    uploaded: { label: 'Đã tải lên', tone: 'neutral' },
    processing: { label: 'Đang xử lý', tone: 'info' },
    completed: { label: 'Sẵn sàng', tone: 'ok' },
    error: { label: 'Lỗi', tone: 'danger' },
  },
);

// Self-contained copy of Home recent-meeting filter buckets so home-ui.js has zero runtime module imports under ludy-desktop://ui/.
const RECENT_FILTER_SPECS: readonly { id: HomeRecentFilterId; label: string }[] = [
  { id: 'all', label: 'Tất cả' },
  { id: 'ready', label: 'Sẵn sàng' },
  { id: 'processing', label: 'Đang xử lý' },
  { id: 'error', label: 'Lỗi' },
];

const RECENT_FILTER_EMPTY_TEXT: Record<HomeRecentFilterId, string> = Object.assign(
  Object.create(null) as Record<HomeRecentFilterId, string>,
  {
    all: 'Chưa có cuộc họp vừa ghi nào.',
    ready: 'Chưa có cuộc họp nào sẵn sàng.',
    processing: 'Không có cuộc họp nào đang xử lý.',
    error: 'Không có cuộc họp nào bị lỗi.',
  },
);

function isValidRecentFilterId(filter: unknown): filter is HomeRecentFilterId {
  return typeof filter === 'string' && Object.hasOwn(RECENT_FILTER_EMPTY_TEXT, filter);
}

function recentStatusBucket(status: HomeRecentMeetingStatus | undefined): HomeRecentStatusBucket {
  if (status === 'completed') return 'ready';
  if (status === 'error') return 'error';
  return 'processing';
}

function recentStatusCounts(items: readonly HomeRecentMeeting[]): HomeRecentStatusCounts {
  const counts: HomeRecentStatusCounts = {
    all: items.length,
    ready: 0,
    processing: 0,
    error: 0,
  };
  for (const item of items) {
    counts[recentStatusBucket(item.status)] += 1;
  }
  return counts;
}

function filterRecentByStatus(
  items: readonly HomeRecentMeeting[],
  filter: HomeRecentFilterId,
): HomeRecentMeeting[] {
  const safeFilter: HomeRecentFilterId = isValidRecentFilterId(filter) ? filter : 'all';
  if (safeFilter === 'all') return [...items];
  return items.filter((item) => recentStatusBucket(item.status) === safeFilter);
}

function renderRecentMeetings(
  elements: HomeDomElements,
  items: readonly HomeRecentMeeting[],
  recentRefreshing: boolean,
  activeFilter: HomeRecentFilterId,
  onSelectFilter: (filter: HomeRecentFilterId) => void,
  onOpenRecentMeeting: ((meetingId: string) => void) | undefined,
  prevKey: string | null,
  doc: Pick<Document, 'createElement' | 'activeElement'>,
): string {
  const safeFilter: HomeRecentFilterId = isValidRecentFilterId(activeFilter) ? activeFilter : 'all';
  if (elements.recentRefreshBtn) {
    elements.recentRefreshBtn.setAttribute?.('aria-disabled', recentRefreshing ? 'true' : 'false');
    elements.recentRefreshBtn.setAttribute?.(
      'aria-label',
      recentRefreshing ? 'Đang kiểm tra trạng thái cuộc họp vừa ghi' : 'Làm mới trạng thái cuộc họp vừa ghi',
    );
    elements.recentRefreshBtn.textContent = recentRefreshing ? 'Đang kiểm tra...' : 'Làm mới';
  }
  const section = elements.recentSection;
  const list = elements.recentList;
  const filtersBox = elements.recentFilters;
  const emptyEl = elements.recentEmpty;
  if (!section || !list) return prevKey ?? '';

  const safeItems = Array.isArray(items) ? items.slice(0, MAX_RENDER_SCAN) : [];
  const nextKey = safeStringifyKey({ items: safeItems, activeFilter: safeFilter });
  if (nextKey === prevKey) return prevKey;

  const active = safeRead(
    () => doc.activeElement as (HTMLElement & { dataset?: Record<string, string | undefined> }) | null,
    null,
  );
  const focusedFilterId =
    active && filtersBox && safeRead(() => filtersBox.contains(active), false)
      ? safeRead(() => active.dataset?.recentFilter ?? null, null)
      : null;
  const focusedMeetingId =
    active && safeRead(() => list.contains(active), false)
      ? safeRead(() => active.dataset?.meetingId ?? null, null)
      : null;

  section.classList.toggle('hidden', safeItems.length === 0);
  list.textContent = '';
  if (filtersBox) {
    filtersBox.textContent = '';
    filtersBox.classList.toggle('hidden', safeItems.length === 0);
  }
  if (emptyEl) {
    emptyEl.textContent = '';
    emptyEl.classList.toggle('hidden', true);
  }
  if (safeItems.length === 0) return nextKey;

  let refocusFilterTarget: HTMLButtonElement | null = null;
  if (filtersBox) {
    const counts = recentStatusCounts(safeItems);
    for (let idx = 0; idx < RECENT_FILTER_SPECS.length; idx += 1) {
      const spec = RECENT_FILTER_SPECS[idx]!;
      const count = counts[spec.id];
      const pill = doc.createElement('button');
      pill.type = 'button';
      pill.className = 'home-filter-pill';
      pill.dataset.recentFilter = spec.id;
      const isSelected = safeFilter === spec.id;
      pill.setAttribute?.('aria-pressed', isSelected ? 'true' : 'false');
      pill.setAttribute?.('aria-label', `${spec.label} (${count} cuộc họp)`);
      pill.setAttribute?.('aria-keyshortcuts', String(idx + 1));

      const labelSpan = doc.createElement('span');
      labelSpan.className = 'home-filter-label';
      labelSpan.textContent = spec.label;
      pill.appendChild(labelSpan);

      const countSpan = doc.createElement('span');
      countSpan.className = 'home-filter-count';
      countSpan.setAttribute?.('aria-hidden', 'true');
      countSpan.textContent = String(count);
      pill.appendChild(countSpan);

      pill.addEventListener('click', () => {
        onSelectFilter(spec.id);
      });
      filtersBox.appendChild(pill);
      if (focusedFilterId !== null && spec.id === focusedFilterId) {
        refocusFilterTarget = pill;
      }
    }
  }

  const visibleItems = filterRecentByStatus(safeItems, safeFilter);
  if (visibleItems.length === 0) {
    if (emptyEl) {
      emptyEl.textContent = RECENT_FILTER_EMPTY_TEXT[safeFilter];
      emptyEl.classList.toggle('hidden', false);
    }
    safeFocus(refocusFilterTarget);
    return nextKey;
  }

  let refocusTarget: HTMLButtonElement | null = null;
  for (const item of visibleItems) {
    if (!item || typeof item !== 'object') continue;
    const li = doc.createElement('li');
    li.className = 'home-recent-item';

    const meta = doc.createElement('div');
    meta.className = 'home-recent-meta';

    const safeRecentTitle = cleanInlineTextLocal(item.title, MAX_EVENT_TITLE_CHARS) || DEFAULT_RECENT_TITLE;
    const title = doc.createElement('span');
    title.className = 'home-upcoming-title';
    title.textContent = safeRecentTitle;
    meta.appendChild(title);

    const sub = doc.createElement('div');
    sub.className = 'home-recent-sub';

    const statusKey: HomeRecentMeetingStatus =
      item.status && Object.hasOwn(RECENT_STATUS_SPECS, item.status) ? item.status : 'uploaded';
    const statusSpec = RECENT_STATUS_SPECS[statusKey];
    const badge = doc.createElement('span');
    badge.className = 'home-perm-badge home-recent-badge';
    badge.dataset.status = statusKey;
    badge.dataset.tone = statusSpec.tone;
    badge.textContent = statusSpec.label;
    sub.appendChild(badge);

    const detailText = formatRecentMeta(item);
    if (detailText) {
      const detail = doc.createElement('span');
      detail.className = 'hint home-upcoming-detail home-recent-detail';
      detail.textContent = detailText;
      sub.appendChild(detail);
    }

    meta.appendChild(sub);

    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = 'home-recent-btn';
    btn.textContent = 'Mở biên bản trên web';
    btn.dataset.meetingId = item.meetingId;
    btn.setAttribute?.('aria-label', `Mở biên bản ${safeRecentTitle} trên web`);
    btn.addEventListener('click', () => {
      onOpenRecentMeeting?.(item.meetingId);
    });

    li.appendChild(meta);
    li.appendChild(btn);
    list.appendChild(li);

    if (focusedMeetingId !== null && item.meetingId === focusedMeetingId) {
      refocusTarget = btn;
    }
  }

  safeFocus(refocusFilterTarget ?? refocusTarget);
  return nextKey;
}

interface PermRowSpec {
  label: string;
  badge: string;
  tone: 'ok' | 'warn' | 'neutral';
  hint?: string;
  action?: {
    id: string;
    label: string;
    onClick: () => void;
  };
}

function macPermissionRows(
  perms: HomeMacPermissions,
  callbacks: HomeCallbacks,
): PermRowSpec[] {
  const micRow: PermRowSpec = (() => {
    if (perms.microphone === 'granted') {
      return { label: 'Micro', badge: 'Đã cấp quyền', tone: 'ok' };
    }
    if (perms.microphone === 'not-determined') {
      return {
        label: 'Micro',
        badge: 'Chưa cấp quyền',
        tone: 'warn',
        action: {
          id: 'request-mic',
          label: 'Cấp quyền',
          onClick: () => callbacks.onRequestMacMic?.(),
        },
      };
    }
    return {
      label: 'Micro',
      badge: 'Cần bật quyền',
      tone: 'warn',
      hint: 'Bật Ludy Desktop trong Cài đặt hệ thống -> Quyền riêng tư & Bảo mật -> Micrô.',
      action: {
        id: 'open-mic-settings',
        label: 'Mở cài đặt',
        onClick: () => callbacks.onOpenMacSettings?.('microphone'),
      },
    };
  })();

  const audioRow: PermRowSpec = (() => {
    if (!perms.coreAudioSupported) {
      return {
        label: 'Âm thanh hệ thống',
        badge: 'Cần macOS 14.2+',
        tone: 'warn',
        hint: 'Phiên bản macOS này chưa hỗ trợ ghi âm thanh ứng dụng họp (chỉ ghi được Micro).',
      };
    }
    if (!perms.helperInstalled) {
      return {
        label: 'Âm thanh hệ thống',
        badge: 'Thiếu thành phần',
        tone: 'warn',
        hint: 'Chưa tìm thấy thành phần thu âm hệ thống Core Audio trong bản cài đặt.',
      };
    }
    return {
      label: 'Âm thanh hệ thống',
      badge: 'Hỏi khi ghi',
      tone: 'neutral',
      action: {
        id: 'open-audio-settings',
        label: 'Cài đặt',
        onClick: () => callbacks.onOpenMacSettings?.('audio-capture'),
      },
    };
  })();

  return [micRow, audioRow];
}

function renderMacPermissions(
  elements: HomeDomElements,
  perms: HomeMacPermissions | null,
  callbacks: HomeCallbacks,
  prevKey: string | null,
  doc: Pick<Document, 'createElement' | 'activeElement'>,
): string {
  const section = elements.macPermsSection;
  const list = elements.macPermsList;
  if (!section || !list) return prevKey ?? '';

  const nextKey = safeStringifyKey(perms);
  if (nextKey === prevKey) return prevKey;

  const active = safeRead(
    () => doc.activeElement as (HTMLElement & { dataset?: Record<string, string | undefined> }) | null,
    null,
  );
  const focusedPermAction =
    active && safeRead(() => list.contains(active), false)
      ? safeRead(() => active.dataset?.permAction ?? null, null)
      : null;

  section.classList.toggle('hidden', perms === null);
  list.textContent = '';
  if (!perms) return nextKey;

  let refocusTarget: HTMLButtonElement | null = null;
  for (const row of macPermissionRows(perms, callbacks)) {
    const li = doc.createElement('li');
    li.className = 'home-perm-item';

    const header = doc.createElement('div');
    header.className = 'home-perm-row';

    const name = doc.createElement('span');
    name.className = 'home-perm-name';
    name.textContent = row.label;

    const badge = doc.createElement('span');
    badge.className = 'home-perm-badge';
    badge.dataset.tone = row.tone;
    badge.textContent = row.badge;

    header.appendChild(name);
    header.appendChild(badge);
    li.appendChild(header);

    if (row.hint) {
      const hint = doc.createElement('p');
      hint.className = 'hint home-perm-hint';
      hint.textContent = row.hint;
      li.appendChild(hint);
    }

    if (row.action) {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'home-perm-btn';
      btn.textContent = row.action.label;
      btn.dataset.permAction = row.action.id;
      const runAction = row.action.onClick;
      btn.addEventListener('click', () => runAction());
      li.appendChild(btn);
      if (focusedPermAction !== null && row.action.id === focusedPermAction) {
        refocusTarget = btn;
      }
    }

    list.appendChild(li);
  }

  safeFocus(refocusTarget);
  return nextKey;
}

export interface HomeApplier {
  (state: HomeViewState | null): void;
  tickCountdowns(tickNowMs?: number): boolean;
  selectRecentFilter(filter: HomeRecentFilterId): boolean;
  hasUpcomingEvents(): boolean;
  hasRecentMeetings(): boolean;
  isSignedIn(): boolean;
  isAgendaEnabled(): boolean;
}

const SIGNED_IN_ORG_RE = /^Đã đăng nhập \((.+?)\)(?:,|$)/;

function extractSignedInOrg(statusLines: readonly string[]): string | null {
  const rawLines = safeReadArrayItems(statusLines, MAX_RENDER_SCAN);
  for (const line of rawLines) {
    if (typeof line !== 'string') continue;
    const normalized = cleanInlineTextLocal(line, MAX_STATUS_LINE_CHARS);
    if (!normalized) continue;
    const match = SIGNED_IN_ORG_RE.exec(normalized);
    if (match?.[1]) {
      const org = match[1].trim();
      if (org) return org;
    }
  }
  return null;
}

function isDisconnectedHomeState(state: HomeViewState): boolean {
  if (state.icon === 'signed-out') return true;
  if (Array.isArray(state.primaryActions)) {
    for (const action of state.primaryActions) {
      if (action?.id === 'sign-in' || action?.id === 'cancel-sign-in') return true;
    }
  }
  if (Array.isArray(state.secondaryActions)) {
    for (const action of state.secondaryActions) {
      if (action?.id === 'sign-in' || action?.id === 'cancel-sign-in') return true;
    }
  }
  if (Array.isArray(state.statusLines)) {
    for (const line of state.statusLines) {
      const normalized = cleanInlineTextLocal(line, MAX_STATUS_LINE_CHARS);
      if (normalized === 'Chưa đăng nhập' || normalized === 'Đang chờ bạn đăng nhập trên trình duyệt') {
        return true;
      }
    }
  }
  return false;
}

function snapshotActions(rawList: unknown): HomeAction[] {
  const out: HomeAction[] = [];
  for (const item of safeReadArrayItems(rawList, MAX_RENDER_SCAN)) {
    if (!isObjectRecord(item)) continue;
    const rawId = snapshotBoundedString(safeProp(item, 'id'));
    const rawLabel = snapshotBoundedString(safeProp(item, 'label'));
    if (rawId === null || rawId.length === 0 || rawLabel === null) continue;
    const rawTone = safeProp(item, 'tone');
    const tone = (
      typeof rawTone === 'string' && VALID_ACTION_TONES.has(rawTone) ? rawTone : 'secondary'
    ) as HomeAction['tone'];
    out.push({
      id: rawId as HomeAction['id'],
      label: rawLabel,
      enabled: safeProp(item, 'enabled') === true,
      tone,
    });
  }
  return out;
}

function snapshotCountdown(rawCountdown: unknown): HomeUpcomingCountdown | undefined {
  if (!isObjectRecord(rawCountdown)) return undefined;
  const rawKind = safeProp(rawCountdown, 'kind');
  const rawLabel = snapshotBoundedString(safeProp(rawCountdown, 'label'));
  const rawTone = safeProp(rawCountdown, 'tone');
  if (
    typeof rawKind !== 'string' ||
    !VALID_COUNTDOWN_KINDS.has(rawKind) ||
    rawLabel === null ||
    typeof rawTone !== 'string' ||
    !VALID_COUNTDOWN_TONES.has(rawTone)
  ) {
    return undefined;
  }
  return {
    kind: rawKind as HomeUpcomingCountdown['kind'],
    label: rawLabel,
    tone: rawTone as HomeUpcomingCountdown['tone'],
  };
}

function snapshotUpcomingEvents(rawList: unknown): HomeUpcomingEvent[] {
  const out: HomeUpcomingEvent[] = [];
  for (const item of safeReadArrayItems(rawList, MAX_RENDER_SCAN)) {
    if (!isObjectRecord(item)) continue;
    const rawId = snapshotBoundedString(safeProp(item, 'id'));
    if (rawId === null || rawId.length === 0) continue;
    const rawTitle = snapshotBoundedString(safeProp(item, 'title'));
    const rawStartsAt = snapshotBoundedString(safeProp(item, 'startsAt'));
    const rawEndsAt = snapshotBoundedString(safeProp(item, 'endsAt'));
    const rawJoinHost = snapshotBoundedString(safeProp(item, 'joinHost'));
    const rawImminent = safeProp(item, 'imminent');
    const countdown = snapshotCountdown(safeProp(item, 'countdown'));
    const prep = snapshotPrep(safeProp(item, 'prep'));
    out.push({
      id: rawId,
      title: rawTitle ?? '',
      startsAt: rawStartsAt ?? '',
      endsAt: rawEndsAt ?? '',
      joinHost: rawJoinHost,
      ...(rawImminent === true ? { imminent: true } : {}),
      ...(countdown !== undefined ? { countdown } : {}),
      ...(prep !== undefined ? { prep } : {}),
    });
  }
  return out;
}

function snapshotRecentMeetings(rawList: unknown): HomeSanitizedRecentMeeting[] {
  const out: HomeSanitizedRecentMeeting[] = [];
  for (const item of safeReadArrayItems(rawList, MAX_RENDER_SCAN)) {
    if (!isObjectRecord(item)) continue;
    const rawMeetingId = snapshotBoundedString(safeProp(item, 'meetingId'));
    if (rawMeetingId === null || rawMeetingId.length === 0) continue;
    const rawTitle = snapshotBoundedString(safeProp(item, 'title'));
    const rawRecordedAtMs = safeProp(item, 'recordedAtMs');
    const rawLengthSeconds = safeProp(item, 'lengthSeconds');
    const rawStatus = safeProp(item, 'status');
    const status: HomeRecentMeetingStatus =
      typeof rawStatus === 'string' && Object.hasOwn(RECENT_STATUS_SPECS, rawStatus)
        ? (rawStatus as HomeRecentMeetingStatus)
        : 'uploaded';
    out.push({
      meetingId: rawMeetingId,
      title: rawTitle ?? '',
      recordedAtMs:
        typeof rawRecordedAtMs === 'number' && Number.isFinite(rawRecordedAtMs) ? rawRecordedAtMs : 0,
      lengthSeconds:
        typeof rawLengthSeconds === 'number' && Number.isFinite(rawLengthSeconds) ? rawLengthSeconds : 0,
      status,
    });
  }
  return out;
}

function snapshotMacPermissions(rawPerms: unknown): HomeMacPermissions | null {
  if (!isObjectRecord(rawPerms)) return null;
  const rawMic = safeProp(rawPerms, 'microphone');
  const rawCoreAudio = safeProp(rawPerms, 'coreAudioSupported');
  const rawHelper = safeProp(rawPerms, 'helperInstalled');
  const hasValidShape =
    typeof rawMic === 'string' || typeof rawCoreAudio === 'boolean' || typeof rawHelper === 'boolean';
  if (!hasValidShape) return null;
  const microphone = (
    typeof rawMic === 'string' && VALID_MAC_MIC_STATUSES.has(rawMic) ? rawMic : 'unknown'
  ) as HomeMacPermissions['microphone'];
  return {
    microphone,
    coreAudioSupported: rawCoreAudio === true,
    helperInstalled: rawHelper === true,
  };
}

function snapshotDetectedMeeting(raw: unknown): HomeDetectedMeeting | null {
  if (!isObjectRecord(raw)) return null;
  const rawPid = safeProp(raw, 'pid');
  if (typeof rawPid !== 'number' || !Number.isInteger(rawPid) || rawPid < 1 || rawPid > 0xffffffff) return null;
  const rawKey = snapshotBoundedString(safeProp(raw, 'key'));
  const key = rawKey ? cleanInlineTextLocal(rawKey, 64) : '';
  if (!key) return null;
  const rawAppName = snapshotBoundedString(safeProp(raw, 'appName'));
  const appName = rawAppName ? cleanInlineTextLocal(rawAppName, 80) : '';
  if (!appName) return null;
  const rawLabel = snapshotBoundedString(safeProp(raw, 'label'));
  const label = (rawLabel ? cleanInlineTextLocal(rawLabel, 120) : '') || appName;
  return {
    key,
    pid: rawPid,
    appName,
    label,
    activeCall: safeProp(raw, 'activeCall') === true,
  };
}

function snapshotHomeViewState(raw: unknown): HomeViewState | null {
  if (!isObjectRecord(raw)) return null;
  const rawIcon = safeProp(raw, 'icon');
  const icon = (
    typeof rawIcon === 'string' && VALID_TRAY_ICONS.has(rawIcon) ? rawIcon : 'signed-out'
  ) as HomeViewState['icon'];
  const statusLines: string[] = [];
  for (const line of safeReadArrayItems(safeProp(raw, 'statusLines'), MAX_RENDER_SCAN)) {
    const bounded = snapshotBoundedString(line);
    if (bounded !== null) statusLines.push(bounded);
  }
  const detectedMeeting = snapshotDetectedMeeting(safeProp(raw, 'detectedMeeting'));
  return {
    icon,
    statusLines,
    primaryActions: snapshotActions(safeProp(raw, 'primaryActions')),
    secondaryActions: snapshotActions(safeProp(raw, 'secondaryActions')),
    agendaEnabled: safeProp(raw, 'agendaEnabled') === true,
    upcomingEvents: snapshotUpcomingEvents(safeProp(raw, 'upcomingEvents')),
    recentMeetings: snapshotRecentMeetings(safeProp(raw, 'recentMeetings')),
    recentRefreshing: safeProp(raw, 'recentRefreshing') === true,
    canRecord: safeProp(raw, 'canRecord') === true,
    macPermissions: snapshotMacPermissions(safeProp(raw, 'macPermissions')),
    ...(detectedMeeting ? { detectedMeeting } : {}),
  };
}

function renderDetectedMeeting(
  elements: HomeDomElements,
  detected: HomeDetectedMeeting | null,
  canRecord: boolean,
  prevKey: string | null,
  doc: Pick<Document, 'activeElement'>,
): string {
  const section = elements.detectedSection;
  if (!section) return prevKey ?? '';
  const visible = canRecord && detected !== null;
  const nextKey = visible ? safeStringifyKey(detected) : 'hidden';
  if (nextKey === prevKey) return prevKey;
  if (!visible || !detected) {
    const activeEl = safeRead(() => doc.activeElement, null);
    const hadFocusInside =
      activeEl !== null &&
      (activeEl === elements.detectedRecordBtn ||
        activeEl === elements.detectedSnoozeBtn ||
        (typeof section.contains === 'function' && safeRead(() => section.contains(activeEl as Node), false)));
    section.classList.toggle('hidden', true);
    if (elements.detectedDetail) elements.detectedDetail.textContent = '';
    if (hadFocusInside) {
      const fallback = safeRead(
        () => elements.primaryBox.querySelector?.('button:not(:disabled)') as HTMLElement | null | undefined,
        null,
      );
      if (fallback && typeof fallback.focus === 'function') {
        safeRead(() => {
          fallback.focus();
          return true;
        }, false);
      }
    }
    return nextKey;
  }
  if (elements.detectedTitle) {
    elements.detectedTitle.textContent = detected.activeCall
      ? 'Phát hiện cuộc họp đang diễn ra'
      : 'Phát hiện ứng dụng họp đang mở';
  }
  if (elements.detectedBadge) {
    elements.detectedBadge.textContent = detected.activeCall ? 'Đang gọi' : detected.appName;
  }
  if (elements.detectedDetail) {
    elements.detectedDetail.textContent = detected.label;
  }
  if (elements.detectedRecordBtn) {
    elements.detectedRecordBtn.disabled = false;
  }
  if (elements.detectedSnoozeBtn) {
    elements.detectedSnoozeBtn.disabled = false;
  }
  section.classList.toggle('hidden', false);
  return nextKey;
}

export function createHomeApplier(
  elements: HomeDomElements,
  handlers: ((id: string) => void) | HomeCallbacks,
  doc: Pick<Document, 'createElement' | 'activeElement'> = document,
  now: () => number = () => Date.now(),
): HomeApplier {
  const callbacks: HomeCallbacks = typeof handlers === 'function' ? { onAction: handlers } : handlers;
  let prevStatusKey: string | null = null;
  let prevPrimaryKey: string | null = null;
  let prevSecondaryKey: string | null = null;
  let prevUpcoming: UpcomingRenderResult | null = null;
  let prevRecentKey: string | null = null;
  let prevMacPermsKey: string | null = null;
  let prevDetectedKey: string | null = null;
  let latestState: HomeViewState | null = null;
  let activeRecentFilter: HomeRecentFilterId = 'all';
  let latestRecentItems: readonly HomeRecentMeeting[] = [];
  let latestRecentRefreshing = false;
  let lastSignedInOrg: string | null = null;
  let lastWasDisconnected = false;
  const collapsedAgendaIds = new Set<string>();

  const resetSessionRender = (): void => {
    prevStatusKey = null;
    prevPrimaryKey = null;
    prevSecondaryKey = null;
    prevUpcoming = null;
    prevRecentKey = null;
    prevMacPermsKey = null;
    prevDetectedKey = null;
    try {
      callbacks.onSessionReset?.();
    } catch {
      // A failing reset hook must not stop the render.
    }
  };

  const onSelectRecentFilter = (nextFilter: HomeRecentFilterId): void => {
    if (!isValidRecentFilterId(nextFilter) || nextFilter === activeRecentFilter) return;
    activeRecentFilter = nextFilter;
    prevRecentKey = renderRecentMeetings(
      elements,
      latestRecentItems,
      latestRecentRefreshing,
      activeRecentFilter,
      onSelectRecentFilter,
      callbacks.onOpenRecentMeeting,
      prevRecentKey,
      doc,
    );
  };

  const apply = ((rawState: HomeViewState | null): void => {
    const state = snapshotHomeViewState(rawState);
    if (!state) return;
    latestState = state;
    const disconnected = isDisconnectedHomeState(state);
    const nextOrg = disconnected ? null : extractSignedInOrg(state.statusLines);
    const switchedAccount =
      !disconnected && nextOrg !== null && lastSignedInOrg !== null && nextOrg !== lastSignedInOrg;
    if (disconnected) {
      lastSignedInOrg = null;
      activeRecentFilter = 'all';
      collapsedAgendaIds.clear();
      prevUpcoming = null;
      if (!lastWasDisconnected) resetSessionRender();
    } else if (switchedAccount) {
      lastSignedInOrg = nextOrg;
      activeRecentFilter = 'all';
      collapsedAgendaIds.clear();
      resetSessionRender();
    } else if (nextOrg !== null) {
      lastSignedInOrg = nextOrg;
    }
    lastWasDisconnected = disconnected;

    if (!state.agendaEnabled) {
      collapsedAgendaIds.clear();
    } else if (collapsedAgendaIds.size > 0) {
      const activeAgendaIds = new Set<string>();
      for (const ev of state.upcomingEvents) {
        if (ev.prep) activeAgendaIds.add(ev.prep.agendaId);
      }
      for (const id of collapsedAgendaIds) {
        if (!activeAgendaIds.has(id)) collapsedAgendaIds.delete(id);
      }
    }

    if (elements.dot) elements.dot.dataset.state = state.icon;
    // Pause polite live announcements while the 1-second recording timer ticks so screen readers are not spammed.
    if (elements.statusSection) {
      elements.statusSection.setAttribute('aria-live', state.icon === 'recording' ? 'off' : 'polite');
    }
    const statusLines = visibleHomeStatusLines(state.statusLines);
    const nextStatusKey = safeStringifyKey(statusLines);
    if (nextStatusKey !== prevStatusKey) {
      prevStatusKey = nextStatusKey;
      elements.statusList.textContent = '';
      for (const line of statusLines) {
        const li = doc.createElement('li');
        li.textContent = line;
        elements.statusList.appendChild(li);
      }
      if (elements.statusSection && 'classList' in elements.statusSection) {
        (elements.statusSection as HTMLElement).classList.toggle('hidden', statusLines.length === 0);
      }
    }
    prevPrimaryKey = renderButtons(elements.primaryBox, state.primaryActions, callbacks.onAction, prevPrimaryKey, doc);
    prevDetectedKey = renderDetectedMeeting(
      elements,
      state.detectedMeeting ?? null,
      !disconnected && state.canRecord,
      prevDetectedKey,
      doc,
    );
    prevUpcoming = renderUpcoming(
      elements,
      state,
      callbacks.onRecordEvent,
      callbacks.onOpenPrepMeeting,
      callbacks.onCopyPrep,
      collapsedAgendaIds,
      prevUpcoming,
      doc,
      safeRead(() => now(), Number.NaN),
      now,
    );
    latestRecentItems = state.recentMeetings;
    latestRecentRefreshing = state.recentRefreshing;
    if (latestRecentItems.length === 0) activeRecentFilter = 'all';
    prevRecentKey = renderRecentMeetings(
      elements,
      latestRecentItems,
      latestRecentRefreshing,
      activeRecentFilter,
      onSelectRecentFilter,
      callbacks.onOpenRecentMeeting,
      prevRecentKey,
      doc,
    );
    prevMacPermsKey = renderMacPermissions(elements, state.macPermissions, callbacks, prevMacPermsKey, doc);
    prevSecondaryKey = renderButtons(elements.secondaryBox, state.secondaryActions, callbacks.onAction, prevSecondaryKey, doc);
  }) as HomeApplier;

  apply.tickCountdowns = (tickNowMs?: number): boolean => {
    if (!latestState || !latestState.agendaEnabled || latestState.upcomingEvents.length === 0) return false;
    if (!prevUpcoming || prevUpcoming.rows.length === 0) return false;

    const hasExplicitNow = tickNowMs !== undefined;
    const effectiveNowMs = hasExplicitNow ? tickNowMs : safeRead(() => now(), Number.NaN);
    if (typeof effectiveNowMs !== 'number' || !Number.isFinite(effectiveNowMs)) return false;
    const prepClock: number | (() => number) = hasExplicitNow ? effectiveNowMs : now;

    const hasPrep = latestState.upcomingEvents.some((ev) => ev.prep !== undefined);
    const nextVnDay = hasPrep ? vietnamDateKeyLocal(effectiveNowMs) : null;
    if (hasPrep && nextVnDay !== null && nextVnDay !== prevUpcoming.vnDay) {
      const updatedState: HomeViewState = {
        ...latestState,
        upcomingEvents: latestState.upcomingEvents.map((ev) => {
          const { imminent: _imminent, countdown: _countdown, prep, ...rest } = ev;
          const countdown = formatUpcomingCountdownLocal(ev.startsAt, ev.endsAt, effectiveNowMs);
          const imminent = isImminentLocal(ev.startsAt, effectiveNowMs);
          return {
            ...rest,
            ...(imminent ? { imminent: true } : {}),
            ...(countdown ? { countdown } : {}),
            ...(prep !== undefined ? { prep } : {}),
          };
        }),
      };
      latestState = updatedState;
      prevUpcoming = renderUpcoming(
        elements,
        updatedState,
        callbacks.onRecordEvent,
        callbacks.onOpenPrepMeeting,
        callbacks.onCopyPrep,
        collapsedAgendaIds,
        prevUpcoming,
        doc,
        effectiveNowMs,
        prepClock,
      );
      return true;
    }

    let changed = false;
    for (const row of prevUpcoming.rows) {
      const countdown = formatUpcomingCountdownLocal(row.event.startsAt, row.event.endsAt, effectiveNowMs);
      const imminent = isImminentLocal(row.event.startsAt, effectiveNowMs);
      const nextBadgeKey = safeStringifyKey({ countdown, imminent });
      if (nextBadgeKey === row.badgeKey) continue;
      row.badgeKey = nextBadgeKey;
      row.titleRow.textContent = '';
      row.titleRow.appendChild(row.titleEl);
      appendUpcomingBadges(row.titleRow, countdown, imminent, doc);
      changed = true;
    }
    return changed;
  };

  apply.selectRecentFilter = (filter: HomeRecentFilterId): boolean => {
    if (!isValidRecentFilterId(filter)) return false;
    if (latestRecentItems.length === 0) return false;
    onSelectRecentFilter(filter);
    return true;
  };

  apply.hasUpcomingEvents = (): boolean =>
    Boolean(latestState && !isDisconnectedHomeState(latestState) && latestState.agendaEnabled && latestState.upcomingEvents.length > 0);

  apply.hasRecentMeetings = (): boolean =>
    Boolean(latestState && !isDisconnectedHomeState(latestState) && latestRecentItems.length > 0);

  apply.isSignedIn = (): boolean => Boolean(latestState && !isDisconnectedHomeState(latestState));

  apply.isAgendaEnabled = (): boolean =>
    Boolean(latestState && !isDisconnectedHomeState(latestState) && latestState.agendaEnabled);

  return apply;
}

export interface CountdownTickerOptions {
  readonly intervalMs?: number;
  readonly isHidden: () => boolean;
  readonly hasUpcoming: () => boolean;
  readonly onTick: () => void;
  readonly addVisibilityListener: (cb: () => void) => () => void;
  readonly setIntervalFn?: (cb: () => void, ms: number) => ReturnType<typeof setInterval>;
  readonly clearIntervalFn?: (id: ReturnType<typeof setInterval>) => void;
}

export interface CountdownTickerHandle {
  sync(): void;
  dispose(): void;
  isRunning(): boolean;
}

/** Visibility-aware client-side countdown ticker: runs every 30s while visible, pauses when hidden, syncs on visibility restore (#9855/#10302). */
export function createVisibilityCountdownTicker(options: CountdownTickerOptions): CountdownTickerHandle {
  const rawIntervalMs = options.intervalMs;
  const normalizedIntervalMs =
    typeof rawIntervalMs === 'number' && Number.isFinite(rawIntervalMs) ? Math.floor(rawIntervalMs) : 0;
  const intervalMs =
    normalizedIntervalMs >= 1 ? Math.min(normalizedIntervalMs, MAX_COUNTDOWN_TICK_MS) : HOME_COUNTDOWN_TICK_MS;
  const setIntervalFn = options.setIntervalFn ?? ((cb, ms) => setInterval(cb, ms));
  const clearIntervalFn = options.clearIntervalFn ?? ((id) => clearInterval(id));
  let timerId: ReturnType<typeof setInterval> | null = null;
  let disposed = false;

  // A throwing predicate counts as hidden / no upcoming so the ticker stops instead of leaking.
  const isHiddenSafely = (): boolean => {
    try {
      return Boolean(options.isHidden());
    } catch {
      return true;
    }
  };
  const hasUpcomingSafely = (): boolean => {
    try {
      return Boolean(options.hasUpcoming());
    } catch {
      return false;
    }
  };

  const stop = (): void => {
    if (timerId !== null) {
      const id = timerId;
      timerId = null;
      try {
        clearIntervalFn(id);
      } catch {
        // Interval cleanup is best effort; the handle is already dropped.
      }
    }
  };

  const runTickSafely = (): void => {
    try {
      options.onTick();
    } catch {
      // Keep countdown ticker resilient when a tick callback throws.
    }
  };

  const start = (): void => {
    if (disposed || timerId !== null) return;
    const id = setIntervalFn(() => {
      if (disposed || isHiddenSafely() || !hasUpcomingSafely()) {
        stop();
        return;
      }
      runTickSafely();
    }, intervalMs);
    if (typeof id === 'object' && id !== null && 'unref' in id && typeof (id as { unref?: unknown }).unref === 'function') {
      (id as { unref: () => void }).unref();
    }
    timerId = id;
  };

  const sync = (): void => {
    if (disposed) return;
    if (!isHiddenSafely() && hasUpcomingSafely()) {
      start();
    } else {
      stop();
    }
  };

  const onVisibilityChange = (): void => {
    if (disposed) return;
    if (isHiddenSafely()) {
      stop();
    } else if (hasUpcomingSafely()) {
      runTickSafely();
      if (!disposed && !isHiddenSafely() && hasUpcomingSafely()) {
        start();
      }
    } else {
      stop();
    }
  };

  const removeVisibilityListener = options.addVisibilityListener(onVisibilityChange);

  return {
    sync,
    dispose() {
      if (disposed) return;
      disposed = true;
      stop();
      try {
        if (typeof removeVisibilityListener === 'function') removeVisibilityListener();
      } catch {
        // Listener removal is best effort so dispose always completes.
      }
    },
    isRunning() {
      return timerId !== null;
    },
  };
}

export interface HomeKeyboardShortcutEvent {
  readonly key: string;
  readonly keyCode?: number;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly altKey?: boolean;
  readonly shiftKey?: boolean;
  readonly repeat?: boolean;
  readonly defaultPrevented?: boolean;
  readonly isComposing?: boolean;
  readonly target?: EventTarget | null;
  preventDefault(): void;
}

export interface HomeKeyboardShortcutOptions {
  readonly addKeydownListener: (cb: (event: HomeKeyboardShortcutEvent) => void) => () => void;
  readonly isFilterBarVisible: () => boolean;
  readonly onRefresh: () => void;
  readonly onSelectFilter: (filter: HomeRecentFilterId) => void;
}

/** Wires Desktop Home keyboard triage shortcuts outside editable fields: Cmd/Ctrl+R or F5 refresh, 1-4 recent filter pills (#9855). */
export function bindHomeKeyboardShortcuts(options: HomeKeyboardShortcutOptions): () => void {
  return options.addKeydownListener((event) => {
    if (!event || typeof event !== 'object') return;
    const defaultPrevented = safeRead(() => Boolean(event.defaultPrevented), false);
    const isComposing = safeRead(() => Boolean(event.isComposing), false);
    const keyCode = safeRead(() => event.keyCode, undefined);
    const repeat = safeRead(() => Boolean(event.repeat), false);
    const key = safeRead(() => event.key, undefined);
    if (typeof key !== 'string') return;
    if (defaultPrevented || isComposing || keyCode === 229 || key === 'Process' || repeat) {
      return;
    }
    const target = safeRead(() => event.target ?? null, null);
    if (isEditableKeyboardTarget(target)) return;

    const ctrlKey = safeRead(() => Boolean(event.ctrlKey), false);
    const metaKey = safeRead(() => Boolean(event.metaKey), false);
    const altKey = safeRead(() => Boolean(event.altKey), false);
    const shiftKey = safeRead(() => Boolean(event.shiftKey), false);

    const isRefresh =
      (key === 'F5' && !ctrlKey && !metaKey && !altKey && !shiftKey) ||
      ((metaKey || ctrlKey) && !altKey && !shiftKey && key.toLowerCase() === 'r');
    if (isRefresh) {
      safeRead(() => {
        if (typeof event.preventDefault === 'function') event.preventDefault();
      }, undefined);
      safeRead(() => options.onRefresh(), undefined);
      return;
    }

    if (!ctrlKey && !metaKey && !altKey && !shiftKey) {
      const filter = resolveHomeRecentFilterKeyLocal(key);
      if (filter !== null && safeRead(() => Boolean(options.isFilterBarVisible()), false)) {
        safeRead(() => {
          if (typeof event.preventDefault === 'function') event.preventDefault();
        }, undefined);
        safeRead(() => options.onSelectFilter(filter), undefined);
      }
    }
  });
}

export interface DisclosureElements {
  readonly toggle: {
    textContent: string | null;
    setAttribute(name: string, value: string): void;
    getAttribute(name: string): string | null;
    addEventListener(type: string, cb: () => void): void;
    removeEventListener?(type: string, cb: () => void): void;
    focus?(): void;
  };
  readonly body: {
    setAttribute(name: string, value: string): void;
    removeAttribute(name: string): void;
    dataset?: Record<string, string | undefined>;
    id?: string;
    contains?(node: unknown): boolean;
  };
  readonly label: string;
  /** Returns the focused element; defaults to the global document's activeElement. */
  readonly getActiveElement?: () => unknown;
}

export interface DisclosureToggleHandle {
  (open?: boolean): boolean;
  dispose(): void;
}

/** Wires a collapsible grid disclosure toggle, keeping aria-expanded, aria-controls, aria-hidden, and inert synchronized. */
export function bindDisclosureToggle(opts: DisclosureElements): DisclosureToggleHandle {
  const { toggle, body, label } = opts;
  let isOpen = toggle.getAttribute('aria-expanded') !== 'false';
  let disposed = false;
  if (isNonBlankDomIdLocal(body.id) && !isNonBlankDomIdLocal(toggle.getAttribute('aria-controls'))) {
    toggle.setAttribute('aria-controls', body.id);
  }
  const readActiveElement = (): unknown => {
    try {
      if (typeof opts.getActiveElement === 'function') return opts.getActiveElement();
      return typeof document !== 'undefined' ? document.activeElement : null;
    } catch {
      return null;
    }
  };
  const rescueFocusFromBody = (): void => {
    const active = readActiveElement();
    if (!active || active === (toggle as unknown) || typeof body.contains !== 'function') return;
    try {
      if (body.contains(active)) safeFocus(toggle);
    } catch {
      // Focus rescue is best effort.
    }
  };
  const apply = ((next = !isOpen): boolean => {
    if (disposed) return isOpen;
    if (!next) rescueFocusFromBody();
    isOpen = next;
    toggle.setAttribute('aria-expanded', next ? 'true' : 'false');
    toggle.textContent = next ? 'Thu gọn' : 'Mở rộng';
    toggle.setAttribute('aria-label', `${next ? 'Thu gọn' : 'Mở rộng'} ${label}`);
    if (body.dataset) body.dataset.open = next ? 'true' : 'false';
    else body.setAttribute('data-open', next ? 'true' : 'false');
    if (next) {
      body.removeAttribute('inert');
      body.removeAttribute('aria-hidden');
    } else {
      body.setAttribute('inert', '');
      body.setAttribute('aria-hidden', 'true');
    }
    return isOpen;
  }) as DisclosureToggleHandle;
  const onClick = (): void => {
    if (disposed) return;
    apply(!isOpen);
  };
  apply.dispose = (): void => {
    if (disposed) return;
    disposed = true;
    toggle.removeEventListener?.('click', onClick);
  };
  apply(isOpen);
  toggle.addEventListener('click', onClick);
  return apply;
}

const activeHomeDisposersByWindow = new WeakMap<object, () => void>();
const activeHomeDisposersByDocument = new WeakMap<object, () => void>();

export function bootHomeUi(): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  const rawBridge = safeRead(
    () => (window as unknown as { ludyDesktopBridge?: unknown }).ludyDesktopBridge,
    undefined,
  );
  if (!rawBridge || typeof rawBridge !== 'object') {
    return;
  }
  const onHomeStateFn = safeProp(rawBridge, 'onHomeState');
  const homeInitFn = safeProp(rawBridge, 'homeInit');
  if (typeof onHomeStateFn !== 'function' || typeof homeInitFn !== 'function') {
    return;
  }
  const invokeBridge = (method: keyof HomeBridge, ...args: unknown[]): Promise<unknown> | undefined => {
    const fn = safeProp(rawBridge, method);
    if (typeof fn !== 'function') return undefined;
    return (fn as (...callArgs: unknown[]) => Promise<unknown> | undefined).apply(rawBridge, args);
  };

  const heading = document.getElementById('home-heading');
  const dot = document.getElementById('home-dot');
  const statusSection = document.getElementById('home-status');
  const statusList = document.getElementById('home-status-list');
  const primaryBox = document.getElementById('home-primary-actions');
  const secondaryBox = document.getElementById('home-secondary-actions');
  const upcomingSection = document.getElementById('home-upcoming');
  const upcomingList = document.getElementById('home-upcoming-list');
  const upcomingEmpty = document.getElementById('home-upcoming-empty');
  const upcomingRefresh = document.getElementById('home-upcoming-refresh');
  const upcomingToggle = document.getElementById('home-upcoming-toggle');
  const upcomingBody = document.getElementById('home-upcoming-body');
  const recentSection = document.getElementById('home-recent');
  const recentFilters = document.getElementById('home-recent-filters');
  const recentList = document.getElementById('home-recent-list');
  const recentEmpty = document.getElementById('home-recent-empty');
  const recentRefresh = document.getElementById('home-recent-refresh') as HTMLButtonElement | null;
  const recentToggle = document.getElementById('home-recent-toggle');
  const recentBody = document.getElementById('home-recent-body');
  const macPermsSection = document.getElementById('home-mac-perms');
  const macPermsList = document.getElementById('home-mac-perms-list');
  const permsRefresh = document.getElementById('home-perms-refresh');
  const permsToggle = document.getElementById('home-perms-toggle');
  const macPermsBody = document.getElementById('home-mac-perms-body');
  const detectedSection = document.getElementById('home-detected');
  const detectedTitle = document.getElementById('home-detected-title');
  const detectedBadge = document.getElementById('home-detected-badge');
  const detectedDetail = document.getElementById('home-detected-detail');
  const detectedRecordBtn = document.getElementById('home-detected-record') as HTMLButtonElement | null;
  const detectedSnoozeBtn = document.getElementById('home-detected-snooze') as HTMLButtonElement | null;
  if (!statusList || !primaryBox || !secondaryBox) return;

  // Double-boot guard: dispose any prior instance bound to this window/document before binding new listeners.
  const winObj = typeof window === 'object' && window !== null ? (window as unknown as object) : null;
  const docObj = typeof document === 'object' && document !== null ? (document as unknown as object) : null;
  const prevWinDispose = winObj ? activeHomeDisposersByWindow.get(winObj) : undefined;
  if (prevWinDispose) {
    try {
      prevWinDispose();
    } catch {
      // Ignore teardown errors from any prior instance.
    }
  }
  const prevDocDispose = docObj ? activeHomeDisposersByDocument.get(docObj) : undefined;
  if (prevDocDispose && prevDocDispose !== prevWinDispose) {
    try {
      prevDocDispose();
    } catch {
      // Ignore teardown errors from any prior instance.
    }
  }

  const disclosureDisposers: Array<() => void> = [];
  if (upcomingToggle && upcomingBody) {
    const handle = bindDisclosureToggle({ toggle: upcomingToggle, body: upcomingBody, label: 'Cuộc họp sắp tới' });
    disclosureDisposers.push(() => handle.dispose());
  }
  if (recentToggle && recentBody) {
    const handle = bindDisclosureToggle({ toggle: recentToggle, body: recentBody, label: 'Cuộc họp vừa ghi gần đây' });
    disclosureDisposers.push(() => handle.dispose());
  }
  if (permsToggle && macPermsBody) {
    const handle = bindDisclosureToggle({ toggle: permsToggle, body: macPermsBody, label: 'Quyền ghi âm macOS' });
    disclosureDisposers.push(() => handle.dispose());
  }

  let disposed = false;
  // Each in-flight entry carries a token so a stale settle (after a session reset) never clears a newer call's lock.
  const inFlightIpc = new Map<string, number>();
  let ipcTokenSeq = 0;
  const releaseIpc = (key: string, token: number): void => {
    if (inFlightIpc.get(key) === token) inFlightIpc.delete(key);
  };
  const runGuardedIpc = (key: string, invoke: () => Promise<unknown> | undefined): void => {
    if (disposed || inFlightIpc.has(key)) return;
    ipcTokenSeq += 1;
    const token = ipcTokenSeq;
    inFlightIpc.set(key, token);
    let pending: Promise<unknown> | undefined;
    try {
      pending = invoke();
    } catch {
      releaseIpc(key, token);
      return;
    }
    if (!pending || typeof pending.then !== 'function') {
      releaseIpc(key, token);
      return;
    }
    void Promise.resolve(pending)
      .catch(() => undefined)
      .finally(() => {
        releaseIpc(key, token);
      });
  };

  const applyState = createHomeApplier(
    {
      dot,
      statusSection,
      statusList,
      primaryBox,
      secondaryBox,
      upcomingSection,
      upcomingList,
      upcomingEmpty,
      recentSection,
      recentFilters,
      recentList,
      recentEmpty,
      recentRefreshBtn: recentRefresh,
      macPermsSection,
      macPermsList,
      detectedSection,
      detectedTitle,
      detectedBadge,
      detectedDetail,
      detectedRecordBtn,
      detectedSnoozeBtn,
    },
    {
      onAction: (id) => {
        runGuardedIpc(`action:${id}`, () => invokeBridge('homeAction', id));
      },
      onSessionReset: () => {
        inFlightIpc.clear();
      },
      onRecordEvent: (eventId) => {
        runGuardedIpc(`record-event:${eventId}`, () => invokeBridge('homeRecordEvent', eventId));
      },
      onOpenPrepMeeting: (meetingId) => {
        runGuardedIpc(`open-prep:${meetingId}`, () => invokeBridge('homeOpenPrepMeeting', meetingId));
      },
      onOpenRecentMeeting: (meetingId) => {
        runGuardedIpc(`open-recent:${meetingId}`, () => invokeBridge('homeOpenRecentMeeting', meetingId));
      },
      onRequestMacMic: () => {
        runGuardedIpc('request-mac-mic', () => invokeBridge('homeRequestMacMic'));
      },
      onOpenMacSettings: (target) => {
        runGuardedIpc(`open-mac-settings:${target}`, () => invokeBridge('homeOpenMacSettings', target));
      },
    },
    document,
  );

  const onUpcomingRefreshClick = (): void => {
    if (!applyState.isAgendaEnabled()) return;
    runGuardedIpc('refresh-agenda', () => invokeBridge('homeRefreshAgenda'));
  };
  const onRecentRefreshClick = (): void => {
    if (!applyState.hasRecentMeetings()) return;
    if (recentRefresh?.getAttribute?.('aria-disabled') === 'true') return;
    runGuardedIpc('refresh-recent', () => invokeBridge('homeRefreshRecent'));
  };
  const onPermsRefreshClick = (): void => {
    runGuardedIpc('refresh-permissions', () => invokeBridge('homeRefreshPermissions'));
  };
  const onDetectedRecordClick = (): void => {
    runGuardedIpc('action:record-detected', () => invokeBridge('homeAction', 'record-detected'));
  };
  const onDetectedSnoozeClick = (): void => {
    runGuardedIpc('action:snooze-detected-meeting', () => invokeBridge('homeAction', 'snooze-detected-meeting'));
  };
  upcomingRefresh?.addEventListener('click', onUpcomingRefreshClick);
  recentRefresh?.addEventListener('click', onRecentRefreshClick);
  permsRefresh?.addEventListener('click', onPermsRefreshClick);
  detectedRecordBtn?.addEventListener('click', onDetectedRecordClick);
  detectedSnoozeBtn?.addEventListener('click', onDetectedSnoozeClick);

  const countdownTicker = createVisibilityCountdownTicker({
    intervalMs: HOME_COUNTDOWN_TICK_MS,
    isHidden: () => Boolean(document.hidden),
    hasUpcoming: () => applyState.hasUpcomingEvents(),
    onTick: () => {
      applyState.tickCountdowns();
    },
    addVisibilityListener: (cb) => {
      document.addEventListener?.('visibilitychange', cb);
      return () => {
        document.removeEventListener?.('visibilitychange', cb);
      };
    },
  });

  const isRecentFilterBarVisible = (): boolean => {
    if (!applyState.hasRecentMeetings()) return false;
    if (recentSection && (recentSection.hidden || recentSection.classList?.contains?.('hidden'))) return false;
    if (!recentFilters || recentFilters.hidden || recentFilters.classList?.contains?.('hidden')) return false;
    if (recentBody) {
      if (recentBody.dataset?.open === 'false' || recentBody.getAttribute?.('data-open') === 'false') return false;
      const inertAttr = recentBody.getAttribute?.('inert');
      if (inertAttr !== null && inertAttr !== undefined) return false;
    }
    return true;
  };

  const disposeShortcuts = bindHomeKeyboardShortcuts({
    addKeydownListener: (cb) => {
      const listener = (event: KeyboardEvent) => cb(event);
      window.addEventListener?.('keydown', listener);
      return () => {
        window.removeEventListener?.('keydown', listener);
      };
    },
    isFilterBarVisible: isRecentFilterBarVisible,
    onRefresh: () => {
      if (!applyState.isSignedIn()) return;
      if (applyState.isAgendaEnabled()) {
        runGuardedIpc('refresh-agenda', () => invokeBridge('homeRefreshAgenda'));
      }
      if (applyState.hasRecentMeetings() && recentRefresh?.getAttribute?.('aria-disabled') !== 'true') {
        runGuardedIpc('refresh-recent', () => invokeBridge('homeRefreshRecent'));
      }
    },
    onSelectFilter: (filter) => {
      applyState.selectRecentFilter(filter);
    },
  });

  let receivedPushedState = false;
  let didInitialFocus = false;
  let disposeHomeState: (() => void) | undefined;

  const focusHeadingOnce = (): void => {
    if (didInitialFocus) return;
    didInitialFocus = true;
    const active = safeRead(() => document.activeElement, null);
    const docBody = safeRead(() => (document as { body?: unknown }).body, undefined);
    if (active === null || active === undefined || active === docBody) {
      safeFocus(heading);
    }
  };

  const cleanup = (): void => {
    if (disposed) return;
    disposed = true;
    inFlightIpc.clear();
    if (winObj && activeHomeDisposersByWindow.get(winObj) === cleanup) activeHomeDisposersByWindow.delete(winObj);
    if (docObj && activeHomeDisposersByDocument.get(docObj) === cleanup) activeHomeDisposersByDocument.delete(docObj);
    window.removeEventListener?.('beforeunload', cleanup);
    window.removeEventListener?.('pagehide', cleanup);
    upcomingRefresh?.removeEventListener?.('click', onUpcomingRefreshClick);
    recentRefresh?.removeEventListener?.('click', onRecentRefreshClick);
    permsRefresh?.removeEventListener?.('click', onPermsRefreshClick);
    detectedRecordBtn?.removeEventListener?.('click', onDetectedRecordClick);
    detectedSnoozeBtn?.removeEventListener?.('click', onDetectedSnoozeClick);
    for (const disposeDisclosure of disclosureDisposers) {
      try {
        disposeDisclosure();
      } catch {
        // Best-effort teardown so remaining disposers still run.
      }
    }
    try {
      countdownTicker.dispose();
    } catch {
      // Best-effort teardown.
    }
    try {
      disposeShortcuts();
    } catch {
      // Best-effort teardown.
    }
    if (typeof disposeHomeState === 'function') {
      try {
        disposeHomeState();
      } catch {
        // Ignore bridge unsubscribe errors during teardown.
      }
    }
  };

  if (winObj) activeHomeDisposersByWindow.set(winObj, cleanup);
  if (docObj) activeHomeDisposersByDocument.set(docObj, cleanup);

  try {
    disposeHomeState = (onHomeStateFn as HomeBridge['onHomeState']).call(rawBridge, (state) => {
      if (disposed || !isObjectRecord(state)) return;
      receivedPushedState = true;
      try {
        applyState(state);
        countdownTicker.sync();
      } catch {
        // Keep pushed state listener resilient against unexpected DOM/IPC errors.
      }
      focusHeadingOnce();
    });
  } catch {
    cleanup();
    return;
  }

  let initPromise: Promise<HomeViewState | null>;
  try {
    initPromise = Promise.resolve((homeInitFn as HomeBridge['homeInit']).call(rawBridge));
  } catch {
    cleanup();
    return;
  }

  window.addEventListener?.('beforeunload', cleanup, { once: true });
  window.addEventListener?.('pagehide', cleanup, { once: true });

  void initPromise
    .then((state) => {
      if (disposed || receivedPushedState || !isObjectRecord(state)) return;
      try {
        applyState(state);
        countdownTicker.sync();
      } catch {
        // Keep homeInit handler resilient against unexpected DOM/IPC errors.
      }
      focusHeadingOnce();
    })
    .catch(() => undefined);
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  const readyState = safeRead(() => document.readyState, 'complete');
  if (readyState === 'loading') {
    safeRead(() => document.addEventListener('DOMContentLoaded', () => bootHomeUi(), { once: true }), undefined);
  } else {
    bootHomeUi();
  }
}
