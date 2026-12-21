// SPDX-License-Identifier: AGPL-3.0-only
// Pure data model helpers for Ludy Mobile Messenger (Channels + Direct messages + thread view, issue #11057).

import type { LudyClient } from '@ludy/client';

export type MessengerChannelView = Awaited<ReturnType<LudyClient['messenger']['channelList']>>[number];
export type MessengerMessageListResult = Awaited<ReturnType<LudyClient['messenger']['messageList']>>;
export type MessengerMessageView = MessengerMessageListResult['items'][number];
export type MessengerMessageSendResult = Awaited<ReturnType<LudyClient['messenger']['messageSend']>>;

export const MESSENGER_MESSAGE_MAX_LENGTH = 10_000;

export interface PartitionedMessengerChannels {
  readonly channels: MessengerChannelView[];
  readonly dms: MessengerChannelView[];
  readonly objectThreads: MessengerChannelView[];
}

function compareChannels(a: MessengerChannelView, b: MessengerChannelView): number {
  if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
  const byTime = b.lastMessageAt.localeCompare(a.lastMessageAt);
  if (byTime !== 0) return byTime;
  return a.name.localeCompare(b.name);
}

/**
 * Partitions Messenger channels into Channels, Direct messages, and optional object-linked threads,
 * filtered by case-insensitive search query on name, slug, or description.
 */
export function partitionMessengerChannels(
  channels: readonly MessengerChannelView[],
  searchQuery = '',
): PartitionedMessengerChannels {
  const needle = searchQuery.trim().toLowerCase();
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

/**
 * Aggregates unread message counts across all non-archived channels.
 */
export function totalMessengerUnread(channels: readonly MessengerChannelView[]): number {
  let total = 0;
  for (const channel of channels) {
    if (channel.archivedAt === null && channel.unreadCount > 0) {
      total += channel.unreadCount;
    }
  }
  return total;
}

export function formatMessengerChannelPrefix(channel: Pick<MessengerChannelView, 'kind'>): string {
  if (channel.kind === 'dm') return '@';
  if (channel.kind === 'private') return '🔒';
  return '#';
}

export function formatMessengerBadgeCount(count: number): string {
  if (count <= 0) return '0';
  return count > 99 ? '99+' : String(count);
}

/**
 * Returns messages sorted chronologically (oldest first) with deterministic ID tie-breaking.
 */
export function orderMessengerMessages(messages: readonly MessengerMessageView[]): MessengerMessageView[] {
  return [...messages].sort((a, b) => {
    const byTime = a.createdAt.localeCompare(b.createdAt);
    if (byTime !== 0) return byTime;
    return a.id.localeCompare(b.id);
  });
}

/**
 * Idempotently appends or replaces a sent message by ID and preserves chronological order.
 */
export function mergeSentMessage(
  messages: readonly MessengerMessageView[],
  sent: MessengerMessageView,
): MessengerMessageView[] {
  const existingIndex = messages.findIndex((item) => item.id === sent.id);
  const next =
    existingIndex >= 0
      ? messages.map((item, idx) => (idx === existingIndex ? sent : item))
      : [...messages, sent];
  return orderMessengerMessages(next);
}

export function validateMessengerDraft(rawBody: string): { ok: true; body: string } | { ok: false } {
  const trimmed = rawBody.trim();
  if (trimmed.length === 0 || trimmed.length > MESSENGER_MESSAGE_MAX_LENGTH) {
    return { ok: false };
  }
  return { ok: true, body: trimmed };
}

export function resolveMessengerSenderLabel(
  message: Pick<MessengerMessageView, 'senderKind' | 'authorUserId'>,
  currentUserId: string | null,
  labels: {
    you: string;
    vy: string;
    system: string;
    member: string;
  },
): string {
  if (message.senderKind === 'vy') return labels.vy;
  if (message.senderKind === 'system') return labels.system;
  if (currentUserId && message.authorUserId === currentUserId) return labels.you;
  return labels.member;
}
