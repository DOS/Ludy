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
const RAW_TEXT_MAX_LEN = 4096;
const CONTROL_CHARS = /\p{Cc}+/gu;
const FORMAT_CHARS = /\p{Cf}+/gu;
const INVISIBLE_FILLER_CHARS = /[\u034F\u115F\u1160\u2800\u3164\uFFA0]+/g;
const UNSAFE_URL_CHARS = /[\p{Cc}\p{Cf}\u034F\u115F\u1160\u2800\u3164\uFFA0]/u;
const LONE_SURROGATE_OR_OBJ_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|\uFFFC/g;
const COMBINING_MARK_RE = /^\p{M}/u;
const UNREAD_PREFIX_RE = /^\(\d+\+?\)\s+/;
const MEET_CODE_RE = /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/i;
const ZOOM_PATH_RE = /^(?!\/wc\/(?:join|leave|start|settings)\/?$)\/(?:wc|j|s)\/(?!home(?:\/|$))[^/]+/i;
const ZOOM_NUMERIC_RE = /^\/(?:wc\/join|wc|j|s)\/(\d{5,15})(?:\/|$)/i;
const TEAMS_PATH_RE = /^\/(?:l\/meetup-join\/.+|meet\/[^/]+|calling\/.+|pre-join-calling\/.+|light-meetings\/.+)/i;
const TEAMS_HASH_RE = /^#\/(?:l\/meetup-join\/|meet\/|calling\/|pre-join-calling\/)/i;
const TEAMS_MEET_RE = /^\/meet\/(\d{5,15})(?:\/|$)/i;
const CLOCK_ONLY_RE = /^\d{1,2}:\d{2}(?:\s*(?:AM|PM|SA|CH))?$/i;
const CLOCK_RANGE_RE = /^\d{1,2}:\d{2}(?:\s*(?:AM|PM|SA|CH))?\s*[-\u2013\u2014]\s*\d{1,2}:\d{2}(?:\s*(?:AM|PM|SA|CH))?$/i;
const CLOCK_SEP_RE = /^\d{1,2}:\d{2}(?:\s*(?:AM|PM|SA|CH))?\s*(?:\||[\u00b7\u2022\u2013\u2014]|-(?=\s|$))\s*(.*)$/i;

