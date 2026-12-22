// SPDX-License-Identifier: AGPL-3.0-only
// Pre-recording UX helpers (#7919): clean default titles from allowlisted active meeting tabs (never non-meeting tabs),
// 1-click timestamped quick titles, and remembering the member's last-used consent method while keeping consentAgreed
// strictly unchecked on every recording (ADR-0047).
import {
  CONSENT_METHODS,
  DEFAULT_SUMMARY_TEMPLATE,
  isBuiltInSummaryTemplate,
  normalizeSummaryTemplate,
  type BuiltInSummaryTemplate,
  type ConsentMethod,
} from './consent.ts';
import {
  cleanExtractedRoomTitle,
  detectActiveMeetingTab,
  type DetectedMeeting,
  type MeetingPlatform,
} from './meeting-detect.ts';
import type { StorageArea } from './state.ts';

export const LAST_CONSENT_METHOD_KEY = 'ludy-extension-last-consent-method';
export const LAST_SUMMARY_TEMPLATE_KEY = 'ludy-extension-last-summary-template';

const ROOM_CODE_MAX_CODE_POINTS = 200;
const MAX_RAW_TEXT_SCAN_CHARS = 16_384;
const LONE_SURROGATE_RE = /\p{Cs}+/gu;
const LINE_BREAK_OR_TAB_RE = /[\t\n\v\f\r\u0085\u2028\u2029]+/gu;
const INVISIBLE_OR_CONTROL_RE =
  /(?:[\p{Cc}\p{Cf}\u034F\u115F\u1160\u17B4\u17B5\u180E\u2065\u2800\u3164\uFFA0\uFFF9-\uFFFB\u{E0000}-\u{E007F}]|\p{Variation_Selector})+/gu;
const COMBINING_OR_ZWJ_RE = /^[\p{M}\u200D]$/u;

type StorageMethodName = 'get' | 'set' | 'remove';

// Serialize preference reads, writes, and clears per StorageArea so sign-out or org-switch clears
// can never be overwritten by an earlier slow save resolving out of order (#10323).
const storageQueues = new WeakMap<StorageArea, Promise<void>>();

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  try {
    return !Array.isArray(value);
  } catch {
    return false;
  }
}

function readProp(record: Record<string, unknown>, key: string): unknown {
  try {
    return record[key];
  } catch {
    return undefined;
  }
}

function safeHasOwn(record: Record<string, unknown>, key: string): boolean {
  try {
    return Object.hasOwn(record, key);
  } catch {
    return false;
  }
}

function snapshotStorageMethod<K extends StorageMethodName>(
  area: unknown,
  method: K,
): StorageArea[K] | null {
  if (!isPlainRecord(area)) return null;
  const fn = readProp(area, method);
  if (typeof fn !== 'function') return null;
  try {
    return Function.prototype.bind.call(fn, area) as StorageArea[K];
  } catch {
    return null;
  }
}

function isMeetingPlatform(value: unknown): value is MeetingPlatform {
  return value === 'google_meet' || value === 'zoom' || value === 'teams';
}

function sanitizeTabInput(rawTab: unknown): { url?: string; title?: string } | null {
  if (!isPlainRecord(rawTab)) return null;
  const rawUrl = readProp(rawTab, 'url');
  const rawTitle = readProp(rawTab, 'title');
  const out: { url?: string; title?: string } = {};
  if (typeof rawUrl === 'string') out.url = rawUrl;
  if (typeof rawTitle === 'string') out.title = rawTitle;
  return out;
}

function enqueueStorageOp<T, K extends StorageMethodName>(
  area: StorageArea,
  method: K,
  fallback: () => T,
  op: (fn: StorageArea[K]) => Promise<T>,
): Promise<T> {
  if (!isPlainRecord(area)) {
    return Promise.resolve(fallback());
  }
  const prev = storageQueues.get(area) ?? Promise.resolve();
  const execute = async (): Promise<T> => {
    const bound = snapshotStorageMethod(area, method);
    if (!bound) return fallback();
    return op(bound);
  };
  const run = prev.then(execute, execute);
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  storageQueues.set(area, settled);
  return run;
}

function boundCodePoints(text: string, max: number): string {
  if (!Number.isFinite(max) || max <= 0 || text.length === 0) return '';
  const limit = Math.floor(max);
  if (limit <= 0) return '';
  const normalized = text.normalize('NFC');
  const points = Array.from(normalized);
  if (points.length <= limit) return normalized.trimEnd();
  let end = limit;
  const nextPoint = points[end];
  if (nextPoint !== undefined && COMBINING_OR_ZWJ_RE.test(nextPoint)) {
    while (end > 0 && COMBINING_OR_ZWJ_RE.test(points[end - 1] ?? '')) {
      end -= 1;
    }
    if (end > 0) end -= 1;
  }
  while (end > 0 && points[end - 1] === '\u200D') {
    end -= 1;
  }
  return points.slice(0, end).join('').trimEnd();
}

