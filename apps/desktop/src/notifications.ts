// SPDX-License-Identifier: AGPL-3.0-only
// Desktop tray notification poller (#4886, ADR-0059):
//   - Polls POST /api/rpc/notifications/desktopFeed every 45s (<= 60s SLA) only when enabled for the signed-in user.
//   - Uses content-free web-push-parity text only (zero customer names, message text, proposal titles, or amounts).
//   - Validates target browser URLs strictly against the configured ludyUrl origin before calling openExternal.
//   - Records initial baseline on first poll so existing unread backlog never floods OS notifications on startup.
import { createHash } from 'node:crypto';
import { parseLudyUrl } from './config.ts';
import type { FetchLike } from './exchange.ts';
import { DesktopApiError, fetchDesktopNotifications, type DesktopNotificationItem } from './server-api.ts';

export const DESKTOP_NOTIFICATION_POLL_MS = 45_000;
export const MAX_POLL_INTERVAL_MS = 2_147_483_647;
export const MAX_NOTIFICATIONS_PER_POLL = 5;
export const MAX_SEEN_IDS = 500;
export const MAX_ITEM_ID_LEN = 256;
// Hard memory ceiling for seenSet when an unread backlog exceeds MAX_SEEN_IDS.
const MAX_SEEN_IDS_HARD_CAP = 5_000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/i;
const ORG_SLUG_SEGMENT_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const UNSAFE_UNICODE_RE = /[\p{Cc}\p{Cf}\u2028\u2029\u{E0000}-\u{E007F}]/u;
const FORMAT_CHAR_RE = /^\p{Cf}$/u;
const INVISIBLE_FILLER_RE = /[\u034f\u115f\u1160\u17b4\u17b5\u180e\u2800\u3164\uffa0]/;
const MAX_LOG_CHARS = 512;
const MAX_LOG_ERROR_CHARS = 400;
const MAX_LOG_RAW_SCAN = 16_384;
const WEEKLY_LINK_QUERY = '?tool=digest';

export interface NotificationPresentation {
  title: string;
  body: string;
  path: string;
}

function validUuid(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return UUID_RE.test(trimmed) ? trimmed : null;
}

function validSlug(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed !== 'o' && SLUG_RE.test(trimmed) ? trimmed : null;
}

/**
 * Maps a content-free desktop feed item to a web-push-equivalent OS notification line and in-app path.
 * Never embeds titles, filenames, customer names, message text, or monetary amounts.
 */
export function describeDesktopNotification(item: DesktopNotificationItem, rawOrgSlug: string): NotificationPresentation | null {
  let kind: unknown;
  let rawSubjectId: unknown;
  try {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    kind = item.kind;
    rawSubjectId = item.subjectId;
  } catch {
    return null;
  }
  const orgSlug = validSlug(rawOrgSlug);
  if (!orgSlug) return null;
  const subjectId = validUuid(rawSubjectId);

  switch (kind) {
    case 'kernel.conversation_new':
      return {
        title: 'Ludy',
        body: 'Có hội thoại mới từ khách hàng cần trả lời',
        path: subjectId ? `/${orgSlug}/social/inbox?c=${encodeURIComponent(subjectId)}` : `/${orgSlug}/social/inbox?status=new`,
      };
    case 'kernel.approval_waiting':
      return {
        title: 'Ludy',
        body: 'Bạn có đề xuất mới đang chờ duyệt',
        path: subjectId ? `/${orgSlug}/inbox/${encodeURIComponent(subjectId)}` : `/${orgSlug}/inbox`,
      };
    case 'meetings.summary_ready':
      return {
        title: 'Ludy',
        body: 'Bản nháp biên bản đã sẵn sàng để bạn xem',
        path: subjectId ? `/${orgSlug}/meetings/${encodeURIComponent(subjectId)}` : `/${orgSlug}/meetings`,
      };
    case 'meetings.tracker_alert':
      return {
        title: 'Ludy',
        body: 'Từ khóa bạn theo dõi có trong biên bản một cuộc họp mới',
        path: subjectId ? `/${orgSlug}/meetings/${encodeURIComponent(subjectId)}` : `/${orgSlug}/meetings`,
      };
    case 'meetings.morning':
      return {
        title: 'Ludy',
        body: 'Hôm nay bạn có sự kiện trong lịch',
        path: `/${orgSlug}/meetings`,
      };
    case 'meetings.weekly':
      return {
        title: 'Ludy',
        body: 'Tổng kết các cuộc họp tuần qua đã sẵn sàng',
        path: `/${orgSlug}/meetings${WEEKLY_LINK_QUERY}`,
      };
    default:
      return null;
  }
}

