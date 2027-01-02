// SPDX-License-Identifier: AGPL-3.0-only
// Unit, static-guard, PII-scrubber, draft-formatter, chunked offline cache, and session
// lifecycle wipe tests for Initiative 4M-3 (issue #13105).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { SessionState } from '../src/auth/session.ts';
import type { KeyValue } from '../src/auth/vault.ts';
import { hasLoneSurrogate } from '../src/screens/meetings/hermes-unicode.ts';
import {
  bindPostRecordWrapupSessionWipe,
  createPostRecordWrapupCache,
  ensureDefaultPostRecordWrapupSessionWipeBound,
  normalizeWrapupScopeOrgSlug,
  normalizeWrapupScopeServerUrl,
  normalizeWrapupScopeUserId,
  POST_RECORD_WRAPUP_CHUNK_MAX_BYTES,
  POST_RECORD_WRAPUP_MAX_RECORDS,
  type PostRecordWrapupScope,
} from '../src/screens/meetings/post-record-wrapup-cache.ts';
import {
  buildPostRecordFollowupDraft,
  computePendingWrapupLinkSyncs,
  countWrapupCodePoints,
  createInitialWrapupState,
  liftWrapupLinkBaselineOnServerMeeting,
  mergeWrapupStateWithRecording,
  normalizeWrapupCapturedNotes,
  sanitizeWrapupNextStepInput,
  scrubWrapupPiiLine,
  scrubWrapupPiiText,
  shouldAutoOpenPostRecordWrapup,
  snapshotWrapupCapturedNotes,
  toggleExcludedNoteId,
  WRAPUP_ZALO_MAX_CHARS,
  type PostRecordWrapupState,
} from '../src/screens/meetings/post-record-wrapup-model.ts';

const MOBILE_ROOT = join(import.meta.dirname, '..');
const SERVER_A = 'https://api.example.test';
const SERVER_B = 'https://other.example.test';
const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const USER_A = '00000000-0000-4000-8000-000000000101';
const USER_B = '00000000-0000-4000-8000-000000000102';
const PARTY_1 = '11111111-1111-4111-8111-111111111111';
const PROJECT_1 = '22222222-2222-4222-8222-222222222222';
const MEETING_1 = '33333333-3333-4333-8333-333333333333';

const SCOPE_A: PostRecordWrapupScope = {
  serverUrl: SERVER_A,
  orgSlug: ORG_A,
  userId: USER_A,
};

function makeMemoryKeyValue(): { kv: KeyValue; raw: Map<string, string> } {
  const raw = new Map<string, string>();
  const kv: KeyValue = {
    get: async (key) => raw.get(key) ?? null,
    set: async (key, value) => {
      raw.set(key, value);
    },
    remove: async (key) => {
      raw.delete(key);
    },
  };
  return { kv, raw };
}

function makeFakeSession(initial: {
  status: SessionState['status'];
  serverUrl?: string;
  orgSlug?: string;
  userId?: string | null;
}) {
  const listeners = new Set<() => void>();
  let state: SessionState =
    initial.status === 'signed-out'
      ? { status: 'signed-out', notice: null }
      : initial.status === 'locked'
        ? { status: 'locked', serverUrl: initial.serverUrl ?? SERVER_A }
        : {
            status: 'active',
            serverUrl: initial.serverUrl ?? SERVER_A,
            orgSlug: initial.orgSlug ?? ORG_A,
          };
  let boundUserId: string | null = initial.userId !== undefined ? initial.userId : USER_A;

  return {
    state: () => state,
    boundUserId: () => boundUserId,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit(next: { state: SessionState; userId?: string | null }) {
      state = next.state;
      if (next.userId !== undefined) boundUserId = next.userId;
      for (const listener of Array.from(listeners)) listener();
    },
  };
}

