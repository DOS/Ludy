// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Wave 34C Slice 3 (#10696): Mobile Org SOP Reader, Pure RN Markdown parser,
// encrypted SecureStore 15-doc LRU cache, 1-tap read-receipt (409 conflict + offline block),
// metered @Vy 30-second Project & SOP Catch-Up with deterministic AI-off/offline fallback,
// deep links, wipe wiring, hygiene, and VI/EN i18n parity.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { MESSAGES } from '../src/i18n.ts';
import { parseNativePushRoute } from '../src/push/deep-link.ts';
import { disconnectDeviceAndWipe, wipeLocalMobileData } from '../src/screens/account/model.ts';
import { TEAMWORK_MESSAGES_EN, TEAMWORK_MESSAGES_VI } from '../src/screens/teamwork/i18n-teamwork.ts';
import {
  MAX_MARKDOWN_BLOCKS,
  MAX_MARKDOWN_PARSE_CHARS,
  normalizeInlineMarkdown,
  parseMarkdownBlocks,
  parseMarkdownBlocksWithStatus,
} from '../src/screens/teamwork/markdown-blocks.ts';
import { resolveTeamworkDeepLink } from '../src/screens/teamwork/model.ts';
import {
  MAX_CACHED_PROJECT_CATCHUPS,
  MAX_CACHED_SOP_BODY_CHARS,
  MAX_CACHED_SOP_DOCS,
  MAX_SOP_CACHE_CHUNK_BYTES,
  createTeamworkSopCache,
  type CachedProjectCatchupItem,
  type CachedSopDocument,
  type CachedSopListItem,
  type CachedTeamworkSopSnapshot,
} from '../src/screens/teamwork/sop-cache.ts';
import {
  PINNED_NOTES_LIST_LIMIT,
  SOP_LIST_LIMIT,
  SOP_QA_CITATION_LIMIT,
  acknowledgeSopOnServer,
  applySopAcknowledgedToSnapshot,
  buildLocalProjectCatchupSummary,
  buildSopCatchupQuestion,
  canAcknowledgeSop,
  countSopItemsByFilter,
  extractDeterministicSopOutline,
  filterSopItems,
  isActiveOrgSop,
  loadProjectWeeklyCatchupFromServer,
  loadSopAndPinnedListFromServer,
  loadSopDocumentFromServer,
  loadSopVyCatchupFromServer,
  projectCatchupAiStateHintKey,
  sopAckBadgeLabelKey,
  sopAckBadgeTone,
  sopQaAiStateHintKey,
  toCachedProjectCatchupItem,
  toCachedSopDocument,
  type NoteGetApiResult,
  type NotesKnowledgeQaApiResult,
  type NotesListApiResult,
  type ProjectWeeklyStatusApiResult,
  type SopGovernanceListApiResult,
  type TeamworkSopClient,
  type VyCatchupClient,
} from '../src/screens/teamwork/sop-model.ts';
import { SERVER, memoryStore } from './helpers.ts';

const ORG_A_ID = '01950000-0000-7000-8000-00000000000a';
const ORG_B_ID = '01950000-0000-7000-8000-00000000000b';
const USER_1_ID = '01950000-0000-7000-8000-000000000011';
const USER_2_ID = '01950000-0000-7000-8000-000000000022';
const PROJECT_1_ID = '01950000-0000-7000-8000-000000000501';
const SOP_1_ID = '01950000-0000-7000-8000-000000000601';
const SOP_2_ID = '01950000-0000-7000-8000-000000000602';
const PINNED_1_ID = '01950000-0000-7000-8000-000000000603';

const encoder = new TextEncoder();

function makeSopItem(
  index: number,
  overrides: Partial<CachedSopListItem> = {},
): CachedSopListItem {
  const hex = index.toString(16).padStart(4, '0');
  return {
    id: `01950000-0000-7000-8000-00000002${hex}`,
    title: `Quy trình vận hành chuẩn số ${index}`,
    visibility: 'org',
    docKind: 'sop',
    sopStatus: 'active',
    pinned: false,
    tainted: false,
    revision: 2,
    reviewDueOn: '2026-12-31',
    reviewOverdue: false,
    verifiedByName: 'Minh Tran',
    verifiedAt: '2026-12-01T00:00:00.000Z',
    lastEditedByName: 'An Nguyen',
    tags: ['ops', 'sop'],
    updatedAt: '2026-12-20T01:00:00.000Z',
    myAckStatus: 'pending',
    ackCurrentCount: 3,
    ackOutdatedCount: 1,
    ackTotalMembers: 5,
    ...overrides,
  };
}

function makeSopDoc(
  index: number,
  lastReadAt: number,
  overrides: Partial<CachedSopDocument> = {},
): CachedSopDocument {
  return {
    ...makeSopItem(index),
    body: `# Quy trình ${index}\n\nBước kiểm tra trước khi giao hàng.\n\n- [ ] Kiểm tra hóa đơn\n- [x] Chụp ảnh kiện hàng`,
    bodyTruncated: false,
    lastReadAt,
    ...overrides,
  };
}

