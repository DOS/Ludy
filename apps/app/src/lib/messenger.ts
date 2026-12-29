// SPDX-License-Identifier: AGPL-3.0-only
// Client-side helpers for Ludy Messenger Phase 2B (#9639, Refs #9274):
// channel partitioning, unread aggregation, @Vy mention detection (Vy-only, DESIGN.md 1.1),
// optimistic message construction, date grouping, and object-linked record routes.
import {
  PROJECTS_MESSENGER_CARD_PREVIEW_MAX,
  type MessengerChannelView,
  type MessengerMessageView,
  type MessengerObjectType,
  type ProjectMessengerCardPreviewKind,
  type ProjectMessengerCardPreviewRequestItem,
} from '@ludy/kernel-contract';
import type { AiAvailabilityStatus } from './ai-availability.ts';

export const MESSENGER_QUICK_REACTIONS = ['👍', '❤️', '🎉', '👀', '✅'] as const;

const VY_MENTION_RE = /(?:^|[\s(,:;])@vy(?=$|[\s),.:;!?])/i;

/** Returns true when a message body explicitly mentions @Vy (case-insensitive word boundary). */
export function detectVyMentionClient(body: string): boolean {
  return VY_MENTION_RE.test(body);
}

/** Inserts an `@Vy ` mention cleanly into the composer draft without duplicating an existing mention. */
export function insertVyMention(body: string, gmName = 'Vy'): string {
  if (detectVyMentionClient(body)) return body;
  const trimmed = body.trimStart();
  if (trimmed.length === 0) return `@${gmName} `;
  return `@${gmName} ${trimmed}`;
}

export type MessengerVyStatus = 'ready' | 'noPermission' | 'aiOff' | 'budgetStop';

/** Resolves the non-blocking @Vy availability state for the Messenger composer. */
export function resolveMessengerVyStatus(input: {
  canUseVy: boolean;
  permissionsLoaded: boolean;
  aiStatus: AiAvailabilityStatus;
}): MessengerVyStatus {
  if (input.permissionsLoaded && !input.canUseVy) return 'noPermission';
  if (input.aiStatus === 'off') return 'aiOff';
  if (input.aiStatus === 'budgetStop') return 'budgetStop';
  return 'ready';
}

/** Sums unread message counts across all non-archived channels. */
export function totalMessengerUnread(channels: readonly MessengerChannelView[]): number {
  let total = 0;
  for (const channel of channels) {
    if (channel.archivedAt === null && channel.unreadCount > 0) {
      total += channel.unreadCount;
    }
  }
  return total;
}

export interface PartitionedChannels {
  readonly channels: MessengerChannelView[];
  readonly dms: MessengerChannelView[];
  readonly objectThreads: MessengerChannelView[];
}

export const MESSENGER_SIDEBAR_FILTERS = ['all', 'unread', 'dm', 'group', 'mentions', 'object'] as const;
export type MessengerSidebarFilter = (typeof MESSENGER_SIDEBAR_FILTERS)[number];

export interface SidebarFilterCounts {
  readonly allUnread: number;
  readonly unreadChannels: number;
  readonly dmUnread: number;
  readonly groupUnread: number;
  readonly mentionUnread: number;
  readonly objectUnread: number;
}

/** Filters Messenger channels by the DingTalk/Lark-style sidebar filter selection. */
export function filterChannelsBySidebarFilter(
  channels: readonly MessengerChannelView[],
  filter: MessengerSidebarFilter,
): MessengerChannelView[] {
  const active = channels.filter((c) => c.archivedAt === null);
  switch (filter) {
    case 'all':
      return active;
    case 'unread':
      return active.filter((c) => c.unreadCount > 0);
    case 'dm':
      return active.filter((c) => c.kind === 'dm');
    case 'group':
      return active.filter((c) => c.kind !== 'dm' && !(c.objectType !== null && c.objectId !== null));
    case 'mentions':
      return active.filter((c) => (c.unreadMentionCount ?? 0) > 0);
    case 'object':
      return active.filter((c) => c.objectType !== null && c.objectId !== null);
  }
}

