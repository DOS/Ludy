// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Mobile Meeting Detail Context Bridge, Action Triage & Published-Only Quick Share pure model (#12687, Initiative 4G-3).

import { describe, expect, it } from 'vitest';
import {
  ACTION_TRIAGE_FILTERS,
  buildContextBridgeEntityWebPath,
  buildContextBridgeEntityWebUrl,
  buildContextBridgeSummary,
  buildDetailBridgeTriageScope,
  buildQuickSharePreset,
  filterActionItemsByTriage,
  getDetailBridgeTriageCopy,
  isDetailBridgeTriageSessionValid,
  isHermesSafeOrgSlug,
  isStrictBridgeTriageUserMatch,
  QUICK_SHARE_PRESETS,
  redactQuickShareLine,
  redactQuickShareText,
  selectVisibleActionItemsForTriage,
  shouldSurfaceActionSectionNotice,
  summarizeActionTriage,
  type CachedMeetingLink,
} from '../src/screens/meetings/detail-bridge-triage-model.ts';
import type {
  MeetingActionItem,
  MeetingResults,
  MeetingResultView,
  ResolvedMeetingLink,
} from '../src/screens/meetings/model.ts';

const SERVER = 'https://app.ludy.vn';
const ORG = 'acme-vn';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const PARTY_1 = '00000000-0000-4000-8000-000000000301';
const DEAL_1 = '00000000-0000-4000-8000-000000000401';
const PROJECT_1 = '00000000-0000-4000-8000-000000000501';
const ITEM_1 = '00000000-0000-4000-8000-000000000601';
const ITEM_2 = '00000000-0000-4000-8000-000000000602';
const ITEM_3 = '00000000-0000-4000-8000-000000000603';
const ITEM_4 = '00000000-0000-4000-8000-000000000604';
const ITEM_5 = '00000000-0000-4000-8000-000000000605';

function makeActionItem(over: Partial<MeetingActionItem> = {}): MeetingActionItem {
  return {
    id: ITEM_1,
    title: 'Gửi báo giá chính thức',
    who: 'Lan',
    whoUserId: USER_1,
    when: 'Thứ Sáu',
    whenDate: '2026-12-26',
    stage: 'published',
    status: 'suggested',
    clean: true,
    tainted: false,
    flags: [],
    taskId: null,
    transcriptSeconds: 45,
    updatedAt: '2026-12-25T02:00:00.000Z',
    positions: [{ id: '00000000-0000-4000-8000-000000000701', title: 'Sales Lead' }],
    suggestion: null,
    ...over,
  };
}

function makeLiveLink(over: Partial<ResolvedMeetingLink> = {}): ResolvedMeetingLink {
  return {
    id: '00000000-0000-4000-8000-000000000801',
    meetingId: MEETING_1,
    kind: 'party',
    targetId: PARTY_1,
    displayName: 'Công ty Minh Anh',
    createdBy: USER_1,
    createdAt: '2026-12-25T01:00:00.000Z',
    ...over,
  };
}

function makeResultView(
  stage: 'published' | 'draft',
  over: Partial<MeetingResultView> = {},
): MeetingResultView {
  return {
    id:
      stage === 'published'
        ? '00000000-0000-4000-8000-000000000901'
        : '00000000-0000-4000-8000-000000000902',
    feature: 'meetings.summary',
    stage,
    summary: '',
    decisions: [],
    tainted: false,
    ...over,
  };
}

function makePublishedResults(over: Partial<MeetingResults> = {}): MeetingResults {
  return {
    meetingId: MEETING_1,
    isRecorder: true,
    transcriptDraft: 0,
    transcriptUnread: 0,
    transcriptUnreadKey: '',
    published: makeResultView('published', {
      summary: 'Chốt tiến độ giao hàng đợt 1 với chiết khấu 10% giá trị 50.000.000 đ.',
      decisions: ['Giữ mức chiết khấu 10% trước 26/12/2026', 'Giao hàng vào thứ Sáu'],
      tainted: false,
    }),
    draft: makeResultView('draft', {
      summary: 'SECRET DRAFT NOTE',
      decisions: ['SECRET DRAFT DECISION'],
      tainted: false,
    }),
    items: [
      makeActionItem({ id: ITEM_1, title: 'Gửi hợp đồng bản mềm', status: 'suggested', clean: true }),
      makeActionItem({ id: ITEM_2, title: 'Xác nhận kho vận', status: 'accepted', clean: false }),
      makeActionItem({
        id: ITEM_3,
        title: 'SECRET DRAFT ACTION',
        stage: 'draft',
        status: 'suggested',
        clean: false,
      }),
    ],
    ...over,
  };
}