function validItemId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (hasControlChar(value) || INVISIBLE_FILLER_RE.test(value)) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_ITEM_ID_LEN) return null;
  return trimmed;
}

function sanitizeLogText(raw: string, maxChars: number): string {
  if (maxChars <= 0 || raw.length === 0) return '';
  const scanLimit = Math.min(raw.length, MAX_LOG_RAW_SCAN);
  let out = '';
  let pendingSpace = false;
  let i = 0;

  while (i < scanLimit && out.length < maxChars) {
    const code = raw.charCodeAt(i);
    if (code <= 0x9f) {
      i += 1;
      if (code === 0x20 || (code >= 0x09 && code <= 0x0d) || code === 0x85) {
        if (out.length > 0) pendingSpace = true;
        continue;
      }
      if (code < 0x20 || code >= 0x7f) {
        continue;
      }
      if (pendingSpace) {
        if (out.length + 2 > maxChars) break;
        out += ' ';
        pendingSpace = false;
      }
      out += String.fromCharCode(code);
      continue;
    }

    if (code === 0x2028 || code === 0x2029) {
      i += 1;
      if (out.length > 0) pendingSpace = true;
      continue;
    }

    let cp: string;
    let codePoint: number;
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < raw.length) {
        const next = raw.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          cp = raw.slice(i, i + 2);
          codePoint = raw.codePointAt(i) ?? 0;
          i += 2;
        } else {
          i += 1;
          continue;
        }
      } else {
        i += 1;
        continue;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      i += 1;
      continue;
    } else {
      cp = raw.charAt(i);
      codePoint = code;
      i += 1;
    }

    if ((codePoint >= 0xe0000 && codePoint <= 0xe007f) || FORMAT_CHAR_RE.test(cp)) {
      continue;
    }

    const needed = (pendingSpace ? 1 : 0) + cp.length;
    if (out.length + needed > maxChars) break;
    if (pendingSpace) {
      out += ' ';
      pendingSpace = false;
    }
    out += cp;
  }

  return out.trimEnd();
}