function sliceRawTextBounded(raw: string, maxChars: number): string {
  if (raw.length <= maxChars) return raw;
  let end = maxChars;
  const last = raw.charCodeAt(end - 1);
  const next = raw.charCodeAt(end);
  if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
    end -= 1;
  }
  return raw.slice(0, end);
}

function cleanUnicodeText(raw: string): string {
  const bounded = sliceRawTextBounded(raw, MAX_RAW_TEXT_SCAN_CHARS);
  const withoutLoneSurrogates = bounded.replace(LONE_SURROGATE_RE, '');
  const wellFormed =
    typeof withoutLoneSurrogates.toWellFormed === 'function'
      ? withoutLoneSurrogates.toWellFormed()
      : withoutLoneSurrogates;
  return wellFormed
    .replace(LINE_BREAK_OR_TAB_RE, ' ')
    .replace(INVISIBLE_OR_CONTROL_RE, '')
    .normalize('NFC')
    .replace(/\s+/gu, ' ')
    .trim();
}

function sanitizeRoomCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = cleanUnicodeText(raw);
  if (cleaned === '') return null;
  const bounded = boundCodePoints(cleaned, ROOM_CODE_MAX_CODE_POINTS);
  return bounded === '' ? null : bounded;
}

function normalizeTitleForCompare(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return cleanUnicodeText(raw);
}

export function isConsentMethod(value: unknown): value is ConsentMethod {
  return typeof value === 'string' && (CONSENT_METHODS as readonly string[]).includes(value);
}

export function readLastConsentMethod(raw: unknown, strictOrg = false): ConsentMethod | '' {
  if (!isConsentMethod(raw)) return '';
  if (strictOrg && raw === 'told_at_start') return '';
  return raw;
}

export async function loadLastConsentMethod(area: StorageArea, strictOrg = false): Promise<ConsentMethod | ''> {
  return enqueueStorageOp<ConsentMethod | '', 'get'>(
    area,
    'get',
    () => '',
    async (get) => {
      try {
        const stored: unknown = await get(LAST_CONSENT_METHOD_KEY);
        const raw =
          isPlainRecord(stored) && safeHasOwn(stored, LAST_CONSENT_METHOD_KEY)
            ? readProp(stored, LAST_CONSENT_METHOD_KEY)
            : undefined;
        return readLastConsentMethod(raw, strictOrg);
      } catch {
        return '';
      }
    },
  );
}

export async function saveLastConsentMethod(area: StorageArea, method: ConsentMethod): Promise<void> {
  if (!isConsentMethod(method)) return;
  return enqueueStorageOp<void, 'set'>(
    area,
    'set',
    () => undefined,
    async (set) => {
      await set({ [LAST_CONSENT_METHOD_KEY]: method });
    },
  );
}

export async function clearLastConsentMethod(area: StorageArea): Promise<void> {
  return enqueueStorageOp<void, 'remove'>(
    area,
    'remove',
    () => undefined,
    async (remove) => {
      await remove(LAST_CONSENT_METHOD_KEY);
    },
  );
}

export function readLastSummaryTemplate(raw: unknown): BuiltInSummaryTemplate {
  return normalizeSummaryTemplate(raw);
}

export async function loadLastSummaryTemplate(area: StorageArea): Promise<BuiltInSummaryTemplate> {
  return enqueueStorageOp<BuiltInSummaryTemplate, 'get'>(
    area,
    'get',
    () => DEFAULT_SUMMARY_TEMPLATE,
    async (get) => {
      try {
        const stored: unknown = await get(LAST_SUMMARY_TEMPLATE_KEY);
        const raw =
          isPlainRecord(stored) && safeHasOwn(stored, LAST_SUMMARY_TEMPLATE_KEY)
            ? readProp(stored, LAST_SUMMARY_TEMPLATE_KEY)
            : undefined;
        return readLastSummaryTemplate(raw);
      } catch {
        return DEFAULT_SUMMARY_TEMPLATE;
      }
    },
  );
}

export async function saveLastSummaryTemplate(area: StorageArea, template: BuiltInSummaryTemplate): Promise<void> {
  if (!isBuiltInSummaryTemplate(template)) return;
  return enqueueStorageOp<void, 'set'>(
    area,
    'set',
    () => undefined,
    async (set) => {
      await set({ [LAST_SUMMARY_TEMPLATE_KEY]: template });
    },
  );
}

export async function clearLastSummaryTemplate(area: StorageArea): Promise<void> {
  return enqueueStorageOp<void, 'remove'>(
    area,
    'remove',
    () => undefined,
    async (remove) => {
      await remove(LAST_SUMMARY_TEMPLATE_KEY);
    },
  );
}

function two(n: number): string {
  return String(n).padStart(2, '0');
}

