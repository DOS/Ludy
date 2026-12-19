// SPDX-License-Identifier: AGPL-3.0-only
// Live meeting tab detection and bounded room-title extraction for Google Meet, Zoom Web, and Microsoft Teams.
// Never injects content scripts in the background and never reads chat, participants, or full page HTML.
import { MEETINGS_OPTIONAL_HOST_PERMISSIONS } from './manifest-policy.ts';

export type MeetingPlatform = 'google_meet' | 'zoom' | 'teams';

export type ActiveTabCaptureStatus = 'meeting' | 'capturable' | 'restricted' | 'unknown';

export interface DetectedMeeting {
  platform: MeetingPlatform;
  roomCode: string | null;
  url: string;
}

const TITLE_MAX = 200;
const CONTROL_CHARS = /\p{Cc}+/gu;
const FORMAT_CHARS = /\p{Cf}+/gu;
const MEET_CODE_RE = /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/i;
const ZOOM_PATH_RE = /^\/(?:wc|j|s)\/(?!home(?:\/|$))[^/]+/i;
const ZOOM_NUMERIC_RE = /^\/(?:wc\/join|wc|j|s)\/(\d{5,15})(?:\/|$)/i;
const TEAMS_PATH_RE = /^\/(?:l\/meetup-join\/.+|meet\/[^/]+|calling\/.+|pre-join-calling\/.+|light-meetings\/.+)/i;
const TEAMS_HASH_RE = /^#\/(?:l\/meetup-join\/|meet\/|calling\/|pre-join-calling\/)/i;
const TEAMS_MEET_RE = /^\/meet\/(\d{5,15})(?:\/|$)/i;
const CLOCK_ONLY_RE = /^\d{1,2}:\d{2}(?:\s*(?:AM|PM|SA|CH))?$/i;
const CLOCK_RANGE_RE = /^\d{1,2}:\d{2}(?:\s*(?:AM|PM|SA|CH))?\s*[-\u2013\u2014]\s*\d{1,2}:\d{2}(?:\s*(?:AM|PM|SA|CH))?$/i;
const CLOCK_SEP_RE = /^\d{1,2}:\d{2}(?:\s*(?:AM|PM|SA|CH))?\s*(?:\||[\u00b7\u2022\u2013\u2014]|-(?=\s|$))\s*(.*)$/i;