function formatErrorForLog(error: unknown): string {
  let raw = '';
  try {
    if (typeof error === 'string') {
      raw = error;
    } else if (error instanceof Error) {
      const msg: unknown = error.message;
      if (typeof msg === 'string' && msg.length > 0) {
        raw = msg;
      } else if (msg !== undefined && msg !== null && msg !== '') {
        raw = String(msg);
      } else if (typeof error.name === 'string' && error.name.length > 0) {
        raw = error.name;
      }
    } else if (error !== null && typeof error === 'object') {
      const maybeMessage = (error as { message?: unknown }).message;
      if (typeof maybeMessage === 'string' && maybeMessage.length > 0) {
        raw = maybeMessage;
      } else {
        raw = String(error);
      }
    } else {
      raw = String(error);
    }
  } catch {
    raw = '';
  }
  const sanitized = sanitizeLogText(raw, MAX_LOG_ERROR_CHARS);
  return sanitized.length > 0 ? sanitized : 'unknown error';
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function hasControlChar(value: string): boolean {
  return UNSAFE_UNICODE_RE.test(value) || hasLoneSurrogate(value);
}

function buildSessionKey(ludyUrl: string, apiUrl: string, orgSlug: string, token: string): string {
  return createHash('sha256')
    .update(JSON.stringify([ludyUrl, apiUrl, orgSlug, token]))
    .digest('hex');
}

function extractRawPathname(path: string): string {
  const queryIndex = path.indexOf('?');
  const hashIndex = path.indexOf('#');
  let end = path.length;
  if (queryIndex !== -1 && queryIndex < end) end = queryIndex;
  if (hashIndex !== -1 && hashIndex < end) end = hashIndex;
  return path.slice(0, end);
}

function hasDotSegment(rawPathname: string): boolean {
  for (const segment of rawPathname.split('/')) {
    if (segment === '.' || segment === '..') return true;
    let current = segment;
    let stabilized = false;
    for (let pass = 0; pass < 3; pass += 1) {
      let decoded: string;
      try {
        decoded = decodeURIComponent(current);
      } catch {
        return true;
      }
      if (
        decoded === '.' ||
        decoded === '..' ||
        decoded.includes('/') ||
        decoded.includes('\\') ||
        hasControlChar(decoded)
      ) {
        return true;
      }
      if (decoded === current) {
        stabilized = true;
        break;
      }
      current = decoded;
    }
    if (!stabilized) return true;
  }
  return false;
}

function matchOrgPrefix(pathname: string): string | null {
  if (pathname.startsWith('/o/')) {
    const match = /^\/o\/([^/]+)\//.exec(pathname);
    if (!match) return null;
    const slug = match[1];
    return slug !== undefined && slug !== 'o' && ORG_SLUG_SEGMENT_RE.test(slug) ? match[0] : null;
  }
  const match = /^\/([^/]+)\//.exec(pathname);
  if (!match) return null;
  const slug = match[1];
  return slug !== undefined && slug !== 'o' && ORG_SLUG_SEGMENT_RE.test(slug) ? match[0] : null;
}

/** Resolves a safe relative path against the configured ludyUrl origin, rejecting foreign or malformed URLs. */
export function resolveNotificationUrl(ludyUrl: string, path: string): string | null {
  if (typeof ludyUrl !== 'string' || hasControlChar(ludyUrl)) return null;
  const checkedBase = parseLudyUrl(ludyUrl);
  if (!checkedBase.ok) return null;
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || path.includes('\\') || hasControlChar(path)) return null;
  const rawPathname = extractRawPathname(path);
  if (hasDotSegment(rawPathname)) return null;
  const rawOrgPrefix = matchOrgPrefix(rawPathname);
  if (rawOrgPrefix === null) return null;
  try {
    const resolved = new URL(path, checkedBase.url);
    const baseOrigin = new URL(checkedBase.url).origin;
    if (resolved.origin !== baseOrigin) return null;
    const resolvedOrgPrefix = matchOrgPrefix(resolved.pathname);
    if (resolvedOrgPrefix === null || resolvedOrgPrefix !== rawOrgPrefix) return null;
    if (resolved.username !== '' || resolved.password !== '') return null;
    return resolved.toString();
  } catch {
    return null;
  }
}

/**
 * Builds the 1-click Ludy Web deep link for a prior meeting in the Pre-Meeting Prep Card (#8914).
 * Refuses any non-UUID meeting id, invalid org slug, or non-matching origin.
 */
export function buildPrepMeetingUrl(ludyUrl: string, orgSlug: string, previousMeetingId: string): string | null {
  const meetingId = validUuid(previousMeetingId);
  const slug = validSlug(orgSlug);
  if (!meetingId || !slug) return null;
  return resolveNotificationUrl(ludyUrl, `/${encodeURIComponent(slug)}/meetings/${encodeURIComponent(meetingId)}`);
}

export interface NotificationTargetSession {
  ludyUrl: string;
  apiUrl?: string | undefined;
  token: string;
  orgSlug: string;
  notificationsEnabled: boolean;
}

