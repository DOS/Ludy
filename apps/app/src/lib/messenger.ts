// SPDX-License-Identifier: AGPL-3.0-only
// Client-side helpers for Ludy Messenger Phase 2B (#9639, Refs #9274):
// channel partitioning, unread aggregation, @Vy mention detection (Vy-only, DESIGN.md 1.1),
// optimistic message construction, date grouping, and object-linked record routes.
import type { MessengerChannelView, MessengerMessageView, MessengerObjectType } from '@ludy/kernel-contract';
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

function compareChannels(a: MessengerChannelView, b: MessengerChannelView): number {
  if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
  return b.lastMessageAt.localeCompare(a.lastMessageAt);
}

/** Partitions channels into team channels, 1:1 DMs, and object-linked threads, filtered by optional query. */
export function partitionChannels(channels: readonly MessengerChannelView[], query = ''): PartitionedChannels {
  const needle = query.trim().toLowerCase();
  const teamChannels: MessengerChannelView[] = [];
  const dms: MessengerChannelView[] = [];
  const objectThreads: MessengerChannelView[] = [];

  for (const channel of channels) {
    if (needle.length > 0) {
      const matchesName = channel.name.toLowerCase().includes(needle);
      const matchesSlug = channel.slug?.toLowerCase().includes(needle) ?? false;
      const matchesDesc = channel.description.toLowerCase().includes(needle);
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
  const ordered = [...messages].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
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