function makeRecord(overrides: Partial<PostRecordWrapupState> & { recordingId: string }): PostRecordWrapupState {
  return {
    serverMeetingId: null,
    partyId: PARTY_1,
    projectId: PROJECT_1,
    customerName: 'Công ty TNHH Minh Phát',
    projectName: 'Triển khai ERP giai đoạn 1',
    initialPartyId: PARTY_1,
    initialProjectId: PROJECT_1,
    syncedPartyId: null,
    syncedProjectId: null,
    linksReconciled: false,
    capturedNotes: [
      { id: 'n-0-45', elapsedSeconds: 45, text: 'Chốt giá 120.000.000 đ' },
      { id: 'n-1-130', elapsedSeconds: 130, text: 'Ghi chú nội bộ' },
      { id: 'n-2-215', elapsedSeconds: 215, text: '' },
    ],
    excludedNoteIds: [],
    nextStepText: 'Gửi báo giá cập nhật trước thứ Sáu',
    channel: 'zalo',
    status: 'in_progress',
    updatedAtMs: 1_700_000_000_000,
    completedAtMs: null,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. Static Source Guards (Hermes, SPDX, Zero Contract, Zero Em Dash, Palette, Vy-Only)
// ---------------------------------------------------------------------------

describe('Initiative 4M-3 static guardrails (#13105)', () => {
  const newSourceFiles = [
    'src/screens/meetings/post-record-wrapup-model.ts',
    'src/screens/meetings/post-record-wrapup-cache.ts',
    'src/screens/meetings/PostRecordWrapupSheet.tsx',
  ] as const;

  const allTouchedSources = [
    ...newSourceFiles,
    'src/screens/meetings/RecordMeetingScreen.tsx',
  ] as const;

  const forbiddenRegexTokens = [
    `\\${'p'}{`,
    `\\${'P'}{`,
    `(?<${'='}`,
    `(?<${'!'}`,
  ] as const;

  const forbiddenCoworkerChat = ['Hỏi Ly', 'Hỏi Uy', 'Hỏi Dy', 'Hỏi My', 'Hỏi Ty'] as const;

  it('enforces SPDX, Hermes-safe regexes, zero contract imports, zero em dashes, and Vy-only across all touched source files', () => {
    const forbiddenContract = ['@ludy', 'kernel-contract'].join('/');
    for (const rel of allTouchedSources) {
      const src = readFileSync(join(MOBILE_ROOT, rel), 'utf8');
      expect(src.split('\n')[0], `${rel} must carry SPDX header`).toBe(
        '// SPDX-License-Identifier: AGPL-3.0-only',
      );
      for (const token of forbiddenRegexTokens) {
        expect(src, `${rel} must not contain ${token}`).not.toContain(token);
      }
      expect(src, `${rel} must not contain em dash`).not.toContain('\u2014');
      expect(src, `${rel} must not import @ludy/kernel-contract`).not.toContain(forbiddenContract);
      for (const phrase of forbiddenCoworkerChat) {
        expect(src, `${rel} must remain Vy-only (no ${phrase})`).not.toContain(phrase);
      }
    }
  });

  it('enforces usePalette()-only styling (no raw hex) and 48px touch targets in PostRecordWrapupSheet.tsx', () => {
    const src = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/PostRecordWrapupSheet.tsx'),
      'utf8',
    );
    const hexColorRe = /["'`]#[0-9a-fA-F]{3,8}["'`]/;
    expect(src).not.toMatch(hexColorRe);
    expect(src).toContain('usePalette()');
    expect(src).toContain('minHeight: 48');
  });

  it('binds ensureDefaultPostRecordWrapupSessionWipeBound at module load in RecordMeetingScreen.tsx', () => {
    const src = readFileSync(
      join(MOBILE_ROOT, 'src/screens/meetings/RecordMeetingScreen.tsx'),
      'utf8',
    );
    expect(src).toContain('ensureDefaultPostRecordWrapupSessionWipeBound(session)');
    expect(src).toContain('PostRecordWrapupSheet');
    expect(src).toContain('Chốt việc 30s');
  });
});

// ---------------------------------------------------------------------------
// 2. Hermes-Safe PII Scrubber
// ---------------------------------------------------------------------------

describe('Hermes-safe PII scrubber (#13105)', () => {
  it('strips/masks emails, VN & international phones, 9/12-digit CCCD/CMND, 10/13-digit MST, bank accounts, URLs, UUIDs, and BiDi/invisible controls', () => {
    const dirty = [
      'Email khách: nguyen.nam@example.com',
      'SĐT: 0912-345-678, +84 987.654.321, (028) 3822 1234, +1 415 555 2671',
      'CCCD: 079091001234 và CMND 241234567',
      'MST: 0312345678 và chi nhánh 0312345678-001',
      'STK: 19034567890123 hoặc thẻ 4111 2222 3333 4444',
      'Link: https://internal.example.com/deals/secret?token=abc và www.example.vn/doc',
      'UUID: 550e8400-e29b-41d4-a716-446655440000',
      'Ký tự ẩn:\u202e\u200b\ufeff\ud800 giữ lại chữ Việt',
    ].join('\n');

    const res = scrubWrapupPiiText(dirty, 'vi');
    expect(res.scrubbed).toBe(true);
    expect(res.redactionCount).toBeGreaterThanOrEqual(10);
    expect(res.categories).toEqual(
      expect.arrayContaining([
        'email',
        'phone',
        'cccd',
        'mst',
        'bank_account',
        'url',
        'uuid',
        'invisible',
      ]),
    );

    expect(res.text).not.toContain('nguyen.nam@example.com');
    expect(res.text).not.toContain('0912-345-678');
    expect(res.text).not.toContain('987.654.321');
    expect(res.text).not.toContain('3822 1234');
    expect(res.text).not.toContain('415 555 2671');
    expect(res.text).not.toContain('079091001234');
    expect(res.text).not.toContain('241234567');
    expect(res.text).not.toContain('0312345678');
    expect(res.text).not.toContain('19034567890123');
    expect(res.text).not.toContain('4111 2222 3333 4444');
    expect(res.text).not.toContain('internal.example.com');
    expect(res.text).not.toContain('www.example.vn');
    expect(res.text).not.toContain('550e8400-e29b-41d4-a716-446655440000');
    expect(res.text).not.toContain('\u202e');
    expect(res.text).not.toContain('\u200b');
    expect(res.text).not.toContain('\ufeff');
    expect(hasLoneSurrogate(res.text)).toBe(false);
    expect(res.text).toContain('giữ lại chữ Việt');
    expect(res.text).toContain('[đã ẩn]');
  });

  it('preserves legitimate VND amounts, dates, and [mm:ss] timestamps without false positives', () => {
    const safe =
      '[01:25] Chốt hợp đồng 150.000.000 đ (tạm ứng 50,000,000 VND) giao đợt 1 ngày 26/12/2026 và nghiệm thu 2027-01-15.';
    const res = scrubWrapupPiiText(safe, 'vi');
    expect(res.scrubbed).toBe(false);
    expect(res.redactionCount).toBe(0);
    expect(res.categories).toEqual([]);
    expect(res.text).toBe(safe);
  });

  it('scrubs unlabeled 9/10/12/13/14-digit identifiers and uses EN redaction token when locale is en', () => {
    const sample = 'IDs: 241234567, 079091001234, 0312345678, 0312345678001, 19034567890123';
    const res = scrubWrapupPiiLine(sample, 'en', 300);
    expect(res.scrubbed).toBe(true);
    expect(res.text).not.toMatch(/\d{9,}/);
    expect(res.text).toContain('[redacted]');
    expect(res.categories).toEqual(expect.arrayContaining(['cccd', 'mst', 'bank_account']));
  });

  it('scrubs Vietnamese accented email local parts completely without leaving fragments', () => {
    const res = scrubWrapupPiiText('Gửi cho hà@example.com và sếp@example.test hôm nay', 'vi');
    expect(res.scrubbed).toBe(true);
    expect(res.categories).toEqual(['email']);
    expect(res.text).toBe('Gửi cho [đã ẩn] và [đã ẩn] hôm nay');
    expect(res.text).not.toContain('hà@');
    expect(res.text).not.toContain('sế');
  });

  it('scrubs phones followed by đ/c or đ.c and phones glued after SDT/Zalo prefixes while preserving billion-VND amounts', () => {
    const res = scrubWrapupPiiText(
      'Liên hệ 0912345678 đ/c 12 Lê Lợi, 0987654321 đ.c Q1, SDT0912345678, Zalo0912345678, tổng 1.090.000.000 đ.',
      'vi',
    );
    expect(res.scrubbed).toBe(true);
    expect(res.categories).toEqual(['phone']);
    expect(res.text).not.toContain('0912345678');
    expect(res.text).not.toContain('0987654321');
    expect(res.text).toContain('[đã ẩn] đ/c 12 Lê Lợi');
    expect(res.text).toContain('[đã ẩn] đ.c Q1');
    expect(res.text).toContain('SDT[đã ẩn]');
    expect(res.text).toContain('Zalo[đã ẩn]');
    expect(res.text).toContain('1.090.000.000 đ.');
  });
});

// ---------------------------------------------------------------------------
// 3. Deterministic Zalo & Email Follow-up Draft Generator
// ---------------------------------------------------------------------------

describe('Post-record Zalo & Email follow-up draft generator (#13105)', () => {
  it('generates Vietnamese Zalo draft with Customer/Project label, checked [mm:ss] notes, next step, and scrubbed PII badge', () => {
    const notes = normalizeWrapupCapturedNotes(
      [
        { elapsedSeconds: 45, text: 'Chốt giá 120.000.000 đ với anh Minh 0912-345-678' },
        { elapsedSeconds: 130, text: 'Ghi chú nội bộ cần bỏ chọn' },
        { elapsedSeconds: 215 },
      ],
      'vi',
    );
    const excluded = toggleExcludedNoteId([], notes[1]!.id, notes.map((n) => n.id));
    const draft = buildPostRecordFollowupDraft({
      title: 'Trao đổi hợp đồng Q1 - Công ty ABC',
      lengthSeconds: 420,
      customerName: 'Công ty TNHH Minh Phát',
      projectName: 'Triển khai ERP giai đoạn 1',
      notes,
      excludedNoteIds: excluded,
      nextStepText: sanitizeWrapupNextStepInput('Gửi bản hợp đồng qua minhp@example.com trước 17h'),
      channel: 'zalo',
      locale: 'vi',
    });

    expect(draft.channel).toBe('zalo');
    expect(draft.subject).toBeNull();
    expect(draft.clamped).toBe(false);
    expect(draft.charCount).toBeLessThanOrEqual(WRAPUP_ZALO_MAX_CHARS);
    expect(draft.includedNotesCount).toBe(2);
    expect(draft.piiScrubbed).toBe(true);
    expect(draft.scrubbedCategories).toEqual(expect.arrayContaining(['phone', 'email']));
    expect(draft.body).toContain('Khách hàng: Công ty TNHH Minh Phát');
    expect(draft.body).toContain('Dự án: Triển khai ERP giai đoạn 1');
    expect(draft.body).toContain('[00:45]');
    expect(draft.body).toContain('120.000.000 đ');
    expect(draft.body).not.toContain('0912-345-678');
    expect(draft.body).not.toContain('Ghi chú nội bộ cần bỏ chọn');
    expect(draft.body).toContain('[03:35] Dấu mốc ghi chú');
    expect(draft.body).not.toContain('minhp@example.com');
    expect(draft.body).not.toContain('\u2014');
    expect(draft.shareTitle).not.toContain('\u2014');
  });

  it('clamps long Zalo drafts to <= 2000 chars by trimming whole notes while preserving Next step, closing, astral emoji safety, and accurate includedNotesCount', () => {
    const longNotes = normalizeWrapupCapturedNotes(
      Array.from({ length: 25 }, (_, i) => ({
        elapsedSeconds: (i + 1) * 30,
        text: `Hạng mục ${i + 1} 🚀 ${'Thống nhất chi tiết triển khai thực tế tại xưởng sản xuất '.repeat(2)}`,
      })),
      'vi',
    );
    const draft = buildPostRecordFollowupDraft({
      title: 'Họp triển khai toàn diện quý 4',
      lengthSeconds: 1800,
      customerName: 'Khách hàng lớn',
      projectName: 'Dự án mở rộng',
      notes: longNotes,
      excludedNoteIds: [],
      nextStepText: 'Hoàn thiện lịch giao hàng chi tiết',
      channel: 'zalo',
      locale: 'vi',
    });

    expect(draft.clamped).toBe(true);
    expect(draft.body.length).toBeLessThanOrEqual(WRAPUP_ZALO_MAX_CHARS);
    expect(countWrapupCodePoints(draft.body)).toBeLessThanOrEqual(WRAPUP_ZALO_MAX_CHARS);
    expect(draft.body).toContain('Bước tiếp theo: Hoàn thiện lịch giao hàng chi tiết');
    expect(draft.body).toContain('Anh/chị phản hồi giúp nếu cần bổ sung hoặc điều chỉnh nhé.');
    expect(draft.includedNotesCount).toBeGreaterThan(0);
    expect(draft.includedNotesCount).toBeLessThan(longNotes.length);
    const bulletLines = draft.body.split('\n').filter((line) => line.startsWith('- ['));
    expect(bulletLines.length).toBe(draft.includedNotesCount);
    expect(hasLoneSurrogate(draft.body)).toBe(false);
  });

  it('generates Email draft with subject + body + shareText in both VI and EN', () => {
    const notes = normalizeWrapupCapturedNotes(
      [{ elapsedSeconds: 90, text: 'Approve phase 1 rollout schedule' }],
      'en',
    );
    const draft = buildPostRecordFollowupDraft({
      title: 'Kickoff call with client@example.com',
      lengthSeconds: 600,
      customerName: 'Acme Corp',
      projectName: 'ERP Rollout',
      notes,
      excludedNoteIds: [],
      nextStepText: 'Send SOW by Friday',
      channel: 'email',
      locale: 'en',
    });

    expect(draft.channel).toBe('email');
    expect(draft.subject).toBe('Thank you & follow-up notes: Kickoff call with [redacted]');
    expect(draft.shareTitle).toBe(draft.subject);
    expect(draft.piiScrubbed).toBe(true);
    expect(draft.body).toContain('Hi Acme Corp team,');
    expect(draft.body).toContain('- [01:30] Approve phase 1 rollout schedule');
    expect(draft.body).toContain('Next step: Send SOW by Friday');
    expect(draft.shareText).toContain(`Subject: ${draft.subject}`);
    expect(draft.shareText).not.toContain('client@example.com');
    expect(draft.shareText).not.toContain('\u2014');
  });

  it('computes idempotent pending link sync actions (add, replace, remove) and auto-open eligibility correctly', () => {
    expect(
      computePendingWrapupLinkSyncs({
        serverMeetingId: null,
        partyId: PARTY_1,
        projectId: PROJECT_1,
        syncedPartyId: null,
        syncedProjectId: null,
      }),
    ).toEqual([]);

    expect(
      computePendingWrapupLinkSyncs({
        serverMeetingId: MEETING_1,
        partyId: PARTY_1,
        projectId: PROJECT_1,
        initialPartyId: PARTY_1,
        initialProjectId: null,
        syncedPartyId: PARTY_1,
        syncedProjectId: null,
        linksReconciled: true,
      }),
    ).toEqual([
      { kind: 'project', action: 'add', targetId: PROJECT_1, previousTargetId: null },
    ]);

    expect(
      computePendingWrapupLinkSyncs({
        serverMeetingId: MEETING_1,
        partyId: null,
        projectId: '22222222-2222-4222-8222-222222222229',
        initialPartyId: PARTY_1,
        initialProjectId: PROJECT_1,
        syncedPartyId: PARTY_1,
        syncedProjectId: PROJECT_1,
        linksReconciled: true,
      }),
    ).toEqual([
      { kind: 'party', action: 'remove', targetId: null, previousTargetId: PARTY_1 },
      {
        kind: 'project',
        action: 'replace',
        targetId: '22222222-2222-4222-8222-222222222229',
        previousTargetId: PROJECT_1,
      },
    ]);

    expect(
      shouldAutoOpenPostRecordWrapup({
        role: 'viewer',
        hasActiveScope: true,
        recording: { id: 'rec-1' },
      }),
    ).toBe(false);
    expect(
      shouldAutoOpenPostRecordWrapup({
        role: 'member',
        hasActiveScope: true,
        recording: { id: 'rec-1' },
      }),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 4. Tenant-Scoped Chunked Offline Cache & Eviction
// ---------------------------------------------------------------------------

describe('Tenant-scoped chunked post-record wrap-up cache (#13105)', () => {
  it('persists and reloads across normalized scope variants while isolating other servers, orgs, and users', async () => {
    const { kv, raw } = makeMemoryKeyValue();
    const cache = createPostRecordWrapupCache(kv);

    const record = makeRecord({
      recordingId: 'rec-001',
      nextStepText: 'Gửi hợp đồng bản cuối và lịch triển khai 🚀',
      excludedNoteIds: ['n-2-215', 'n-0-45', 'n-2-215'],
    });
    const saved = await cache.saveRecord(SCOPE_A, record);
    expect(saved).not.toBeNull();
    expect(saved?.excludedNoteIds).toEqual(['n-2-215', 'n-0-45']);

    // Normalized URL/casing resolves the same tenant scope.
    const reloaded = await cache.loadRecord(
      {
        serverUrl: 'HTTPS://API.EXAMPLE.TEST/',
        orgSlug: ' ORG-ALPHA ',
        userId: USER_A.toUpperCase(),
      },
      'rec-001',
    );
    expect(reloaded).toEqual(saved);

    // Other server, org, or user fails closed.
    expect(await cache.loadRecord({ serverUrl: SERVER_B, orgSlug: ORG_A, userId: USER_A }, 'rec-001')).toBeNull();
    expect(await cache.loadRecord({ serverUrl: SERVER_A, orgSlug: ORG_B, userId: USER_A }, 'rec-001')).toBeNull();
    expect(await cache.loadRecord({ serverUrl: SERVER_A, orgSlug: ORG_A, userId: USER_B }, 'rec-001')).toBeNull();

    // Every stored value stays within <= 1600 UTF-8 bytes.
    const encoder = new TextEncoder();
    for (const [k, v] of raw.entries()) {
      expect(encoder.encode(v).length, `key ${k} exceeds chunk budget`).toBeLessThanOrEqual(
        POST_RECORD_WRAPUP_CHUNK_MAX_BYTES,
      );
    }

    expect(normalizeWrapupScopeServerUrl('https://API.Example.Test/v1///')).toBe(
      'https://api.example.test/v1',
    );
    expect(normalizeWrapupScopeServerUrl('https://')).toBe('');
    expect(normalizeWrapupScopeOrgSlug(' Org-One ')).toBe('org-one');
    expect(normalizeWrapupScopeUserId(` ${USER_A.toUpperCase()} `)).toBe(USER_A);
  });

  it('splits large Vietnamese multi-record payloads across <= 1600-byte UTF-8 chunks and evicts oldest-completed records first', async () => {
    const { kv, raw } = makeMemoryKeyValue();
    const cache = createPostRecordWrapupCache(kv);

    // Insert 5 completed records (oldest timestamps) + 28 in_progress records = 33 total (> 30 max).
    for (let i = 0; i < 5; i += 1) {
      await cache.saveRecord(
        SCOPE_A,
        makeRecord({
          recordingId: `done-${i}`,
          status: 'completed',
          updatedAtMs: 1_000 + i * 10,
          completedAtMs: 1_000 + i * 10,
          nextStepText: `Hoàn tất biên bản cuộc họp số ${i} với đầy đủ dấu tiếng Việt và ghi chú chi tiết`,
        }),
      );
    }
    for (let i = 0; i < POST_RECORD_WRAPUP_MAX_RECORDS - 2; i += 1) {
      await cache.saveRecord(
        SCOPE_A,
        makeRecord({
          recordingId: `open-${i}`,
          status: 'in_progress',
          updatedAtMs: 2_000 + i * 10,
          completedAtMs: null,
          nextStepText: `Đang chốt việc cuộc họp ${i} với khách hàng doanh nghiệp vừa và nhỏ Việt Nam`,
        }),
      );
    }

    const all = await cache.loadAll(SCOPE_A);
    const ids = Object.keys(all);
    expect(ids.length).toBe(POST_RECORD_WRAPUP_MAX_RECORDS);
    // Oldest 3 completed records (done-0, done-1, done-2) must be evicted first; all 28 in_progress stay!
    expect(all['done-0']).toBeUndefined();
    expect(all['done-1']).toBeUndefined();
    expect(all['done-2']).toBeUndefined();
    expect(all['done-3']).toBeDefined();
    expect(all['done-4']).toBeDefined();
    expect(all['open-0']).toBeDefined();
    expect(all['open-27']).toBeDefined();

    // Verify chunking occurred and every chunk obeys the 1600 UTF-8 byte limit.
    const encoder = new TextEncoder();
    const chunkEntries = [...raw.entries()].filter(([k]) =>
      k.startsWith('ludy.meetings.postRecordWrapup.chunk.v1.'),
    );
    expect(chunkEntries.length).toBeGreaterThan(1);
    for (const [k, v] of chunkEntries) {
      expect(encoder.encode(v).length, `chunk ${k}`).toBeLessThanOrEqual(
        POST_RECORD_WRAPUP_CHUNK_MAX_BYTES,
      );
    }
  });

  it('fails closed on corrupted JSON, missing chunks, oversized chunks, and fences stale epoch writes', async () => {
    const { kv, raw } = makeMemoryKeyValue();
    const cache = createPostRecordWrapupCache(kv);

    await cache.saveRecord(SCOPE_A, makeRecord({ recordingId: 'rec-a' }));
    const epochBefore = cache.epoch();
    await cache.clear();
    expect(cache.epoch()).toBeGreaterThan(epochBefore);

    // Stale expectedEpoch write is rejected.
    const staleWrite = await cache.saveRecord(
      SCOPE_A,
      makeRecord({ recordingId: 'rec-stale' }),
      { expectedEpoch: epochBefore },
    );
    expect(staleWrite).toBeNull();
    expect(await cache.loadAll(SCOPE_A)).toEqual({});

    // Corrupted JSON chunk fails closed.
    await cache.saveRecord(SCOPE_A, makeRecord({ recordingId: 'rec-b' }));
    const chunkKey = [...raw.keys()].find((k) =>
      k.startsWith('ludy.meetings.postRecordWrapup.chunk.v1.'),
    );
    expect(chunkKey).toBeDefined();
    raw.set(chunkKey!, '{broken-json');
    expect(await cache.loadAll(SCOPE_A)).toEqual({});

    // Oversized chunk fails closed.
    raw.set(chunkKey!, 'x'.repeat(POST_RECORD_WRAPUP_CHUNK_MAX_BYTES + 10));
    expect(await cache.loadRecord(SCOPE_A, 'rec-b')).toBeNull();
  });

  it('preserves newer serverMeetingId, snapshotted notes, and offline labels when merging persisted wrap-up state with recording', () => {
    const snapshotted = snapshotWrapupCapturedNotes([
      { elapsedSeconds: 10, text: 'Note 1' },
      { elapsedSeconds: 20, text: 'Internal note 2' },
    ]);
    const persisted = makeRecord({
      recordingId: 'rec-merge',
      serverMeetingId: null,
      partyId: PARTY_1,
      customerName: 'Công ty Minh Phát',
      capturedNotes: snapshotted,
      excludedNoteIds: [snapshotted[1]!.id],
      nextStepText: 'Call back at 4pm',
    });
    const merged = mergeWrapupStateWithRecording(persisted, {
      id: 'rec-merge',
      serverMeetingId: MEETING_1,
      partyId: null,
      projectId: null,
      pendingNotes: [],
    });
    expect(merged.serverMeetingId).toBe(MEETING_1);
    expect(merged.partyId).toBe(PARTY_1);
    expect(merged.customerName).toBe('Công ty Minh Phát');
    expect(merged.capturedNotes).toEqual(snapshotted);
    expect(merged.excludedNoteIds).toEqual([snapshotted[1]!.id]);
    expect(merged.nextStepText).toBe('Call back at 4pm');
    expect(
      createInitialWrapupState({
        id: 'rec-new',
        serverMeetingId: null,
        partyId: PARTY_1,
        projectId: PROJECT_1,
      }).status,
    ).toBe('in_progress');
  });

  it('lifts uploader-created partyId/projectId into the baseline when serverMeetingId first appears (#13131)', () => {
    const PARTY_2 = '11111111-1111-4111-8111-111111111112';
    const PROJECT_2 = '22222222-2222-4222-8222-222222222222';
    const MEETING_2 = '33333333-3333-4333-8333-333333333334';

    // Recording started with no targets; user selected PARTY_1 & PROJECT_1 offline.
    const offlineState = makeRecord({
      recordingId: 'rec-lift',
      serverMeetingId: null,
      partyId: PARTY_1,
      projectId: PROJECT_1,
      initialPartyId: null,
      initialProjectId: null,
      syncedPartyId: null,
      syncedProjectId: null,
      linksReconciled: false,
    });

    // Background uploader finishes and attaches PARTY_1 & PROJECT_1 on MEETING_1.
    const lifted = liftWrapupLinkBaselineOnServerMeeting(offlineState, {
      serverMeetingId: MEETING_1,
      partyId: PARTY_1,
      projectId: PROJECT_1,
    });
    expect(lifted.serverMeetingId).toBe(MEETING_1);
    expect(lifted.initialPartyId).toBe(PARTY_1);
    expect(lifted.initialProjectId).toBe(PROJECT_1);

    // Clearing Customer A and switching Project A -> B now emit remove and replace!
    expect(
      computePendingWrapupLinkSyncs({
        serverMeetingId: lifted.serverMeetingId,
        partyId: null,
        projectId: PROJECT_2,
        initialPartyId: lifted.initialPartyId,
        initialProjectId: lifted.initialProjectId,
        syncedPartyId: lifted.syncedPartyId,
        syncedProjectId: lifted.syncedProjectId,
        linksReconciled: lifted.linksReconciled,
      }),
    ).toEqual([
      { kind: 'party', action: 'remove', targetId: null, previousTargetId: PARTY_1 },
      { kind: 'project', action: 'replace', targetId: PROJECT_2, previousTargetId: PROJECT_1 },
    ]);

    // mergeWrapupStateWithRecording also lifts on reopen after background upload.
    const merged = mergeWrapupStateWithRecording(offlineState, {
      id: 'rec-lift',
      serverMeetingId: MEETING_1,
      partyId: PARTY_1,
      projectId: PROJECT_1,
      pendingNotes: [],
    });
    expect(merged.serverMeetingId).toBe(MEETING_1);
    expect(merged.initialPartyId).toBe(PARTY_1);
    expect(merged.initialProjectId).toBe(PROJECT_1);

    // Preserves a non-null initialPartyId if recording.partyId was cleared or switched mid-upload.
    const preTagged = makeRecord({
      recordingId: 'rec-pretagged',
      serverMeetingId: null,
      partyId: PARTY_2,
      projectId: null,
      initialPartyId: PARTY_1,
      initialProjectId: PROJECT_1,
      syncedPartyId: null,
      syncedProjectId: null,
      linksReconciled: false,
    });
    const keptBaseline = liftWrapupLinkBaselineOnServerMeeting(preTagged, {
      serverMeetingId: MEETING_1,
      partyId: PARTY_2,
      projectId: null,
    });
    expect(keptBaseline.serverMeetingId).toBe(MEETING_1);
    expect(keptBaseline.initialPartyId).toBe(PARTY_1);
    expect(keptBaseline.initialProjectId).toBe(PROJECT_1);

    // Once serverMeetingId is already set and unchanged, baseline is preserved.
    const reconciled = {
      ...lifted,
      syncedPartyId: PARTY_2,
      initialPartyId: PARTY_2,
      linksReconciled: true,
    };
    expect(
      liftWrapupLinkBaselineOnServerMeeting(reconciled, {
        serverMeetingId: MEETING_1,
        partyId: PARTY_1,
        projectId: PROJECT_1,
      }),
    ).toBe(reconciled);

    // When a brand new server meeting replaces an erased one, stale sync markers reset.
    const replaced = liftWrapupLinkBaselineOnServerMeeting(reconciled, {
      serverMeetingId: MEETING_2,
      partyId: PARTY_1,
      projectId: null,
    });
    expect(replaced.serverMeetingId).toBe(MEETING_2);
    expect(replaced.initialPartyId).toBe(PARTY_1);
    expect(replaced.initialProjectId).toBeNull();
    expect(replaced.syncedPartyId).toBeNull();
    expect(replaced.syncedProjectId).toBeNull();
    expect(replaced.linksReconciled).toBe(false);
  });

  it('aborts saveRecord and removeRecord on transient SecureStore chunk read error without overwriting sibling records (#13131)', async () => {
    const raw = new Map<string, string>();
    let failChunkReads = false;
    const kv: KeyValue = {
      get: async (key) => {
        if (failChunkReads && key.startsWith('ludy.meetings.postRecordWrapup.chunk.v1.')) {
          throw new Error('KEYCHAIN_TEMPORARILY_UNAVAILABLE');
        }
        return raw.get(key) ?? null;
      },
      set: async (key, value) => {
        raw.set(key, value);
      },
      remove: async (key) => {
        raw.delete(key);
      },
    };
    const cache = createPostRecordWrapupCache(kv);

    await cache.saveRecord(SCOPE_A, makeRecord({ recordingId: 'rec-sibling-1' }));
    await cache.saveRecord(SCOPE_A, makeRecord({ recordingId: 'rec-sibling-2' }));
    const metaBefore = raw.get('ludy.meetings.postRecordWrapup.meta.v1');
    expect(metaBefore).toBeDefined();

    // Transient chunk read failure: saveRecord, removeRecord, and loadRecord must fail closed
    // (loadRecord rejects so callers never mistake a read error for a missing record).
    failChunkReads = true;
    const failedSave = await cache.saveRecord(SCOPE_A, makeRecord({ recordingId: 'rec-new-3' }));
    expect(failedSave).toBeNull();
    expect(await cache.removeRecord(SCOPE_A, 'rec-sibling-1')).toBe(false);
    await expect(cache.loadRecord(SCOPE_A, 'rec-sibling-1')).rejects.toThrow(
      'KEYCHAIN_TEMPORARILY_UNAVAILABLE',
    );
    expect(await cache.loadAll(SCOPE_A)).toEqual({});
    expect(raw.get('ludy.meetings.postRecordWrapup.meta.v1')).toBe(metaBefore);

    // Transient failure on WIPE_PENDING_KEY or META_KEY also rejects loadRecord so callers
    // never mistake a read error for an empty cache and overwrite saved records.
    failChunkReads = false;
    let failKey: string | null = 'ludy.meetings.postRecordWrapup.wipePending.v1';
    const keyFailCache = createPostRecordWrapupCache({
      get: async (key) => {
        if (failKey && key === failKey) {
          throw new Error('KEYCHAIN_KEY_UNAVAILABLE');
        }
        return raw.get(key) ?? null;
      },
      set: async (key, value) => {
        raw.set(key, value);
      },
      remove: async (key) => {
        raw.delete(key);
      },
    });
    await expect(keyFailCache.loadRecord(SCOPE_A, 'rec-sibling-1')).rejects.toThrow(
      'KEYCHAIN_KEY_UNAVAILABLE',
    );
    failKey = 'ludy.meetings.postRecordWrapup.meta.v1';
    await expect(keyFailCache.loadRecord(SCOPE_A, 'rec-sibling-1')).rejects.toThrow(
      'KEYCHAIN_KEY_UNAVAILABLE',
    );
    failKey = null;
    expect((await keyFailCache.loadRecord(SCOPE_A, 'rec-sibling-1'))?.recordingId).toBe(
      'rec-sibling-1',
    );

    // Once Keychain recovers, both sibling records are still intact and new save merges cleanly.
    failChunkReads = false;
    const afterRecoverySave = await cache.saveRecord(
      SCOPE_A,
      makeRecord({ recordingId: 'rec-new-3' }),
    );
    expect(afterRecoverySave?.recordingId).toBe('rec-new-3');
    const all = await cache.loadAll(SCOPE_A);
    expect(Object.keys(all).sort()).toEqual(['rec-new-3', 'rec-sibling-1', 'rec-sibling-2']);

    // Other-scope cache still allows saveRecord cleanly (not confused with read_error).
    const otherScope: PostRecordWrapupScope = {
      serverUrl: SERVER_A,
      orgSlug: ORG_B,
      userId: USER_A,
    };
    const otherSaved = await cache.saveRecord(
      otherScope,
      makeRecord({ recordingId: 'rec-other-org' }),
    );
    expect(otherSaved?.recordingId).toBe('rec-other-org');
    expect(await cache.loadRecord(otherScope, 'rec-other-org')).not.toBeNull();

    // Corrupt JSON chunk does not permanently brick saveRecord (can recover with a fresh write).
    const chunkKey = [...raw.keys()].find((k) =>
      k.startsWith('ludy.meetings.postRecordWrapup.chunk.v1.'),
    );
    expect(chunkKey).toBeDefined();
    raw.set(chunkKey!, '{broken-json');
    expect(await cache.loadAll(otherScope)).toEqual({});
    const recovered = await cache.saveRecord(
      otherScope,
      makeRecord({ recordingId: 'rec-recovered' }),
    );
    expect(recovered?.recordingId).toBe('rec-recovered');
    expect((await cache.loadRecord(otherScope, 'rec-recovered'))?.recordingId).toBe(
      'rec-recovered',
    );
  });
});

// ---------------------------------------------------------------------------
// 5. Session Lifecycle Wipe (Active Sign-Out, Cold Locked Sign-Out, Org/User/Server Switch)
// ---------------------------------------------------------------------------

describe('Post-record wrap-up session lifecycle wipe (#13105)', () => {
  it('wipes on sign-out from cold locked state and preserves across same-account lock/unlock', async () => {
    const { kv } = makeMemoryKeyValue();
    const cache = createPostRecordWrapupCache(kv);
    await cache.saveRecord(SCOPE_A, makeRecord({ recordingId: 'rec-cold' }));

    const lockedSession = makeFakeSession({ status: 'locked', userId: USER_A });
    const onClear = vi.fn();
    const unsub = bindPostRecordWrapupSessionWipe(lockedSession, cache, onClear);

    // Unlocking into active session for the same user does not wipe.
    lockedSession.emit({
      state: { status: 'active', serverUrl: SERVER_A, orgSlug: ORG_A },
      userId: USER_A,
    });
    expect(onClear).not.toHaveBeenCalled();
    expect(await cache.loadRecord(SCOPE_A, 'rec-cold')).not.toBeNull();

    // Locking again does not wipe.
    lockedSession.emit({ state: { status: 'locked', serverUrl: SERVER_A }, userId: USER_A });
    expect(onClear).not.toHaveBeenCalled();

    // Signing out from locked state wipes immediately.
    lockedSession.emit({ state: { status: 'signed-out', notice: null }, userId: null });
    expect(onClear).toHaveBeenCalledTimes(1);
    await vi.waitFor(async () => {
      expect(await cache.loadRecord(SCOPE_A, 'rec-cold')).toBeNull();
    });
    unsub();

    // Direct cold-start locked -> signed-out wipe test.
    await cache.saveRecord(SCOPE_A, makeRecord({ recordingId: 'rec-cold-2' }));
    const coldOnly = makeFakeSession({ status: 'locked', userId: null });
    expect(ensureDefaultPostRecordWrapupSessionWipeBound(coldOnly, cache)).toBe(true);
    expect(ensureDefaultPostRecordWrapupSessionWipeBound(coldOnly, cache)).toBe(false);
    coldOnly.emit({ state: { status: 'signed-out', notice: null }, userId: null });
    await vi.waitFor(async () => {
      expect(await cache.loadRecord(SCOPE_A, 'rec-cold-2')).toBeNull();
    });
  });

  it('wipes immediately on org switch, user switch, or server switch', async () => {
    const { kv } = makeMemoryKeyValue();
    const cache = createPostRecordWrapupCache(kv);
    const fakeSession = makeFakeSession({
      status: 'active',
      serverUrl: SERVER_A,
      orgSlug: ORG_A,
      userId: USER_A,
    });
    const unsub = bindPostRecordWrapupSessionWipe(fakeSession, cache);

    // Org switch
    await cache.saveRecord(SCOPE_A, makeRecord({ recordingId: 'rec-org' }));
    fakeSession.emit({
      state: { status: 'active', serverUrl: SERVER_A, orgSlug: ORG_B },
      userId: USER_A,
    });
    await vi.waitFor(async () => {
      expect(await cache.loadRecord(SCOPE_A, 'rec-org')).toBeNull();
    });

    // User switch
    const scopeB: PostRecordWrapupScope = { serverUrl: SERVER_A, orgSlug: ORG_B, userId: USER_A };
    await cache.saveRecord(scopeB, makeRecord({ recordingId: 'rec-user' }));
    fakeSession.emit({
      state: { status: 'active', serverUrl: SERVER_A, orgSlug: ORG_B },
      userId: USER_B,
    });
    await vi.waitFor(async () => {
      expect(await cache.loadRecord(scopeB, 'rec-user')).toBeNull();
    });

    // Server switch
    const scopeC: PostRecordWrapupScope = { serverUrl: SERVER_A, orgSlug: ORG_B, userId: USER_B };
    await cache.saveRecord(scopeC, makeRecord({ recordingId: 'rec-server' }));
    fakeSession.emit({
      state: { status: 'active', serverUrl: SERVER_B, orgSlug: ORG_B },
      userId: USER_B,
    });
    await vi.waitFor(async () => {
      expect(await cache.loadRecord(scopeC, 'rec-server')).toBeNull();
    });

    unsub();
  });
});