export interface NotificationPollerDeps {
  fetch: FetchLike;
  getSession(): NotificationTargetSession | null;
  isOptedIn(): boolean;
  showNotification(input: { title: string; body: string; onClick: () => void }): void;
  openExternal(url: string): Promise<void>;
  onUnauthorized(): Promise<void>;
  pollIntervalMs?: number;
  setInterval?: (callback: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
  log?: (message: string) => void;
}

export interface NotificationPoller {
  refreshConfig(): void;
  pollNow(): Promise<void>;
  suspend(): void;
  resume(): void;
  stop(): void;
}

export function createNotificationPoller(deps: NotificationPollerDeps): NotificationPoller {
  const rawIntervalMs = deps.pollIntervalMs;
  const intervalMs =
    typeof rawIntervalMs === 'number' &&
    Number.isFinite(rawIntervalMs) &&
    rawIntervalMs >= 1 &&
    rawIntervalMs <= MAX_POLL_INTERVAL_MS
      ? Math.floor(rawIntervalMs)
      : DESKTOP_NOTIFICATION_POLL_MS;
  const setTimer = deps.setInterval ?? ((cb: () => void, ms: number) => setInterval(cb, ms));
  const clearTimer = deps.clearInterval ?? ((h: unknown) => clearInterval(h as ReturnType<typeof setInterval>));
  const safeLog = (message: string): void => {
    if (!deps.log) return;
    const cleaned = sanitizeLogText(message, MAX_LOG_CHARS);
    if (cleaned.length === 0) return;
    try {
      deps.log(cleaned);
    } catch {
      // Never allow a failing logger to break poller error handling or lifecycle.
    }
  };

  let timer: unknown;
  let stopped = false;
  let suspended = false;
  let activeKey: string | null = null;
  let pollSeq = 0;
  let baselineDone = false;
  let inFlight: Promise<void> | null = null;
  let inFlightKey: string | null = null;
  let unauthorizedInFlightKey: string | null = null;
  const seenSet = new Set<string>();

  const promoteSeen = (id: string) => {
    if (seenSet.has(id)) seenSet.delete(id);
    seenSet.add(id);
  };

  const evictSeen = (limit: number) => {
    while (seenSet.size > limit) {
      const oldest = seenSet.values().next().value;
      if (oldest === undefined) break;
      seenSet.delete(oldest);
    }
  };

  const touchSeen = (id: string, limit: number) => {
    promoteSeen(id);
    evictSeen(limit);
  };

  const resetBaseline = () => {
    baselineDone = false;
    seenSet.clear();
  };

  const stopTimer = () => {
    if (timer === undefined) return;
    const currentTimer = timer;
    timer = undefined;
    try {
      clearTimer(currentTimer);
    } catch (error: unknown) {
      safeLog(`notification clearInterval failed: ${formatErrorForLog(error)}`);
    } finally {
      if (timer === currentTimer) timer = undefined;
    }
  };

  const startTimer = () => {
    if (stopped || suspended || timer !== undefined) return;
    let handle: unknown;
    try {
      handle = setTimer(() => {
        if (stopped || suspended) return;
        void pollNow().catch(() => undefined);
      }, intervalMs);
    } catch (error: unknown) {
      timer = undefined;
      safeLog(`notification setInterval failed: ${formatErrorForLog(error)}`);
      return;
    }
    if (stopped || suspended || activeKey === null || timer !== undefined) {
      if (handle !== undefined) {
        try {
          clearTimer(handle);
        } catch (error: unknown) {
          safeLog(`notification clearInterval failed: ${formatErrorForLog(error)}`);
        }
      }
      return;
    }
    timer = handle;
  };

  const clearSessionState = () => {
    pollSeq += 1;
    inFlight = null;
    inFlightKey = null;
    activeKey = null;
    unauthorizedInFlightKey = null;
    resetBaseline();
    stopTimer();
  };

  const configuredSession = (): {
    key: string;
    apiUrl: string;
    ludyUrl: string;
    orgSlug: string;
    token: string;
  } | null => {
    if (stopped) return null;
    let optedIn = false;
    try {
      optedIn = Boolean(deps.isOptedIn());
    } catch (error: unknown) {
      safeLog(`notification isOptedIn failed: ${formatErrorForLog(error)}`);
      return null;
    }
    if (stopped || !optedIn) return null;

    let sess: NotificationTargetSession | null;
    try {
      sess = deps.getSession();
    } catch (error: unknown) {
      safeLog(`notification getSession failed: ${formatErrorForLog(error)}`);
      return null;
    }
    if (stopped) return null;

    let rawToken: unknown;
    let rawOrgSlug: unknown;
    let rawLudyUrl: unknown;
    let rawApiUrlProp: unknown;
    try {
      if (!sess || typeof sess !== 'object' || Array.isArray(sess)) return null;
      if (!sess.notificationsEnabled) return null;
      rawToken = sess.token;
      rawOrgSlug = sess.orgSlug;
      rawLudyUrl = sess.ludyUrl;
      rawApiUrlProp = sess.apiUrl;
    } catch (error: unknown) {
      safeLog(`notification session read failed: ${formatErrorForLog(error)}`);
      return null;
    }
    if (stopped) return null;

    if (typeof rawToken !== 'string') return null;
    if (hasControlChar(rawToken)) {
      safeLog('notification session token rejected: invalid characters');
      return null;
    }
    const token = rawToken.trim();
    if (token === '') return null;
    const orgSlug = validSlug(rawOrgSlug);
    if (!orgSlug) return null;
    if (typeof rawLudyUrl !== 'string' || hasControlChar(rawLudyUrl)) return null;
    const checkedLudyUrl = parseLudyUrl(rawLudyUrl);
    if (!checkedLudyUrl.ok) return null;
    const rawApiUrl = rawApiUrlProp ?? rawLudyUrl;
    if (typeof rawApiUrl !== 'string' || hasControlChar(rawApiUrl)) return null;
    const checkedApiUrl = parseLudyUrl(rawApiUrl);
    if (!checkedApiUrl.ok) return null;
    return {
      key: buildSessionKey(checkedLudyUrl.url, checkedApiUrl.url, orgSlug, token),
      apiUrl: checkedApiUrl.url,
      ludyUrl: checkedLudyUrl.url,
      orgSlug,
      token,
    };
  };

  const configuredSessionKey = (): string | null => configuredSession()?.key ?? null;

  const activeSessionKey = (): string | null => {
    if (stopped || suspended) return null;
    const key = configuredSessionKey();
    if (stopped || suspended) return null;
    return key;
  };

  // Built outside pollNow so the OS notification click closure never retains pollNow's token/target context.
  const createNotificationClickHandler = (sessionKey: string, targetUrl: string): (() => void) => () => {
    if (stopped || activeKey !== sessionKey || configuredSessionKey() !== sessionKey) return;
    if (stopped || activeKey !== sessionKey) return;
    void Promise.resolve()
      .then(() => {
        if (stopped || activeKey !== sessionKey) return;
        return deps.openExternal(targetUrl);
      })
      .catch((error: unknown) => {
        safeLog(`notification openExternal failed: ${formatErrorForLog(error)}`);
      });
  };

  const pollNow = (): Promise<void> => {
    if (stopped || suspended) return Promise.resolve();
    const target = configuredSession();
    if (stopped || suspended) return Promise.resolve();
    if (target === null) {
      clearSessionState();
      return Promise.resolve();
    }
    const { key, apiUrl, ludyUrl, orgSlug, token } = target;
    if (inFlight && inFlightKey === key) return inFlight;
    if (key !== activeKey) {
      activeKey = key;
      resetBaseline();
    }
    const seq = ++pollSeq;

    let resolveTracked!: () => void;
    const tracked = new Promise<void>((resolve) => {
      resolveTracked = resolve;
    });
    inFlight = tracked;
    inFlightKey = key;

    void (async () => {
      try {
        const items = await fetchDesktopNotifications(deps.fetch, apiUrl, token);
        if (stopped || suspended || seq !== pollSeq) return;
        const currentKey = activeSessionKey();
        if (stopped || suspended || seq !== pollSeq || currentKey !== key) {
          if (!stopped && !suspended && seq === pollSeq && currentKey === null) {
            clearSessionState();
          }
          return;
        }
        if (!Array.isArray(items)) return;
        const validItems: Array<{ item: DesktopNotificationItem; id: string; read: boolean }> = [];
        const unreadIds = new Set<string>();
        for (let i = 0; i < items.length; i += 1) {
          let item: DesktopNotificationItem;
          let id: string | null;
          let read: boolean;
          try {
            item = items[i] as DesktopNotificationItem;
            if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
            id = validItemId(item.id);
            if (id === null) continue;
            read = Boolean(item.read);
          } catch {
            continue;
          }
          validItems.push({ item, id, read });
          if (!read) unreadIds.add(id);
        }
        const seenLimit = Math.min(MAX_SEEN_IDS_HARD_CAP, Math.max(MAX_SEEN_IDS, unreadIds.size));

        if (!baselineDone) {
          for (const { read, id } of validItems) {
            if (read) promoteSeen(id);
          }
          for (const { read, id } of validItems) {
            if (!read) promoteSeen(id);
          }
          evictSeen(seenLimit);
          baselineDone = true;
          return;
        }

        // Refresh already-seen IDs still present in the latest poll (read first, unread last) before evicting.
        for (const { read, id } of validItems) {
          if (read && seenSet.has(id)) promoteSeen(id);
        }
        for (const { read, id } of validItems) {
          if (!read && seenSet.has(id)) promoteSeen(id);
        }
        evictSeen(seenLimit);

        const unseen = validItems.filter(({ read, id }) => !read && !seenSet.has(id));
        const attemptedInBatch = new Set<string>();
        let shown = 0;
        for (const { item, id } of unseen) {
          if (shown >= MAX_NOTIFICATIONS_PER_POLL) break;
          if (stopped || suspended || seq !== pollSeq) break;
          if (attemptedInBatch.has(id) || seenSet.has(id)) continue;
          attemptedInBatch.add(id);
          const presentation = describeDesktopNotification(item, orgSlug);
          const targetUrl = presentation ? resolveNotificationUrl(ludyUrl, presentation.path) : null;
          if (stopped || suspended || seq !== pollSeq) break;
          if (!presentation || !targetUrl) {
            if (!stopped && !suspended && seq === pollSeq && activeKey === key) {
              touchSeen(id, seenLimit);
            }
            continue;
          }
          const loopKey = activeSessionKey();
          if (stopped || suspended || seq !== pollSeq || loopKey !== key) {
            if (!stopped && !suspended && seq === pollSeq && loopKey === null) {
              clearSessionState();
            }
            break;
          }
          try {
            deps.showNotification({
              title: presentation.title,
              body: presentation.body,
              onClick: createNotificationClickHandler(key, targetUrl),
            });
            if (!stopped && baselineDone && activeKey === key) {
              touchSeen(id, seenLimit);
            }
            shown += 1;
          } catch (error: unknown) {
            safeLog(`notification showNotification failed: ${formatErrorForLog(error)}`);
          }
        }
      } catch (error: unknown) {
        let isUnauthorized = false;
        try {
          isUnauthorized = error instanceof DesktopApiError && error.status === 401;
        } catch {
          isUnauthorized = false;
        }
        if (isUnauthorized) {
          if (stopped || suspended || seq !== pollSeq) return;
          const currentKey = activeSessionKey();
          if (stopped || suspended || seq !== pollSeq || currentKey !== key) {
            if (!stopped && !suspended && seq === pollSeq && currentKey === null) {
              clearSessionState();
            }
            return;
          }
          if (unauthorizedInFlightKey === key) return;
          unauthorizedInFlightKey = key;
          safeLog('notification poll returned 401; triggering session recheck');
          try {
            await Promise.resolve().then(() => {
              if (stopped || suspended || seq !== pollSeq || activeSessionKey() !== key) return;
              return deps.onUnauthorized();
            });
          } catch (unauthError: unknown) {
            safeLog(`notification onUnauthorized failed: ${formatErrorForLog(unauthError)}`);
          } finally {
            if (unauthorizedInFlightKey === key) {
              unauthorizedInFlightKey = null;
            }
          }
          return;
        }
        safeLog(`notification poll failed: ${formatErrorForLog(error)}`);
      } finally {
        if (inFlight === tracked) {
          inFlight = null;
          inFlightKey = null;
        }
        resolveTracked();
      }
    })();

    return tracked;
  };

  const refreshConfig = (): void => {
    if (stopped) return;
    const key = configuredSessionKey();
    if (stopped) return;
    if (key === null) {
      clearSessionState();
      return;
    }
    const changed = key !== activeKey;
    if (changed) {
      pollSeq += 1;
      inFlight = null;
      inFlightKey = null;
      activeKey = key;
      resetBaseline();
      stopTimer();
    }
    if (stopped || suspended) {
      stopTimer();
      return;
    }
    if (changed) {
      startTimer();
      if (!stopped && !suspended) {
        void pollNow().catch(() => undefined);
      }
    } else if (timer === undefined) {
      startTimer();
    }
  };

  return {
    refreshConfig,
    pollNow,
    suspend() {
      if (stopped) return;
      suspended = true;
      pollSeq += 1;
      inFlight = null;
      inFlightKey = null;
      stopTimer();
    },
    resume() {
      if (stopped) return;
      suspended = false;
      const key = activeSessionKey();
      if (stopped || suspended) return;
      if (key === null) {
        clearSessionState();
        return;
      }
      if (key !== activeKey) {
        pollSeq += 1;
        inFlight = null;
        inFlightKey = null;
        activeKey = key;
        resetBaseline();
        stopTimer();
      }
      if (stopped || suspended) return;
      startTimer();
      if (!stopped && !suspended) {
        void pollNow().catch(() => undefined);
      }
    },
    stop() {
      if (stopped) return;
      stopped = true;
      suspended = false;
      clearSessionState();
    },
  };
}
