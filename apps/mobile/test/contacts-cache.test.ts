// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { createContactsCache } from '../src/screens/contacts/cache.ts';
import type { ContactDeal, ContactRecord } from '../src/screens/contacts/model.ts';
import { memoryStore, SERVER } from './helpers.ts';

function makeContact(index: number): ContactRecord {
  return {
    id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    kind: index % 2 === 0 ? 'organization' : 'person',
    name: `Khách hàng Nguyễn ${index}`,
    taxCode: index % 2 === 0 ? `03123456${String(index).padStart(2, '0')}` : null,
    address: 'Quận 1, TP. Hồ Chí Minh',
    email: `khach${index}@example.test`,
    phone: `0912345${String(index).padStart(3, '0')}`,
    jobTitle: null,
    website: null,
    version: 1,
    createdAt: '2026-11-26T08:00:00.000Z',
    company: null,
    peopleCount: 0,
    openDeals: 1,
    referrals: { customers: 0, won: 0 },
    actorOrigin: 'ui',
    tainted: false,
  };
}

function makeDeal(partyId: string): ContactDeal {
  return {
    id: '00000000-0000-4000-8000-000000000901',
    partyId,
    partyName: 'Khách hàng Nguyễn 1',
    title: 'Hợp đồng bảo trì năm',
    amount: '24500000',
    currency: 'VND',
    stageId: '00000000-0000-4000-8000-000000000801',
    stageKind: 'open',
    expectedClose: '2026-12-20',
    ownerUserId: null,
    lostReason: null,
    closedAt: null,
    version: 1,
    canDelete: true,
    followUp: null,
    partyDuplicateOf: null,
    referredByPartyId: null,
    referredByPartyName: null,
    referredByOrigin: 'ui',
    referralWonAt: null,
    createdAt: '2026-11-20T08:00:00.000Z',
    updatedAt: '2026-11-26T08:00:00.000Z',
    actorOrigin: 'ui',
    tainted: false,
  };
}

describe('contacts persisted tenant-scoped read cache', () => {
  it('isolates cached contacts and details strictly by (serverUrl, orgSlug, userId)', async () => {
    const store = memoryStore();
    const cache = createContactsCache(store);
    const c1 = makeContact(1);

    await cache.upsertRecentList({
      serverUrl: SERVER,
      orgSlug: 'org-alpha',
      userId: 'user-1',
      savedAt: 1_764_150_000_000,
      items: [c1],
    });
    await cache.upsertDetail({
      serverUrl: SERVER,
      orgSlug: 'org-alpha',
      userId: 'user-1',
      savedAt: 1_764_150_001_000,
      detail: {
        contact: c1,
        openDeals: [makeDeal(c1.id)],
        stages: [{ id: '00000000-0000-4000-8000-000000000801', name: 'Thương lượng', kind: 'open', position: 3, winProbability: 0 }],
        lastConversation: {
          id: '00000000-0000-4000-8000-000000000701',
          provider: 'zalo_oa',
          channelDisplayName: 'Zalo OA',
          kind: 'direct',
          status: 'new',
          lastMessageAt: '2026-11-26T09:00:00.000Z',
          preview: 'Anh gửi giúp em bảng giá ạ',
        },
        conversationCount: 2,
        recentNotes: [],
      },
    });

    const loaded = await cache.load(SERVER, 'org-alpha', 'user-1');
    expect(loaded?.recentContacts.map((c) => c.id)).toEqual([c1.id]);
    expect(loaded?.details[c1.id]?.openDeals[0]?.amount).toBe('24500000');

    // Different org, different user, or different server must never read org-alpha's cache.
    expect(await cache.load(SERVER, 'org-beta', 'user-1')).toBeNull();
    expect(await cache.load(SERVER, 'org-alpha', 'user-2')).toBeNull();
    expect(await cache.load('https://other.example.test', 'org-alpha', 'user-1')).toBeNull();
    expect(await cache.load(SERVER, 'org-alpha', null)).toBeNull();
  });

  it('clears all keys on sign-out and rejects stale writes across clearEpoch', async () => {
    const store = memoryStore();
    const cache = createContactsCache(store);
    const c1 = makeContact(1);
    const startEpoch = cache.epoch();

    await cache.upsertRecentList({
      serverUrl: SERVER,
      orgSlug: 'org-alpha',
      userId: 'user-1',
      savedAt: 1_764_150_000_000,
      items: [c1],
      expectedEpoch: startEpoch,
    });
    expect(store.data.size).toBeGreaterThan(0);

    await cache.clear();
    expect(store.data.size).toBe(0);
    expect(cache.epoch()).toBeGreaterThan(startEpoch);

    // An in-flight write captured before sign-out must be dropped.
    const staleWrite = await cache.upsertRecentList({
      serverUrl: SERVER,
      orgSlug: 'org-alpha',
      userId: 'user-1',
      savedAt: 1_764_150_005_000,
      items: [c1],
      expectedEpoch: startEpoch,
    });
    expect(staleWrite).toBeNull();
    expect(store.data.size).toBe(0);

    // An inactive session guard also blocks writes.
    const inactiveWrite = await cache.upsertRecentList({
      serverUrl: SERVER,
      orgSlug: 'org-alpha',
      userId: 'user-1',
      savedAt: 1_764_150_006_000,
      items: [c1],
      isSessionStillActive: () => false,
    });
    expect(inactiveWrite).toBeNull();
    expect(store.data.size).toBe(0);
  });

  it('evicts individual inaccessible contacts and clears a matching org scope cleanly', async () => {
    const store = memoryStore();
    const cache = createContactsCache(store);
    const c1 = makeContact(1);
    const c2 = makeContact(2);

    await cache.upsertRecentList({
      serverUrl: SERVER,
      orgSlug: 'org-alpha',
      userId: 'user-1',
      savedAt: 1_764_150_000_000,
      items: [c1, c2],
    });
    await cache.evictContact({
      serverUrl: SERVER,
      orgSlug: 'org-alpha',
      userId: 'user-1',
      partyId: c1.id,
    });

    const afterEvict = await cache.load(SERVER, 'org-alpha', 'user-1');
    expect(afterEvict?.recentContacts.map((c) => c.id)).toEqual([c2.id]);

    // Clearing another org leaves org-alpha intact; clearing org-alpha removes it.
    await cache.clearScope({ serverUrl: SERVER, orgSlug: 'org-other', userId: 'user-1' });
    expect(await cache.load(SERVER, 'org-alpha', 'user-1')).not.toBeNull();

    await cache.clearScope({ serverUrl: SERVER, orgSlug: 'org-alpha', userId: 'user-1' });
    expect(await cache.load(SERVER, 'org-alpha', 'user-1')).toBeNull();
    expect(store.data.size).toBe(0);
  });
});