function makeProjectCatchup(
  index: number,
  savedAt: number,
  overrides: Partial<CachedProjectCatchupItem> = {},
): CachedProjectCatchupItem {
  const hex = index.toString(16).padStart(4, '0');
  return {
    projectId: `01950000-0000-7000-8000-00000003${hex}`,
    projectName: `Dự án ${index}`,
    language: 'vi',
    aiState: 'used',
    tainted: true,
    sentences: ['Tuần này hoàn thành 4 việc, còn 1 việc quá hạn.'],
    deterministicSummary: 'Tuần này xong 4 việc, 1 việc quá hạn.',
    counts: {
      totalVisible: 10,
      doneThisWeek: 4,
      overdue: 1,
      waiting: 2,
      dueNextWeek: 3,
    },
    savedAt,
    ...overrides,
  };
}

function makeWeeklyStatusResult(
  overrides: Partial<ProjectWeeklyStatusApiResult> = {},
): ProjectWeeklyStatusApiResult {
  return {
    ai: 'used',
    audience: 'executive',
    project: { id: PROJECT_1_ID, name: 'Q4 Retail Rollout', status: 'active' },
    window: {
      from: '2026-12-14',
      to: '2026-12-20',
      nextFrom: '2026-12-21',
      nextTo: '2026-12-27',
      timeZone: 'Asia/Ho_Chi_Minh',
    },
    counts: {
      totalVisible: 12,
      doneThisWeek: 5,
      overdue: 1,
      waiting: 2,
      dueNextWeek: 4,
    },
    tasks: {
      doneThisWeek: [],
      overdue: [],
      waiting: [],
      dueNextWeek: [],
    },
    hiddenByEntityCount: 0,
    sentences: [
      'Completed 5 tasks this week across storefront onboarding.',
      '1 task is overdue and 2 items are waiting on vendor confirmation.',
    ],
    deterministicSummary: '5 tasks done this week; 1 overdue; 2 waiting; 4 due next week.',
    truncated: false,
    ...overrides,
  };
}

function makeSopClient(overrides?: {
  list?: TeamworkSopClient['notes']['list'];
  get?: TeamworkSopClient['notes']['get'];
  governanceList?: TeamworkSopClient['notes']['sop']['governanceList'];
  acknowledge?: TeamworkSopClient['notes']['sop']['acknowledge'];
}): TeamworkSopClient {
  const defaultSopList: NotesListApiResult = [
    {
      id: SOP_1_ID,
      authorUserId: USER_1_ID,
      mine: true,
      visibility: 'org',
      docKind: 'sop',
      sopStatus: 'active',
      reviewDueOn: '2026-12-01',
      reviewOverdue: true,
      verifiedByName: 'Minh Tran',
      verifiedAt: '2026-10-01T00:00:00.000Z',
      lastEditedByName: 'An Nguyen',
      title: 'Quy trình xuất kho và bàn giao',
      tags: ['kho'],
      pinned: true,
      tainted: false,
      revision: 3,
      createdAt: '2026-10-01T00:00:00.000Z',
      updatedAt: '2026-12-19T00:00:00.000Z',
      archivedAt: null,
      deletedAt: null,
    },
    {
      id: SOP_2_ID,
      authorUserId: USER_1_ID,
      mine: false,
      visibility: 'org',
      docKind: 'sop',
      sopStatus: 'active',
      reviewDueOn: '2027-03-01',
      reviewOverdue: false,
      title: 'Quy trình tiếp nhận đơn hàng mới',
      tags: ['ban-hang'],
      pinned: false,
      tainted: true,
      revision: 2,
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-12-20T00:00:00.000Z',
      archivedAt: null,
      deletedAt: null,
    },
  ];
  const defaultPinnedList: NotesListApiResult = [
    {
      ...defaultSopList[0]!,
      pinned: true,
    },
    {
      id: PINNED_1_ID,
      authorUserId: USER_1_ID,
      mine: true,
      visibility: 'private',
      docKind: 'note',
      sopStatus: null,
      title: 'Ghi chú kiểm kê cuối tháng',
      tags: ['ca-nhan'],
      pinned: true,
      tainted: false,
      revision: 1,
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-18T00:00:00.000Z',
      archivedAt: null,
      deletedAt: null,
    },
  ];
  const defaultGovernance: SopGovernanceListApiResult = [
    {
      noteId: SOP_1_ID,
      ackCurrentCount: 4,
      ackOutdatedCount: 1,
      ackTotalMembers: 6,
      myAckStatus: 'outdated',
      openCommentCount: 0,
      resolvedCommentCount: 1,
    },
    {
      noteId: SOP_2_ID,
      ackCurrentCount: 6,
      ackOutdatedCount: 0,
      ackTotalMembers: 6,
      myAckStatus: 'current',
      openCommentCount: 0,
      resolvedCommentCount: 0,
    },
  ];
  const defaultNote: NoteGetApiResult = {
    ...defaultSopList[0]!,
    body: '# Quy trình xuất kho\n\nKiểm tra đủ chứng từ trước khi xuất hàng.\n\n- [ ] Đối chiếu mã đơn\n- [x] Ký biên bản bàn giao',
    links: [],
  };

  return {
    notes: {
      list:
        overrides?.list ??
        vi.fn<TeamworkSopClient['notes']['list']>(async (input) =>
          input.view === 'pinned' ? defaultPinnedList : defaultSopList,
        ),
      get: overrides?.get ?? vi.fn<TeamworkSopClient['notes']['get']>(async () => defaultNote),
      sop: {
        governanceList:
          overrides?.governanceList ??
          vi.fn<TeamworkSopClient['notes']['sop']['governanceList']>(async () => defaultGovernance),
        acknowledge:
          overrides?.acknowledge ??
          vi.fn<TeamworkSopClient['notes']['sop']['acknowledge']>(async (input) => ({
            noteId: input.noteId,
            acknowledgedRevision: input.revision ?? 3,
            acknowledgedAt: '2026-12-20T06:00:00.000Z',
          })),
      },
    },
  };
}

