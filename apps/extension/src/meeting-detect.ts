// SPDX-License-Identifier: AGPL-3.0-only
// Live meeting tab detection and bounded room-title extraction for Google Meet, Zoom Web, and Microsoft Teams.
// Never injects content scripts in the background and never reads chat, participants, or full page HTML.
import { MEETINGS_OPTIONAL_HOST_PERMISSIONS } from './manifest-policy.ts';

export type MeetingPlatform = 'google_meet' | 'zoom' | 'teams';

export interface DetectedMeeting {
  platform: MeetingPlatform;
  roomCode: string | null;
  url: string;
}

const TITLE_MAX = 200;
const CONTROL_CHARS = /\p{Cc}+/gu;
const MEET_CODE_RE = /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/i;
const ZOOM_PATH_RE = /^\/(?:wc|j|s)\/(?!home(?:\/|$))[^/]+/i;
const ZOOM_NUMERIC_RE = /^\/(?:wc\/join|wc|j|s)\/(\d{5,15})(?:\/|$)/i;
const TEAMS_PATH_RE = /^\/(?:l\/meetup-join\/.+|meet\/[^/]+|calling\/.+|pre-join-calling\/.+|light-meetings\/.+)/i;
const TEAMS_HASH_RE = /^#\/(?:l\/meetup-join\/|meet\/|calling\/|pre-join-calling\/)/i;
const TEAMS_MEET_RE = /^\/meet\/(\d{5,15})(?:\/|$)/i;
const CLOCK_PIPE_RE = /^\d{1,2}:\d{2}(?:\s*(?:AM|PM|SA|CH))?\s*\|\s*(.*)$/i;