/** Computes unread indicator totals for the Messenger sidebar filter popover. */
export function computeSidebarFilterCounts(channels: readonly MessengerChannelView[]): SidebarFilterCounts {
  let allUnread = 0;
  let unreadChannels = 0;
  let dmUnread = 0;
  let groupUnread = 0;
  let mentionUnread = 0;
  let objectUnread = 0;

  for (const channel of channels) {
    if (channel.archivedAt !== null) continue;
    const unread = Math.max(0, channel.unreadCount);
    const mentions = Math.max(0, channel.unreadMentionCount ?? 0);
    allUnread += unread;
    if (unread > 0) unreadChannels += 1;
    mentionUnread += mentions;
    if (channel.kind === 'dm') {
      dmUnread += unread;
    } else if (channel.objectType !== null && channel.objectId !== null) {
      objectUnread += unread;
    } else {
      groupUnread += unread;
    }
  }

  return {
    allUnread,
    unreadChannels,
    dmUnread,
    groupUnread,
    mentionUnread,
    objectUnread,
  };
}

function compareChannels(a: MessengerChannelView, b: MessengerChannelView): number {
  if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
  return b.lastMessageAt.localeCompare(a.lastMessageAt);
}

/** Normalizes text for case- and Vietnamese-accent-insensitive search matching. */
export function normalizeChannelSearchText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, ' ');
}

/** Normalizes a channel name for case-insensitive, trimmed-whitespace duplicate checks. */
export function normalizeChannelNameKey(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLocaleLowerCase();
}

/** Partitions channels into team channels, 1:1 DMs, and object-linked threads, filtered by optional query. */
export function partitionChannels(channels: readonly MessengerChannelView[], query = ''): PartitionedChannels {
  const needle = normalizeChannelSearchText(query);
  const teamChannels: MessengerChannelView[] = [];
  const dms: MessengerChannelView[] = [];
  const objectThreads: MessengerChannelView[] = [];

  for (const channel of channels) {
    if (needle.length > 0) {
      const matchesName = normalizeChannelSearchText(channel.name).includes(needle);
      const matchesSlug = typeof channel.slug === 'string' ? normalizeChannelSearchText(channel.slug).includes(needle) : false;
      const matchesDesc =
        typeof channel.description === 'string' ? normalizeChannelSearchText(channel.description).includes(needle) : false;
      if (!matchesName && !matchesSlug && !matchesDesc) continue;
    }
    if (channel.kind === 'dm') {
      dms.push(channel);
    } else if (channel.objectType !== null && channel.objectId !== null) {
      objectThreads.push(channel);
    } else {
      teamChannels.push(channel);
    }
  }

  teamChannels.sort(compareChannels);
  dms.sort(compareChannels);
  objectThreads.sort(compareChannels);
  return { channels: teamChannels, dms, objectThreads };
}

export interface MessageDateGroup {
  readonly dateKey: string;
  readonly messages: MessengerMessageView[];
}

function localDateKey(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  const y = String(d.getFullYear());
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** Groups messages chronologically (oldest first) by local YYYY-MM-DD date divider. */
export function groupMessagesByDate(messages: readonly MessengerMessageView[]): MessageDateGroup[] {
  const ordered = messages.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt));
  const groups: MessageDateGroup[] = [];
  let current: MessageDateGroup | null = null;

  for (const msg of ordered) {
    const dateKey = localDateKey(msg.createdAt);
    if (!current || current.dateKey !== dateKey) {
      current = { dateKey, messages: [msg] };
      groups.push(current);
    } else {
      current.messages.push(msg);
    }
  }
  return groups;
}

/** Builds an optimistic client-side message view for immediate timeline feedback (rolled back on error). */
export function buildOptimisticMessage(input: {
  tempId: string;
  channelId: string;
  parentMessageId?: string | undefined;
  body: string;
  authorUserId: string | null;
  objectType?: MessengerObjectType | undefined;
  objectId?: string | undefined;
}): MessengerMessageView {
  const now = new Date().toISOString();
  return {
    id: input.tempId,
    channelId: input.channelId,
    parentMessageId: input.parentMessageId ?? null,
    senderKind: 'user',
    authorUserId: input.authorUserId,
    body: input.body,
    mentions: [],
    mentionsVy: detectVyMentionClient(input.body),
    objectType: input.objectType ?? null,
    objectId: input.objectId ?? null,
    approvalId: null,
    approvalCard: null,
    replyCount: 0,
    reactions: [],
    editedAt: null,
    deletedAt: null,
    createdAt: now,
    updatedAt: now,
  };
}