describe('Pure Markdown-to-RN block parser (markdown-blocks.ts)', () => {
  it('parses headings, paragraphs, bullets, numbered lists, checklists, quotes, fenced code, and dividers', () => {
    const md = [
      '# Tiêu đề chính',
      '## Mục hai',
      '#### Mục sâu',
      '',
      'Đoạn mở đầu có **chữ đậm** và [liên kết ngoài](https://evil.example/phish) cùng `mã lệnh`.',
      'Dòng tiếp theo cùng đoạn.',
      '',
      '- Gạch đầu dòng cấp 1',
      '  - Gạch đầu dòng cấp 2',
      '1. Bước thứ nhất',
      '2) Bước thứ hai',
      '- [ ] Chưa kiểm tra',
      '- [X] Đã hoàn thành',
      '> Lưu ý quan trọng',
      '> Không bỏ qua bước đối chiếu',
      '```sql',
      'SELECT 1;',
      '```',
      '---',
    ].join('\n');

    const blocks = parseMarkdownBlocks(md);
    expect(blocks).toEqual([
      { type: 'heading1', text: 'Tiêu đề chính' },
      { type: 'heading2', text: 'Mục hai' },
      { type: 'heading3', text: 'Mục sâu' },
      {
        type: 'paragraph',
        text: 'Đoạn mở đầu có chữ đậm và liên kết ngoài cùng mã lệnh. Dòng tiếp theo cùng đoạn.',
      },
      { type: 'bullet', text: 'Gạch đầu dòng cấp 1', depth: 0 },
      { type: 'bullet', text: 'Gạch đầu dòng cấp 2', depth: 1 },
      { type: 'numbered', index: '1', text: 'Bước thứ nhất' },
      { type: 'numbered', index: '2', text: 'Bước thứ hai' },
      { type: 'checklist', checked: false, text: 'Chưa kiểm tra' },
      { type: 'checklist', checked: true, text: 'Đã hoàn thành' },
      { type: 'quote', text: 'Lưu ý quan trọng\nKhông bỏ qua bước đối chiếu' },
      { type: 'code', language: 'sql', text: 'SELECT 1;' },
      { type: 'divider' },
    ]);
  });

  it('strips unsafe control characters and bounds giant inputs safely', () => {
    expect(normalizeInlineMarkdown('Hello\u0000\u0007 [click](https://evil.example)')).toBe(
      'Hello click',
    );
    const huge = `${'a'.repeat(MAX_MARKDOWN_PARSE_CHARS + 5000)}`;
    const blocks = parseMarkdownBlocks(huge);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.type === 'paragraph' ? blocks[0].text.length : 0).toBe(
      MAX_MARKDOWN_PARSE_CHARS,
    );

    const manyLines = Array.from({ length: MAX_MARKDOWN_BLOCKS + 50 }, (_, idx) => `- Item ${idx}`).join('\n');
    expect(parseMarkdownBlocks(manyLines)).toHaveLength(MAX_MARKDOWN_BLOCKS);
    const blockStatus = parseMarkdownBlocksWithStatus(manyLines);
    expect(blockStatus.blocks).toHaveLength(MAX_MARKDOWN_BLOCKS);
    expect(blockStatus.truncated).toBe(true);
    expect(parseMarkdownBlocksWithStatus('- Item 1\n- Item 2').truncated).toBe(false);

    // Empty-normalized line must not swallow the following heading, and CommonMark preserves `# C#`.
    const edgeBlocks = parseMarkdownBlocks('![](https://example.com/a.png)\n# C# Guide ##\n- Bước 1');
    expect(edgeBlocks).toEqual([
      { type: 'heading1', text: 'C# Guide' },
      { type: 'bullet', text: 'Bước 1', depth: 0 },
    ]);
  });
});