const GENERIC_MEET_TITLES =
  /^(?:(?:Google )?Meet|Ready to join\??|Getting ready\.{0,3}|Joining\.{0,3}|Meeting details|People|In-call messages|You've left the meeting|Bạn đã sẵn sàng tham gia chưa\??|Chi tiết cuộc họp|Mọi người|Tin nhắn trong cuộc gọi)$/i;
const GENERIC_ZOOM_TITLES = /^(?:Zoom(?: Workplace| Meeting)?|Launch Meeting|Join Meeting|Participants|Chat)$/i;
const GENERIC_TEAMS_TITLES =
  /^(?:Microsoft Teams|Teams|Chat|Calendar|Activity|Files|Assignments|Participants|People|Meeting chat|(?:Chat|Calendar|Activity|Files|Assignments)\s*\|.+)$/i;

export function meetingPlatformLabel(platform: MeetingPlatform): string {
  if (platform === 'google_meet') return 'Google Meet';
  if (platform === 'zoom') return 'Zoom';
  return 'Microsoft Teams';
}

/** Identifies an active Google Meet, Zoom Web, or Microsoft Teams call tab from its https URL. */
export function detectActiveMeetingTab(tab: { url?: string } | null | undefined): DetectedMeeting | null {
  if (typeof tab?.url !== 'string' || tab.url.trim() === '') return null;
  let parsed: URL;
  try {
    parsed = new URL(tab.url.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '' || parsed.port !== '') return null;
  const host = parsed.hostname.toLowerCase();
  if (host === '' || host.split('.').some((label) => label.length === 0)) return null;

  const trimmedPath = parsed.pathname.replace(/\/+$/, '') || '/';
  const cleanUrl = `${parsed.origin}${parsed.pathname}`;

  if (host === 'meet.google.com') {
    const match = /^\/([a-z]{3}-[a-z]{4}-[a-z]{3})$/i.exec(trimmedPath);
    return match ? { platform: 'google_meet', roomCode: match[1]!.toLowerCase(), url: cleanUrl } : null;
  }

  if (host === 'zoom.us' || host.endsWith('.zoom.us')) {
    if (!ZOOM_PATH_RE.test(trimmedPath)) return null;
    const numMatch = ZOOM_NUMERIC_RE.exec(trimmedPath);
    return { platform: 'zoom', roomCode: numMatch?.[1] ?? null, url: cleanUrl };
  }

  if (host === 'teams.microsoft.com' || host === 'teams.live.com') {
    const hashMeet = TEAMS_HASH_RE.test(parsed.hash);
    const queryMeet = parsed.searchParams.get('meetingjoin') === 'true';
    if (!TEAMS_PATH_RE.test(trimmedPath) && !hashMeet && !(trimmedPath === '/v2' && queryMeet)) {
      return null;
    }
    const numMatch = TEAMS_MEET_RE.exec(trimmedPath);
    return { platform: 'teams', roomCode: numMatch?.[1] ?? null, url: cleanUrl };
  }

  return null;
}

/** Sanitizes and validates an untrusted room title string extracted from a call tab. */
export function cleanExtractedRoomTitle(platform: MeetingPlatform, raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let text = raw.replace(CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim();
  if (text === '') return null;

  const pipeMatch = CLOCK_PIPE_RE.exec(text);
  if (pipeMatch) text = pipeMatch[1]!.trim();

  if (platform === 'google_meet') {
    text = text
      .replace(/^Meet\s*[-\u2013\u2014|:]\s*/i, '')
      .replace(/\s*[-\u2013\u2014|]\s*Google Meet$/i, '')
      .trim();
    const innerPipe = CLOCK_PIPE_RE.exec(text);
    if (innerPipe) text = innerPipe[1]!.trim();
    if (text === '' || MEET_CODE_RE.test(text) || GENERIC_MEET_TITLES.test(text)) return null;
    return text.slice(0, TITLE_MAX);
  }

  if (platform === 'zoom') {
    text = text.replace(/\s*[-\u2013\u2014|]\s*Zoom(?: Workplace| Meeting)?$/i, '').trim();
    if (text === '' || GENERIC_ZOOM_TITLES.test(text)) return null;
    return text.slice(0, TITLE_MAX);
  }

  text = text.replace(/\s*[-\u2013\u2014|]\s*Microsoft Teams$/i, '').trim();
  if (text === '' || GENERIC_TEAMS_TITLES.test(text)) return null;
  text = text.replace(/^Meet\s*\|\s*/i, '').trim();
  if (text === '' || GENERIC_TEAMS_TITLES.test(text)) return null;
  return text.slice(0, TITLE_MAX);
}

/**
 * Self-contained read-only DOM reader injected into an active call tab via `chrome.scripting.executeScript`
 * solely on popup open when Meetings is enabled and scripting access is granted.
 * Must reference zero outer symbols and return only one bounded plain-text room title (never HTML, chat, or attendees).
 */
export function scrapeLiveMeetingTitle(platform: MeetingPlatform): string | null {
  const MAX_LEN = 200;
  const MAX_SCAN_ELEMENTS = 600;
  const MEET_CODE = /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/i;
  const CLOCK_PIPE = /^\d{1,2}:\d{2}(?:\s*(?:AM|PM|SA|CH))?\s*\|\s*(.*)$/i;
  const GENERIC_MEET =
    /^(?:(?:Google )?Meet|Ready to join\??|Getting ready\.{0,3}|Joining\.{0,3}|Meeting details|People|In-call messages|You've left the meeting|Bạn đã sẵn sàng tham gia chưa\??|Chi tiết cuộc họp|Mọi người|Tin nhắn trong cuộc gọi)$/i;
  const GENERIC_ZOOM = /^(?:Zoom(?: Workplace| Meeting)?|Launch Meeting|Join Meeting|Participants|Chat)$/i;
  const GENERIC_TEAMS =
    /^(?:Microsoft Teams|Teams|Chat|Calendar|Activity|Files|Assignments|Participants|People|Meeting chat|(?:Chat|Calendar|Activity|Files|Assignments)\s*\|.+)$/i;
  const NOISE_ANCESTOR =
    '[role="log"], [aria-live], [role="dialog"], [role="menu"], [role="listbox"], [role="list"], [data-participant-id], [data-requested-participant-id], aside, nav, form, input, textarea, select';
  const HIDDEN_ANCESTOR = '[hidden], [aria-hidden="true"], [style*="display:none"], [style*="display: none"]';

  const clean = (raw: string | null | undefined): string | null => {
    if (typeof raw !== 'string') return null;
    // Strip ASCII/C1 control characters and normalize whitespace.
    let text = raw.replace(/\p{Cc}+/gu, ' ').replace(/\s+/g, ' ').trim();
    if (!text) return null;
    const pipe = CLOCK_PIPE.exec(text);
    if (pipe) text = pipe[1]!.trim();
    if (platform === 'google_meet') {
      text = text
        .replace(/^Meet\s*[-\u2013\u2014|:]\s*/i, '')
        .replace(/\s*[-\u2013\u2014|]\s*Google Meet$/i, '')
        .trim();
      const innerPipe = CLOCK_PIPE.exec(text);
      if (innerPipe) text = innerPipe[1]!.trim();
      if (!text || MEET_CODE.test(text) || GENERIC_MEET.test(text)) return null;
      return text.slice(0, MAX_LEN);
    }
    if (platform === 'zoom') {
      text = text.replace(/\s*[-\u2013\u2014|]\s*Zoom(?: Workplace| Meeting)?$/i, '').trim();
      if (!text || GENERIC_ZOOM.test(text)) return null;
      return text.slice(0, MAX_LEN);
    }
    text = text.replace(/\s*[-\u2013\u2014|]\s*Microsoft Teams$/i, '').trim();
    if (!text || GENERIC_TEAMS.test(text)) return null;
    text = text.replace(/^Meet\s*\|\s*/i, '').trim();
    if (!text || GENERIC_TEAMS.test(text)) return null;
    return text.slice(0, MAX_LEN);
  };

  const isVisibleSafe = (el: Element, allowHidden = false): boolean => {
    if (typeof el.closest === 'function') {
      if (el.closest(NOISE_ANCESTOR)) return false;
      if (!allowHidden && el.closest(HIDDEN_ANCESTOR)) return false;
    }
    if (!allowHidden && typeof getComputedStyle === 'function') {
      try {
        const style = getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') return false;
      } catch {
        // Ignore elements without computed styles in synthetic environments.
      }
    }
    return true;
  };

  // Extracts visible text while excluding any chat/participant/hidden descendant subtrees.
  const readSafeText = (el: Element, allowHidden = false): string => {
    const anyEl = el as unknown as {
      childNodes?: ArrayLike<{ nodeType?: number; textContent?: string | null }>;
      querySelector?: (selector: string) => Element | null;
      matches?: (selector: string) => boolean;
      textContent?: string | null;
    };
    const list = anyEl.childNodes;
    if (list && typeof list.length === 'number') {
      const chunks: string[] = [];
      const walk = (node: { nodeType?: number; textContent?: string | null; childNodes?: ArrayLike<unknown> }, depth: number): void => {
        if (depth > 8 || chunks.length > 64) return;
        if (node.nodeType === 3) {
          if (node.textContent) chunks.push(node.textContent);
          return;
        }
        const maybeEl = node as unknown as Element & { matches?: (s: string) => boolean; childNodes?: ArrayLike<{ nodeType?: number; textContent?: string | null }> };
        if (typeof maybeEl.matches === 'function') {
          if (maybeEl.matches(NOISE_ANCESTOR)) return;
          if (!allowHidden && maybeEl.matches(HIDDEN_ANCESTOR)) return;
          if (!allowHidden && typeof getComputedStyle === 'function') {
            try {
              const st = getComputedStyle(maybeEl);
              if (st.display === 'none' || st.visibility === 'hidden') return;
            } catch {
              // Ignore synthetic elements without computed styles.
            }
          }
        }
        const kids = maybeEl.childNodes;
        if (kids && typeof kids.length === 'number') {
          for (let i = 0; i < kids.length; i += 1) {
            const kid = kids[i];
            if (kid) walk(kid, depth + 1);
          }
        }
      };
      walk(el as unknown as { nodeType?: number; textContent?: string | null }, 0);
      return chunks.join('');
    }
    if (typeof anyEl.querySelector === 'function') {
      if (anyEl.querySelector(NOISE_ANCESTOR)) return '';
      if (!allowHidden && anyEl.querySelector(HIDDEN_ANCESTOR)) return '';
    }
    return anyEl.textContent ?? '';
  };

  const inHeaderOrBar = (el: Element): boolean => {
    const vh = typeof window !== 'undefined' ? window.innerHeight : 0;
    const vw = typeof window !== 'undefined' ? window.innerWidth : 0;
    if (!vh || !vw || typeof el.getBoundingClientRect !== 'function') return true;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return true;
    return rect.left < vw * 0.65 && (rect.top < 140 || rect.bottom > vh - 140);
  };

  if (platform === 'google_meet') {
    for (const attr of ['data-meeting-title', 'data-call-title']) {
      for (const el of document.querySelectorAll(`[${attr}]`)) {
        if (!isVisibleSafe(el, true)) continue;
        const fromAttr = clean(el.getAttribute(attr));
        if (fromAttr) return fromAttr;
        if (isVisibleSafe(el, false)) {
          const fromText = clean(readSafeText(el, false));
          if (fromText) return fromText;
        }
      }
    }

    // Pre-filter on short text + clock-pipe pattern before style/layout checks to stay O(1) fast on huge DOMs.
    let bestClockTitle: string | null = null;
    let scanned = 0;
    for (const el of document.querySelectorAll('span, div, p, button')) {
      scanned += 1;
      if (scanned > MAX_SCAN_ELEMENTS) break;
      const childCount = el.children?.length ?? 0;
      if (childCount > 4) continue;
      const shallowRaw = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
      if (shallowRaw.length === 0 || shallowRaw.length > 240 || !CLOCK_PIPE.test(shallowRaw)) continue;
      if (!isVisibleSafe(el, false) || !inHeaderOrBar(el)) continue;
      const candidate = clean(readSafeText(el, false));
      if (candidate) {
        bestClockTitle = candidate;
        if (childCount === 0) return candidate;
      }
    }
    if (bestClockTitle) return bestClockTitle;

    let headingScanned = 0;
    for (const el of document.querySelectorAll('h1, h2, [role="heading"]')) {
      headingScanned += 1;
      if (headingScanned > 60) break;
      if (!isVisibleSafe(el, false) || !inHeaderOrBar(el)) continue;
      const candidate = clean(readSafeText(el, false));
      if (candidate) return candidate;
    }

    return clean(document.title);
  }

  if (platform === 'zoom') {
    let zoomScanned = 0;
    for (const el of document.querySelectorAll('[data-testid="meeting-topic"], .meeting-topic, #meeting-topic, [class*="meeting-info"] h1, [class*="meeting-info"] h2, h1, h2, [role="heading"]')) {
      zoomScanned += 1;
      if (zoomScanned > 60) break;
      if (!isVisibleSafe(el, false)) continue;
      const candidate = clean(readSafeText(el, false));
      if (candidate) return candidate;
    }
    return clean(document.title);
  }

  let teamsScanned = 0;
  for (const el of document.querySelectorAll('[data-tid="call-title"], [data-tid="meeting-title"], [data-tid="meeting-header-title"], [data-tid="title"], h1, h2, [role="heading"]')) {
    teamsScanned += 1;
    if (teamsScanned > 60) break;
    if (!isVisibleSafe(el, false)) continue;
    const candidate = clean(readSafeText(el, false));
    if (candidate) return candidate;
  }
  return clean(document.title);
}

export interface LiveTitleExtractionApis {
  permissions: Pick<typeof chrome.permissions, 'contains'>;
  scripting?: {
    executeScript: (injection: {
      target: { tabId: number };
      func: (platform: MeetingPlatform) => string | null;
      args?: [MeetingPlatform];
    }) => Promise<Array<{ result?: unknown }>>;
  } | undefined;
}

/** Extracts a bounded plain-text room title from an active call tab only when explicit host + scripting auto-detect opt-in is granted. */
export async function extractLiveMeetingTitle(
  tab: { id?: number; url?: string } | null | undefined,
  apis: LiveTitleExtractionApis,
): Promise<string | null> {
  const detected = detectActiveMeetingTab(tab);
  if (!detected || tab?.id === undefined || typeof apis.scripting?.executeScript !== 'function') return null;

  const [hasScripting, hasOrigins] = await Promise.all([
    apis.permissions.contains({ permissions: ['scripting'] }).catch(() => false),
    apis.permissions.contains({ origins: [...MEETINGS_OPTIONAL_HOST_PERMISSIONS] }).catch(() => false),
  ]);
  if (!hasScripting || !hasOrigins) return null;

  try {
    const results = await apis.scripting.executeScript({
      target: { tabId: tab.id },
      func: scrapeLiveMeetingTitle,
      args: [detected.platform],
    });
    return cleanExtractedRoomTitle(detected.platform, results?.[0]?.result);
  } catch {
    return null;
  }
}
