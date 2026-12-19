// SPDX-License-Identifier: AGPL-3.0-only
// Desktop tray notification poller (#4886, ADR-0059):
//   - Polls POST /api/rpc/notifications/desktopFeed every 45s (<= 60s SLA) only when enabled for the signed-in user.
//   - Uses content-free web-push-parity text only (zero customer names, message text, proposal titles, or amounts).
//   - Validates target browser URLs strictly against the configured ludyUrl origin before calling openExternal.
//   - Records initial baseline on first poll so existing unread backlog never floods OS notifications on startup.
import { parseLudyUrl } from './config.ts';
import type { FetchLike } from './exchange.ts';
import { DesktopApiError, fetchDesktopNotifications, type DesktopNotificationItem } from './server-api.ts';

export const DESKTOP_NOTIFICATION_POLL_MS = 45_000;
export const MAX_NOTIFICATIONS_PER_POLL = 5;
export const MAX_SEEN_IDS = 500;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]?$/i;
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
  return SLUG_RE.test(trimmed) ? trimmed : null;
}

/**
 * Maps a content-free desktop feed item to a web-push-equivalent OS notification line and in-app path.
 * Never embeds titles, filenames, customer names, message text, or monetary amounts.
 */
export function describeDesktopNotification(item: DesktopNotificationItem, rawOrgSlug: string): NotificationPresentation | null {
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

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Resolves a safe relative path against the configured ludyUrl origin, rejecting foreign or malformed URLs. */
export function resolveNotificationUrl(ludyUrl: string, path: string): string | null {
  const checkedBase = parseLudyUrl(ludyUrl);
  if (!checkedBase.ok) return null;
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || path.includes('\\') || hasControlChar(path)) return null;
  try {
    const resolved = new URL(path, checkedBase.url);
    const baseOrigin = new URL(checkedBase.url).origin;
    if (resolved.origin !== baseOrigin) return null;
    if (!/^\/(?:o\/)?[a-z0-9][a-z0-9-]{0,62}\//.test(resolved.pathname)) return null;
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
  const intervalMs = deps.pollIntervalMs ?? DESKTOP_NOTIFICATION_POLL_MS;
  const setTimer = deps.setInterval ?? ((cb: () => void, ms: number) => setInterval(cb, ms));
  const clearTimer = deps.clearInterval ?? ((h: unknown) => clearInterval(h as ReturnType<typeof setInterval>));
  const log = deps.log ?? (() => undefined);

  let timer: unknown;
  let suspended = false;
  let activeKey: string | null = null;
  let pollSeq = 0;
  let baselineDone = false;
  let inFlight: Promise<void> | null = null;
  let inFlightKey: string | null = null;
  const seenIds: string[] = [];
  const seenSet = new Set<string>();

  const rememberId = (id: string) => {
    if (seenSet.has(id)) return;
    seenSet.add(id);
    seenIds.push(id);
    if (seenIds.length > MAX_SEEN_IDS) {
      const oldest = seenIds.shift();
      if (oldest) seenSet.delete(oldest);
    }
  };

  const resetBaseline = () => {
    baselineDone = false;
    seenIds.length = 0;
    seenSet.clear();
  };

  const stopTimer = () => {
    if (timer !== undefined) clearTimer(timer);
    timer = undefined;
  };

  const configuredSession = (): { key: string; apiUrl: string; sess: NotificationTargetSession } | null => {
    if (!deps.isOptedIn()) return null;
    const sess = deps.getSession();
    if (!sess || !sess.notificationsEnabled) return null;
    const apiUrl = sess.apiUrl ?? sess.ludyUrl;
    return {
      key: `${sess.ludyUrl}|${apiUrl}|${sess.orgSlug}|${sess.token}`,
      apiUrl,
      sess,
    };
  };

  const configuredSessionKey = (): string | null => configuredSession()?.key ?? null;

  const activeSessionKey = (): string | null => {
    if (suspended) return null;
    return configuredSessionKey();
  };

  const pollNow = async (): Promise<void> => {
    if (suspended) return;
    const target = configuredSession();
    if (target === null) return;
    const { key, apiUrl, sess } = target;
    if (inFlight && inFlightKey === key) return inFlight;
    if (key !== activeKey) {
      activeKey = key;
      resetBaseline();
    }
    const seq = ++pollSeq;

    const run = (async () => {
      try {
        const items = await fetchDesktopNotifications(deps.fetch, apiUrl, sess.token);
        if (seq !== pollSeq || activeSessionKey() !== key) return;
        if (!baselineDone) {
          for (const item of items) rememberId(item.id);
          baselineDone = true;
          return;
        }
        const unseen = items.filter((item) => !item.read && !seenSet.has(item.id));
        let shown = 0;
        for (const item of unseen) {
          if (shown >= MAX_NOTIFICATIONS_PER_POLL) break;
          rememberId(item.id);
          const presentation = describeDesktopNotification(item, sess.orgSlug);
          if (!presentation) continue;
          const targetUrl = resolveNotificationUrl(sess.ludyUrl, presentation.path);
          if (!targetUrl) continue;
          shown += 1;
          deps.showNotification({
            title: presentation.title,
            body: presentation.body,
            onClick: () => {
              void deps.openExternal(targetUrl).catch((error: unknown) => {
                log(`notification openExternal failed: ${error instanceof Error ? error.message : String(error)}`);
              });
            },
          });
        }
      } catch (error: unknown) {
        if (error instanceof DesktopApiError && error.status === 401) {
          if (seq !== pollSeq || activeSessionKey() !== key) return;
          log('notification poll returned 401; triggering session recheck');
          await deps.onUnauthorized().catch(() => undefined);
          return;
        }
        log(`notification poll failed: ${error instanceof Error ? error.message : String(error)}`);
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
      if (activeKey !== null) pollSeq += 1;
      inFlight = null;
      inFlightKey = null;
      activeKey = null;
      resetBaseline();
      stopTimer();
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
      timer = setTimer(() => void pollNow(), intervalMs);
      void pollNow();
    } else if (timer === undefined) {
      timer = setTimer(() => void pollNow(), intervalMs);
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
        if (activeKey !== null) pollSeq += 1;
        inFlight = null;
        inFlightKey = null;
        activeKey = null;
        resetBaseline();
        stopTimer();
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
      if (timer === undefined) timer = setTimer(() => void pollNow(), intervalMs);
      void pollNow();
    },
    stop() {
      pollSeq += 1;
      inFlight = null;
      inFlightKey = null;
      activeKey = null;
      resetBaseline();
      stopTimer();
    },
  };
}
