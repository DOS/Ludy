// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for mobile Messenger tab: 2-section Channels + Direct messages partitioning,
// search filtering, unread aggregation, message ordering/sending helpers, and org-switch cache wipe.

import { describe, expect, it } from 'vitest';
import {
  formatMessengerBadgeCount,
  formatMessengerChannelPrefix,
  mergeSentMessage,
  orderMessengerMessages,
  partitionMessengerChannels,
  resolveMessengerSenderLabel,
  totalMessengerUnread,
  validateMessengerDraft,
  type MessengerChannelView,
  type MessengerMessageView,
} from '../src/screens/messenger/model.ts';
import { wipeVyAndMessengerQueries } from '../src/screens/vy/model.ts';

function makeChannel(overrides: Partial<MessengerChannelView> = {}): MessengerChannelView {
  return {
    id: 'ch-1',
    kind: 'public',
    slug: 'general',
    name: 'Chung',
    description: 'Kênh chung công ty',
    objectType: null,
    objectId: null,
    isDefault: false,
    createdBy: 'u-1',
    lastMessageAt: '2026-12-21T08:00:00Z',
    messageCount: 10,
    archivedAt: null,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-21T08:00:00Z',
    isMember: true,
    memberRole: 'member',
    unreadCount: 0,
    ...overrides,
  };
}

function makeMessage(overrides: Partial<MessengerMessageView> = {}): MessengerMessageView {
  return {
    id: 'msg-1',
    channelId: 'ch-1',
    parentMessageId: null,
    senderKind: 'user',
    authorUserId: 'u-1',
    body: 'Xin chào đội ngũ',
    mentions: [],
    mentionsVy: false,
    objectType: null,
    objectId: null,
    approvalId: null,
    approvalCard: null,
    replyCount: 0,
    reactions: [],
    editedAt: null,
    deletedAt: null,
    createdAt: '2026-12-21T08:00:00Z',
    updatedAt: '2026-12-21T08:00:00Z',
    ...overrides,
  };
}

describe('mobile Messenger 2-section partitioning and search', () => {
  it('partitions into Channels, Direct messages, and optional object threads with default channel first', () => {
    const channels: MessengerChannelView[] = [
      makeChannel({
        id: 'ch-sales',
        kind: 'public',
        slug: 'sales',
        name: 'Kinh doanh',
        lastMessageAt: '2026-12-21T09:00:00Z',
      }),
      makeChannel({
        id: 'ch-general',
        kind: 'public',
        slug: 'general',
        name: 'Chung',
        isDefault: true,
        lastMessageAt: '2026-12-21T07:00:00Z',
      }),
      makeChannel({
        id: 'ch-private',
        kind: 'private',
        slug: 'finance-ops',
        name: 'Kế toán nội bộ',
        lastMessageAt: '2026-12-21T10:00:00Z',
      }),
      makeChannel({
        id: 'dm-an',
        kind: 'dm',
        slug: null,
        name: 'Nguyễn Văn An',
        lastMessageAt: '2026-12-21T09:30:00Z',
        unreadCount: 2,
      }),
      makeChannel({
        id: 'dm-binh',
        kind: 'dm',
        slug: null,
        name: 'Trần Thị Bình',
        lastMessageAt: '2026-12-21T11:00:00Z',
        unreadCount: 1,
      }),
      makeChannel({
        id: 'obj-inv',
        kind: 'private',
        slug: null,
        name: 'Hóa đơn #INV-001',
        objectType: 'invoice',
        objectId: '00000000-0000-4000-8000-000000000001',
        lastMessageAt: '2026-12-21T08:30:00Z',
      }),
    ];

    const partitioned = partitionMessengerChannels(channels);
    expect(partitioned.channels.map((c) => c.id)).toEqual(['ch-general', 'ch-private', 'ch-sales']);
    expect(partitioned.dms.map((c) => c.id)).toEqual(['dm-binh', 'dm-an']);
    expect(partitioned.objectThreads.map((c) => c.id)).toEqual(['obj-inv']);
  });

  it('filters across name, slug, and description case-insensitively', () => {
    const channels: MessengerChannelView[] = [
      makeChannel({ id: 'ch-1', slug: 'ops', name: 'Vận hành', description: 'Theo dõi giao hàng' }),
      makeChannel({ id: 'dm-1', kind: 'dm', slug: null, name: 'Minh Anh', description: '' }),
    ];

    expect(partitionMessengerChannels(channels, 'giao hàng').channels.map((c) => c.id)).toEqual(['ch-1']);
    expect(partitionMessengerChannels(channels, 'OPS').channels.map((c) => c.id)).toEqual(['ch-1']);
    expect(partitionMessengerChannels(channels, 'minh').dms.map((c) => c.id)).toEqual(['dm-1']);
    expect(partitionMessengerChannels(channels, 'minh').channels).toEqual([]);
  });
});

