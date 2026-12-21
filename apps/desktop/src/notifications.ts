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
const WEEKLY_LINK_QUERY = '?tool=digest';

export interface NotificationPresentation {
  title: string;
  body: string;
  path: string;
}

function validUuid(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return UUID_RE.test(trimmed) ? trimmed : null;
}

function validSlug(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed !== 'o' && SLUG_RE.test(trimmed) ? trimmed : null;
}

/**
 * Maps a content-free desktop feed item to a web-push-equivalent OS notification line and in-app path.
 * Never embeds titles, filenames, customer names, message text, or monetary amounts.
 */
export function describeDesktopNotification(item: DesktopNotificationItem, rawOrgSlug: string): NotificationPresentation | null {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const orgSlug = validSlug(rawOrgSlug);
  if (!orgSlug) return null;
  const subjectId = validUuid(item.subjectId);

  switch (item.kind) {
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
  if (hasControlChar(value)) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_ITEM_ID_LEN) return null;
  return trimmed;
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
      ? rawIntervalMs
      : DESKTOP_NOTIFICATION_POLL_MS;
  const setTimer = deps.setInterval ?? ((cb: () => void, ms: number) => setInterval(cb, ms));
  const clearTimer = deps.clearInterval ?? ((h: unknown) => clearInterval(h as ReturnType<typeof setInterval>));
  const safeLog = (message: string): void => {
    if (!deps.log) return;
    try {
      deps.log(message);
    } catch {
      // Never allow a failing logger to break poller error handling or lifecycle.
    }
  };

  let timer: unknown;
  let suspended = false;
  let activeKey: string | null = null;
  let pollSeq = 0;
  let baselineDone = false;
  let inFlight: Promise<void> | null = null;
  let inFlightKey: string | null = null;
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
      safeLog(`notification clearInterval failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const startTimer = () => {
    if (timer !== undefined) return;
    try {
      timer = setTimer(() => {
        void pollNow().catch(() => undefined);
      }, intervalMs);
    } catch (error: unknown) {
      timer = undefined;
      safeLog(`notification setInterval failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const clearSessionState = () => {
    pollSeq += 1;
    inFlight = null;
    inFlightKey = null;
    activeKey = null;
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
    let optedIn = false;
    try {
      optedIn = Boolean(deps.isOptedIn());
    } catch (error: unknown) {
      safeLog(`notification isOptedIn failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
    if (!optedIn) return null;

    let sess: NotificationTargetSession | null;
    try {
      sess = deps.getSession();
    } catch (error: unknown) {
      safeLog(`notification getSession failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
    if (!sess || typeof sess !== 'object' || !sess.notificationsEnabled) return null;
    if (typeof sess.token !== 'string') return null;
    if (hasControlChar(sess.token)) {
      safeLog('notification session token rejected: invalid characters');
      return null;
    }
    const token = sess.token.trim();
    if (token === '') return null;
    const orgSlug = validSlug(sess.orgSlug);
    if (!orgSlug) return null;
    if (typeof sess.ludyUrl !== 'string' || hasControlChar(sess.ludyUrl)) return null;
    const checkedLudyUrl = parseLudyUrl(sess.ludyUrl);
    if (!checkedLudyUrl.ok) return null;
    const rawApiUrl = sess.apiUrl ?? sess.ludyUrl;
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
    if (suspended) return null;
    return configuredSessionKey();
  };

  // Built outside pollNow so the OS notification click closure never retains pollNow's token/target context.
  const createNotificationClickHandler = (sessionKey: string, targetUrl: string): (() => void) => () => {
    if (activeKey !== sessionKey || configuredSessionKey() !== sessionKey) return;
    void Promise.resolve()
      .then(() => deps.openExternal(targetUrl))
      .catch((error: unknown) => {
        safeLog(`notification openExternal failed: ${error instanceof Error ? error.message : String(error)}`);
      });
  };

  const pollNow = async (): Promise<void> => {
    if (suspended) return;
    const target = configuredSession();
    if (target === null) {
      clearSessionState();
      return;
    }
    const { key, apiUrl, ludyUrl, orgSlug, token } = target;
    if (inFlight && inFlightKey === key) return inFlight;
    if (key !== activeKey) {
      activeKey = key;
      resetBaseline();
    }
    const seq = ++pollSeq;

    const run = (async () => {
      try {
        const items = await fetchDesktopNotifications(deps.fetch, apiUrl, token);
        const currentKey = activeSessionKey();
        if (seq !== pollSeq || currentKey !== key) {
          if (seq === pollSeq && !suspended && currentKey === null) {
            clearSessionState();
          }
          return;
        }
        if (!Array.isArray(items)) return;
        const validItems: Array<{ item: DesktopNotificationItem; id: string }> = [];
        const unreadIds = new Set<string>();
        for (const item of items) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
          const id = validItemId(item.id);
          if (id === null) continue;
          validItems.push({ item, id });
          if (!item.read) unreadIds.add(id);
        }
        const seenLimit = Math.min(MAX_SEEN_IDS_HARD_CAP, Math.max(MAX_SEEN_IDS, unreadIds.size));

        if (!baselineDone) {
          for (const { item, id } of validItems) {
            if (item.read) promoteSeen(id);
          }
          for (const { item, id } of validItems) {
            if (!item.read) promoteSeen(id);
          }
          evictSeen(seenLimit);
          baselineDone = true;
          return;
        }

        // Refresh already-seen IDs still present in the latest poll (read first, unread last) before evicting.
        for (const { item, id } of validItems) {
          if (item.read && seenSet.has(id)) promoteSeen(id);
        }
        for (const { item, id } of validItems) {
          if (!item.read && seenSet.has(id)) promoteSeen(id);
        }
        evictSeen(seenLimit);

        const unseen = validItems.filter(({ item, id }) => !item.read && !seenSet.has(id));
        const attemptedInBatch = new Set<string>();
        let shown = 0;
        for (const { item, id } of unseen) {
          if (shown >= MAX_NOTIFICATIONS_PER_POLL) break;
          if (attemptedInBatch.has(id) || seenSet.has(id)) continue;
          attemptedInBatch.add(id);
          const presentation = describeDesktopNotification(item, orgSlug);
          if (!presentation) {
            touchSeen(id, seenLimit);
            continue;
          }
          const targetUrl = resolveNotificationUrl(ludyUrl, presentation.path);
          if (!targetUrl) {
            touchSeen(id, seenLimit);
            continue;
          }
          try {
            deps.showNotification({
              title: presentation.title,
              body: presentation.body,
              onClick: createNotificationClickHandler(key, targetUrl),
            });
            touchSeen(id, seenLimit);
            shown += 1;
          } catch (error: unknown) {
            safeLog(`notification showNotification failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      } catch (error: unknown) {
        if (error instanceof DesktopApiError && error.status === 401) {
          const currentKey = activeSessionKey();
          if (seq !== pollSeq || currentKey !== key) {
            if (seq === pollSeq && !suspended && currentKey === null) {
              clearSessionState();
            }
            return;
          }
          safeLog('notification poll returned 401; triggering session recheck');
          await Promise.resolve()
            .then(() => deps.onUnauthorized())
            .catch((unauthError: unknown) => {
              safeLog(`notification onUnauthorized failed: ${unauthError instanceof Error ? unauthError.message : String(unauthError)}`);
            });
          return;
        }
        safeLog(`notification poll failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    })();

    inFlight = run;
    inFlightKey = key;
    void run.finally(() => {
      if (inFlight === run) {
        inFlight = null;
        inFlightKey = null;
      }
    });
    return run;
  };

  const refreshConfig = (): void => {
    const key = configuredSessionKey();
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
    if (suspended) {
      stopTimer();
      return;
    }
    if (changed) {
      startTimer();
      void pollNow().catch(() => undefined);
    } else if (timer === undefined) {
      startTimer();
    }
  };

  return {
    refreshConfig,
    pollNow,
    suspend() {
      suspended = true;
      pollSeq += 1;
      inFlight = null;
      inFlightKey = null;
      stopTimer();
    },
    resume() {
      suspended = false;
      const key = activeSessionKey();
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
      startTimer();
      void pollNow().catch(() => undefined);
    },
    stop() {
      suspended = false;
      clearSessionState();
    },
  };
}
