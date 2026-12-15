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
import type { StorageArea } from './state.ts';

export const LAST_CONSENT_METHOD_KEY = 'ludy-extension-last-consent-method';
export const LAST_SUMMARY_TEMPLATE_KEY = 'ludy-extension-last-summary-template';
const TITLE_MAX = 200;

const MEET_HOST = 'meet.google.com';
const ZOOM_HOST = 'zoom.us';
const TEAMS_HOSTS = ['teams.microsoft.com', 'teams.live.com'] as const;

const MEET_CODE = /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/i;
const CONTROL_CHARS = /\p{Cc}+/gu;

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

function hostMatches(host: string, allowed: string): boolean {
  return host === allowed || host.endsWith(`.${allowed}`);
}

function cleanTabTitle(raw: string): string {
  return raw.replace(CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim();
}

export function suggestMeetingTitle(
  tab: { url?: string; title?: string } | null | undefined,
  now: Date,
  lang: 'vi' | 'en',
): string | null {
  if (typeof tab?.url !== 'string' || typeof tab?.title !== 'string') return null;
  const rawTitle = cleanTabTitle(tab.title);
  if (rawTitle === '') return null;

  let parsed: URL;
  try {
    parsed = new URL(tab.url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '') return null;

  const host = parsed.hostname.toLowerCase();
  const stamp = formatMeetingStamp(now);

  if (hostMatches(host, MEET_HOST)) {
    const cleaned = rawTitle
      .replace(/^Meet\s*[-\u2013\u2014|:]\s*/i, '')
      .replace(/\s*[-\u2013\u2014|]\s*Google Meet$/i, '')
      .trim();
    if (cleaned === '' || /^(?:Google )?Meet$/i.test(cleaned) || MEET_CODE.test(cleaned)) {
      return lang === 'en' ? `Google Meet ${stamp}` : `Họp Google Meet ${stamp}`;
    }
    return cleaned.slice(0, TITLE_MAX);
  }

  if (hostMatches(host, ZOOM_HOST)) {
    const cleaned = rawTitle.replace(/\s*[-\u2013\u2014|]\s*Zoom(?: Workplace| Meeting)?$/i, '').trim();
    if (cleaned === '' || /^(?:Zoom(?: Workplace| Meeting)?|Launch Meeting|Join Meeting)$/i.test(cleaned)) {
      return lang === 'en' ? `Zoom Meeting ${stamp}` : `Họp Zoom ${stamp}`;
    }
    return cleaned.slice(0, TITLE_MAX);
  }

  if (TEAMS_HOSTS.some((allowed) => hostMatches(host, allowed))) {
    const cleaned = rawTitle.replace(/\s*[-\u2013\u2014|]\s*Microsoft Teams$/i, '').trim();
    if (cleaned === '' || /^(?:Microsoft Teams|Teams|Chat|Calendar|Activity)$/i.test(cleaned)) {
      return lang === 'en' ? `Teams Meeting ${stamp}` : `Họp Teams ${stamp}`;
    }
    return cleaned.slice(0, TITLE_MAX);
  }

  return null;
}