describe('Context Bridge web deep-link validation (#12687)', () => {
  it('builds safe org-scoped web paths and URLs for party, deal, and project UUIDs', () => {
    expect(buildContextBridgeEntityWebPath('party', PARTY_1)).toBe(`/contacts?c=${PARTY_1}`);
    expect(buildContextBridgeEntityWebPath('deal', DEAL_1)).toBe(`/deals?deal=${DEAL_1}`);
    expect(buildContextBridgeEntityWebPath('project', PROJECT_1)).toBe(`/projects/${PROJECT_1}`);

    expect(
      buildContextBridgeEntityWebUrl({
        serverUrl: SERVER,
        orgSlug: ORG,
        kind: 'party',
        targetId: PARTY_1,
        policy: { kind: 'custom' },
      }),
    ).toEqual({
      url: `https://app.ludy.vn/acme-vn/contacts?c=${PARTY_1}`,
      allowedOrigin: 'https://app.ludy.vn',
    });

    expect(
      buildContextBridgeEntityWebUrl({
        serverUrl: SERVER,
        orgSlug: ORG,
        kind: 'deal',
        targetId: DEAL_1,
      }),
    ).toEqual({
      url: `https://app.ludy.vn/acme-vn/deals?deal=${DEAL_1}`,
      allowedOrigin: 'https://app.ludy.vn',
    });

    expect(
      buildContextBridgeEntityWebUrl({
        serverUrl: SERVER,
        orgSlug: ORG,
        kind: 'project',
        targetId: PROJECT_1,
      }),
    ).toEqual({
      url: `https://app.ludy.vn/acme-vn/projects/${PROJECT_1}`,
      allowedOrigin: 'https://app.ludy.vn',
    });
  });

  it('fails closed on invalid UUIDs, traversal slugs, unsafe protocols, credentials, or disallowed policy', () => {
    expect(buildContextBridgeEntityWebPath('party', 'not-a-uuid')).toBeNull();
    expect(buildContextBridgeEntityWebPath('deal', '../admin')).toBeNull();
    expect(buildContextBridgeEntityWebPath('project', '')).toBeNull();

    expect(isHermesSafeOrgSlug('..')).toBe(false);
    expect(isHermesSafeOrgSlug('acme/evil')).toBe(false);
    expect(isHermesSafeOrgSlug('acme%2fevil')).toBe(false);
    expect(isHermesSafeOrgSlug('acme\u0007')).toBe(false);
    expect(isHermesSafeOrgSlug('acme\ud800')).toBe(false);
    expect(isHermesSafeOrgSlug('acme-vn')).toBe(true);

    expect(
      buildContextBridgeEntityWebUrl({
        serverUrl: SERVER,
        orgSlug: 'acme\ud800',
        kind: 'party',
        targetId: PARTY_1,
      }),
    ).toBeNull();

    expect(
      buildContextBridgeEntityWebUrl({
        serverUrl: 'http://evil.example.com',
        orgSlug: ORG,
        kind: 'party',
        targetId: PARTY_1,
      }),
    ).toBeNull();

    expect(
      buildContextBridgeEntityWebUrl({
        serverUrl: 'https://user:pass@app.ludy.vn',
        orgSlug: ORG,
        kind: 'party',
        targetId: PARTY_1,
      }),
    ).toBeNull();

    expect(
      buildContextBridgeEntityWebUrl({
        serverUrl: SERVER,
        orgSlug: '../escape',
        kind: 'deal',
        targetId: DEAL_1,
      }),
    ).toBeNull();

    expect(
      buildContextBridgeEntityWebUrl({
        serverUrl: 'https://other.example.com',
        orgSlug: ORG,
        kind: 'project',
        targetId: PROJECT_1,
        policy: { kind: 'cloud', url: 'https://api.ludy.vn' },
      }),
    ).toBeNull();
  });
});