/** Returns true when a message is an unsent optimistic placeholder. */
export function isOptimisticMessageId(id: string): boolean {
  return id.startsWith('optimistic-');
}

/** Resolves a deep link inside Ludy for an object-linked thread or message attachment. */
export function objectRecordPath(slug: string, objectType: MessengerObjectType, objectId: string): string {
  const base = `/${encodeURIComponent(slug)}`;
  const id = encodeURIComponent(objectId);
  switch (objectType) {
    case 'proposal':
      return `${base}/inbox/${id}`;
    case 'task':
      return `${base}/tasks/${id}`;
    case 'project':
      return `${base}/projects/${id}`;
    case 'contract':
      return `${base}/sign/envelopes/${id}`;
    case 'deal':
      return `${base}/deals`;
    case 'invoice':
      return `${base}/documents`;
    case 'voucher':
      return `${base}/vouchers`;
    case 'hr_opening':
      return `${base}/hr/recruiting`;
    case 'hr_shift_roster':
      return `${base}/hr/attendance?tab=shifts`;
    case 'hr_leave_request':
      return `${base}/hr/employees`;
  }
}

/** Builds a 1-click Ludy Messenger deep link for discussing a business object. */
export function messengerObjectThreadPath(
  slug: string,
  objectType: MessengerObjectType,
  objectId: string,
): string {
  return `/${encodeURIComponent(slug)}/messenger?objectType=${encodeURIComponent(objectType)}&objectId=${encodeURIComponent(objectId)}`;
}

/** Builds a Ludy Messenger deep link back to a channel and optional thread message. */
export function messengerMessageThreadPath(
  slug: string,
  channelId: string | null | undefined,
  messageId?: string | null | undefined,
): string {
  const base = `/${encodeURIComponent(slug)}/messenger`;
  if (!channelId) return base;
  const params = new URLSearchParams({ channel: channelId });
  if (messageId) params.set('thread', messageId);
  return `${base}?${params.toString()}`;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const URL_TOKEN_RE = /https?:\/\/[^\s<>()[\]"']+|(?:^|[\s([{"',;])(\/[^\s<>()[\]"']+)/gi;

/** Stable composite lookup key for a project or task preview card. */
export function cardPreviewKey(kind: ProjectMessengerCardPreviewKind, id: string): string {
  return `${kind}:${id.toLowerCase()}`;
}