const GENERIC_MEET_TITLES =
  /^(?:(?:Google )?Meet|Ready to join\??|Getting ready(?:\.{0,3}|\u2026)?|Joining(?:\.{0,3}|\u2026)?|Asking to be let in(?:\.{0,3}|\u2026)?|Meeting details|Instant meeting|People|In-call messages|You(?:'|\u2019)ve left the meeting|Returning to home screen(?:\.{0,3}|\u2026)?|No one else is here|Bạn đã sẵn sàng tham gia chưa\??|Sẵn sàng tham gia\??|Đang tham gia(?:\.{0,3}|\u2026)?|Đang chuẩn bị(?:\.{0,3}|\u2026)?|Đang yêu cầu tham gia(?:\.{0,3}|\u2026)?|Bạn đã rời khỏi cuộc họp|Cuộc họp tức thì|Chi tiết cuộc họp|Thông tin chi tiết về cuộc họp|Mọi người|Tin nhắn trong cuộc gọi|Chưa có ai khác ở đây)$/i;
// Dynamic Google Meet call status and toast notifications (English and Vietnamese) that must never become meeting titles (#13393).
const MEET_SYSTEM_NOTIFICATION_RE =
  /(?:^|\s)(?:(?:was|has been)\s+invited\s+to\s+(?:the|this)\s+(?:meeting|call)|(?:has\s+)?(?:joined|left)\s+(?:the|this)\s+(?:meeting|call)|(?:was|has been)\s+removed\s+from\s+(?:the|this)\s+(?:meeting|call)|(?:wants|asked|is\s+asking)\s+to\s+join\s+(?:the|this)\s+(?:meeting|call)|(?:is(?:\s+now)?|started|stopped)\s+presenting(?:\s+to\s+everyone)?|(?:is\s+sharing|started\s+sharing|stopped\s+sharing)\s+(?:their|his|her|your)?\s*screen|(?:raised|lowered)\s+(?:their|his|her|your)\s+hand|(?:đã\s+)?được\s+mời\s+tham\s+gia\s+(?:cuộc\s+họp|cuộc\s+gọi)(?:\s+này)?|đã\s+(?:tham\s+gia|rời\s+khỏi|bị\s+xóa\s+khỏi)\s+(?:cuộc\s+họp|cuộc\s+gọi)(?:\s+này)?|(?:muốn|đang\s+yêu\s+cầu|yêu\s+cầu)\s+tham\s+gia\s+(?:cuộc\s+họp|cuộc\s+gọi)(?:\s+này)?|(?:đang|đã\s+bắt\s+đầu|đã\s+dừng)\s+trình\s+bày(?:\s+(?:với|cho)\s+mọi\s+người)?|(?:đang|đã\s+bắt\s+đầu|đã\s+dừng)\s+chia\s+sẻ\s+màn\s+hình|đã\s+(?:giơ|hạ)\s+tay)\.?$|^(?:You(?:'|\u2019)re\s+presenting(?:\s+to\s+everyone)?|You\s+are\s+presenting(?:\s+to\s+everyone)?|Bạn\s+đang\s+trình\s+bày(?:\s+(?:với|cho)\s+mọi\s+người)?|Recording\s+(?:has\s+)?(?:started|stopped|will\s+start\s+soon)|Captions?\s+(?:have\s+been\s+)?(?:turned\s+on|turned\s+off|are\s+on|are\s+off)|Your\s+(?:microphone|mic|camera)\s+is\s+(?:muted|unmuted|on|off)|Đã\s+(?:bắt\s+đầu|dừng)\s+ghi(?:\s+(?:hình|âm|cuộc\s+họp))?|Đã\s+(?:bật|tắt)\s+phụ\s+đề|Micro\s+của\s+bạn\s+đang\s+(?:tắt|bật))\.?$/i;
const GENERIC_ZOOM_TITLES =
  /^(?:Zoom(?: Workplace| Meeting)?|Launch Meeting|Join Meeting|Participants|Chat|Tham gia cuộc họp|Khởi chạy cuộc họp|Người tham gia|Trò chuyện|Cuộc trò chuyện trong cuộc họp)$/i;
const GENERIC_TEAMS_TITLES =
  /^(?:Microsoft Teams|Teams|Chat|Calendar|Activity|Files|Assignments|Participants|People|Meeting chat|Trò chuyện|Lịch|Hoạt động|Tệp|Người tham gia|Cuộc trò chuyện trong cuộc họp|Tham gia cuộc họp|(?:Chat|Calendar|Activity|Files|Assignments|Trò chuyện|Lịch|Hoạt động|Tệp)\s*\|.+)$/i;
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

const isMeetingPlatform = (value: unknown): value is MeetingPlatform =>
  value === 'google_meet' || value === 'zoom' || value === 'teams';

const readStringProp = (obj: unknown, key: string): string | null => {
  if (!obj || typeof obj !== 'object') return null;
  try {
    const val = (obj as Record<string, unknown>)[key];
    return typeof val === 'string' ? val : null;
  } catch {
    return null;
  }
};

const readNumberProp = (obj: unknown, key: string): number | null => {
  if (!obj || typeof obj !== 'object') return null;
  try {
    const val = (obj as Record<string, unknown>)[key];
    return typeof val === 'number' ? val : null;
  } catch {
    return null;
  }
};

const parseSafeUrl = (rawUrl: string | null): URL | null => {
  if (rawUrl === null) return null;
  if (UNSAFE_URL_CHARS.test(rawUrl)) return null;
  const trimmed = rawUrl.trim();
  if (trimmed === '') return null;
  try {
    return new URL(trimmed);
  } catch {
    return null;
  }
};

const detectActiveMeetingFromParsedUrl = (parsed: URL): DetectedMeeting | null => {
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
};

export function meetingPlatformLabel(platform: MeetingPlatform): string {
  if (platform === 'google_meet') return 'Google Meet';
  if (platform === 'zoom') return 'Zoom';
  return 'Microsoft Teams';
}

/** Classifies whether the active browser tab is a recognized call, a capturable web page, a restricted internal page, or unknown. */
export function diagnoseActiveTabCapture(tab: { url?: string } | null | undefined): ActiveTabCaptureStatus {
  const parsed = parseSafeUrl(readStringProp(tab, 'url'));
  if (!parsed) return 'unknown';
  const proto = parsed.protocol.toLowerCase();
  if (RESTRICTED_SCHEMES.has(proto)) return 'restricted';
  if (proto !== 'https:' && proto !== 'http:') return 'unknown';

  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname.toLowerCase();
  if (
    host === 'chromewebstore.google.com' ||
    (host === 'chrome.google.com' && (path === '/webstore' || path.startsWith('/webstore/'))) ||
    (host === 'microsoftedge.microsoft.com' && (path === '/addons' || path.startsWith('/addons/')))
  ) {
    return 'restricted';
  }

  return detectActiveMeetingFromParsedUrl(parsed) ? 'meeting' : 'capturable';
}

/** Identifies an active Google Meet, Zoom Web, or Microsoft Teams call tab from its https URL. */
export function detectActiveMeetingTab(tab: { url?: string } | null | undefined): DetectedMeeting | null {
  const parsed = parseSafeUrl(readStringProp(tab, 'url'));
  if (!parsed) return null;
  return detectActiveMeetingFromParsedUrl(parsed);
}

const normalizeRoomText = (raw: string): string =>
  (raw.length > RAW_TEXT_MAX_LEN ? raw.slice(0, RAW_TEXT_MAX_LEN) : raw)
    .replace(LONE_SURROGATE_OR_OBJ_RE, '')
    .replace(FORMAT_CHARS, '')
    .replace(INVISIBLE_FILLER_CHARS, '')
    .replace(CONTROL_CHARS, ' ')
    .normalize('NFC')
    .replace(/\s+/g, ' ')
    .trim();

const prevCodePointLen = (str: string, idx: number): number => {
  if (idx >= 2) {
    const lo = str.charCodeAt(idx - 1);
    const hi = str.charCodeAt(idx - 2);
    if (lo >= 0xdc00 && lo <= 0xdfff && hi >= 0xd800 && hi <= 0xdbff) return 2;
  }
  return 1;
};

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
  if (end > 0 && end < safe.length && COMBINING_MARK_RE.test(safe.slice(end, end + 2))) {
    while (end > 0) {
      const step = prevCodePointLen(safe, end);
      if (!COMBINING_MARK_RE.test(safe.slice(end - step, end))) break;
      end -= step;
    }
    if (end > 0) {
      end -= prevCodePointLen(safe, end);
    }
  }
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
  if (!isMeetingPlatform(platform)) return null;
  if (typeof raw !== 'string') return null;
  let text = normalizeRoomText(raw);
  if (text === '') return null;
  text = text.replace(UNREAD_PREFIX_RE, '').trim();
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
    if (
      text === '' ||
      CLOCK_ONLY_RE.test(text) ||
      CLOCK_RANGE_RE.test(text) ||
      MEET_CODE_RE.test(text) ||
      GENERIC_MEET_TITLES.test(text) ||
      MEET_SYSTEM_NOTIFICATION_RE.test(text)
    ) {
      return null;
    }
    return truncateRoomText(text, TITLE_MAX) || null;
  }

  if (platform === 'zoom') {
    text = text.replace(/\s*[-\u2013\u2014|]\s*Zoom(?: Workplace| Meeting)?$/i, '').trim();
    if (text === '' || CLOCK_ONLY_RE.test(text) || CLOCK_RANGE_RE.test(text) || GENERIC_ZOOM_TITLES.test(text)) return null;
    return truncateRoomText(text, TITLE_MAX) || null;
  }

  if (platform === 'teams') {
    text = text.replace(/\s*[-\u2013\u2014|]\s*Microsoft Teams$/i, '').trim();
    if (text === '' || CLOCK_ONLY_RE.test(text) || CLOCK_RANGE_RE.test(text) || GENERIC_TEAMS_TITLES.test(text)) return null;
    text = text.replace(/^Meet\s*\|\s*/i, '').trim();
    if (text === '' || CLOCK_ONLY_RE.test(text) || CLOCK_RANGE_RE.test(text) || GENERIC_TEAMS_TITLES.test(text)) return null;
    return truncateRoomText(text, TITLE_MAX) || null;
  }

  return null;
}

/**
 * Self-contained read-only DOM reader injected into an active call tab via `chrome.scripting.executeScript`
 * solely on popup open or explicit user Re-detect when Meetings is enabled and scripting access is granted.
 * Must reference zero outer symbols and return only one bounded plain-text room title (never HTML, chat, or attendees).
 */
export function scrapeLiveMeetingTitle(platform: MeetingPlatform): string | null {
  if (platform !== 'google_meet' && platform !== 'zoom' && platform !== 'teams') return null;

  const MAX_LEN = 200;
  const MAX_RAW_TEXT = 4096;
  const MAX_SCAN_ELEMENTS = 600;
  const MAX_WALK_NODES = 256;
  const LONE_SURROGATE_OBJ = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|\uFFFC/g;
  const INVISIBLE_FILLER_RE = /[\u034F\u115F\u1160\u2800\u3164\uFFA0]+/g;
  const COMBINING_MARK = /^\p{M}/u;
  const UNREAD_PREFIX = /^\(\d+\+?\)\s+/;
  const MEET_CODE = /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/i;
  const CLOCK_ONLY = /^\d{1,2}:\d{2}(?:\s*(?:AM|PM|SA|CH))?$/i;
  const CLOCK_RANGE = /^\d{1,2}:\d{2}(?:\s*(?:AM|PM|SA|CH))?\s*[-\u2013\u2014]\s*\d{1,2}:\d{2}(?:\s*(?:AM|PM|SA|CH))?$/i;
  const CLOCK_HINT = /\d{1,2}:\d{2}/;
  const CLOCK_SEP = /^\d{1,2}:\d{2}(?:\s*(?:AM|PM|SA|CH))?\s*(?:\||[\u00b7\u2022\u2013\u2014]|-(?=\s|$))\s*(.*)$/i;
  const SEP_ONLY = /^(?:\||[-\u00b7\u2022\u2013\u2014])$/;
  const LEADING_SEP = /^(?:\||[\u00b7\u2022\u2013\u2014]|-(?=\s))\s*/;
  const GENERIC_MEET =
    /^(?:(?:Google )?Meet|Ready to join\??|Getting ready(?:\.{0,3}|\u2026)?|Joining(?:\.{0,3}|\u2026)?|Asking to be let in(?:\.{0,3}|\u2026)?|Meeting details|Instant meeting|People|In-call messages|You(?:'|\u2019)ve left the meeting|Returning to home screen(?:\.{0,3}|\u2026)?|No one else is here|Bạn đã sẵn sàng tham gia chưa\??|Sẵn sàng tham gia\??|Đang tham gia(?:\.{0,3}|\u2026)?|Đang chuẩn bị(?:\.{0,3}|\u2026)?|Đang yêu cầu tham gia(?:\.{0,3}|\u2026)?|Bạn đã rời khỏi cuộc họp|Cuộc họp tức thì|Chi tiết cuộc họp|Thông tin chi tiết về cuộc họp|Mọi người|Tin nhắn trong cuộc gọi|Chưa có ai khác ở đây)$/i;
  const MEET_SYSTEM_NOTIFICATION =
    /(?:^|\s)(?:(?:was|has been)\s+invited\s+to\s+(?:the|this)\s+(?:meeting|call)|(?:has\s+)?(?:joined|left)\s+(?:the|this)\s+(?:meeting|call)|(?:was|has been)\s+removed\s+from\s+(?:the|this)\s+(?:meeting|call)|(?:wants|asked|is\s+asking)\s+to\s+join\s+(?:the|this)\s+(?:meeting|call)|(?:is(?:\s+now)?|started|stopped)\s+presenting(?:\s+to\s+everyone)?|(?:is\s+sharing|started\s+sharing|stopped\s+sharing)\s+(?:their|his|her|your)?\s*screen|(?:raised|lowered)\s+(?:their|his|her|your)\s+hand|(?:đã\s+)?được\s+mời\s+tham\s+gia\s+(?:cuộc\s+họp|cuộc\s+gọi)(?:\s+này)?|đã\s+(?:tham\s+gia|rời\s+khỏi|bị\s+xóa\s+khỏi)\s+(?:cuộc\s+họp|cuộc\s+gọi)(?:\s+này)?|(?:muốn|đang\s+yêu\s+cầu|yêu\s+cầu)\s+tham\s+gia\s+(?:cuộc\s+họp|cuộc\s+gọi)(?:\s+này)?|(?:đang|đã\s+bắt\s+đầu|đã\s+dừng)\s+trình\s+bày(?:\s+(?:với|cho)\s+mọi\s+người)?|(?:đang|đã\s+bắt\s+đầu|đã\s+dừng)\s+chia\s+sẻ\s+màn\s+hình|đã\s+(?:giơ|hạ)\s+tay)\.?$|^(?:You(?:'|\u2019)re\s+presenting(?:\s+to\s+everyone)?|You\s+are\s+presenting(?:\s+to\s+everyone)?|Bạn\s+đang\s+trình\s+bày(?:\s+(?:với|cho)\s+mọi\s+người)?|Recording\s+(?:has\s+)?(?:started|stopped|will\s+start\s+soon)|Captions?\s+(?:have\s+been\s+)?(?:turned\s+on|turned\s+off|are\s+on|are\s+off)|Your\s+(?:microphone|mic|camera)\s+is\s+(?:muted|unmuted|on|off)|Đã\s+(?:bắt\s+đầu|dừng)\s+ghi(?:\s+(?:hình|âm|cuộc\s+họp))?|Đã\s+(?:bật|tắt)\s+phụ\s+đề|Micro\s+của\s+bạn\s+đang\s+(?:tắt|bật))\.?$/i;
  const GENERIC_ZOOM =
    /^(?:Zoom(?: Workplace| Meeting)?|Launch Meeting|Join Meeting|Participants|Chat|Tham gia cuộc họp|Khởi chạy cuộc họp|Người tham gia|Trò chuyện|Cuộc trò chuyện trong cuộc họp)$/i;
  const GENERIC_TEAMS =
    /^(?:Microsoft Teams|Teams|Chat|Calendar|Activity|Files|Assignments|Participants|People|Meeting chat|Trò chuyện|Lịch|Hoạt động|Tệp|Người tham gia|Cuộc trò chuyện trong cuộc họp|Tham gia cuộc họp|(?:Chat|Calendar|Activity|Files|Assignments|Trò chuyện|Lịch|Hoạt động|Tệp)\s*\|.+)$/i;
  const NOISE_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'CANVAS', 'IFRAME']);
  const NOISE_ANCESTOR =
    '[role="status"], [role="alert"], [role="log"], [aria-live], [role="dialog"], [role="alertdialog"], [role="complementary"], [role="menu"], [role="listbox"], [role="list"], [data-participant-id], [data-requested-participant-id], aside, nav, form, input, textarea, select, script, style, noscript, template, svg, canvas, iframe';
  const HIDDEN_ANCESTOR = '[hidden], [aria-hidden="true"], [style*="display:none"], [style*="display: none"]';

  const normalizeText = (raw: string): string =>
    (raw.length > MAX_RAW_TEXT ? raw.slice(0, MAX_RAW_TEXT) : raw)
      .replace(LONE_SURROGATE_OBJ, '')
      .replace(/\p{Cf}+/gu, '')
      .replace(INVISIBLE_FILLER_RE, '')
      .replace(/\p{Cc}+/gu, ' ')
      .normalize('NFC')
      .replace(/\s+/g, ' ')
      .trim();

  const stepBack = (str: string, idx: number): number => {
    if (idx >= 2) {
      const lo = str.charCodeAt(idx - 1);
      const hi = str.charCodeAt(idx - 2);
      if (lo >= 0xdc00 && lo <= 0xdfff && hi >= 0xd800 && hi <= 0xdbff) return 2;
    }
    return 1;
  };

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
    if (end > 0 && end < safe.length && COMBINING_MARK.test(safe.slice(end, end + 2))) {
      while (end > 0) {
        const step = stepBack(safe, end);
        if (!COMBINING_MARK.test(safe.slice(end - step, end))) break;
        end -= step;
      }
      if (end > 0) {
        end -= stepBack(safe, end);
      }
    }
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
    // Strip lone surrogates/object replacement/bidi/zero-width chars, replace control chars, normalize NFC, and collapse whitespace.
    let text = normalizeText(raw);
    if (!text) return null;
    text = text.replace(UNREAD_PREFIX, '').trim();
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
      if (
        !text ||
        CLOCK_ONLY.test(text) ||
        CLOCK_RANGE.test(text) ||
        MEET_CODE.test(text) ||
        GENERIC_MEET.test(text) ||
        MEET_SYSTEM_NOTIFICATION.test(text)
      ) {
        return null;
      }
      return truncateSafe(text, MAX_LEN) || null;
    }
    if (platform === 'zoom') {
      text = text.replace(/\s*[-\u2013\u2014|]\s*Zoom(?: Workplace| Meeting)?$/i, '').trim();
      if (!text || CLOCK_ONLY.test(text) || CLOCK_RANGE.test(text) || GENERIC_ZOOM.test(text)) return null;
      return truncateSafe(text, MAX_LEN) || null;
    }
    if (platform === 'teams') {
      text = text.replace(/\s*[-\u2013\u2014|]\s*Microsoft Teams$/i, '').trim();
      if (!text || CLOCK_ONLY.test(text) || CLOCK_RANGE.test(text) || GENERIC_TEAMS.test(text)) return null;
      text = text.replace(/^Meet\s*\|\s*/i, '').trim();
      if (!text || CLOCK_ONLY.test(text) || CLOCK_RANGE.test(text) || GENERIC_TEAMS.test(text)) return null;
      return truncateSafe(text, MAX_LEN) || null;
    }
    return null;
  };

  const safeDoc = (): unknown => {
    try {
      return typeof document !== 'undefined' ? document : null;
    } catch {
      return null;
    }
  };

  const safeDocumentTitle = (): string | null => {
    try {
      const doc = safeDoc();
      if (!doc || typeof doc !== 'object') return null;
      const title = (doc as { title?: unknown }).title;
      return typeof title === 'string' ? title : null;
    } catch {
      return null;
    }
  };

  const safeQueryAll = (root: unknown, selector: string): ArrayLike<Element> | Iterable<Element> => {
    try {
      if (!root || typeof root !== 'object') return [];
      const qsa = (root as { querySelectorAll?: (s: string) => unknown }).querySelectorAll;
      if (typeof qsa !== 'function') return [];
      const result = qsa.call(root, selector);
      if (!result || typeof result !== 'object') return [];
      if (typeof (result as ArrayLike<Element>).length === 'number') {
        return result as ArrayLike<Element>;
      }
      if (typeof (result as Iterable<Element>)[Symbol.iterator] === 'function') {
        return result as Iterable<Element>;
      }
      return [];
    } catch {
      return [];
    }
  };

  const safeListLength = (list: unknown): number | null => {
    let rawLen: unknown;
    try {
      rawLen = (list as ArrayLike<Element>).length;
    } catch {
      return 0;
    }
    if (typeof rawLen !== 'number') return null;
    if (!Number.isFinite(rawLen) || rawLen <= 0 || rawLen > 0xffffffff) return 0;
    return Math.floor(rawLen);
  };

  const findBounded = (
    list: ArrayLike<Element> | Iterable<Element>,
    limit: number,
    fn: (el: Element) => string | null,
  ): string | null => {
    const len = safeListLength(list);
    if (len !== null) {
      const end = Math.min(len, limit);
      for (let i = 0; i < end; i += 1) {
        let el: Element | undefined;
        try {
          el = (list as ArrayLike<Element>)[i];
        } catch {
          continue;
        }
        if (!el) continue;
        const match = fn(el);
        if (match !== null) return match;
      }
      return null;
    }
    let scanned = 0;
    try {
      for (const el of list as Iterable<Element>) {
        scanned += 1;
        if (scanned > limit) break;
        if (!el) continue;
        const match = fn(el);
        if (match !== null) return match;
      }
    } catch {
      // Ignore hostile iterators.
    }
    return null;
  };

  const isVisibleSafe = (el: Element, allowHidden = false): boolean => {
    try {
      const rawTag = (el as unknown as { tagName?: string }).tagName;
      if (typeof rawTag === 'string' && NOISE_TAGS.has(rawTag.toUpperCase())) return false;
    } catch {
      return false;
    }
    try {
      const closestFn = el.closest;
      if (typeof closestFn === 'function') {
        if (closestFn.call(el, NOISE_ANCESTOR)) return false;
        if (!allowHidden && closestFn.call(el, HIDDEN_ANCESTOR)) return false;
      }
    } catch {
      return false;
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

  // Extracts visible text while excluding any chat/participant/hidden/non-visible-tag descendant subtrees.
  const readSafeText = (el: Element, allowHidden = false): string => {
    const anyEl = el as unknown as {
      childNodes?: ArrayLike<{ nodeType?: number; textContent?: string | null }>;
      querySelector?: (selector: string) => Element | null;
      matches?: (selector: string) => boolean;
      textContent?: string | null;
    };
    let list: ArrayLike<{ nodeType?: number; textContent?: string | null }> | undefined;
    try {
      list = anyEl.childNodes;
    } catch {
      return '';
    }
    let listLen: unknown;
    try {
      listLen = list ? list.length : undefined;
    } catch {
      return '';
    }
    if (list && typeof listLen === 'number') {
      const chunks: string[] = [];
      let totalChars = 0;
      let visitedNodes = 0;
      const walk = (node: { nodeType?: number; textContent?: string | null; childNodes?: ArrayLike<unknown> }, depth: number): void => {
        if (depth > 8 || chunks.length >= 64 || totalChars >= MAX_RAW_TEXT || visitedNodes >= MAX_WALK_NODES) return;
        visitedNodes += 1;
        let nodeType: number | undefined;
        try {
          nodeType = node.nodeType;
        } catch {
          return;
        }
        if (nodeType === 3) {
          try {
            const txt = node.textContent;
            if (typeof txt === 'string' && txt.length > 0) {
              const remaining = MAX_RAW_TEXT - totalChars;
              if (remaining <= 0) return;
              const slice = txt.length > remaining ? txt.slice(0, remaining) : txt;
              chunks.push(slice);
              totalChars += slice.length;
            }
          } catch {
            // Ignore hostile text nodes.
          }
          return;
        }
        const maybeEl = node as unknown as Element & {
          tagName?: string;
          nodeName?: string;
          matches?: (s: string) => boolean;
          childNodes?: ArrayLike<{ nodeType?: number; textContent?: string | null }>;
        };
        try {
          const rawTag = typeof maybeEl.tagName === 'string' ? maybeEl.tagName : typeof maybeEl.nodeName === 'string' ? maybeEl.nodeName : '';
          if (rawTag && NOISE_TAGS.has(rawTag.toUpperCase())) return;
        } catch {
          return;
        }
        let hasMatches = false;
        try {
          const matchesFn = maybeEl.matches;
          if (typeof matchesFn === 'function') {
            hasMatches = true;
            if (matchesFn.call(maybeEl, NOISE_ANCESTOR)) return;
            if (!allowHidden && matchesFn.call(maybeEl, HIDDEN_ANCESTOR)) return;
          }
        } catch {
          return;
        }
        if (hasMatches && !allowHidden && typeof getComputedStyle === 'function') {
          try {
            const st = getComputedStyle(maybeEl);
            if (st.display === 'none' || st.visibility === 'hidden') return;
          } catch {
            // Ignore synthetic elements without computed styles.
          }
        }
        let kids: ArrayLike<{ nodeType?: number; textContent?: string | null }> | undefined;
        let kidsLen: unknown;
        try {
          kids = maybeEl.childNodes;
          kidsLen = kids ? kids.length : undefined;
        } catch {
          return;
        }
        if (kids && typeof kidsLen === 'number' && Number.isFinite(kidsLen) && kidsLen > 0) {
          const remainingBudget = Math.max(0, MAX_WALK_NODES - visitedNodes);
          const safeLen = kidsLen > 0xffffffff ? remainingBudget : Math.floor(kidsLen);
          const bound = Math.min(safeLen, remainingBudget);
          for (let i = 0; i < bound; i += 1) {
            if (chunks.length >= 64 || totalChars >= MAX_RAW_TEXT || visitedNodes >= MAX_WALK_NODES) break;
            let kid: { nodeType?: number; textContent?: string | null } | undefined;
            try {
              kid = kids[i];
            } catch {
              visitedNodes += 1;
              continue;
            }
            if (kid) {
              walk(kid, depth + 1);
            } else {
              visitedNodes += 1;
            }
          }
        }
      };
      walk(el as unknown as { nodeType?: number; textContent?: string | null }, 0);
      return chunks.join('');
    }
    try {
      const qsFn = anyEl.querySelector;
      if (typeof qsFn === 'function') {
        if (qsFn.call(anyEl, NOISE_ANCESTOR)) return '';
        if (!allowHidden && qsFn.call(anyEl, HIDDEN_ANCESTOR)) return '';
      }
    } catch {
      return '';
    }
    try {
      const raw = anyEl.textContent;
      if (typeof raw !== 'string') return '';
      return raw.length > MAX_RAW_TEXT ? raw.slice(0, MAX_RAW_TEXT) : raw;
    } catch {
      return '';
    }
  };

  const inHeaderOrBar = (el: Element): boolean => {
    let vh = 0;
    let vw = 0;
    try {
      vh = typeof window !== 'undefined' ? window.innerHeight : 0;
      vw = typeof window !== 'undefined' ? window.innerWidth : 0;
    } catch {
      return true;
    }
    if (!Number.isFinite(vh) || vh <= 0 || !Number.isFinite(vw) || vw <= 0) return true;
    let rect: { left: number; top: number; bottom: number; width: number; height: number } | null | undefined;
    try {
      const getRect = el.getBoundingClientRect;
      if (typeof getRect !== 'function') return true;
      rect = getRect.call(el);
    } catch {
      return false;
    }
    if (
      !rect ||
      !Number.isFinite(rect.top) ||
      !Number.isFinite(rect.bottom) ||
      !Number.isFinite(rect.left) ||
      !Number.isFinite(rect.width) ||
      !Number.isFinite(rect.height)
    ) {
      return false;
    }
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
    try {
      if (typeof anySib.tagName === 'string' && anySib.tagName.toUpperCase() === 'BUTTON') return false;
      if (typeof anySib.getAttribute === 'function' && anySib.getAttribute('role') === 'button') return false;
      if ((anySib.children?.length ?? 0) > 3) return false;
      if (typeof anySib.querySelector === 'function' && anySib.querySelector('button, [role="button"]')) return false;
    } catch {
      return false;
    }
    return isVisibleSafe(sib, false) && inHeaderOrBar(sib);
  };

  const inspectClockCandidate = (el: Element): { title: string; exact: boolean } | null => {
    try {
      const childCount = el.children?.length ?? 0;
      const rawText = typeof el.textContent === 'string' ? el.textContent : '';
      const shallowRaw = normalizeText(rawText);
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
    } catch {
      return null;
    }
  };

  const scanClockRange = (
    list: ArrayLike<Element>,
    startIndex: number,
    endIndexExclusive: number,
    reverse: boolean,
  ): string | null => {
    if (
      !Number.isSafeInteger(startIndex) ||
      !Number.isSafeInteger(endIndexExclusive) ||
      startIndex < 0 ||
      endIndexExclusive <= startIndex
    ) {
      return null;
    }
    let best: string | null = null;
    if (reverse) {
      for (let i = endIndexExclusive - 1; i >= startIndex; i -= 1) {
        let el: Element | undefined;
        try {
          el = list[i];
        } catch {
          continue;
        }
        if (!el) continue;
        const match = inspectClockCandidate(el);
        if (match) {
          if (match.exact) return match.title;
          if (!best) best = match.title;
        }
      }
    } else {
      for (let i = startIndex; i < endIndexExclusive; i += 1) {
        let el: Element | undefined;
        try {
          el = list[i];
        } catch {
          continue;
        }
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

  const doc = safeDoc();

  if (platform === 'google_meet') {
    for (const attr of ['data-meeting-title', 'data-call-title']) {
      const attrMatch = findBounded(safeQueryAll(doc, `[${attr}]`), 60, (el) => {
        if (!isVisibleSafe(el, true)) return null;
        let attrValue: string | null = null;
        try {
          const getAttr = el.getAttribute;
          attrValue = typeof getAttr === 'function' ? getAttr.call(el, attr) : null;
        } catch {
          attrValue = null;
        }
        const fromAttr = clean(attrValue);
        if (fromAttr) return fromAttr;
        if (isVisibleSafe(el, false)) {
          const fromText = clean(readSafeText(el, false));
          if (fromText) return fromText;
        }
        return null;
      });
      if (attrMatch) return attrMatch;
    }

    // 1. Targeted footer/bottom-bar container scan (bounded).
    const footerState: { budget: number; fallback: string | null } = {
      budget: MAX_SCAN_ELEMENTS,
      fallback: null,
    };
    const footerMatch = findBounded(
      safeQueryAll(doc, 'footer, [role="contentinfo"], [role="toolbar"], [data-call-controls]'),
      20,
      (container) => {
        if (footerState.budget <= 0) return null;
        if (!isVisibleSafe(container, false)) return null;
        const direct = inspectClockCandidate(container);
        if (direct) {
          if (direct.exact) return direct.title;
          if (!footerState.fallback) footerState.fallback = direct.title;
        }
        const inner = safeQueryAll(container, 'span, div, p, button');
        const innerLen = safeListLength(inner) ?? 0;
        if (innerLen > 0) {
          const sliceCount = Math.min(innerLen, footerState.budget);
          const found = scanClockRange(inner as ArrayLike<Element>, innerLen - sliceCount, innerLen, true);
          footerState.budget -= sliceCount;
          if (found) return found;
        }
        return null;
      },
    );
    if (footerMatch) return footerMatch;
    if (footerState.fallback) return footerState.fallback;

    // 2. Bounded reverse-order tail scan so Meet's bottom control bar is found even on 1,500-3,000+ node DOMs,
    // followed by a bounded head scan if the document exceeds MAX_SCAN_ELEMENTS.
    const allNodes = safeQueryAll(doc, 'span, div, p, button');
    const allLen = safeListLength(allNodes);
    if (allLen !== null) {
      if (allLen > 0) {
        const tailStart = Math.max(0, allLen - MAX_SCAN_ELEMENTS);
        const fromTail = scanClockRange(allNodes as ArrayLike<Element>, tailStart, allLen, true);
        if (fromTail) return fromTail;
        if (tailStart > 0) {
          const headEnd = Math.min(tailStart, MAX_SCAN_ELEMENTS);
          const fromHead = scanClockRange(allNodes as ArrayLike<Element>, 0, headEnd, false);
          if (fromHead) return fromHead;
        }
      }
    } else {
      const scanState: { fallback: string | null } = { fallback: null };
      const exactMatch = findBounded(allNodes, MAX_SCAN_ELEMENTS, (el) => {
        const match = inspectClockCandidate(el);
        if (match) {
          if (match.exact) return match.title;
          if (!scanState.fallback) scanState.fallback = match.title;
        }
        return null;
      });
      if (exactMatch) return exactMatch;
      if (scanState.fallback) return scanState.fallback;
    }

    // 3. Headings: prefer header/bar headings, while allowing pre-join lobby headings (still excluding NOISE_ANCESTOR).
    const headingState: { lobby: string | null } = { lobby: null };
    const headerHeading = findBounded(safeQueryAll(doc, 'h1, h2, [role="heading"]'), 60, (el) => {
      if (!isVisibleSafe(el, false)) return null;
      const candidate = clean(readSafeText(el, false));
      if (!candidate) return null;
      if (inHeaderOrBar(el)) return candidate;
      if (!headingState.lobby) headingState.lobby = candidate;
      return null;
    });
    if (headerHeading) return headerHeading;
    if (headingState.lobby) return headingState.lobby;

    return clean(safeDocumentTitle());
  }

  if (platform === 'zoom') {
    const zoomMatch = findBounded(
      safeQueryAll(doc, '[data-testid="meeting-topic"], .meeting-topic, #meeting-topic, [class*="meeting-info"] h1, [class*="meeting-info"] h2, h1, h2, [role="heading"]'),
      60,
      (el) => {
        if (!isVisibleSafe(el, false)) return null;
        return clean(readSafeText(el, false));
      },
    );
    if (zoomMatch) return zoomMatch;
    return clean(safeDocumentTitle());
  }

  if (platform === 'teams') {
    const teamsMatch = findBounded(
      safeQueryAll(doc, '[data-tid="call-title"], [data-tid="meeting-title"], [data-tid="meeting-header-title"], [data-tid="title"], h1, h2, [role="heading"]'),
      60,
      (el) => {
        if (!isVisibleSafe(el, false)) return null;
        return clean(readSafeText(el, false));
      },
    );
    if (teamsMatch) return teamsMatch;
    return clean(safeDocumentTitle());
  }

  return null;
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
export function requiredHostOriginForDetected(detected: DetectedMeeting | null | undefined): string | null {
  const platform = readStringProp(detected, 'platform');
  if (!isMeetingPlatform(platform)) return null;
  const parsed = parseSafeUrl(readStringProp(detected, 'url'));
  if (!parsed) return null;
  if (parsed.protocol !== 'https:' || parsed.username !== '' || parsed.password !== '' || parsed.port !== '') {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (host === '' || host.split('.').some((label) => label.length === 0)) return null;

  let origin: string | null = null;
  if (platform === 'google_meet' && host === 'meet.google.com') {
    origin = 'https://meet.google.com/*';
  } else if (platform === 'zoom' && (host === 'zoom.us' || host.endsWith('.zoom.us'))) {
    origin = 'https://*.zoom.us/*';
  } else if (platform === 'teams' && host === 'teams.microsoft.com') {
    origin = 'https://teams.microsoft.com/*';
  } else if (platform === 'teams' && host === 'teams.live.com') {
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
  apis: LiveTitleExtractionApis | null | undefined,
): Promise<string | null> {
  const detected = detectActiveMeetingTab(tab);
  if (!detected) return null;
  const tabId = readNumberProp(tab, 'id');
  if (tabId === null || !Number.isInteger(tabId) || tabId < 0 || !apis || typeof apis !== 'object') {
    return null;
  }

  let scriptingApi: LiveTitleExtractionApis['scripting'];
  let executeScript: NonNullable<LiveTitleExtractionApis['scripting']>['executeScript'] | undefined;
  let permissionsApi: LiveTitleExtractionApis['permissions'] | undefined;
  let contains: LiveTitleExtractionApis['permissions']['contains'] | undefined;
  try {
    scriptingApi = apis.scripting;
    executeScript = scriptingApi?.executeScript;
    permissionsApi = apis.permissions;
    contains = permissionsApi?.contains;
  } catch {
    return null;
  }
  if (
    !scriptingApi ||
    typeof scriptingApi !== 'object' ||
    !permissionsApi ||
    typeof permissionsApi !== 'object' ||
    typeof executeScript !== 'function' ||
    typeof contains !== 'function'
  ) {
    return null;
  }

  const requiredOrigin = requiredHostOriginForDetected(detected);
  if (!requiredOrigin) return null;

  let hasScripting: unknown = false;
  let hasOrigin: unknown = false;
  try {
    [hasScripting, hasOrigin] = await Promise.all([
      Promise.resolve(contains.call(permissionsApi, { permissions: ['scripting'] })).catch(() => false),
      Promise.resolve(contains.call(permissionsApi, { origins: [requiredOrigin] })).catch(() => false),
    ]);
  } catch {
    return null;
  }
  if (hasScripting !== true || hasOrigin !== true) return null;

  try {
    const results = await executeScript.call(scriptingApi, {
      target: { tabId },
      func: scrapeLiveMeetingTitle,
      args: [detected.platform],
    });
    if (!Array.isArray(results) || results.length === 0) return null;
    const first: unknown = results[0];
    if (!first || typeof first !== 'object') return null;
    const rawResult = (first as { result?: unknown }).result;
    return cleanExtractedRoomTitle(detected.platform, rawResult);
  } catch {
    return null;
  }
}