describe('buildContextBridgeSummary (#12687)', () => {
  it('merges live links, orders party -> deal -> project, deduplicates, sanitizes labels, and ignores calendar_event', () => {
    const summary = buildContextBridgeSummary({
      liveLinks: [
        makeLiveLink({
          id: '00000000-0000-4000-8000-000000000810',
          kind: 'project',
          targetId: PROJECT_1,
          displayName: '  Dự án\u202e Triển khai \u2014 Q4  ',
        }),
        makeLiveLink({
          id: '00000000-0000-4000-8000-000000000811',
          kind: 'calendar_event',
          targetId: '00000000-0000-4000-8000-000000000999',
          displayName: 'Calendar Event',
        }),
        makeLiveLink({
          id: '00000000-0000-4000-8000-000000000812',
          kind: 'deal',
          targetId: DEAL_1,
          displayName: 'Gói Enterprise (Minh Anh)',
        }),
        makeLiveLink({
          id: '00000000-0000-4000-8000-000000000813',
          kind: 'party',
          targetId: PARTY_1,
          displayName: '   ',
        }),
        makeLiveLink({
          id: '00000000-0000-4000-8000-000000000814',
          kind: 'party',
          targetId: PARTY_1.toUpperCase(),
          displayName: 'Duplicate Party',
        }),
      ],
      cachedLinks: [{ kind: 'party', id: PARTY_1, name: 'Stale cached name' }],
      openActionCount: 3,
      role: 'member',
      isRecorder: true,
      resultsRestricted: false,
      accessRevoked: false,
      locale: 'vi',
    });

    expect(summary.visible).toBe(true);
    expect(summary.source).toBe('live');
    expect(summary.canViewLinks).toBe(true);
    expect(summary.canManageLinks).toBe(true);
    expect(summary.openActionCount).toBe(3);
    expect(summary.partyCount).toBe(1);
    expect(summary.dealCount).toBe(1);
    expect(summary.projectCount).toBe(1);
    expect(summary.pills.map((p) => p.kind)).toEqual(['party', 'deal', 'project']);
    expect(summary.pills[0]?.label).toBe('Khách hàng chưa đặt tên');
    expect(summary.pills[0]?.isFallbackLabel).toBe(true);
    expect(summary.pills[1]?.label).toBe('Gói Enterprise (Minh Anh)');
    expect(summary.pills[2]?.label).toBe('Dự án Triển khai - Q4');
    expect(summary.pills[2]?.label).not.toContain('\u2014');
    expect(summary.pills[2]?.webPath).toBe(`/projects/${PROJECT_1}`);
  });

  it('falls back seamlessly to cachedLinks when liveLinks is undefined, and respects empty liveLinks when loaded', () => {
    const cached: CachedMeetingLink[] = [
      { kind: 'deal', id: DEAL_1, name: 'Hợp đồng năm 2027' },
      { kind: 'party', id: 'bad-id', name: 'Khách lẻ' },
    ];

    const offlineSummary = buildContextBridgeSummary({
      liveLinks: undefined,
      cachedLinks: cached,
      openActionCount: 2,
      role: 'owner',
      resultsRestricted: false,
      accessRevoked: false,
      locale: 'vi',
    });

    expect(offlineSummary.visible).toBe(true);
    expect(offlineSummary.source).toBe('cache');
    expect(offlineSummary.pills).toHaveLength(2);
    expect(offlineSummary.pills[0]?.kind).toBe('party');
    expect(offlineSummary.pills[0]?.webPath).toBeNull();
    expect(offlineSummary.pills[1]?.kind).toBe('deal');
    expect(offlineSummary.pills[1]?.webPath).toBe(`/deals?deal=${DEAL_1}`);

    // Once liveLinks resolves as empty [], stale cachedLinks do not linger.
    const liveCleared = buildContextBridgeSummary({
      liveLinks: [],
      cachedLinks: cached,
      openActionCount: 0,
      role: 'owner',
      resultsRestricted: false,
      accessRevoked: false,
      locale: 'vi',
    });
    expect(liveCleared.visible).toBe(true);
    expect(liveCleared.pills).toHaveLength(0);
    expect(liveCleared.source).toBe('none');
  });

  it('hides strip on resultsRestricted, accessRevoked, or viewer with zero readable links', () => {
    expect(
      buildContextBridgeSummary({
        liveLinks: [makeLiveLink()],
        openActionCount: 2,
        role: 'owner',
        resultsRestricted: true,
        accessRevoked: false,
        locale: 'vi',
      }).visible,
    ).toBe(false);

    expect(
      buildContextBridgeSummary({
        liveLinks: [makeLiveLink()],
        openActionCount: 2,
        role: 'owner',
        resultsRestricted: false,
        accessRevoked: true,
        locale: 'vi',
      }).visible,
    ).toBe(false);

    expect(
      buildContextBridgeSummary({
        liveLinks: undefined,
        cachedLinks: [],
        openActionCount: 4,
        role: 'viewer',
        resultsRestricted: false,
        accessRevoked: false,
        locale: 'vi',
      }).visible,
    ).toBe(false);

    const viewerWithCached = buildContextBridgeSummary({
      liveLinks: undefined,
      cachedLinks: [{ kind: 'party', id: PARTY_1, name: 'Minh Anh' }],
      openActionCount: 1,
      role: 'viewer',
      resultsRestricted: false,
      accessRevoked: false,
      locale: 'vi',
    });
    expect(viewerWithCached.visible).toBe(true);
    expect(viewerWithCached.canViewLinks).toBe(false);
    expect(viewerWithCached.canManageLinks).toBe(false);
    expect(viewerWithCached.pills).toHaveLength(1);
  });

  it('gates canManageLinks via canManageMeetingLinks (recorder + online + non-viewer) while keeping canViewLinks for non-viewers', () => {
    const nonRecorderOnline = buildContextBridgeSummary({
      liveLinks: [makeLiveLink()],
      openActionCount: 1,
      role: 'member',
      isRecorder: false,
      isReadOnly: false,
      resultsRestricted: false,
      accessRevoked: false,
      locale: 'vi',
    });
    expect(nonRecorderOnline.visible).toBe(true);
    expect(nonRecorderOnline.canViewLinks).toBe(true);
    expect(nonRecorderOnline.canManageLinks).toBe(false);

    const recorderOffline = buildContextBridgeSummary({
      liveLinks: undefined,
      cachedLinks: [{ kind: 'party', id: PARTY_1, name: 'Minh Anh' }],
      openActionCount: 1,
      role: 'owner',
      isRecorder: true,
      isReadOnly: true,
      resultsRestricted: false,
      accessRevoked: false,
      locale: 'vi',
    });
    expect(recorderOffline.visible).toBe(true);
    expect(recorderOffline.canViewLinks).toBe(true);
    expect(recorderOffline.canManageLinks).toBe(false);

    const recorderOnline = buildContextBridgeSummary({
      liveLinks: [makeLiveLink()],
      openActionCount: 0,
      role: 'member',
      isRecorder: true,
      isReadOnly: false,
      resultsRestricted: false,
      accessRevoked: false,
      locale: 'en',
    });
    expect(recorderOnline.canViewLinks).toBe(true);
    expect(recorderOnline.canManageLinks).toBe(true);
  });
});