describe('Encrypted SOP SecureStore cache (sop-cache.ts)', () => {
  it('enforces (serverUrl, orgId, userId) scoping, verified slug load, 15-doc LRU, 16,000-char body cap, and <=1600 UTF-8 byte chunks', async () => {
    const store = memoryStore();
    const cache = createTeamworkSopCache(store);
    const scope = { serverUrl: SERVER, orgId: ORG_A_ID, orgSlug: 'acme-co', userId: USER_1_ID };

    // Save 18 docs; only the 15 most recently read must remain.
    for (let i = 1; i <= 18; i += 1) {
      const saved = await cache.saveDoc(scope, makeSopDoc(i, 1_000 + i));
      expect(saved).not.toBeNull();
    }

    // Verify every stored chunk is strictly <= 1600 UTF-8 bytes.
    for (const [key, value] of store.data.entries()) {
      if (key.startsWith('ludy.teamwork.sop.v1.')) {
        expect(encoder.encode(value).length, key).toBeLessThanOrEqual(MAX_SOP_CACHE_CHUNK_BYTES);
      }
    }

    const loaded = await cache.load({ serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_1_ID });
    expect(loaded).not.toBeNull();
    expect(loaded?.docs).toHaveLength(MAX_CACHED_SOP_DOCS);
    expect(loaded?.docs[0]?.id).toBe(makeSopItem(18).id);
    expect(loaded?.docs[MAX_CACHED_SOP_DOCS - 1]?.id).toBe(makeSopItem(4).id);

    // Oversized body (> 16,000 chars) is clamped cleanly with bodyTruncated = true.
    const longBody = 'Quy trình tiếng Việt '.repeat(1200);
    expect(longBody.length).toBeGreaterThan(MAX_CACHED_SOP_BODY_CHARS);
    const savedLong = await cache.saveDoc(
      scope,
      makeSopDoc(99, 9_999, { body: longBody }),
    );
    const longDoc = savedLong?.docs.find((d) => d.id === makeSopItem(99).id);
    expect(longDoc?.body.length).toBeLessThanOrEqual(MAX_CACHED_SOP_BODY_CHARS);
    expect(longDoc?.bodyTruncated).toBe(true);
    for (const [key, value] of store.data.entries()) {
      if (key.startsWith('ludy.teamwork.sop.v1.')) {
        expect(encoder.encode(value).length, key).toBeLessThanOrEqual(MAX_SOP_CACHE_CHUNK_BYTES);
      }
    }

    // Cross-org, cross-user, and cross-server loads MUST fail closed.
    expect(await cache.load({ serverUrl: SERVER, orgId: ORG_B_ID, userId: USER_1_ID })).toBeNull();
    expect(await cache.load({ serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_2_ID })).toBeNull();
    expect(
      await cache.load({ serverUrl: 'https://other.ludy.test', orgId: ORG_A_ID, userId: USER_1_ID }),
    ).toBeNull();

    // Verified slug offline load only matches exact triple.
    expect(await cache.loadByVerifiedSlug(SERVER, 'acme-co', USER_1_ID)).not.toBeNull();
    expect(await cache.loadByVerifiedSlug(SERVER, 'other-co', USER_1_ID)).toBeNull();
    expect(await cache.loadByVerifiedSlug(SERVER, 'acme-co', USER_2_ID)).toBeNull();
  });

  it('fences stale-epoch writes after clear() and preserves cached doc revision on saveList', async () => {
    const store = memoryStore();
    const cache = createTeamworkSopCache(store);
    const scope = { serverUrl: SERVER, orgId: ORG_A_ID, orgSlug: 'acme-co', userId: USER_1_ID };

    const docV2 = makeSopDoc(1, 2_000, { id: SOP_1_ID, revision: 2, myAckStatus: 'current' });
    await cache.saveDoc(scope, docV2);

    // Server list now reports revision 3 with myAckStatus = 'outdated'; cached doc must keep its cached body revision (2) while syncing myAckStatus = 'outdated'.
    const updated = await cache.saveList({
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-co',
      userId: USER_1_ID,
      savedAt: 3_000,
      items: [makeSopItem(1, { id: SOP_1_ID, revision: 3, myAckStatus: 'outdated', ackCurrentCount: 2 })],
    });
    const syncedDoc = updated?.docs.find((d) => d.id === SOP_1_ID);
    expect(syncedDoc?.revision).toBe(2);
    expect(syncedDoc?.myAckStatus).toBe('outdated');
    expect(syncedDoc?.ackCurrentCount).toBe(2);

    // Project catch-up LRU bounds to MAX_CACHED_PROJECT_CATCHUPS.
    for (let i = 1; i <= 7; i += 1) {
      await cache.saveProjectCatchup(scope, makeProjectCatchup(i, 5_000 + i));
    }
    const withCatchups = await cache.load({ serverUrl: SERVER, orgId: ORG_A_ID, userId: USER_1_ID });
    expect(withCatchups?.projectCatchups).toHaveLength(MAX_CACHED_PROJECT_CATCHUPS);

    const beforeClear = cache.epoch();
    await cache.clear();
    expect(cache.epoch()).toBeGreaterThan(beforeClear);
    expect(store.data.size).toBe(0);

    // Stale-epoch save must be rejected cleanly.
    const staleWrite = await cache.saveDoc(scope, docV2, { expectedEpoch: beforeClear });
    expect(staleWrite).toBeNull();
    expect(store.data.size).toBe(0);
  });
});

