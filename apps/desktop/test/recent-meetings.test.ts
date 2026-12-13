// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for encrypted per-account recent recorded meetings storage (#8536).
import { describe, expect, it } from 'vitest';
import {
  createRecentMeetingsStore,
  MAX_RECENT_MEETINGS,
  RECENT_MEETING_MAX_AGE_MS,
  recentMeetingsKeyFor,
} from '../src/capture/recent-meetings.ts';
import type { FileIO, SecretBox } from '../src/token-store.ts';

const UUIDS = [
  '11111111-1111-4111-8111-111111111111',
  '22222222-2222-4222-8222-222222222222',
  '33333333-3333-4333-8333-333333333333',
  '44444444-4444-4444-8444-444444444444',
  '55555555-5555-4555-8555-555555555555',
  '66666666-6666-4666-8666-666666666666',
];

function makeFakeBox(available = true): SecretBox {
  return {
    isAvailable: () => available,
    // Reversible XOR-like transform to guarantee plaintext title never appears on disk.
    encrypt: (plain) => Uint8Array.from(Buffer.from(plain, 'utf8'), (b) => b ^ 0x5a),
    decrypt: (blob) => Buffer.from(Uint8Array.from(blob, (b) => b ^ 0x5a)).toString('utf8'),
  };
}

function makeMemoryIo(): { io: FileIO; files: Map<string, Uint8Array>; writes: number } {
  const files = new Map<string, Uint8Array>();
  const state = {
    files,
    writes: 0,
    io: {
      read: async (path: string) => files.get(path) ?? null,
      write: async (path: string, data: Uint8Array) => {
        state.writes += 1;
        files.set(path, new Uint8Array(data));
      },
      remove: async (path: string) => {
        files.delete(path);
      },
    } satisfies FileIO,
  };
  return state;
}

describe('recentMeetingsStore (#8536)', () => {
  const NOW = Date.parse('2026-12-13T10:00:00.000Z');
  const FILE = '/tmp/recent-meetings.bin';

  it('keys strictly by ludyUrl|apiUrl|orgId|userId and rejects missing orgId', () => {
    expect(recentMeetingsKeyFor({ ludyUrl: 'https://app.ludy.vn', orgId: null, userId: 'u1' })).toBeNull();
    expect(recentMeetingsKeyFor({ ludyUrl: 'https://app.ludy.vn', orgId: '', userId: 'u1' })).toBeNull();
    expect(recentMeetingsKeyFor({ ludyUrl: 'https://app.ludy.vn', orgId: 'org-1', userId: 'u1' })).toBe(
      'https://app.ludy.vn|https://app.ludy.vn|org-1|u1',
    );
  });

  it('encrypts on disk (zero plaintext title), isolates accounts, caps at 5, and prunes >7 days', async () => {
    const mem = makeMemoryIo();
    const box = makeFakeBox(true);
    let clock = NOW;

    const store = createRecentMeetingsStore({ file: FILE, box, io: mem.io, now: () => clock });
    const keyA = recentMeetingsKeyFor({ ludyUrl: 'https://app.ludy.vn', orgId: 'org-a', userId: 'u1' })!;
    const keyB = recentMeetingsKeyFor({ ludyUrl: 'https://app.ludy.vn', orgId: 'org-b', userId: 'u2' })!;

    for (let i = 0; i < 6; i += 1) {
      await store.record(keyA, {
        meetingId: UUIDS[i]!,
        title: `Họp bí mật số ${i + 1}\u0007\n`,
        recordedAtMs: NOW - (6 - i) * 60_000,
        lengthSeconds: 120 + i,
      });
    }
    await store.record(keyB, {
      meetingId: UUIDS[0]!,
      title: 'Họp tổ chức B',
      recordedAtMs: NOW - 10_000,
      lengthSeconds: 60,
    });

    // Disk blob must not contain plaintext titles.
    const rawBlob = mem.files.get(FILE);
    expect(rawBlob).toBeDefined();
    const rawUtf8 = Buffer.from(rawBlob!).toString('utf8');
    expect(rawUtf8).not.toContain('Họp bí mật');
    expect(rawUtf8).not.toContain('Họp tổ chức B');

    // Fresh store instance decrypts and keeps per-account isolation + max 5 newest first.
    const reloaded = createRecentMeetingsStore({ file: FILE, box, io: mem.io, now: () => clock });
    const listA = await reloaded.list(keyA);
    expect(listA).toHaveLength(MAX_RECENT_MEETINGS);
    expect(listA[0]?.meetingId).toBe(UUIDS[5]);
    expect(listA[0]?.title).toBe('Họp bí mật số 6');
    expect(listA.some((m) => m.meetingId === UUIDS[0])).toBe(false);

    const listB = await reloaded.list(keyB);
    expect(listB).toHaveLength(1);
    expect(listB[0]?.title).toBe('Họp tổ chức B');

    // Advance clock past 7 days: expired entries are pruned automatically.
    clock = NOW + RECENT_MEETING_MAX_AGE_MS + 1000;
    expect(await reloaded.list(keyA)).toEqual([]);
    expect(await reloaded.list(keyB)).toEqual([]);
  });

  it('stays strictly in-memory when OS encryption is unavailable (zero disk writes) and rejects invalid UUIDs', async () => {
    const mem = makeMemoryIo();
    const store = createRecentMeetingsStore({ file: FILE, box: makeFakeBox(false), io: mem.io, now: () => NOW });
    const key = recentMeetingsKeyFor({ ludyUrl: 'https://app.ludy.vn', orgId: 'org-a', userId: 'u1' })!;

    await store.record(key, {
      meetingId: 'not-a-uuid',
      title: 'Invalid',
      recordedAtMs: NOW,
      lengthSeconds: 10,
    });
    expect(await store.list(key)).toEqual([]);

    await store.record(key, {
      meetingId: UUIDS[0]!.toUpperCase(),
      title: 'Bản ghi trong bộ nhớ',
      recordedAtMs: NOW,
      lengthSeconds: 45,
    });
    expect(mem.writes).toBe(0);
    expect(mem.files.size).toBe(0);
    const list = await store.list(key);
    expect(list).toHaveLength(1);
    expect(list[0]?.meetingId).toBe(UUIDS[0]);
  });
});