describe('Action triage summary & filter engine (#12687)', () => {
  it('computes accepted/total, open, clean, attention, done, and filters each bucket cleanly', () => {
    const items: MeetingActionItem[] = [
      makeActionItem({ id: ITEM_1, status: 'suggested', clean: true, tainted: false, flags: [] }),
      makeActionItem({
        id: ITEM_2,
        status: 'suggested',
        clean: true,
        tainted: true,
        flags: [],
      }),
      makeActionItem({
        id: ITEM_3,
        status: 'suggested',
        clean: false,
        flags: ['contact_in_title'],
      }),
      makeActionItem({ id: ITEM_4, status: 'accepted', clean: false }),
      makeActionItem({ id: ITEM_5, status: 'accepted', clean: false }),
    ];

    const summary = summarizeActionTriage(items);
    expect(summary.total).toBe(5);
    expect(summary.accepted).toBe(2);
    expect(summary.done).toBe(2);
    expect(summary.open).toBe(3);
    expect(summary.clean).toBe(1);
    expect(summary.attention).toBe(2);
    expect(summary.clean + summary.attention).toBe(summary.open);
    expect(summary.progressPercent).toBe(40);
    expect(summary.counts).toEqual({
      all: 5,
      open: 3,
      clean: 1,
      attention: 2,
      done: 2,
    });

    expect(ACTION_TRIAGE_FILTERS).toEqual(['all', 'open', 'clean', 'attention', 'done']);
    expect(filterActionItemsByTriage(items, 'all').map((i) => i.id)).toEqual([
      ITEM_1,
      ITEM_2,
      ITEM_3,
      ITEM_4,
      ITEM_5,
    ]);
    expect(filterActionItemsByTriage(items, 'open').map((i) => i.id)).toEqual([
      ITEM_1,
      ITEM_2,
      ITEM_3,
    ]);
    expect(filterActionItemsByTriage(items, 'clean').map((i) => i.id)).toEqual([ITEM_1]);
    expect(filterActionItemsByTriage(items, 'attention').map((i) => i.id)).toEqual([
      ITEM_2,
      ITEM_3,
    ]);
    expect(filterActionItemsByTriage(items, 'done').map((i) => i.id)).toEqual([ITEM_4, ITEM_5]);
  });

  it('handles empty action list safely with 0% progress', () => {
    const empty = summarizeActionTriage([]);
    expect(empty.total).toBe(0);
    expect(empty.active).toBe(0);
    expect(empty.dismissed).toBe(0);
    expect(empty.progressPercent).toBe(0);
    expect(empty.counts).toEqual({ all: 0, open: 0, clean: 0, attention: 0, done: 0 });
  });

  it('excludes dismissed items from the active denominator and treats all-dismissed as 100% (web parity)', () => {
    const mixedItems: MeetingActionItem[] = [
      makeActionItem({ id: ITEM_1, status: 'accepted' }),
      makeActionItem({ id: ITEM_2, status: 'accepted' }),
      makeActionItem({ id: ITEM_3, status: 'accepted' }),
      makeActionItem({ id: ITEM_4, status: 'dismissed' }),
    ];
    const mixed = summarizeActionTriage(mixedItems);
    expect(mixed.total).toBe(4);
    expect(mixed.active).toBe(3);
    expect(mixed.dismissed).toBe(1);
    expect(mixed.accepted).toBe(3);
    expect(mixed.open).toBe(0);
    expect(mixed.progressPercent).toBe(100);
    expect(mixed.counts).toEqual({ all: 4, open: 0, clean: 0, attention: 0, done: 3 });

    const mixedWithOpen: MeetingActionItem[] = [
      makeActionItem({ id: ITEM_1, status: 'accepted' }),
      makeActionItem({ id: ITEM_2, status: 'suggested', clean: true }),
      makeActionItem({ id: ITEM_3, status: 'dismissed' }),
    ];
    const partial = summarizeActionTriage(mixedWithOpen);
    expect(partial.total).toBe(3);
    expect(partial.active).toBe(2);
    expect(partial.dismissed).toBe(1);
    expect(partial.progressPercent).toBe(50);
    expect(partial.counts.all).toBe(3);

    const allDismissedItems: MeetingActionItem[] = [
      makeActionItem({ id: ITEM_1, status: 'dismissed' }),
      makeActionItem({ id: ITEM_2, status: 'dismissed' }),
    ];
    const allDismissed = summarizeActionTriage(allDismissedItems);
    expect(allDismissed.total).toBe(2);
    expect(allDismissed.active).toBe(0);
    expect(allDismissed.dismissed).toBe(2);
    expect(allDismissed.accepted).toBe(0);
    expect(allDismissed.open).toBe(0);
    expect(allDismissed.progressPercent).toBe(100);
    expect(allDismissed.counts).toEqual({ all: 2, open: 0, clean: 0, attention: 0, done: 0 });
  });

  it('keeps actively edited action items mounted across filter changes and refetch reclassification', () => {
    const cleanItem = makeActionItem({ id: ITEM_1, status: 'suggested', clean: true });
    const attentionItem = makeActionItem({
      id: ITEM_2,
      status: 'suggested',
      clean: false,
      flags: ['contact_in_title'],
    });
    const activeEdits = new Set([ITEM_1]);

    // Filter switched mid-edit to 'attention': edited ITEM_1 stays mounted.
    expect(
      selectVisibleActionItemsForTriage([cleanItem, attentionItem], 'attention', activeEdits).map(
        (i) => i.id,
      ),
    ).toEqual([ITEM_1, ITEM_2]);

    // Conflict/lockout refetch reclassifies edited ITEM_1 to 'accepted' while filter is 'clean':
    // keeping a locked-out editor pinned preserves the card until the user dismisses it.
    const reclassified = makeActionItem({ id: ITEM_1, status: 'accepted', clean: false });
    expect(
      selectVisibleActionItemsForTriage([reclassified, attentionItem], 'clean', activeEdits).map(
        (i) => i.id,
      ),
    ).toEqual([ITEM_1]);
    expect(
      selectVisibleActionItemsForTriage([reclassified, attentionItem], 'clean', new Set()).map(
        (i) => i.id,
      ),
    ).toEqual([]);
  });

  it('surfaces section notices when accept, edit, or delete outcomes would be hidden under a non-all filter', () => {
    const cleanItem = makeActionItem({ id: ITEM_1, status: 'suggested', clean: true });
    const attentionItem = makeActionItem({
      id: ITEM_1,
      status: 'suggested',
      clean: false,
      flags: ['contact_in_title'],
    });
    const acceptedItem = makeActionItem({ id: ITEM_1, status: 'accepted', clean: false });

    // Rejected delete or locked-out edit under open/clean/attention/done surfaces section danger notice.
    for (const filter of ['open', 'clean', 'attention', 'done'] as const) {
      expect(shouldSurfaceActionSectionNotice({ filter, outcomeKind: 'error' })).toBe(true);
    }
    expect(shouldSurfaceActionSectionNotice({ filter: 'all', outcomeKind: 'error' })).toBe(false);

    // Saved edit moving item from attention -> clean under 'attention' filter surfaces saved notice.
    expect(
      shouldSurfaceActionSectionNotice({
        filter: 'attention',
        outcomeKind: 'success',
        itemAfterMutation: cleanItem,
      }),
    ).toBe(true);

    // Saved edit keeping item in 'attention' does not need a section fallback notice.
    expect(
      shouldSurfaceActionSectionNotice({
        filter: 'attention',
        outcomeKind: 'success',
        itemAfterMutation: attentionItem,
      }),
    ).toBe(false);

    // Accepted item under 'open' surfaces notice unless still pinned by an open editor.
    expect(
      shouldSurfaceActionSectionNotice({
        filter: 'open',
        outcomeKind: 'success',
        itemAfterMutation: acceptedItem,
        pinnedItemIds: new Set(),
      }),
    ).toBe(true);
    expect(
      shouldSurfaceActionSectionNotice({
        filter: 'open',
        outcomeKind: 'success',
        itemAfterMutation: acceptedItem,
        pinnedItemIds: new Set([ITEM_1]),
      }),
    ).toBe(false);

    // Deleted/missing item after refetch under a non-all filter surfaces notice.
    expect(
      shouldSurfaceActionSectionNotice({
        filter: 'open',
        outcomeKind: 'success',
        itemAfterMutation: null,
      }),
    ).toBe(true);
  });
});