describe('SOP list, reader, 1-tap read-receipt & deterministic outline (sop-model.ts)', () => {
  it('loads active org SOPs + pinned notes + governance counts, deduplicates, and filters cleanly', async () => {
    const client = makeSopClient();
    const res = await loadSopAndPinnedListFromServer({ client, role: 'member' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(client.notes.list).toHaveBeenCalledWith({
      view: 'shared',
      docKind: 'sop',
      sopStatus: 'active',
      limit: SOP_LIST_LIMIT,
    });
    expect(client.notes.list).toHaveBeenCalledWith({
      view: 'pinned',
      limit: PINNED_NOTES_LIST_LIMIT,
    });
    expect(client.notes.sop.governanceList).toHaveBeenCalledWith({
      noteIds: [SOP_1_ID, SOP_2_ID],
    });

    // Deduplicated to 3 items; unacknowledged SOP_1_ID sorted first.
    expect(res.value.items).toHaveLength(3);
    expect(res.value.items[0]?.id).toBe(SOP_1_ID);
    expect(res.value.items[0]?.pinned).toBe(true);
    expect(res.value.items[0]?.myAckStatus).toBe('outdated');
    expect(res.value.items[0]?.ackCurrentCount).toBe(4);
    expect(res.value.items[0]?.ackTotalMembers).toBe(6);

    expect(countSopItemsByFilter(res.value.items)).toEqual({
      sop: 2,
      pinned: 2,
      unacked: 1,
    });
    expect(filterSopItems(res.value.items, 'sop').map((i) => i.id)).toEqual([SOP_1_ID, SOP_2_ID]);
    expect(filterSopItems(res.value.items, 'pinned').map((i) => i.id)).toEqual([
      SOP_1_ID,
      PINNED_1_ID,
    ]);
    expect(filterSopItems(res.value.items, 'unacked').map((i) => i.id)).toEqual([SOP_1_ID]);
    expect(isActiveOrgSop(res.value.items[0]!)).toBe(true);
    expect(canAcknowledgeSop(res.value.items[0]!)).toBe(true);
    expect(canAcknowledgeSop(res.value.items[1]!)).toBe(false);
    expect(sopAckBadgeLabelKey('current')).toBe('teamwork.sop.badge.ackCurrent');
    expect(sopAckBadgeTone('outdated')).toBe('danger');

    // Viewer role is blocked fail-closed.
    const viewerRes = await loadSopAndPinnedListFromServer({ client, role: 'viewer' });
    expect(viewerRes.ok).toBe(false);
    if (!viewerRes.ok) expect(viewerRes.kind).toBe('forbidden');
  });

  it('handles 1-tap SOP acknowledge, blocks offline fake-ack, handles 409 NOTE_REVISION_CONFLICT, and patches snapshot', async () => {
    const client = makeSopClient();

    // Offline must refuse without calling server RPC!
    const offlineAck = await acknowledgeSopOnServer({
      client,
      role: 'member',
      noteId: SOP_1_ID,
      revision: 3,
      isOfflineOrReadOnly: true,
    });
    expect(offlineAck).toEqual({ ok: false, kind: 'offline', code: 'OFFLINE', message: null });
    expect(client.notes.sop.acknowledge).not.toHaveBeenCalled();

    // Online acknowledge succeeds and passes exact revision.
    const okAck = await acknowledgeSopOnServer({
      client,
      role: 'member',
      noteId: SOP_1_ID,
      revision: 3,
      isOfflineOrReadOnly: false,
    });
    expect(okAck.ok).toBe(true);
    expect(client.notes.sop.acknowledge).toHaveBeenCalledWith({ noteId: SOP_1_ID, revision: 3 });

    // 409 NOTE_REVISION_CONFLICT classifies cleanly as conflict.
    const conflictClient = makeSopClient({
      acknowledge: vi.fn(async () => {
        throw Object.assign(new Error('revision conflict'), {
          code: 'NOTE_REVISION_CONFLICT',
          status: 409,
        });
      }),
    });
    const conflictAck = await acknowledgeSopOnServer({
      client: conflictClient,
      role: 'member',
      noteId: SOP_1_ID,
      revision: 2,
      isOfflineOrReadOnly: false,
    });
    expect(conflictAck.ok).toBe(false);
    if (!conflictAck.ok) {
      expect(conflictAck.kind).toBe('conflict');
      expect(conflictAck.code).toBe('NOTE_REVISION_CONFLICT');
    }

    // Snapshot patch updates badge and team completion count cleanly.
    const docRes = await loadSopDocumentFromServer({ client, role: 'member', noteId: SOP_1_ID });
    expect(docRes.ok).toBe(true);
    if (!docRes.ok) return;
    const cachedDoc = toCachedSopDocument({
      note: docRes.value.note,
      governance: docRes.value.governance,
      lastReadAt: 1_000,
    });
    const snap: CachedTeamworkSopSnapshot = {
      v: 1,
      serverUrl: SERVER,
      orgId: ORG_A_ID,
      orgSlug: 'acme-co',
      userId: USER_1_ID,
      savedAt: 1_000,
      items: [makeSopItem(1, { id: SOP_1_ID, myAckStatus: 'outdated', ackCurrentCount: 4, ackOutdatedCount: 1, ackTotalMembers: 6 })],
      docs: [cachedDoc],
      projectCatchups: [],
    };
    const patched = applySopAcknowledgedToSnapshot(snap, {
      noteId: SOP_1_ID,
      acknowledgedRevision: 3,
    });
    expect(patched?.items[0]?.myAckStatus).toBe('current');
    expect(patched?.items[0]?.ackCurrentCount).toBe(5);
    expect(patched?.items[0]?.ackOutdatedCount).toBe(0);
    expect(patched?.docs[0]?.myAckStatus).toBe('current');
    expect(patched?.docs[0]?.ackCurrentCount).toBe(5);

    // Zero total-member snapshot never produces an inverted 1/0 count after ack.
    const zeroTotalSnap: CachedTeamworkSopSnapshot = {
      ...snap,
      items: [makeSopItem(1, { id: SOP_1_ID, myAckStatus: 'pending', ackCurrentCount: 0, ackOutdatedCount: 0, ackTotalMembers: 0 })],
      docs: [{ ...cachedDoc, myAckStatus: 'pending', ackCurrentCount: 0, ackOutdatedCount: 0, ackTotalMembers: 0 }],
    };
    const patchedZero = applySopAcknowledgedToSnapshot(zeroTotalSnap, {
      noteId: SOP_1_ID,
      acknowledgedRevision: 3,
    });
    expect(patchedZero?.items[0]?.ackCurrentCount).toBe(1);
    expect(patchedZero?.items[0]?.ackTotalMembers).toBe(1);
    expect(patchedZero?.docs[0]?.ackTotalMembers).toBe(1);

    // Older ack must never mark a newer server revision as current.
    const newerSnap: CachedTeamworkSopSnapshot = {
      ...snap,
      items: [makeSopItem(1, { id: SOP_1_ID, revision: 4, myAckStatus: 'outdated', ackCurrentCount: 2, ackOutdatedCount: 1, ackTotalMembers: 6 })],
      docs: [{ ...cachedDoc, revision: 4, myAckStatus: 'outdated', ackCurrentCount: 2, ackOutdatedCount: 1, ackTotalMembers: 6 }],
    };
    const patchedNewer = applySopAcknowledgedToSnapshot(newerSnap, {
      noteId: SOP_1_ID,
      acknowledgedRevision: 3,
    });
    expect(patchedNewer?.items[0]?.revision).toBe(4);
    expect(patchedNewer?.items[0]?.myAckStatus).toBe('outdated');
    expect(patchedNewer?.docs[0]?.myAckStatus).toBe('outdated');
  });

  it('preserves mfa/step-up classification on HTTP 403 and scopes HTTP 409 conflict to acknowledge', async () => {
    const onKernelError = vi.fn();
    const mfaError = Object.assign(new Error('step-up required'), {
      code: 'STEP_UP_REQUIRED',
      status: 403,
    });
    const mfaClient = makeSopClient({
      list: vi.fn(async () => {
        throw mfaError;
      }),
      get: vi.fn(async () => {
        throw mfaError;
      }),
      acknowledge: vi.fn(async () => {
        throw mfaError;
      }),
    });

    const listRes = await loadSopAndPinnedListFromServer({
      client: mfaClient,
      role: 'member',
      onKernelError,
    });
    expect(listRes.ok).toBe(false);
    if (!listRes.ok) {
      expect(listRes.kind).toBe('mfa');
    }

    const docRes = await loadSopDocumentFromServer({
      client: mfaClient,
      role: 'member',
      noteId: SOP_1_ID,
      onKernelError,
    });
    expect(docRes.ok).toBe(false);
    if (!docRes.ok) {
      expect(docRes.kind).toBe('mfa');
    }

    const ackRes = await acknowledgeSopOnServer({
      client: mfaClient,
      role: 'member',
      noteId: SOP_1_ID,
      revision: 3,
      isOfflineOrReadOnly: false,
      onKernelError,
    });
    expect(ackRes.ok).toBe(false);
    if (!ackRes.ok) {
      expect(ackRes.kind).toBe('mfa');
    }
    expect(onKernelError).toHaveBeenCalledTimes(3);

    // Non-ack HTTP 409 does not trigger ack-conflict classification.
    const qaConflictRes = await loadSopVyCatchupFromServer({
      client: {
        notes: {
          knowledgeQa: vi.fn(async () => {
            throw Object.assign(new Error('busy'), { code: 'CONFLICT', status: 409 });
          }),
        },
      },
      role: 'member',
      title: 'SOP',
      docKind: 'sop',
      sopStatus: 'active',
      language: 'vi',
    });
    expect(qaConflictRes.ok).toBe(false);
    if (!qaConflictRes.ok) {
      expect(qaConflictRes.kind).toBe('generic');
    }
  });

  it('extracts deterministic offline SOP outline without any AI call', () => {
    const outline = extractDeterministicSopOutline({
      title: 'Quy trình xuất kho',
      body: [
        '# Quy trình xuất kho',
        'Áp dụng cho tất cả đơn giao hàng trong ngày.',
        '## Bước chuẩn bị',
        '- [x] Đối chiếu phiếu xuất',
        '- [ ] Kiểm tra tem niêm phong',
        '1. Chụp ảnh bàn giao cho tài xế',
      ].join('\n'),
    });
    expect(outline.title).toBe('Quy trình xuất kho');
    expect(outline.headings).toEqual(['Quy trình xuất kho', 'Bước chuẩn bị']);
    expect(outline.leadSummary).toContain('Áp dụng cho tất cả đơn giao hàng');
    expect(outline.checklistTotal).toBe(2);
    expect(outline.checklistDone).toBe(1);
    expect(outline.keySteps).toHaveLength(3);
    expect(outline.readingMinutes).toBeGreaterThanOrEqual(1);
  });
});

describe('Metered @Vy 30-second Project & SOP Catch-Up', () => {
  it('calls projects.weeklyStatus with executive audience, marks AI tainted, and degrades deterministically when AI is off/paused/budget/forbidden', async () => {
    const weeklyStatus = vi.fn(async () => makeWeeklyStatusResult());
    const client: VyCatchupClient = { projects: { weeklyStatus } };

    const res = await loadProjectWeeklyCatchupFromServer({
      client,
      role: 'member',
      projectId: PROJECT_1_ID,
      language: 'vi',
    });
    expect(res.ok).toBe(true);
    expect(weeklyStatus).toHaveBeenCalledWith({
      projectId: PROJECT_1_ID,
      language: 'vi',
      audience: 'executive',
    });
    if (!res.ok) return;

    const cachedAi = toCachedProjectCatchupItem(res.value, 'vi', 1_000);
    expect(cachedAi.tainted).toBe(true);
    expect(cachedAi.aiState).toBe('used');
    expect(projectCatchupAiStateHintKey('used')).toBe('teamwork.catchup.taintedNotice');

    // AI-off / budget / paused / forbidden produce deterministic non-tainted output.
    for (const aiState of ['off', 'paused', 'budget', 'forbidden', 'busy', 'failed'] as const) {
      const det = toCachedProjectCatchupItem(
        makeWeeklyStatusResult({ ai: aiState, sentences: [] }),
        'vi',
        2_000,
      );
      expect(det.tainted).toBe(false);
      expect(det.deterministicSummary.length).toBeGreaterThan(0);
      expect(projectCatchupAiStateHintKey(aiState)).not.toBeNull();
    }

    const localVi = buildLocalProjectCatchupSummary({
      projectName: 'Triển khai Q4',
      summary: {
        id: PROJECT_1_ID,
        name: 'Triển khai Q4',
        status: 'active',
        healthStatus: 'on_track',
        openTaskCount: 3,
        doneTaskCount: 7,
        targetOn: '2026-12-31',
        ownerName: 'Minh',
        canManage: true,
        costAlertTier: 'none',
        updatedAt: '2026-12-20T00:00:00.000Z',
      },
      board: null,
      locale: 'vi',
    });
    expect(localVi).toContain('70%');
    expect(localVi).toContain('7/10');
  });

  it('calls notes.knowledgeQa with scope active_sop & limit 3 for SOPs and handles VY_NOT_ALLOWED gracefully', async () => {
    const qaResult: NotesKnowledgeQaApiResult = {
      ai: 'used',
      answer: 'Tóm tắt 30 giây: Kiểm tra phiếu xuất và ký biên bản.',
      citations: [
        {
          noteId: SOP_1_ID,
          title: 'Quy trình xuất kho',
          visibility: 'org',
          editableByOrg: true,
          revision: 3,
          updatedAt: '2026-12-19T00:00:00.000Z',
          excerpt: 'Đối chiếu phiếu xuất trước khi giao.',
          docKind: 'sop',
          sopStatus: 'active',
        },
      ],
      matchedCount: 1,
      tainted: true,
    };
    const knowledgeQa = vi.fn(async () => qaResult);
    const client: VyCatchupClient = { notes: { knowledgeQa } };

    const res = await loadSopVyCatchupFromServer({
      client,
      role: 'member',
      noteId: SOP_1_ID,
      title: 'Quy trình xuất kho',
      docKind: 'sop',
      sopStatus: 'active',
      language: 'vi',
    });
    expect(res.ok).toBe(true);
    expect(knowledgeQa).toHaveBeenCalledWith({
      question: buildSopCatchupQuestion('Quy trình xuất kho', 'vi'),
      scope: 'active_sop',
      limit: SOP_QA_CITATION_LIMIT,
      language: 'vi',
    });

    // When knowledgeQa does not cite the currently open noteId, downgrade to no_matches so another doc's summary is not shown.
    const unmatchedRes = await loadSopVyCatchupFromServer({
      client,
      role: 'member',
      noteId: SOP_2_ID,
      title: 'Quy trình xuất kho',
      docKind: 'sop',
      sopStatus: 'active',
      language: 'vi',
    });
    expect(unmatchedRes.ok).toBe(true);
    if (unmatchedRes.ok) {
      expect(unmatchedRes.value.ai).toBe('no_matches');
      expect(unmatchedRes.value.answer).toBe('');
      expect(unmatchedRes.value.tainted).toBe(false);
    }

    expect(sopQaAiStateHintKey('used')).toBe('teamwork.catchup.taintedNotice');
    expect(sopQaAiStateHintKey('off')).toBe('teamwork.catchup.stateOff');
    expect(sopQaAiStateHintKey('budget')).toBe('teamwork.catchup.stateBudget');
    expect(sopQaAiStateHintKey('unavailable')).toBe('teamwork.catchup.stateUnavailable');
    expect(sopQaAiStateHintKey('no_matches')).toBe('teamwork.catchup.stateNoMatches');

    const forbiddenClient: VyCatchupClient = {
      notes: {
        knowledgeQa: vi.fn(async () => {
          throw Object.assign(new Error('not allowed'), { code: 'VY_NOT_ALLOWED', status: 403 });
        }),
      },
    };
    const forbiddenRes = await loadSopVyCatchupFromServer({
      client: forbiddenClient,
      role: 'member',
      title: 'Quy trình xuất kho',
      docKind: 'sop',
      sopStatus: 'active',
      language: 'en',
    });
    expect(forbiddenRes.ok).toBe(false);
    if (!forbiddenRes.ok) {
      expect(forbiddenRes.kind).toBe('forbidden');
    }
  });
});

describe('Deep links, wipe wiring, hygiene, and VI/EN i18n parity', () => {
  it('routes /{slug}/notes/{noteId} deep links directly to subTab sop with noteId', () => {
    const parsed = parseNativePushRoute({ path: `/acme-co/notes/${SOP_1_ID}` });
    expect(parsed).toEqual({
      kind: 'teamwork',
      orgSlug: 'acme-co',
      section: 'notes',
      noteId: SOP_1_ID,
    });
    const teamworkRoute = parsed?.kind === 'teamwork' ? parsed : null;
    expect(resolveTeamworkDeepLink(teamworkRoute, 'ACME-CO')).toEqual({
      subTab: 'sop',
      projectId: null,
      noteId: SOP_1_ID,
      showNotesBanner: false,
    });
  });

  it('wipes teamworkSopCache on wipeLocalMobileData and disconnectDeviceAndWipe', async () => {
    const clearTeamworkSopCache = vi.fn(async () => undefined);
    const deps = {
      clearQueryCache: vi.fn(),
      clearApprovalsCache: vi.fn(async () => undefined),
      clearContactsCache: vi.fn(async () => undefined),
      clearConversationsCache: vi.fn(async () => undefined),
      clearMeetingsCache: vi.fn(async () => undefined),
      clearCaptureQueue: vi.fn(async () => undefined),
      clearTeamworkSopCache,
      clearDeploymentAi: vi.fn(),
    };
    await wipeLocalMobileData(deps);
    expect(clearTeamworkSopCache).toHaveBeenCalledTimes(1);

    await disconnectDeviceAndWipe({ ...deps, signOut: vi.fn(async () => undefined) });
    expect(clearTeamworkSopCache).toHaveBeenCalledTimes(2);
  });

  it('wires teamworkSopCache into runtime.ts, App.tsx, AccountPrivacyScreen.tsx and enforces mobile hygiene', () => {
    const srcRoot = join(import.meta.dirname, '..', 'src');
    const runtimeSrc = readFileSync(join(srcRoot, 'runtime.ts'), 'utf8');
    const appSrc = readFileSync(join(srcRoot, 'App.tsx'), 'utf8');
    const privacySrc = readFileSync(
      join(srcRoot, 'screens', 'account', 'AccountPrivacyScreen.tsx'),
      'utf8',
    );
    const screenSrc = readFileSync(
      join(srcRoot, 'screens', 'teamwork', 'TeamworkWorkspaceScreen.tsx'),
      'utf8',
    );
    const readerSrc = readFileSync(
      join(srcRoot, 'screens', 'teamwork', 'SopReaderView.tsx'),
      'utf8',
    );
    const catchupSrc = readFileSync(
      join(srcRoot, 'screens', 'teamwork', 'VyCatchupCard.tsx'),
      'utf8',
    );
    const markdownSrc = readFileSync(
      join(srcRoot, 'screens', 'teamwork', 'markdown-blocks.ts'),
      'utf8',
    );
    const cacheSrc = readFileSync(
      join(srcRoot, 'screens', 'teamwork', 'sop-cache.ts'),
      'utf8',
    );
    const modelSrc = readFileSync(
      join(srcRoot, 'screens', 'teamwork', 'sop-model.ts'),
      'utf8',
    );

    expect(runtimeSrc).toContain('createTeamworkSopCache(secureKeyValue)');
    expect(appSrc).toContain('void teamworkSopCache.clear()');
    expect(appSrc).toContain('clearTeamworkSopCache: () => teamworkSopCache.clear()');
    expect(privacySrc).toContain('clearTeamworkSopCache: () => teamworkSopCache.clear()');

    // Bonus 34C S2 cleanup: timer single-flight refs reset on org-switch cleanup.
    expect(screenSrc).toContain('startingTimerRef.current = false');
    expect(screenSrc).toContain('stoppingTimerRef.current = false');
    expect(screenSrc).toContain('submittingTimeLogRef.current = false');

    // Strict mobile hygiene & Vy-only brand rules across all new files.
    for (const src of [readerSrc, catchupSrc, markdownSrc, cacheSrc, modelSrc]) {
      expect(src).toMatch(/^\/\/ SPDX-License-Identifier: AGPL-3\.0-only/);
      expect(src).not.toMatch(/WebView|Linking\.openURL|InAppBrowser/);
      expect(src).not.toMatch(/\bconsole\.(log|info|debug|warn|error|trace)\b/);
      expect(src).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
      expect(src).not.toMatch(/[\u2014\u2013]/);
      expect(src).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/i);
      expect(src).not.toMatch(/\btrợ lý\b|\bassistant\b/i);
    }

    expect(readerSrc).toContain('minHeight: 48');
    expect(catchupSrc).toContain('minHeight: 48');
    expect(screenSrc).toContain('<SopReaderView');
    expect(screenSrc).toContain('<VyCatchupCard');
  });

  it('maintains full VI/EN key and placeholder parity with zero em/en dashes and zero forbidden copy', () => {
    const targetPrefixes = ['teamwork.sop.', 'teamwork.catchup.', 'teamwork.tabs.sop'];
    const viKeys = Object.keys(TEAMWORK_MESSAGES_VI).filter((k) =>
      targetPrefixes.some((p) => k.startsWith(p)),
    );
    const enKeys = Object.keys(TEAMWORK_MESSAGES_EN).filter((k) =>
      targetPrefixes.some((p) => k.startsWith(p)),
    );
    expect(viKeys.length).toBeGreaterThanOrEqual(70);
    expect(viKeys).toEqual(enKeys);

    const placeholders = (text: string) =>
      [...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).sort();
    for (const key of viKeys) {
      const viVal = MESSAGES.vi[key as keyof typeof MESSAGES.vi];
      const enVal = MESSAGES.en[key as keyof typeof MESSAGES.en];
      expect(viVal.trim().length, `empty vi ${key}`).toBeGreaterThan(0);
      expect(enVal.trim().length, `empty en ${key}`).toBeGreaterThan(0);
      expect(placeholders(viVal), `placeholders ${key}`).toEqual(placeholders(enVal));
      expect(viVal, `em/en dash vi ${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(enVal, `em/en dash en ${key}`).not.toMatch(/[\u2014\u2013]/);
      expect(viVal, `coworker chat violation vi ${key}`).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/i);
      expect(viVal, `assistant wording vi ${key}`).not.toMatch(/\btrợ lý\b/i);
      expect(enVal, `assistant wording en ${key}`).not.toMatch(/\bassistant\b/i);
    }
  });
});
