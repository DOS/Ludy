// SPDX-License-Identifier: AGPL-3.0-only
// Pre-recording UX helpers (#7919): clean default titles from allowlisted active meeting tabs (never non-meeting tabs),
// 1-click timestamped quick titles, and remembering the member's last-used consent method while keeping consentAgreed
// strictly unchecked on every recording (ADR-0047).
import {
  CONSENT_METHODS,
  DEFAULT_SUMMARY_TEMPLATE,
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

export function isConsentMethod(value: unknown): value is ConsentMethod {
  return typeof value === 'string' && (CONSENT_METHODS as readonly string[]).includes(value);
}

export function readLastConsentMethod(raw: unknown, strictOrg = false): ConsentMethod | '' {
  if (!isConsentMethod(raw)) return '';
  if (strictOrg && raw === 'told_at_start') return '';
  return raw;
}

export async function loadLastConsentMethod(area: StorageArea, strictOrg = false): Promise<ConsentMethod | ''> {
  try {
    const stored = await area.get(LAST_CONSENT_METHOD_KEY);
    return readLastConsentMethod(stored[LAST_CONSENT_METHOD_KEY], strictOrg);
  } catch {
    return '';
  }
}

export async function saveLastConsentMethod(area: StorageArea, method: ConsentMethod): Promise<void> {
  await area.set({ [LAST_CONSENT_METHOD_KEY]: method });
}

export async function clearLastConsentMethod(area: StorageArea): Promise<void> {
  await area.remove(LAST_CONSENT_METHOD_KEY);
}

export function readLastSummaryTemplate(raw: unknown): BuiltInSummaryTemplate {
  return normalizeSummaryTemplate(raw);
}

export async function loadLastSummaryTemplate(area: StorageArea): Promise<BuiltInSummaryTemplate> {
  try {
    const stored = await area.get(LAST_SUMMARY_TEMPLATE_KEY);
    return readLastSummaryTemplate(stored[LAST_SUMMARY_TEMPLATE_KEY]);
  } catch {
    return DEFAULT_SUMMARY_TEMPLATE;
  }
}

export async function saveLastSummaryTemplate(area: StorageArea, template: BuiltInSummaryTemplate): Promise<void> {
  await area.set({ [LAST_SUMMARY_TEMPLATE_KEY]: normalizeSummaryTemplate(template) });
}

export async function clearLastSummaryTemplate(area: StorageArea): Promise<void> {
  await area.remove(LAST_SUMMARY_TEMPLATE_KEY);
}

function two(n: number): string {
  return String(n).padStart(2, '0');
}

export function formatMeetingStamp(now: Date): string {
  return `${two(now.getHours())}:${two(now.getMinutes())} ${two(now.getDate())}/${two(now.getMonth() + 1)}`;
}

export function quickMeetingTitle(now: Date, lang: 'vi' | 'en'): string {
  const stamp = formatMeetingStamp(now);
  return lang === 'en' ? `Meeting ${stamp}` : `Cuộc họp ${stamp}`;
}

export function fallbackMeetingTitle(platform: MeetingPlatform, now: Date, lang: 'vi' | 'en'): string {
  const stamp = formatMeetingStamp(now);
  if (platform === 'google_meet') return lang === 'en' ? `Google Meet ${stamp}` : `Họp Google Meet ${stamp}`;
  if (platform === 'zoom') return lang === 'en' ? `Zoom Meeting ${stamp}` : `Họp Zoom ${stamp}`;
  return lang === 'en' ? `Teams Meeting ${stamp}` : `Họp Teams ${stamp}`;
}

export function resolveLiveBannerDetail(
  detected: DetectedMeeting,
  tabTitle: string | undefined,
  extractedRoomTitle: string | null = null,
): string | null {
  const cleanRoom = cleanExtractedRoomTitle(detected.platform, extractedRoomTitle) ?? cleanExtractedRoomTitle(detected.platform, tabTitle);
  return cleanRoom ?? detected.roomCode;
}

export function suggestMeetingTitle(
  tab: { url?: string; title?: string } | null | undefined,
  now: Date,
  lang: 'vi' | 'en',
  extractedRoomTitle: string | null = null,
): string | null {
  const detected = detectActiveMeetingTab(tab);
  if (!detected) return null;
  const cleanRoom = cleanExtractedRoomTitle(detected.platform, extractedRoomTitle) ?? cleanExtractedRoomTitle(detected.platform, tab?.title);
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
  const detected = detectActiveMeetingTab(params.tab);
  if (!detected) return { status: 'not_found' };

  const cleanRoom =
    cleanExtractedRoomTitle(detected.platform, params.extractedRoomTitle) ??
    cleanExtractedRoomTitle(detected.platform, params.tab?.title);
  const trimmedCurrent = params.currentTitle.trim();

  if (cleanRoom) {
    if (trimmedCurrent === '' || !params.titleEditedByUser || params.forceReplace === true || trimmedCurrent === cleanRoom) {
      return { status: 'updated', title: cleanRoom, isFallback: false };
    }
    return { status: 'kept_manual', detectedTitle: cleanRoom };
  }

  if (trimmedCurrent === '') {
    return { status: 'updated', title: fallbackMeetingTitle(detected.platform, params.now, params.lang), isFallback: true };
  }
  return { status: 'not_found' };
}