describe('Published-only Quick Share formatter & Hermes redactor (#12687)', () => {
  it('formats both VI and EN presets strictly from published minutes and excludes draft/tainted/dismissed items', () => {
    const results = makePublishedResults({
      items: [
        makeActionItem({
          id: ITEM_1,
          title: 'Gửi hợp đồng cho an@example.com gọi 0901234567',
          who: 'Lan',
          status: 'suggested',
          stage: 'published',
        }),
        makeActionItem({
          id: ITEM_2,
          title: 'Chốt tiến độ +84 912 345 678 mã 00000000-0000-4000-8000-000000000999',
          who: 'Minh',
          status: 'accepted',
          stage: 'published',
        }),
        makeActionItem({
          id: ITEM_3,
          title: 'TAINTED ITEM SECRET',
          stage: 'published',
          tainted: true,
          status: 'suggested',
        }),
        makeActionItem({
          id: ITEM_4,
          title: 'DRAFT ITEM SECRET',
          stage: 'draft',
          status: 'suggested',
        }),
        makeActionItem({
          id: ITEM_5,
          title: 'DISMISSED ITEM SECRET',
          stage: 'published',
          status: 'dismissed',
        }),
      ],
    });

    expect(QUICK_SHARE_PRESETS).toEqual(['summary_actions', 'open_checklist']);

    const viSummary = buildQuickSharePreset({
      preset: 'summary_actions',
      meetingTitle: 'Họp khách hàng \u2014 Minh Anh\u0007',
      heldAtLabel: '09:30 25/12/2026',
      results,
      resultsRestricted: false,
      accessRevoked: false,
      locale: 'vi',
    });

    expect(viSummary.ok).toBe(true);
    if (viSummary.ok) {
      expect(viSummary.title).toBe('Họp khách hàng - Minh Anh');
      expect(viSummary.text).toContain('50.000.000 đ');
      expect(viSummary.text).toContain('26/12/2026');
      expect(viSummary.text).toContain('Tóm tắt:');
      expect(viSummary.text).toContain('Quyết định:');
      expect(viSummary.text).toContain('Việc cần làm:');
      expect(viSummary.text).toContain('- [ ] Gửi hợp đồng cho gọi (Lan, 26/12/2026)');
      expect(viSummary.text).toContain('- [x] Chốt tiến độ mã (Minh, 26/12/2026)');
      expect(viSummary.text).not.toContain('an@example.com');
      expect(viSummary.text).not.toContain('0901234567');
      expect(viSummary.text).not.toContain('912 345 678');
      expect(viSummary.text).not.toContain('00000000-0000-4000-8000-000000000999');
      expect(viSummary.text).not.toContain('SECRET DRAFT');
      expect(viSummary.text).not.toContain('TAINTED ITEM SECRET');
      expect(viSummary.text).not.toContain('DRAFT ITEM SECRET');
      expect(viSummary.text).not.toContain('DISMISSED ITEM SECRET');
      expect(viSummary.text).not.toContain('\u2014');
      expect(viSummary.text).not.toContain('\u0007');
    }

    const enChecklist = buildQuickSharePreset({
      preset: 'open_checklist',
      meetingTitle: 'Client Sync',
      heldAtLabel: '2026-12-25 09:30',
      results,
      resultsRestricted: false,
      accessRevoked: false,
      locale: 'en',
    });

    expect(enChecklist.ok).toBe(true);
    if (enChecklist.ok) {
      expect(enChecklist.itemCount).toBe(1);
      expect(enChecklist.text).toContain('Client Sync - Open action checklist');
      expect(enChecklist.text).toContain('- [ ] Gửi hợp đồng cho gọi');
      expect(enChecklist.text).not.toContain('- [x]');
      expect(enChecklist.text).not.toContain('DRAFT ITEM SECRET');
      expect(enChecklist.text).not.toContain('TAINTED ITEM SECRET');
    }
  });

  it('blocks draft-only, tainted, restricted, and empty minutes with explicit reasons', () => {
    const draftOnly = buildQuickSharePreset({
      preset: 'summary_actions',
      meetingTitle: 'Draft Meeting',
      heldAtLabel: null,
      results: makePublishedResults({ published: null }),
      resultsRestricted: false,
      accessRevoked: false,
      locale: 'vi',
    });
    expect(draftOnly).toEqual({ ok: false, preset: 'summary_actions', reason: 'draft_only' });

    const tainted = buildQuickSharePreset({
      preset: 'open_checklist',
      meetingTitle: 'Tainted Meeting',
      heldAtLabel: null,
      results: makePublishedResults({
        published: makeResultView('published', {
          summary: 'Suspicious',
          decisions: [],
          tainted: true,
        }),
      }),
      resultsRestricted: false,
      accessRevoked: false,
      locale: 'en',
    });
    expect(tainted).toEqual({ ok: false, preset: 'open_checklist', reason: 'tainted' });

    const restricted = buildQuickSharePreset({
      preset: 'summary_actions',
      meetingTitle: 'Restricted Meeting',
      heldAtLabel: null,
      results: makePublishedResults(),
      resultsRestricted: true,
      accessRevoked: false,
      locale: 'vi',
    });
    expect(restricted).toEqual({ ok: false, preset: 'summary_actions', reason: 'restricted' });

    const revoked = buildQuickSharePreset({
      preset: 'summary_actions',
      meetingTitle: 'Revoked Meeting',
      heldAtLabel: null,
      results: makePublishedResults(),
      resultsRestricted: false,
      accessRevoked: true,
      locale: 'vi',
    });
    expect(revoked).toEqual({ ok: false, preset: 'summary_actions', reason: 'restricted' });

    const noOpenItems = buildQuickSharePreset({
      preset: 'open_checklist',
      meetingTitle: 'All Done Meeting',
      heldAtLabel: null,
      results: makePublishedResults({
        items: [makeActionItem({ id: ITEM_1, status: 'accepted', stage: 'published' })],
      }),
      resultsRestricted: false,
      accessRevoked: false,
      locale: 'vi',
    });
    expect(noOpenItems).toEqual({ ok: false, preset: 'open_checklist', reason: 'empty' });
  });

  it('redacts PII/UUIDs/API paths/control chars while preserving Vietnamese diacritics, money, and dates', () => {
    const cleaned = redactQuickShareText(
      'Liên hệ minh.tran@example.com hoặc (028) 3822 1122 / +1 415 555 0199 xem /api/v1/media/123456\n' +
        'Giá 120.000.000 đ trước 25.12.2026 \u2014 mã 11111111-2222-4333-8444-555555555555\u200b',
    );
    expect(cleaned).toContain('Giá 120.000.000 đ trước 25.12.2026 - mã');
    expect(cleaned).not.toContain('minh.tran@example.com');
    expect(cleaned).not.toContain('3822 1122');
    expect(cleaned).not.toContain('415 555 0199');
    expect(cleaned).not.toContain('/api/v1/media');
    expect(cleaned).not.toContain('11111111-2222-4333-8444-555555555555');
    expect(cleaned).not.toContain('\u2014');
    expect(cleaned).not.toContain('\u200b');

    // Unsigned dotted VN phone numbers (without +), 0084 prefixes, dotted landlines, doubled-space phones,
    // and phones followed by non-currency Vietnamese compounds ("đồng ý", "đồng thời", "đồng nghiệp")
    // must all be redacted.
    const dottedPhone = redactQuickShareText(
      'Gọi 84.912.345.678, 0084912345678 hoặc máy bàn 02.438.256.789 để xác nhận.',
    );
    expect(dottedPhone).not.toContain('84.912.345.678');
    expect(dottedPhone).not.toContain('0084912345678');
    expect(dottedPhone).not.toContain('02.438.256.789');

    const dongCompound = redactQuickShareText(
      'Chị Lan 0912345678 đồng ý ký và +84 912 345 678 đồng thời gửi đồng nghiệp 0912  345  678.',
    );
    expect(dongCompound).not.toContain('0912345678');
    expect(dongCompound).not.toContain('912 345 678');
    expect(dongCompound).toContain('Chị Lan đồng ý ký');

    // Labeled IDs (STK, CCCD, MST, parenthesized bank names), 12-digit IDs, and scheme URLs must be redacted.
    const labeledIds = redactQuickShareText(
      'Chuyển vào STK 19031234567890, STK (VCB): 19031234567891, số tài khoản (Vietcombank): 19031234567892, CCCD 079123456789, MST 0312345678 xem https://example.com/secret',
    );
    expect(labeledIds).not.toContain('19031234567890');
    expect(labeledIds).not.toContain('19031234567891');
    expect(labeledIds).not.toContain('19031234567892');
    expect(labeledIds).not.toContain('079123456789');
    expect(labeledIds).not.toContain('0312345678');
    expect(labeledIds).not.toContain('https://example.com');

    // Currency-followed amounts (including VNĐ/vnđ) must be preserved in both multiline and single-line redaction.
    const currencySample =
      'Ngân sách 84.912.345.678 đ, chênh lệch +15000000 VND, thưởng +15 000 000 đ, tổng 84500000000 đồng, ' +
      'tổng 84500000000 VNĐ, thưởng +15000000 VNĐ, TK dự án nhận 50.000.000 VNĐ, hạn mức 120000000000 VNĐ.';
    for (const rendered of [redactQuickShareText(currencySample), redactQuickShareLine(currencySample, 400)]) {
      expect(rendered).toContain('84.912.345.678 đ');
      expect(rendered).toContain('+15000000 VND');
      expect(rendered).toContain('+15 000 000 đ');
      expect(rendered).toContain('84500000000 đồng');
      expect(rendered).toContain('84500000000 VNĐ');
      expect(rendered).toContain('+15000000 VNĐ');
      expect(rendered).toContain('50.000.000 VNĐ');
      expect(rendered).toContain('120000000000 VNĐ');
    }

    expect(redactQuickShareLine('A\u2014B\u0007C', 20)).toBe('A-BC');
  });

  it('provides complete VI/EN copy without em dashes and enforces strict session fencing helpers', () => {
    for (const loc of ['vi', 'en'] as const) {
      const copy = getDetailBridgeTriageCopy(loc);
      expect(copy.bridgeHeading.length).toBeGreaterThan(0);
      expect(copy.triageHeading.length).toBeGreaterThan(0);
      expect(copy.quickShareHeading.length).toBeGreaterThan(0);
      expect(JSON.stringify(copy)).not.toContain('\u2014');
      expect(JSON.stringify(copy)).not.toContain('\u2013');
    }

    const scope = buildDetailBridgeTriageScope(SERVER, ORG, USER_1, MEETING_1);
    expect(isStrictBridgeTriageUserMatch(USER_1.toUpperCase(), USER_1)).toBe(true);
    expect(isStrictBridgeTriageUserMatch(null, USER_1)).toBe(false);
    expect(isStrictBridgeTriageUserMatch('', USER_1)).toBe(false);
    expect(
      isDetailBridgeTriageSessionValid({
        activeScope: scope,
        currentScope: scope,
        startEpoch: 3,
        currentEpoch: 3,
        sessionStatus: 'active',
        sessionReadOnly: true,
        sessionServerUrl: SERVER,
        sessionOrgSlug: ORG,
        boundUserId: USER_1,
        serverUrl: SERVER,
        orgSlug: ORG,
        userId: USER_1,
        allowReadOnly: true,
      }),
    ).toBe(true);
    expect(
      isDetailBridgeTriageSessionValid({
        activeScope: scope,
        currentScope: scope,
        startEpoch: 3,
        currentEpoch: 4,
        sessionStatus: 'active',
        sessionServerUrl: SERVER,
        sessionOrgSlug: ORG,
        boundUserId: USER_1,
        serverUrl: SERVER,
        orgSlug: ORG,
        userId: USER_1,
      }),
    ).toBe(false);
  });
});