const GENERIC_MEET_TITLES =
  /^(?:(?:Google )?Meet|Ready to join\??|Getting ready(?:\.{0,3}|\u2026)?|Joining(?:\.{0,3}|\u2026)?|Asking to be let in(?:\.{0,3}|\u2026)?|Meeting details|Instant meeting|People|In-call messages|You(?:'|\u2019)ve left the meeting|Returning to home screen(?:\.{0,3}|\u2026)?|No one else is here|Bạn đã sẵn sàng tham gia chưa\??|Sẵn sàng tham gia\??|Đang tham gia(?:\.{0,3}|\u2026)?|Đang chuẩn bị(?:\.{0,3}|\u2026)?|Đang yêu cầu tham gia(?:\.{0,3}|\u2026)?|Bạn đã rời khỏi cuộc họp|Cuộc họp tức thì|Chi tiết cuộc họp|Thông tin chi tiết về cuộc họp|Mọi người|Tin nhắn trong cuộc gọi|Chưa có ai khác ở đây)$/i;
const GENERIC_ZOOM_TITLES = /^(?:Zoom(?: Workplace| Meeting)?|Launch Meeting|Join Meeting|Participants|Chat)$/i;
const GENERIC_TEAMS_TITLES =
  /^(?:Microsoft Teams|Teams|Chat|Calendar|Activity|Files|Assignments|Participants|People|Meeting chat|(?:Chat|Calendar|Activity|Files|Assignments)\s*\|.+)$/i;
const RESTRICTED_SCHEMES = new Set([
  'chrome:',
  'edge:',
  'about:',
  'chrome-extension:',
  'chrome-untrusted:',
  'chrome-search:',
  'devtools:',
  'view-source:',
  'brave:',
  'opera:',
  'vivaldi:',
  'edge-extension:',
  'moz-extension:',
]);

export function meetingPlatformLabel(platform: MeetingPlatform): string {
  if (platform === 'google_meet') return 'Google Meet';
  if (platform === 'zoom') return 'Zoom';
  return 'Microsoft Teams';
}

/** Classifies whether the active browser tab is a recognized call, a capturable web page, a restricted internal page, or unknown. */
export function diagnoseActiveTabCapture(tab: { url?: string } | null | undefined): ActiveTabCaptureStatus {
  if (typeof tab?.url !== 'string' || tab.url.trim() === '') return 'unknown';
  let parsed: URL;
  try {
    parsed = new URL(tab.url.trim());
  } catch {
    return 'unknown';
  }
  const proto = parsed.protocol.toLowerCase();
  if (RESTRICTED_SCHEMES.has(proto)) return 'restricted';
  if (proto !== 'https:' && proto !== 'http:') return 'unknown';

  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname.toLowerCase();
  if (
    host === 'chromewebstore.google.com' ||
    (host === 'chrome.google.com' && (path === '/webstore' || path.startsWith('/webstore/')))
  ) {
    return 'restricted';
  }

  return detectActiveMeetingTab(tab) ? 'meeting' : 'capturable';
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
    let queryMeet = false;
    for (const [key, value] of parsed.searchParams) {
      if (key.toLowerCase() === 'meetingjoin' && value.trim().toLowerCase() === 'true') {
        queryMeet = true;
        break;
      }
    }
    if (!TEAMS_PATH_RE.test(trimmedPath) && !hashMeet && !(trimmedPath.toLowerCase() === '/v2' && queryMeet)) {
      return null;
    }
    const numMatch = TEAMS_MEET_RE.exec(trimmedPath);
    return { platform: 'teams', roomCode: numMatch?.[1] ?? null, url: cleanUrl };
  }

  return null;
}

const normalizeRoomText = (raw: string): string =>
  raw.replace(FORMAT_CHARS, '').replace(CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim();

const truncateRoomText = (text: string, max: number): string => {
  if (max <= 0) return '';
  const safe = typeof text.toWellFormed === 'function' ? text.toWellFormed() : text;
  if (safe.length <= max) return safe;
  let end = max;
  while (end > 0) {
    const code = safe.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    } else {
      break;
    }
  }
  return safe.slice(0, end).trimEnd();
};

/** Sanitizes and validates an untrusted room title string extracted from a call tab. */
export function cleanExtractedRoomTitle(platform: MeetingPlatform, raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let text = normalizeRoomText(raw);
  if (text === '') return null;

  if (CLOCK_RANGE_RE.test(text)) return null;
  const sepMatch = CLOCK_SEP_RE.exec(text);
  if (sepMatch) text = sepMatch[1]!.trim();

  if (platform === 'google_meet') {
    text = text
      .replace(/^Meet\s*[-\u2013\u2014|:]\s*/i, '')
      .replace(/\s*[-\u2013\u2014|]\s*Google Meet$/i, '')
      .trim();
    if (CLOCK_RANGE_RE.test(text)) return null;
    const innerSep = CLOCK_SEP_RE.exec(text);
    if (innerSep) text = innerSep[1]!.trim();
    if (text === '' || CLOCK_ONLY_RE.test(text) || CLOCK_RANGE_RE.test(text) || MEET_CODE_RE.test(text) || GENERIC_MEET_TITLES.test(text)) return null;
    return truncateRoomText(text, TITLE_MAX) || null;
  }

  if (platform === 'zoom') {
    text = text.replace(/\s*[-\u2013\u2014|]\s*Zoom(?: Workplace| Meeting)?$/i, '').trim();
    if (text === '' || CLOCK_ONLY_RE.test(text) || CLOCK_RANGE_RE.test(text) || GENERIC_ZOOM_TITLES.test(text)) return null;
    return truncateRoomText(text, TITLE_MAX) || null;
  }

  text = text.replace(/\s*[-\u2013\u2014|]\s*Microsoft Teams$/i, '').trim();
  if (text === '' || CLOCK_ONLY_RE.test(text) || CLOCK_RANGE_RE.test(text) || GENERIC_TEAMS_TITLES.test(text)) return null;
  text = text.replace(/^Meet\s*\|\s*/i, '').trim();
  if (text === '' || CLOCK_ONLY_RE.test(text) || CLOCK_RANGE_RE.test(text) || GENERIC_TEAMS_TITLES.test(text)) return null;
  return truncateRoomText(text, TITLE_MAX) || null;
}

/**
 * Self-contained read-only DOM reader injected into an active call tab via `chrome.scripting.executeScript`
 * solely on popup open or explicit user Re-detect when Meetings is enabled and scripting access is granted.
 * Must reference zero outer symbols and return only one bounded plain-text room title (never HTML, chat, or attendees).
 */
export function scrapeLiveMeetingTitle(platform: MeetingPlatform): string | null {
  const MAX_LEN = 200;
  const MAX_SCAN_ELEMENTS = 600;
  const MEET_CODE = /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/i;
  const CLOCK_ONLY = /^\d{1,2}:\d{2}(?:\s*(?:AM|PM|SA|CH))?$/i;
  const CLOCK_RANGE = /^\d{1,2}:\d{2}(?:\s*(?:AM|PM|SA|CH))?\s*[-\u2013\u2014]\s*\d{1,2}:\d{2}(?:\s*(?:AM|PM|SA|CH))?$/i;
  const CLOCK_HINT = /\d{1,2}:\d{2}/;
  const CLOCK_SEP = /^\d{1,2}:\d{2}(?:\s*(?:AM|PM|SA|CH))?\s*(?:\||[\u00b7\u2022\u2013\u2014]|-(?=\s|$))\s*(.*)$/i;
  const SEP_ONLY = /^(?:\||[-\u00b7\u2022\u2013\u2014])$/;
  const LEADING_SEP = /^(?:\||[\u00b7\u2022\u2013\u2014]|-(?=\s))\s*/;
  const GENERIC_MEET =
    /^(?:(?:Google )?Meet|Ready to join\??|Getting ready(?:\.{0,3}|\u2026)?|Joining(?:\.{0,3}|\u2026)?|Asking to be let in(?:\.{0,3}|\u2026)?|Meeting details|Instant meeting|People|In-call messages|You(?:'|\u2019)ve left the meeting|Returning to home screen(?:\.{0,3}|\u2026)?|No one else is here|Bạn đã sẵn sàng tham gia chưa\??|Sẵn sàng tham gia\??|Đang tham gia(?:\.{0,3}|\u2026)?|Đang chuẩn bị(?:\.{0,3}|\u2026)?|Đang yêu cầu tham gia(?:\.{0,3}|\u2026)?|Bạn đã rời khỏi cuộc họp|Cuộc họp tức thì|Chi tiết cuộc họp|Thông tin chi tiết về cuộc họp|Mọi người|Tin nhắn trong cuộc gọi|Chưa có ai khác ở đây)$/i;
  const GENERIC_ZOOM = /^(?:Zoom(?: Workplace| Meeting)?|Launch Meeting|Join Meeting|Participants|Chat)$/i;
  const GENERIC_TEAMS =
    /^(?:Microsoft Teams|Teams|Chat|Calendar|Activity|Files|Assignments|Participants|People|Meeting chat|(?:Chat|Calendar|Activity|Files|Assignments)\s*\|.+)$/i;
  const NOISE_ANCESTOR =
    '[role="log"], [aria-live], [role="dialog"], [role="alertdialog"], [role="complementary"], [role="menu"], [role="listbox"], [role="list"], [data-participant-id], [data-requested-participant-id], aside, nav, form, input, textarea, select';
  const HIDDEN_ANCESTOR = '[hidden], [aria-hidden="true"], [style*="display:none"], [style*="display: none"]';

  const normalizeText = (raw: string): string =>
    raw.replace(/\p{Cf}+/gu, '').replace(/\p{Cc}+/gu, ' ').replace(/\s+/g, ' ').trim();

  const truncateSafe = (text: string, max: number): string => {
    if (max <= 0) return '';
    const safe = typeof text.toWellFormed === 'function' ? text.toWellFormed() : text;
    if (safe.length <= max) return safe;
    let end = max;
    while (end > 0) {
      const code = safe.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) {
        end -= 1;
      } else {
        break;
      }
    }
    return safe.slice(0, end).trimEnd();
  };

  const clean = (raw: string | null | undefined): string | null => {
    if (typeof raw !== 'string') return null;
    // Strip Unicode format/bidi/zero-width chars, replace control chars, and normalize whitespace.
    let text = normalizeText(raw);
    if (!text || CLOCK_RANGE.test(text)) return null;
    const sep = CLOCK_SEP.exec(text);
    if (sep) text = sep[1]!.trim();
    if (platform === 'google_meet') {
      text = text
        .replace(/^Meet\s*[-\u2013\u2014|:]\s*/i, '')
        .replace(/\s*[-\u2013\u2014|]\s*Google Meet$/i, '')
        .trim();
      if (CLOCK_RANGE.test(text)) return null;
      const innerSep = CLOCK_SEP.exec(text);
      if (innerSep) text = innerSep[1]!.trim();
      if (!text || CLOCK_ONLY.test(text) || CLOCK_RANGE.test(text) || MEET_CODE.test(text) || GENERIC_MEET.test(text)) return null;
      return truncateSafe(text, MAX_LEN) || null;
    }
    if (platform === 'zoom') {
      text = text.replace(/\s*[-\u2013\u2014|]\s*Zoom(?: Workplace| Meeting)?$/i, '').trim();
      if (!text || CLOCK_ONLY.test(text) || CLOCK_RANGE.test(text) || GENERIC_ZOOM.test(text)) return null;
      return truncateSafe(text, MAX_LEN) || null;
    }
    text = text.replace(/\s*[-\u2013\u2014|]\s*Microsoft Teams$/i, '').trim();
    if (!text || CLOCK_ONLY.test(text) || CLOCK_RANGE.test(text) || GENERIC_TEAMS.test(text)) return null;
    text = text.replace(/^Meet\s*\|\s*/i, '').trim();
    if (!text || CLOCK_ONLY.test(text) || CLOCK_RANGE.test(text) || GENERIC_TEAMS.test(text)) return null;
    return truncateSafe(text, MAX_LEN) || null;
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

  const isValidTitleSibling = (sib: Element): boolean => {
    const anySib = sib as unknown as {
      tagName?: string;
      getAttribute?: (name: string) => string | null;
      querySelector?: (selector: string) => Element | null;
      children?: ArrayLike<Element>;
    };
    if (typeof anySib.tagName === 'string' && anySib.tagName.toUpperCase() === 'BUTTON') return false;
    if (typeof anySib.getAttribute === 'function' && anySib.getAttribute('role') === 'button') return false;
    if ((anySib.children?.length ?? 0) > 3) return false;
    if (typeof anySib.querySelector === 'function' && anySib.querySelector('button, [role="button"]')) return false;
    return isVisibleSafe(sib, false) && inHeaderOrBar(sib);
  };

  const inspectClockCandidate = (el: Element): { title: string; exact: boolean } | null => {
    const childCount = el.children?.length ?? 0;
    const shallowRaw = normalizeText(el.textContent ?? '');
    if (shallowRaw.length > 240) return null;

    // 1. Compact bottom-bar container holding adjacent clock + (optional visible or aria-hidden divider) + title sibling nodes.
    // Checked before single-node text concatenation so aria-hidden dividers cannot merge the clock into a room code or title.
    if (childCount >= 2 && childCount <= 6 && (shallowRaw.length === 0 || CLOCK_HINT.test(shallowRaw)) && isVisibleSafe(el, false) && inHeaderOrBar(el)) {
      for (let i = 0; i < childCount - 1; i += 1) {
        const clockNode = el.children[i];
        if (!clockNode || !isVisibleSafe(clockNode, false)) continue;
        const clockText = normalizeText(readSafeText(clockNode, false));
        if (!CLOCK_ONLY.test(clockText)) continue;
        for (let j = i + 1; j <= Math.min(childCount - 1, i + 2); j += 1) {
          const sib = el.children[j];
          if (!sib || !isVisibleSafe(sib, false)) continue;
          const sibText = normalizeText(readSafeText(sib, false));
          if (sibText === '' || SEP_ONLY.test(sibText)) continue;
          if (isValidTitleSibling(sib)) {
            const candidate = clean(sibText.replace(LEADING_SEP, ''));
            if (candidate) return { title: candidate, exact: true };
          }
          break;
        }
      }
    }

    // 2. Single node containing clock + visible separator + title (verify separator survived readSafeText).
    if (childCount <= 4 && shallowRaw.length > 0 && CLOCK_SEP.test(shallowRaw)) {
      if (isVisibleSafe(el, false) && inHeaderOrBar(el)) {
        const safeText = normalizeText(readSafeText(el, false));
        if (CLOCK_SEP.test(safeText)) {
          const candidate = clean(safeText);
          if (candidate) return { title: candidate, exact: childCount === 0 };
        }
      }
    }

    // 3. Leaf clock node whose immediate nextElementSibling (after an optional divider) holds the room title.
    if (childCount === 0 && shallowRaw.length > 0 && CLOCK_ONLY.test(shallowRaw) && isVisibleSafe(el, false) && inHeaderOrBar(el)) {
      let sib = (el as Element & { nextElementSibling?: Element | null }).nextElementSibling ?? null;
      for (let hops = 0; hops < 2 && sib; hops += 1) {
        if (!isVisibleSafe(sib, false)) {
          sib = (sib as Element & { nextElementSibling?: Element | null }).nextElementSibling ?? null;
          continue;
        }
        const sibText = normalizeText(readSafeText(sib, false));
        if (sibText === '' || SEP_ONLY.test(sibText)) {
          sib = (sib as Element & { nextElementSibling?: Element | null }).nextElementSibling ?? null;
          continue;
        }
        if (isValidTitleSibling(sib)) {
          const candidate = clean(sibText.replace(LEADING_SEP, ''));
          if (candidate) return { title: candidate, exact: true };
        }
        break;
      }
    }

    return null;
  };

  const scanClockRange = (
    list: ArrayLike<Element>,
    startIndex: number,
    endIndexExclusive: number,
    reverse: boolean,
  ): string | null => {
    let best: string | null = null;
    if (reverse) {
      for (let i = endIndexExclusive - 1; i >= startIndex; i -= 1) {
        const el = list[i];
        if (!el) continue;
        const match = inspectClockCandidate(el);
        if (match) {
          if (match.exact) return match.title;
          if (!best) best = match.title;
        }
      }
    } else {
      for (let i = startIndex; i < endIndexExclusive; i += 1) {
        const el = list[i];
        if (!el) continue;
        const match = inspectClockCandidate(el);
        if (match) {
          if (match.exact) return match.title;
          if (!best) best = match.title;
        }
      }
    }
    return best;
  };

  if (platform === 'google_meet') {
    for (const attr of ['data-meeting-title', 'data-call-title']) {
      let attrScanned = 0;
      for (const el of document.querySelectorAll(`[${attr}]`)) {
        attrScanned += 1;
        if (attrScanned > 60) break;
        if (!isVisibleSafe(el, true)) continue;
        const fromAttr = clean(el.getAttribute(attr));
        if (fromAttr) return fromAttr;
        if (isVisibleSafe(el, false)) {
          const fromText = clean(readSafeText(el, false));
          if (fromText) return fromText;
        }
      }
    }

    // 1. Targeted footer/bottom-bar container scan (bounded).
    let footerBudget = MAX_SCAN_ELEMENTS;
    let footerContainers = 0;
    let footerFallback: string | null = null;
    for (const container of document.querySelectorAll('footer, [role="contentinfo"], [role="toolbar"], [data-call-controls]')) {
      footerContainers += 1;
      if (footerContainers > 20 || footerBudget <= 0) break;
      if (!isVisibleSafe(container, false)) continue;
      const direct = inspectClockCandidate(container);
      if (direct) {
        if (direct.exact) return direct.title;
        if (!footerFallback) footerFallback = direct.title;
      }
      if (typeof container.querySelectorAll === 'function') {
        const inner = container.querySelectorAll('span, div, p, button');
        const innerLen = typeof inner.length === 'number' ? inner.length : 0;
        if (innerLen > 0) {
          const sliceCount = Math.min(innerLen, footerBudget);
          const found = scanClockRange(inner, innerLen - sliceCount, innerLen, true);
          footerBudget -= sliceCount;
          if (found) return found;
        }
      }
    }
    if (footerFallback) return footerFallback;

    // 2. Bounded reverse-order tail scan so Meet's bottom control bar is found even on 1,500-3,000+ node DOMs,
    // followed by a bounded head scan if the document exceeds MAX_SCAN_ELEMENTS.
    const allNodes = document.querySelectorAll('span, div, p, button');
    if (typeof allNodes.length === 'number') {
      const len = allNodes.length;
      const tailStart = Math.max(0, len - MAX_SCAN_ELEMENTS);
      const fromTail = scanClockRange(allNodes, tailStart, len, true);
      if (fromTail) return fromTail;
      if (tailStart > 0) {
        const headEnd = Math.min(tailStart, MAX_SCAN_ELEMENTS);
        const fromHead = scanClockRange(allNodes, 0, headEnd, false);
        if (fromHead) return fromHead;
      }
    } else {
      let scanned = 0;
      let bestFallback: string | null = null;
      for (const el of allNodes) {
        scanned += 1;
        if (scanned > MAX_SCAN_ELEMENTS) break;
        const match = inspectClockCandidate(el);
        if (match) {
          if (match.exact) return match.title;
          if (!bestFallback) bestFallback = match.title;
        }
      }
      if (bestFallback) return bestFallback;
    }

    // 3. Headings: prefer header/bar headings, while allowing pre-join lobby headings (still excluding NOISE_ANCESTOR).
    let lobbyHeading: string | null = null;
    let headingScanned = 0;
    for (const el of document.querySelectorAll('h1, h2, [role="heading"]')) {
      headingScanned += 1;
      if (headingScanned > 60) break;
      if (!isVisibleSafe(el, false)) continue;
      const candidate = clean(readSafeText(el, false));
      if (!candidate) continue;
      if (inHeaderOrBar(el)) return candidate;
      if (!lobbyHeading) lobbyHeading = candidate;
    }
    if (lobbyHeading) return lobbyHeading;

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

/** Maps a detected meeting tab URL to its single pinned optional host permission pattern. */
export function requiredHostOriginForDetected(detected: DetectedMeeting): string | null {
  let parsed: URL;
  try {
    parsed = new URL(detected.url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '' || parsed.port !== '') {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (host === '' || host.split('.').some((label) => label.length === 0)) return null;

  let origin: string | null = null;
  if (detected.platform === 'google_meet' && host === 'meet.google.com') {
    origin = 'https://meet.google.com/*';
  } else if (detected.platform === 'zoom' && (host === 'zoom.us' || host.endsWith('.zoom.us'))) {
    origin = 'https://*.zoom.us/*';
  } else if (detected.platform === 'teams' && host === 'teams.microsoft.com') {
    origin = 'https://teams.microsoft.com/*';
  } else if (detected.platform === 'teams' && host === 'teams.live.com') {
    origin = 'https://teams.live.com/*';
  }
  if (!origin || !(MEETINGS_OPTIONAL_HOST_PERMISSIONS as readonly string[]).includes(origin)) {
    return null;
  }
  return origin;
}

/** Extracts a bounded plain-text room title from an active call tab only when explicit host + scripting auto-detect opt-in is granted. */
export async function extractLiveMeetingTitle(
  tab: { id?: number; url?: string } | null | undefined,
  apis: LiveTitleExtractionApis,
): Promise<string | null> {
  const detected = detectActiveMeetingTab(tab);
  const tabId = tab?.id;
  if (
    !detected ||
    typeof tabId !== 'number' ||
    !Number.isInteger(tabId) ||
    tabId < 0 ||
    typeof apis.scripting?.executeScript !== 'function'
  ) {
    return null;
  }

  const requiredOrigin = requiredHostOriginForDetected(detected);
  if (!requiredOrigin) return null;

  let hasScripting = false;
  let hasOrigin = false;
  try {
    [hasScripting, hasOrigin] = await Promise.all([
      Promise.resolve(apis.permissions.contains({ permissions: ['scripting'] })).catch(() => false),
      Promise.resolve(apis.permissions.contains({ origins: [requiredOrigin] })).catch(() => false),
    ]);
  } catch {
    return null;
  }
  if (!hasScripting || !hasOrigin) return null;

  try {
    const results = await apis.scripting.executeScript({
      target: { tabId },
      func: scrapeLiveMeetingTitle,
      args: [detected.platform],
    });
    if (!Array.isArray(results)) return null;
    return cleanExtractedRoomTitle(detected.platform, results[0]?.result);
  } catch {
    return null;
  }
}