export function formatMeetingStamp(now: Date): string {
  let safeNow: Date;
  try {
    const ms = Date.prototype.getTime.call(now);
    safeNow = Number.isFinite(ms) ? new Date(ms) : new Date();
  } catch {
    safeNow = new Date();
  }
  return `${two(safeNow.getHours())}:${two(safeNow.getMinutes())} ${two(safeNow.getDate())}/${two(safeNow.getMonth() + 1)}`;
}

export function quickMeetingTitle(now: Date, lang: 'vi' | 'en'): string {
  const stamp = formatMeetingStamp(now);
  return lang === 'en' ? `Meeting ${stamp}` : `Cuộc họp ${stamp}`;
}

export function fallbackMeetingTitle(platform: MeetingPlatform, now: Date, lang: 'vi' | 'en'): string {
  if (platform === 'google_meet') {
    const stamp = formatMeetingStamp(now);
    return lang === 'en' ? `Google Meet ${stamp}` : `Họp Google Meet ${stamp}`;
  }
  if (platform === 'zoom') {
    const stamp = formatMeetingStamp(now);
    return lang === 'en' ? `Zoom Meeting ${stamp}` : `Họp Zoom ${stamp}`;
  }
  if (platform === 'teams') {
    const stamp = formatMeetingStamp(now);
    return lang === 'en' ? `Teams Meeting ${stamp}` : `Họp Teams ${stamp}`;
  }
  return quickMeetingTitle(now, lang);
}

export function resolveLiveBannerDetail(
  detected: DetectedMeeting,
  tabTitle: string | undefined,
  extractedRoomTitle: string | null = null,
): string | null {
  if (!isPlainRecord(detected)) return null;
  const platform = readProp(detected, 'platform');
  if (!isMeetingPlatform(platform)) return null;
  const cleanRoom =
    cleanExtractedRoomTitle(platform, extractedRoomTitle) ??
    cleanExtractedRoomTitle(platform, tabTitle);
  return cleanRoom ?? sanitizeRoomCode(readProp(detected, 'roomCode'));
}

export function suggestMeetingTitle(
  tab: { url?: string; title?: string } | null | undefined,
  now: Date,
  lang: 'vi' | 'en',
  extractedRoomTitle: string | null = null,
): string | null {
  const safeTab = sanitizeTabInput(tab);
  const detected = detectActiveMeetingTab(safeTab);
  if (!detected) return null;
  const cleanRoom =
    cleanExtractedRoomTitle(detected.platform, extractedRoomTitle) ??
    cleanExtractedRoomTitle(detected.platform, safeTab?.title);
  if (cleanRoom) return cleanRoom;
  return fallbackMeetingTitle(detected.platform, now, lang);
}

export interface RedetectTitleParams {
  currentTitle: string;
  titleEditedByUser: boolean;
  extractedRoomTitle: string | null;
  tab: { url?: string; title?: string } | null | undefined;
  now: Date;
  lang: 'vi' | 'en';
  forceReplace?: boolean;
}

export type RedetectTitleResult =
  | { status: 'updated'; title: string; isFallback: boolean }
  | { status: 'kept_manual'; detectedTitle: string }
  | { status: 'not_found' };

/**
 * Decides how a manual 1-click Re-detect updates the meeting title input:
 * - Empty or auto-filled titles update cleanly to the detected room title (or a timestamped fallback when empty).
 * - Manually edited titles are preserved unless `forceReplace` is explicitly set, and are never clobbered by a fallback.
 */
export function resolveRedetectTitle(params: RedetectTitleParams): RedetectTitleResult {
  if (!isPlainRecord(params)) return { status: 'not_found' };
  const safeTab = sanitizeTabInput(readProp(params, 'tab'));
  const detected = detectActiveMeetingTab(safeTab);
  if (!detected) return { status: 'not_found' };

  const cleanRoom =
    cleanExtractedRoomTitle(detected.platform, readProp(params, 'extractedRoomTitle')) ??
    cleanExtractedRoomTitle(detected.platform, safeTab?.title);
  const normalizedCurrent = normalizeTitleForCompare(readProp(params, 'currentTitle'));
  const titleEditedByUser = readProp(params, 'titleEditedByUser') === true;
  const forceReplace = readProp(params, 'forceReplace') === true;

  if (cleanRoom) {
    const normalizedRoom = normalizeTitleForCompare(cleanRoom);
    if (
      normalizedCurrent === '' ||
      !titleEditedByUser ||
      forceReplace ||
      normalizedCurrent === normalizedRoom
    ) {
      return { status: 'updated', title: cleanRoom, isFallback: false };
    }
    return { status: 'kept_manual', detectedTitle: cleanRoom };
  }

  if (normalizedCurrent === '') {
    const rawLang = readProp(params, 'lang');
    const lang: 'vi' | 'en' = rawLang === 'en' ? 'en' : 'vi';
    const now = readProp(params, 'now') as Date;
    return { status: 'updated', title: fallbackMeetingTitle(detected.platform, now, lang), isFallback: true };
  }
  return { status: 'not_found' };
}