describe('mobile Messenger unread aggregation and prefixes', () => {
  it('sums unread counts for active non-archived channels only and caps badge at 99+', () => {
    const channels: MessengerChannelView[] = [
      makeChannel({ id: 'ch-1', unreadCount: 4 }),
      makeChannel({ id: 'dm-1', kind: 'dm', unreadCount: 7 }),
      makeChannel({ id: 'ch-archived', unreadCount: 50, archivedAt: '2026-12-20T00:00:00Z' }),
      makeChannel({ id: 'ch-zero', unreadCount: 0 }),
    ];

    expect(totalMessengerUnread(channels)).toBe(11);
    expect(formatMessengerBadgeCount(11)).toBe('11');
    expect(formatMessengerBadgeCount(99)).toBe('99');
    expect(formatMessengerBadgeCount(120)).toBe('99+');
  });

  it('formats channel prefixes for public, private, and dm', () => {
    expect(formatMessengerChannelPrefix({ kind: 'public' })).toBe('#');
    expect(formatMessengerChannelPrefix({ kind: 'private' })).toBe('🔒');
    expect(formatMessengerChannelPrefix({ kind: 'dm' })).toBe('@');
  });
});

describe('mobile Messenger messages ordering, sending, and sender labels', () => {
  it('orders messages chronologically and merges sent messages idempotently', () => {
    const m2 = makeMessage({ id: 'm-2', createdAt: '2026-12-21T08:05:00Z', body: 'Second' });
    const m1 = makeMessage({ id: 'm-1', createdAt: '2026-12-21T08:01:00Z', body: 'First' });
    const ordered = orderMessengerMessages([m2, m1]);
    expect(ordered.map((m) => m.id)).toEqual(['m-1', 'm-2']);

    const m3 = makeMessage({ id: 'm-3', createdAt: '2026-12-21T08:06:00Z', body: 'Third' });
    const withM3 = mergeSentMessage(ordered, m3);
    expect(withM3.map((m) => m.id)).toEqual(['m-1', 'm-2', 'm-3']);

    // Idempotent duplicate send replaces by id rather than duplicating.
    const deduped = mergeSentMessage(withM3, { ...m3, body: 'Third updated' });
    expect(deduped).toHaveLength(3);
    expect(deduped[2]?.body).toBe('Third updated');
  });

  it('validates message drafts and resolves sender labels cleanly', () => {
    expect(validateMessengerDraft('   ')).toEqual({ ok: false });
    expect(validateMessengerDraft('  Chào cả nhóm  ')).toEqual({ ok: true, body: 'Chào cả nhóm' });

    const labels = { you: 'Bạn', vy: 'Vy', system: 'Hệ thống', member: 'Thành viên' };
    expect(resolveMessengerSenderLabel({ senderKind: 'vy', authorUserId: null }, 'u-1', labels)).toBe('Vy');
    expect(resolveMessengerSenderLabel({ senderKind: 'system', authorUserId: null }, 'u-1', labels)).toBe('Hệ thống');
    expect(resolveMessengerSenderLabel({ senderKind: 'user', authorUserId: 'u-1' }, 'u-1', labels)).toBe('Bạn');
    expect(resolveMessengerSenderLabel({ senderKind: 'user', authorUserId: 'u-2' }, 'u-1', labels)).toBe('Thành viên');
  });

  it('wipes messenger query cache on org switch', () => {
    const keys: Array<readonly unknown[]> = [];
    wipeVyAndMessengerQueries((filter) => keys.push(filter.queryKey));
    expect(keys).toContainEqual(['messenger']);
  });
});