function parseProjectTaskUrlCandidate(
  rawToken: string,
  resolvedOrigin: string | null,
  currentSlug?: string | null,
): ProjectMessengerCardPreviewRequestItem | null {
  const cleaned = rawToken.replace(/[.,;:!?)'"]+$/, '');
  if (cleaned.length === 0) return null;

  let parsed: URL;
  try {
    if (/^https?:\/\//i.test(cleaned)) {
      if (!resolvedOrigin) return null;
      parsed = new URL(cleaned);
      if (parsed.origin !== resolvedOrigin) return null;
    } else if (cleaned.startsWith('/') && !cleaned.startsWith('//')) {
      parsed = new URL(cleaned, 'https://ludy.invalid');
    } else {
      return null;
    }
  } catch {
    return null;
  }

  const segments = parsed.pathname.split('/').filter(Boolean);
  let urlSlug: string | undefined;
  let resourceSegment: string | undefined;
  let idSegment: string | undefined;

  if (segments.length === 2) {
    [resourceSegment, idSegment] = segments;
  } else if (segments.length === 3 && segments[0] !== 'o') {
    [urlSlug, resourceSegment, idSegment] = segments;
  } else if (segments.length === 4 && segments[0] === 'o') {
    [, urlSlug, resourceSegment, idSegment] = segments;
  } else {
    return null;
  }

  if (
    urlSlug &&
    typeof currentSlug === 'string' &&
    currentSlug.length > 0 &&
    urlSlug.toLowerCase() !== currentSlug.toLowerCase()
  ) {
    return null;
  }

  if (!idSegment || !UUID_RE.test(idSegment)) return null;

  if (resourceSegment === 'projects') {
    const taskParam = parsed.searchParams.get('task');
    if (taskParam && UUID_RE.test(taskParam)) {
      return { kind: 'task', id: taskParam.toLowerCase() };
    }
    return { kind: 'project', id: idSegment.toLowerCase() };
  }
  if (resourceSegment === 'tasks') {
    return { kind: 'task', id: idSegment.toLowerCase() };
  }
  return null;
}

/** Extracts deduplicated project/task card preview refs from a single non-deleted Messenger message. */
export function extractProjectTaskRefsFromMessage(
  message: Pick<MessengerMessageView, 'body' | 'deletedAt' | 'objectType' | 'objectId'>,
  currentOrigin?: string | null,
  currentSlug?: string | null,
): ProjectMessengerCardPreviewRequestItem[] {
  if (message.deletedAt !== null) return [];

  const resolvedOrigin =
    currentOrigin !== undefined
      ? currentOrigin
      : typeof window !== 'undefined' && typeof window.location?.origin === 'string' && window.location.origin !== 'null'
        ? window.location.origin
        : null;

  const seen = new Set<string>();
  const refs: ProjectMessengerCardPreviewRequestItem[] = [];
  const pushRef = (item: ProjectMessengerCardPreviewRequestItem) => {
    const key = cardPreviewKey(item.kind, item.id);
    if (seen.has(key)) return;
    seen.add(key);
    refs.push(item);
  };

  if (
    (message.objectType === 'project' || message.objectType === 'task') &&
    typeof message.objectId === 'string' &&
    UUID_RE.test(message.objectId)
  ) {
    pushRef({ kind: message.objectType, id: message.objectId.toLowerCase() });
  }

  if (message.body.length > 0) {
    URL_TOKEN_RE.lastIndex = 0;
    let match: RegExpExecArray | null = URL_TOKEN_RE.exec(message.body);
    while (match !== null) {
      const candidate = match[1] ?? match[0];
      const extracted = parseProjectTaskUrlCandidate(candidate, resolvedOrigin, currentSlug);
      if (extracted) pushRef(extracted);
      match = URL_TOKEN_RE.exec(message.body);
    }
  }

  return refs;
}

/** Extracts deduplicated project/task refs across messages and the active channel for a single batched cardPreview fetch. */
export function extractProjectTaskRefsFromMessages(
  messages: ReadonlyArray<Pick<MessengerMessageView, 'body' | 'deletedAt' | 'objectType' | 'objectId'>>,
  activeChannel?: Pick<MessengerChannelView, 'objectType' | 'objectId'> | null,
  currentOrigin?: string | null,
  currentSlug?: string | null,
): ProjectMessengerCardPreviewRequestItem[] {
  const seen = new Set<string>();
  const refs: ProjectMessengerCardPreviewRequestItem[] = [];
  const pushRef = (item: ProjectMessengerCardPreviewRequestItem) => {
    const key = cardPreviewKey(item.kind, item.id);
    if (seen.has(key)) return;
    seen.add(key);
    refs.push(item);
  };

  if (
    activeChannel &&
    (activeChannel.objectType === 'project' || activeChannel.objectType === 'task') &&
    typeof activeChannel.objectId === 'string' &&
    UUID_RE.test(activeChannel.objectId)
  ) {
    pushRef({ kind: activeChannel.objectType, id: activeChannel.objectId.toLowerCase() });
  }

  for (const msg of messages) {
    for (const item of extractProjectTaskRefsFromMessage(msg, currentOrigin, currentSlug)) {
      pushRef(item);
    }
  }

  return refs;
}

/** Splits card preview request items into chunks of at most PROJECTS_MESSENGER_CARD_PREVIEW_MAX (20). */
export function chunkCardPreviewRefs(
  refs: readonly ProjectMessengerCardPreviewRequestItem[],
  chunkSize = PROJECTS_MESSENGER_CARD_PREVIEW_MAX,
): ProjectMessengerCardPreviewRequestItem[][] {
  if (refs.length === 0) return [];
  const size = Math.max(1, Math.min(PROJECTS_MESSENGER_CARD_PREVIEW_MAX, Math.floor(chunkSize)));
  const chunks: ProjectMessengerCardPreviewRequestItem[][] = [];
  for (let i = 0; i < refs.length; i += size) {
    chunks.push(refs.slice(i, i + size));
  }
  return chunks;
}

const SAME_SENDER_GROUP_WINDOW_MS = 5 * 60 * 1000;

/**
 * Returns true when consecutive messages should collapse into a compact Slack/Lark-style
 * group (same sender within 5 minutes, neither deleted, no rich approval/app cards).
 */
export function isSameMessageSenderGroup(
  prev: MessengerMessageView | null | undefined,
  curr: MessengerMessageView,
): boolean {
  if (!prev) return false;
  if (prev.deletedAt !== null || curr.deletedAt !== null) return false;
  if (prev.senderKind === 'system' || curr.senderKind === 'system') return false;
  if (prev.senderKind !== curr.senderKind) return false;
  if (prev.approvalCard !== null || curr.approvalCard !== null) return false;
  if (prev.approvalId !== null || curr.approvalId !== null) return false;
  if (prev.appCard != null || curr.appCard != null) return false;

  if (prev.senderKind === 'user') {
    if (!prev.authorUserId || !curr.authorUserId || prev.authorUserId.toLowerCase() !== curr.authorUserId.toLowerCase()) return false;
  } else if (prev.senderKind === 'vy') {
    if ((prev.coworkerKey ?? 'gm') !== (curr.coworkerKey ?? 'gm')) return false;
  } else if (prev.senderKind === 'app') {
    if ((prev.appName ?? '') !== (curr.appName ?? '')) return false;
  }

  const prevMs = new Date(prev.createdAt).getTime();
  const currMs = new Date(curr.createdAt).getTime();
  if (Number.isNaN(prevMs) || Number.isNaN(currMs)) return false;
  return currMs - prevMs >= 0 && currMs - prevMs <= SAME_SENDER_GROUP_WINDOW_MS;
}

export interface ExtractedChannelLink {
  readonly key: string;
  readonly url: string;
  readonly label: string;
  readonly hostname: string;
  readonly messageId: string;
  readonly senderKind: MessengerMessageView['senderKind'];
  readonly authorUserId: string | null;
  readonly coworkerKey: MessengerMessageView['coworkerKey'];
  readonly appName: string | null;
  readonly createdAt: string;
}

const HTTP_LINK_RE = /https?:\/\/[^\s<>"]+/gi;
const TRAILING_URL_DELIM_RE = /[.,;:!?'"`*_~]+$/;
const MAX_EXTRACTED_LINKS = 100;

function trimExtractedUrl(raw: string): string {
  let url = raw.replace(TRAILING_URL_DELIM_RE, '');
  while (url.length > 0) {
    const last = url[url.length - 1];
    if (last === ')' || last === ']') {
      const openChar = last === ')' ? '(' : '[';
      const opens = url.split(openChar).length - 1;
      const closes = url.split(last).length - 1;
      if (closes > opens) {
        url = url.slice(0, -1).replace(TRAILING_URL_DELIM_RE, '');
        continue;
      }
    }
    break;
  }
  return url;
}

/** Extracts deduplicated safe http(s) URLs from non-deleted messages, newest first. */
export function extractLinksFromMessages(
  messages: readonly MessengerMessageView[],
): ExtractedChannelLink[] {
  const ordered = messages.toSorted((a, b) => b.createdAt.localeCompare(a.createdAt));
  const seen = new Set<string>();
  const results: ExtractedChannelLink[] = [];

  for (const msg of ordered) {
    if (msg.deletedAt !== null || !msg.body) continue;
    HTTP_LINK_RE.lastIndex = 0;
    let match: RegExpExecArray | null = HTTP_LINK_RE.exec(msg.body);
    while (match !== null) {
      const cleaned = trimExtractedUrl(match[0]);
      if (cleaned.length > 0 && !seen.has(cleaned)) {
        try {
          const parsed = new URL(cleaned);
          if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
            seen.add(cleaned);
            const pathPart = parsed.pathname === '/' ? '' : parsed.pathname;
            results.push({
              key: `${msg.id}:${cleaned}`,
              url: cleaned,
              label: `${parsed.hostname}${pathPart}` || cleaned,
              hostname: parsed.hostname,
              messageId: msg.id,
              senderKind: msg.senderKind,
              authorUserId: msg.authorUserId,
              coworkerKey: msg.coworkerKey ?? null,
              appName: msg.appName ?? null,
              createdAt: msg.createdAt,
            });
            if (results.length >= MAX_EXTRACTED_LINKS) return results;
          }
        } catch {
          // Ignore malformed URL tokens.
        }
      }
      match = HTTP_LINK_RE.exec(msg.body);
    }
  }

  return results;
}

/** Builds a copyable permalink to a specific Messenger message (optionally inside a thread). */
export function buildMessengerMessagePermalink(
  origin: string,
  slug: string,
  channelId: string,
  messageId: string,
  parentMessageId?: string | null | undefined,
): string {
  const base = `${origin.replace(/\/+$/, '')}/${encodeURIComponent(slug)}/messenger`;
  const params = new URLSearchParams({ channel: channelId, message: messageId });
  if (parentMessageId) params.set('thread', parentMessageId);
  return `${base}?${params.toString()}`;
}

export const MESSENGER_NEAR_BOTTOM_THRESHOLD_PX = 120;

/** Returns true when a scrollable timeline is already near its bottom edge. */
export function isNearTimelineBottom(
  scrollTop: number,
  clientHeight: number,
  scrollHeight: number,
  thresholdPx = MESSENGER_NEAR_BOTTOM_THRESHOLD_PX,
): boolean {
  return scrollHeight - scrollTop - clientHeight <= thresholdPx;
}

function compareMessagesChronological(a: MessengerMessageView, b: MessengerMessageView): number {
  const byTime = a.createdAt.localeCompare(b.createdAt);
  if (byTime !== 0) return byTime;
  return a.id.localeCompare(b.id);
}

/** Returns the chronologically latest message in a list, or null when empty. */
export function findLatestMessage(
  messages: readonly MessengerMessageView[],
): MessengerMessageView | null {
  if (messages.length === 0) return null;
  let latest = messages[0]!;
  for (let i = 1; i < messages.length; i += 1) {
    const candidate = messages[i]!;
    if (compareMessagesChronological(candidate, latest) > 0) {
      latest = candidate;
    }
  }
  return latest;
}

/**
 * Resolves the ID of the first unread root message for the "Unread messages" divider,
 * matching backend unread accounting (non-deleted messages not authored by currentUserId).
 *
 * When `lastReadAt` is provided (from `read_cursor.last_read_at`), compares root message
 * timestamps against the cursor directly so unread thread replies never place the divider
 * above already-read root messages.
 *
 * When `lastReadAt` is omitted (backwards compatibility), falls back to counting backward
 * from `unreadCount` within the loaded window.
 */
export function findFirstUnreadMessageId(
  messages: readonly MessengerMessageView[],
  unreadCount: number,
  currentUserId: string | undefined,
  lastReadAt?: string | null | undefined,
  hasMoreOlder = false,
): string | null {
  if (!Number.isFinite(unreadCount) || unreadCount <= 0 || messages.length === 0) {
    return null;
  }
  const currentLower = currentUserId?.toLowerCase() ?? null;
  const eligible = messages
    .filter((m) => {
      if (m.deletedAt !== null) return false;
      if (isOptimisticMessageId(m.id)) return false;
      if (currentLower && m.authorUserId && m.authorUserId.toLowerCase() === currentLower) {
        return false;
      }
      return true;
    })
    .toSorted(compareMessagesChronological);
  if (eligible.length === 0) return null;

  if (lastReadAt !== undefined) {
    if (lastReadAt === null) {
      return hasMoreOlder ? null : (eligible[0]?.id ?? null);
    }
    const cursorMs = Date.parse(lastReadAt);
    if (!Number.isNaN(cursorMs)) {
      const firstIndex = eligible.findIndex((m) => Date.parse(m.createdAt) > cursorMs);
      if (firstIndex === -1) return null;
      // If every loaded message is already newer than the cursor and older pages exist, wait until the true boundary loads.
      if (firstIndex === 0 && hasMoreOlder) return null;
      return eligible[firstIndex]?.id ?? null;
    }
  }

  const idx = Math.max(0, eligible.length - Math.floor(unreadCount));
  return eligible[idx]?.id ?? null;
}
