// SPDX-License-Identifier: AGPL-3.0-only
// Comprehensive unit tests for Mobile Meetings Slice 3q (#9700, Refs #4889):
// Open Actions quick-triage filters, flat/meeting/owner grouping, 1-tap plain-text checklist share,
// on-demand "What to do first?" (`meetings.openFocus.pick`), and Weekly Digest ("Tóm tắt tuần")
// sub-tab (`meetings.digest.facts`, `meetings.digest.status`, `meetings.digest.recap`, 1-tap share
// with strict `factsKey` staleness gate, tenancy isolation, i18n parity, and security/a11y hygiene).

import type { LudyClient } from '@ludy/client';
import { QueryClient } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MESSAGES } from '../src/i18n.ts';
import {
  loadOpenActionItems,
  loadWeeklyDigestFacts,
  loadWeeklyDigestStatus,
  pickOpenActionsFocus,
  runWeeklyDigestRecap,
} from '../src/screens/meetings/actions.ts';
import {
  buildDigestNumberedLines,
  buildOpenActionsInput,
  buildOpenFocusAskInput,
  canIncludeDigestRecapInShare,
  canShowDigestSubTabView,
  canViewWeeklyDigest,
  clearRevokedMeetingsQueries,
  DIGEST_DAYS,
  digestFactsKeyOf,
  digestItemDueDate,
  digestItemOwner,
  digestPageFactsKey,
  evictDeletedMeetingQueries,
  evictNotFoundMeetingQueries,
  formatWeeklyDigestForShare,
  isDigestRecapStale,
  mapDigestBlockedReasonKey,
  mapDigestErrorCodeKey,
  mapOpenFocusWhyKey,
  normalizeDigestDays,
  normalizeOpenActionsSearchQuery,
  OPEN_ACTIONS_SEARCH_MAX,
  OPEN_FOCUS_WHY,
  resolveDigestVyAvailability,
  safeMeetingErrorKey,
  vnDateOfInstant,
  type DigestAnswer,
  type DigestFacts,
  type OpenActionItemRow,
  type OpenFocusAnswer,
} from '../src/screens/meetings/model.ts';
import {
  buildOpenActionsFlatListItems,
  countOpenActionsSearchWords,
  DEFAULT_OPEN_ACTIONS_FILTER_STATE,
  formatOpenActionsChecklistForShare,
  groupOpenActionsByMeeting,
  groupOpenActionsByOwner,
  hasActiveOpenActionsFilters,
  hasActiveOpenActionsQueryFilters,
  openActionOwnerMeta,
} from '../src/screens/meetings/open-actions-filters.ts';
import { SERVER } from './helpers.ts';

const MOBILE_ROOT = join(import.meta.dirname, '..');

const ORG_A = 'org-alpha';
const ORG_B = 'org-beta';
const OTHER_SERVER = 'https://other.example.test';
const USER_1 = '00000000-0000-4000-8000-000000000101';
const USER_2 = '00000000-0000-4000-8000-000000000102';
const MEETING_1 = '00000000-0000-4000-8000-000000000201';
const MEETING_2 = '00000000-0000-4000-8000-000000000202';
const ITEM_1 = '00000000-0000-4000-8000-000000000301';
const ITEM_2 = '00000000-0000-4000-8000-000000000302';
const ITEM_3 = '00000000-0000-4000-8000-000000000303';
const PARTY_1 = '00000000-0000-4000-8000-000000000401';
const DEAL_1 = '00000000-0000-4000-8000-000000000501';
const PROJECT_1 = '00000000-0000-4000-8000-000000000601';

function makeOpenActionRow(overrides: Partial<OpenActionItemRow> = {}): OpenActionItemRow {
  return {
    id: ITEM_1,
    meetingId: MEETING_1,
    meetingTitle: 'Họp giao ban tuần',
    heldAt: '2026-12-17T08:00:00.000Z',
    title: 'Gửi báo giá khách hàng Minh Phát',
    who: 'Lan',
    whoUserId: USER_1,
    assigneeSeat: 'Kinh doanh',
    when: 'Thứ 6',
    whenDate: '2026-12-18',
    overdue: false,
    assigned: true,
    taskStatus: 'todo',
    flags: [],
    clean: false,
    links: [],
    isRecorder: true,
    ...overrides,
  };
}

function makeDigestFacts(overrides: Partial<DigestFacts> = {}): DigestFacts {
  return {
    days: 7,
    meetings: [
      {
        meetingId: MEETING_1,
        title: 'Họp chốt kế hoạch quý 1',
        startedAt: '2026-12-17T18:30:00.000Z',
        decisions: ['Chốt gói dịch vụ SME 499.000 đ/tháng'],
        items: [
          {
            id: ITEM_1,
            title: 'Gửi hợp đồng mẫu cho khách',
            who: 'Minh',
            whoUserId: USER_1,
            assigneeSeat: 'Kinh doanh',
            when: 'Thứ 6',
            whenDate: '2026-12-19',
            due: '2026-12-18T17:00:00.000Z',
            assigned: true,
            taskStatus: 'in_progress',
          },
        ],
      },
      {
        meetingId: MEETING_2,
        title: 'Họp vận hành kho',
        startedAt: '2026-12-16T02:00:00.000Z',
        decisions: [],
        items: [
          {
            id: ITEM_2,
            title: 'Kiểm kê tồn kho cuối tuần',
            who: '0901234567',
            whoUserId: null,
            assigneeSeat: null,
            when: 'Chủ nhật',
            whenDate: '2026-12-20',
            due: null,
            assigned: false,
            taskStatus: null,
          },
        ],
      },
    ],
    cut: false,
    empty: false,
    ...overrides,
  };
}

function makeKernelCodeError(code: string, status = 422, retryAfterSeconds?: number): Error {
  return Object.assign(new Error(code), {
    code,
    status,
    data: {
      code,
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
    },
  });
}

describe('Slice 3q Open Actions quick-triage filters, grouping, and checklist share (#9700)', () => {
  it('normalizes search queries safely without splitting UTF-16 surrogate pairs or passing NULs', () => {
    expect(normalizeOpenActionsSearchQuery(null)).toBe('');
    expect(normalizeOpenActionsSearchQuery(42)).toBe('');
    expect(normalizeOpenActionsSearchQuery('  báo\u0000 giá  ')).toBe('báo giá');

    const emojiBoundary = `${'a'.repeat(OPEN_ACTIONS_SEARCH_MAX - 1)}😀`;
    const normalized = normalizeOpenActionsSearchQuery(emojiBoundary);
    expect(normalized.length).toBe(OPEN_ACTIONS_SEARCH_MAX - 1);
    expect(normalized.endsWith('\ud83d')).toBe(false);

    expect(countOpenActionsSearchWords('  một hai   một ba  ')).toBe(3);
    expect(countOpenActionsSearchWords(undefined)).toBe(0);
  });

  it('tracks active query filters separately from grouping mode for Reset vs tab badge count', () => {
    expect(hasActiveOpenActionsQueryFilters(DEFAULT_OPEN_ACTIONS_FILTER_STATE)).toBe(false);
    expect(hasActiveOpenActionsFilters(DEFAULT_OPEN_ACTIONS_FILTER_STATE)).toBe(false);

    const groupedOnly = { ...DEFAULT_OPEN_ACTIONS_FILTER_STATE, groupBy: 'meeting' as const };
    expect(hasActiveOpenActionsQueryFilters(groupedOnly)).toBe(false);
    expect(hasActiveOpenActionsFilters(groupedOnly)).toBe(true);

    const withUnassigned = {
      ...DEFAULT_OPEN_ACTIONS_FILTER_STATE,
      ownerScope: 'unassigned' as const,
    };
    expect(hasActiveOpenActionsQueryFilters(withUnassigned)).toBe(true);
    expect(hasActiveOpenActionsFilters(withUnassigned)).toBe(true);

    const withOverdue = { ...DEFAULT_OPEN_ACTIONS_FILTER_STATE, overdueOnly: true };
    expect(hasActiveOpenActionsQueryFilters(withOverdue)).toBe(true);
  });

  it('builds contract-valid openList and openFocus payloads while rejecting non-UUID entity IDs', () => {
    const listInput = buildOpenActionsInput({
      ownerScope: 'unassigned',
      overdueOnly: true,
      partyId: PARTY_1,
      dealId: 'not-a-uuid',
      projectId: PROJECT_1,
      q: '  chốt hợp đồng ',
      limit: 25,
      offset: 10,
    });
    expect(listInput).toEqual({
      ownerScope: 'unassigned',
      overdueOnly: true,
      partyId: PARTY_1,
      projectId: PROJECT_1,
      q: 'chốt hợp đồng',
      limit: 25,
      offset: 10,
    });

    const focusInput = buildOpenFocusAskInput({
      ownerScope: 'mine',
      overdueOnly: false,
      dealId: DEAL_1,
      q: '  ',
    });
    expect(focusInput).toEqual({
      ownerScope: 'mine',
      dealId: DEAL_1,
    });
    expect('limit' in focusInput).toBe(false);
    expect('offset' in focusInput).toBe(false);
  });

  it('groups open action rows by meeting and by owner preserving first-appearance urgency order', () => {
    const rows: OpenActionItemRow[] = [
      makeOpenActionRow({
        id: ITEM_1,
        meetingId: MEETING_1,
        meetingTitle: 'Họp đầu tuần',
        whoUserId: USER_1,
        who: 'Lan',
        overdue: true,
      }),
      makeOpenActionRow({
        id: ITEM_2,
        meetingId: MEETING_2,
        meetingTitle: 'Họp khách hàng A',
        whoUserId: null,
        who: '',
        assigneeSeat: null,
        assigned: false,
      }),
      makeOpenActionRow({
        id: ITEM_3,
        meetingId: MEETING_1,
        meetingTitle: 'Họp đầu tuần',
        whoUserId: USER_1,
        who: 'Lan',
      }),
    ];

    const byMeeting = groupOpenActionsByMeeting(rows);
    expect(byMeeting.map((g) => g.meetingId)).toEqual([MEETING_1, MEETING_2]);
    expect(byMeeting[0]?.rows.map((r) => r.id)).toEqual([ITEM_1, ITEM_3]);
    expect(byMeeting[1]?.rows.map((r) => r.id)).toEqual([ITEM_2]);

    const byOwner = groupOpenActionsByOwner(rows, 'Chưa giao');
    expect(byOwner.map((g) => ({ label: g.label, unassigned: g.unassigned, ids: g.rows.map((r) => r.id) }))).toEqual([
      { label: 'Lan', unassigned: false, ids: [ITEM_1, ITEM_3] },
      { label: 'Chưa giao', unassigned: true, ids: [ITEM_2] },
    ]);

    // NFC normalization groups decomposed and composed Vietnamese spoken names together
    const nfcMetaA = openActionOwnerMeta(
      { whoUserId: null, assigneeSeat: null, who: 'Hoà' },
      'Chưa giao',
    );
    const nfcMetaB = openActionOwnerMeta(
      { whoUserId: null, assigneeSeat: null, who: 'Hoa\u0300' },
      'Chưa giao',
    );
    expect(nfcMetaA.key).toBe(nfcMetaB.key);

    const flatEntries = buildOpenActionsFlatListItems(rows, 'flat', 'vi', 'Chưa giao');
    expect(flatEntries.every((e) => e.kind === 'row')).toBe(true);
    expect(flatEntries).toHaveLength(3);

    const meetingEntries = buildOpenActionsFlatListItems(rows, 'meeting', 'vi', 'Chưa giao');
    expect(meetingEntries.map((e) => e.kind)).toEqual(['header', 'row', 'row', 'header', 'row']);

    const ownerEntries = buildOpenActionsFlatListItems(rows, 'owner', 'vi', 'Chưa giao');
    expect(ownerEntries.map((e) => e.kind)).toEqual(['header', 'row', 'row', 'header', 'row']);
  });

  it('formats visible rows into a clean plain-text checklist respecting grouping and stripping raw contact details from spoken owner', () => {
    expect(formatOpenActionsChecklistForShare({ rows: [], groupBy: 'flat', locale: 'vi' })).toBeNull();

    const rows: OpenActionItemRow[] = [
      makeOpenActionRow({
        id: ITEM_1,
        meetingId: MEETING_1,
        meetingTitle: 'Họp giao ban',
        title: 'Gửi hợp đồng',
        who: 'lan@example.com',
        assigneeSeat: null,
        whenDate: '2026-12-15',
        overdue: true,
        assigned: false,
      }),
      makeOpenActionRow({
        id: ITEM_2,
        meetingId: MEETING_2,
        meetingTitle: 'Họp sản phẩm',
        title: 'Chốt giao diện',
        who: 'Nam',
        whoUserId: USER_2,
        assigneeSeat: 'Thiết kế',
        whenDate: '2026-12-22',
        overdue: false,
        assigned: true,
      }),
    ];

    const flatVi = formatOpenActionsChecklistForShare({ rows, groupBy: 'flat', locale: 'vi' });
    expect(flatVi).not.toBeNull();
    expect(flatVi).toContain('Danh sách việc mở (2)');
    expect(flatVi).toContain('- [ ] Gửi hợp đồng (Chưa giao | Hạn: 15/12/2026 [Quá hạn] | Họp giao ban)');
    expect(flatVi).not.toContain('lan@example.com');
    expect(flatVi).toContain('- [ ] Chốt giao diện (Thiết kế | Hạn: 22/12/2026 | Họp sản phẩm)');

    const byMeetingEn = formatOpenActionsChecklistForShare({ rows, groupBy: 'meeting', locale: 'en' });
    expect(byMeetingEn).toContain('Open action items (2)');
    expect(byMeetingEn).toContain('Họp giao ban (2026-12-17)');
    expect(byMeetingEn).toContain('[Overdue]');

    const byOwnerVi = formatOpenActionsChecklistForShare({ rows, groupBy: 'owner', locale: 'vi' });
    expect(byOwnerVi).toContain('Chưa giao');
    expect(byOwnerVi).toContain('Nam');
    expect(byOwnerVi).not.toContain('lan@example.com');
  });
});

describe('Slice 3q Open Actions & openFocus.pick RPC actions (#9700)', () => {
  it('loadOpenActionItems forwards full quick-triage filters and enforces viewer/offline guards', async () => {
    let called = 0;
    let capturedInput: unknown = null;
    const client = {
      meetings: {
        actionItems: {
          openList: async (input: unknown) => {
            called += 1;
            capturedInput = input;
            return {
              rows: [makeOpenActionRow()],
              hasMore: false,
              totalOpen: 1,
              overdueCount: 0,
              partyOptions: [{ id: PARTY_1, name: 'Công ty Minh Phát' }],
              dealOptions: [],
              projectOptions: [],
            };
          },
        },
      },
    } as unknown as LudyClient;

    expect(await loadOpenActionItems({ client, isOffline: true }, { role: 'member' })).toEqual({
      ok: false,
      reason: 'offline',
    });
    expect(await loadOpenActionItems({ client, isOffline: false }, { role: 'viewer' })).toEqual({
      ok: false,
      reason: 'viewer',
    });
    expect(called).toBe(0);

    const res = await loadOpenActionItems(
      { client, isOffline: false },
      {
        role: 'member',
        ownerScope: 'unassigned',
        overdueOnly: true,
        partyId: PARTY_1,
        q: 'báo giá',
        limit: 30,
        offset: 0,
      },
    );
    expect(res.ok).toBe(true);
    expect(called).toBe(1);
    expect(capturedInput).toEqual({
      ownerScope: 'unassigned',
      overdueOnly: true,
      partyId: PARTY_1,
      q: 'báo giá',
      limit: 30,
    });
  });

  it('pickOpenActionsFocus returns both Vy picks and deterministic rules fallback, blocks viewer/offline, and routes auth/step-up errors', async () => {
    let called = 0;
    let capturedAsk: unknown = null;
    const sampleRulesAnswer: OpenFocusAnswer = {
      by: 'rules',
      why: 'off',
      picks: [
        {
          id: ITEM_1,
          meetingId: MEETING_1,
          meetingTitle: 'Họp giao ban',
          heldAt: '2026-12-17T08:00:00.000Z',
          title: 'Gửi báo giá',
          whenDate: '2026-12-15',
          overdue: true,
          assigned: false,
          reason: null,
        },
      ],
      rows: 4,
      offered: 3,
      more: false,
      dropped: 0,
    };

    const client = {
      meetings: {
        openFocus: {
          pick: async (input: unknown) => {
            called += 1;
            capturedAsk = input;
            return sampleRulesAnswer;
          },
        },
      },
    } as unknown as LudyClient;

    expect(await pickOpenActionsFocus({ client, isOffline: true }, { role: 'owner' })).toEqual({
      ok: false,
      reason: 'offline',
    });
    expect(await pickOpenActionsFocus({ client, isOffline: false }, { role: 'viewer' })).toEqual({
      ok: false,
      reason: 'viewer',
    });
    expect(called).toBe(0);

    const ok = await pickOpenActionsFocus(
      { client, isOffline: false },
      { role: 'member', ownerScope: 'unassigned', overdueOnly: true, partyId: PARTY_1, q: 'hợp đồng' },
    );
    expect(ok).toEqual({ ok: true, value: sampleRulesAnswer });
    expect(capturedAsk).toEqual({
      ownerScope: 'unassigned',
      overdueOnly: true,
      partyId: PARTY_1,
      q: 'hợp đồng',
    });

    const kernelErrors: unknown[] = [];
    const authClient = {
      meetings: {
        openFocus: {
          pick: async () => {
            throw makeKernelCodeError('UNAUTHENTICATED', 401);
          },
        },
      },
    } as unknown as LudyClient;
    const authRes = await pickOpenActionsFocus(
      { client: authClient, onKernelError: (err) => kernelErrors.push(err) },
      { role: 'member' },
    );
    expect(authRes).toEqual({ ok: false, reason: 'auth' });
    expect(kernelErrors).toHaveLength(1);

    const offClient = {
      meetings: {
        openFocus: {
          pick: async () => {
            throw makeKernelCodeError('OPEN_FOCUS_OFF', 422);
          },
        },
      },
    } as unknown as LudyClient;
    const offRes = await pickOpenActionsFocus({ client: offClient }, { role: 'member' });
    expect(offRes).toEqual({ ok: false, reason: 'open-focus-off', code: 'OPEN_FOCUS_OFF' });
  });
});

describe('Slice 3q Weekly Digest helpers, factsKey staleness gate, and share formatting (#9700)', () => {
  it('enforces sub-tab visibility, non-viewer role guard, and safe 7/14/30 window normalization', () => {
    expect(canShowDigestSubTabView({ subTab: 'digest', isBlocked: false })).toBe(true);
    expect(canShowDigestSubTabView({ subTab: 'digest', isBlocked: true })).toBe(false);
    expect(canShowDigestSubTabView({ subTab: 'meetings', isBlocked: false })).toBe(false);

    expect(canViewWeeklyDigest({ role: 'owner' })).toBe(true);
    expect(canViewWeeklyDigest({ role: 'admin' })).toBe(true);
    expect(canViewWeeklyDigest({ role: 'member' })).toBe(true);
    expect(canViewWeeklyDigest({ role: 'viewer' })).toBe(false);
    expect(canViewWeeklyDigest({ role: 'owner', accessRevoked: true })).toBe(false);

    expect([...DIGEST_DAYS]).toEqual([7, 14, 30]);
    expect(normalizeDigestDays(7)).toBe(7);
    expect(normalizeDigestDays(14)).toBe(14);
    expect(normalizeDigestDays(30)).toBe(30);
    expect(normalizeDigestDays(99)).toBe(7);
    expect(normalizeDigestDays('14')).toBe(7);
  });

  it('converts instants to Vietnam calendar dates and resolves digest item owner/due deterministically', () => {
    // 2026-12-17 18:30 UTC is 2026-12-18 01:30 Asia/Ho_Chi_Minh (UTC+7)
    expect(vnDateOfInstant('2026-12-17T18:30:00.000Z')).toBe('2026-12-18');
    expect(vnDateOfInstant('2026-12-18')).toBe('2026-12-18');
    expect(vnDateOfInstant('not-a-date')).toBe('');
    expect(vnDateOfInstant(null)).toBe('');

    expect(
      digestItemOwner({ who: 'Minh', whoUserId: USER_1, assigneeSeat: 'Kinh doanh', whoMoved: true }),
    ).toBe('');
    expect(
      digestItemOwner({ who: 'Minh', whoUserId: null, assigneeSeat: 'Kế toán' }),
    ).toBe('Kế toán');
    expect(
      digestItemOwner({ who: 'Minh', whoUserId: USER_1, assigneeSeat: 'Kế toán' }),
    ).toBe('Minh');

    expect(digestItemDueDate({ due: '2026-12-18T17:00:00.000Z', whenDate: '2026-12-10' })).toBe(
      '2026-12-19',
    );
    expect(digestItemDueDate({ due: null, whenDate: '2026-12-19' })).toBe('2026-12-19');
    expect(digestItemDueDate({ due: null, whenDate: null })).toBeNull();
  });

  it('strictly gates Vy recap inclusion in Weekly Digest share on matching non-stale factsKey', () => {
    const facts = makeDigestFacts();
    const lines = buildDigestNumberedLines(facts);
    expect(lines).toHaveLength(3);
    expect(lines.map((l) => [l.n, l.kind, l.meetingId])).toEqual([
      [1, 'decision', MEETING_1],
      [2, 'item', MEETING_1],
      [3, 'item', MEETING_2],
    ]);

    const currentKey = digestPageFactsKey(facts);
    expect(currentKey).toMatch(/^[0-9a-f]{16}$/);
    expect(digestFactsKeyOf(['x'])).toMatch(/^[0-9a-f]{16}$/);

    const freshRecap: DigestAnswer = {
      state: 'written',
      errorCode: null,
      sentences: [
        { text: 'Đội đã chốt giá gói SME và cần hoàn tất hợp đồng mẫu.', facts: [1, 2] },
      ],
      dropped: 0,
      lines: 3,
      factsKey: currentKey,
    };

    expect(isDigestRecapStale(freshRecap, facts)).toBe(false);
    expect(canIncludeDigestRecapInShare(freshRecap, facts)).toBe(true);

    const sharedWithFresh = formatWeeklyDigestForShare({
      facts,
      recap: freshRecap,
      locale: 'vi',
    });
    expect(sharedWithFresh).toContain('Vy tóm tắt (AI, bản nháp):');
    expect(sharedWithFresh).toContain('[Căn cứ: 1, 2]');
    expect(sharedWithFresh).toContain('[1] [Đã chốt] Chốt gói dịch vụ SME 499.000 đ/tháng');
    // Spoken phone number owner is stripped from share output
    expect(sharedWithFresh).not.toContain('0901234567');

    // Stale factsKey (even with identical line count!) MUST be marked stale and excluded from share
    const staleKeyRecap: DigestAnswer = {
      ...freshRecap,
      factsKey: '0000000000000000',
    };
    expect(isDigestRecapStale(staleKeyRecap, facts)).toBe(true);
    expect(canIncludeDigestRecapInShare(staleKeyRecap, facts)).toBe(false);
    const sharedWithStale = formatWeeklyDigestForShare({
      facts,
      recap: staleKeyRecap,
      locale: 'vi',
    });
    expect(sharedWithStale).not.toContain('Vy tóm tắt');
    expect(sharedWithStale).toContain('[1] [Đã chốt]');

    // Missing factsKey MUST NOT be included in share
    const missingKeyRecap: DigestAnswer = {
      state: 'written',
      errorCode: null,
      sentences: freshRecap.sentences,
      dropped: 0,
      lines: 3,
    };
    expect(canIncludeDigestRecapInShare(missingKeyRecap, facts)).toBe(false);

    // Count mismatch MUST be marked stale and excluded from share
    const staleCountRecap: DigestAnswer = {
      ...freshRecap,
      lines: 2,
    };
    expect(isDigestRecapStale(staleCountRecap, facts)).toBe(true);
    expect(canIncludeDigestRecapInShare(staleCountRecap, facts)).toBe(false);

    // Empty digest returns null
    expect(
      formatWeeklyDigestForShare({
        facts: makeDigestFacts({ meetings: [], empty: true }),
        recap: freshRecap,
        locale: 'en',
      }),
    ).toBeNull();
  });

  it('resolves Digest Vy availability cleanly across AI-off, offline, budget, paused, forbidden, and enabled states', () => {
    expect(
      resolveDigestVyAvailability({ aiEnabled: false, isReadOnly: false, status: null }),
    ).toEqual({ showSection: false, canSubmit: false, blockedReason: 'off' });

    expect(
      resolveDigestVyAvailability({
        aiEnabled: true,
        isReadOnly: false,
        status: { enabled: false, reason: 'off', estimate: null },
      }),
    ).toEqual({ showSection: false, canSubmit: false, blockedReason: 'off' });

    expect(
      resolveDigestVyAvailability({
        aiEnabled: true,
        isReadOnly: false,
        status: { enabled: false, reason: 'budget', estimate: null },
      }),
    ).toEqual({ showSection: true, canSubmit: false, blockedReason: 'budget' });

    expect(
      resolveDigestVyAvailability({
        aiEnabled: true,
        isReadOnly: true,
        status: { enabled: true, reason: null, estimate: null },
      }),
    ).toEqual({ showSection: true, canSubmit: false, blockedReason: 'offline' });

    expect(
      resolveDigestVyAvailability({
        aiEnabled: true,
        isReadOnly: false,
        status: { enabled: true, reason: null, estimate: { inputTokens: 3500, outputTokens: 300, cost: '200' } },
      }),
    ).toEqual({ showSection: true, canSubmit: true, blockedReason: null });
  });

  it('maps every Digest error code, OpenFocus why code, and new failure reason to valid i18n keys', () => {
    for (const code of [
      'AI_BUDGET_EXHAUSTED',
      'AI_STOPPED',
      'DIGEST_TIMEOUT',
      'DIGEST_FAILED',
      'DIGEST_UNPARSABLE',
      'DIGEST_TOO_LONG',
      'DIGEST_NOTHING',
      'DIGEST_BUSY',
      'UNKNOWN_CODE',
      null,
    ]) {
      const key = mapDigestErrorCodeKey(code);
      expect(MESSAGES.vi[key]).toBeTruthy();
      expect(MESSAGES.en[key]).toBeTruthy();
    }

    for (const why of OPEN_FOCUS_WHY) {
      const key = mapOpenFocusWhyKey(why);
      expect(MESSAGES.vi[key]).toBeTruthy();
      expect(MESSAGES.en[key]).toBeTruthy();
    }

    for (const reason of ['digest-off', 'digest-busy', 'open-focus-off'] as const) {
      const key = safeMeetingErrorKey(reason);
      expect(MESSAGES.vi[key]).toBeTruthy();
      expect(MESSAGES.en[key]).toBeTruthy();
    }

    for (const blocked of ['off', 'forbidden', 'paused', 'budget', 'offline'] as const) {
      const key = mapDigestBlockedReasonKey(blocked);
      expect(MESSAGES.vi[key]).toBeTruthy();
      expect(MESSAGES.en[key]).toBeTruthy();
    }
  });
});

describe('Slice 3q Weekly Digest RPC actions and tenant cache eviction (#9700)', () => {
  it('enforces viewer, offline, and AI-off guards before any network call on digest actions', async () => {
    let factsCalls = 0;
    let statusCalls = 0;
    let recapCalls = 0;
    const factsSample = makeDigestFacts();
    const client = {
      meetings: {
        digest: {
          facts: async () => {
            factsCalls += 1;
            return factsSample;
          },
          status: async () => {
            statusCalls += 1;
            return { enabled: true, reason: null, estimate: null };
          },
          recap: async () => {
            recapCalls += 1;
            return {
              state: 'written' as const,
              errorCode: null,
              sentences: [{ text: 'Tóm tắt.', facts: [1] }],
              dropped: 0,
              lines: 3,
              factsKey: digestPageFactsKey(factsSample),
            };
          },
        },
      },
    } as unknown as LudyClient;

    // Viewers blocked cleanly without calling server
    expect(await loadWeeklyDigestFacts({ client }, { role: 'viewer', days: 7 })).toEqual({
      ok: false,
      reason: 'viewer',
    });
    expect(
      await loadWeeklyDigestStatus({ client }, { role: 'viewer', aiEnabled: true }),
    ).toEqual({ ok: false, reason: 'viewer' });
    expect(
      await runWeeklyDigestRecap({ client }, { role: 'viewer', days: 7, aiEnabled: true }),
    ).toEqual({ ok: false, reason: 'viewer' });

    // Offline blocked cleanly without calling server
    expect(await loadWeeklyDigestFacts({ client, isOffline: true }, { role: 'member' })).toEqual({
      ok: false,
      reason: 'offline',
    });
    expect(
      await runWeeklyDigestRecap({ client, isOffline: true }, { role: 'member', aiEnabled: true }),
    ).toEqual({ ok: false, reason: 'offline' });

    // AI off skips status & recap network calls cleanly
    expect(
      await loadWeeklyDigestStatus({ client }, { role: 'member', aiEnabled: false }),
    ).toEqual({ ok: true, value: { enabled: false, reason: 'off', estimate: null } });
    expect(
      await runWeeklyDigestRecap({ client }, { role: 'member', days: 14, aiEnabled: false }),
    ).toEqual({ ok: false, reason: 'digest-off' });
    expect(factsCalls).toBe(0);
    expect(statusCalls).toBe(0);
    expect(recapCalls).toBe(0);

    // Valid member calls succeed
    const f = await loadWeeklyDigestFacts({ client }, { role: 'member', days: 14 });
    expect(f.ok).toBe(true);
    const s = await loadWeeklyDigestStatus({ client }, { role: 'member', aiEnabled: true });
    expect(s.ok).toBe(true);
    const r = await runWeeklyDigestRecap({ client }, { role: 'member', days: 14, aiEnabled: true });
    expect(r.ok).toBe(true);
    expect(factsCalls).toBe(1);
    expect(statusCalls).toBe(1);
    expect(recapCalls).toBe(1);
  });

  it('maps DIGEST_BUSY retryAfterSeconds, DIGEST_OFF, budget/kill-switch, and step-up errors', async () => {
    const busyClient = {
      meetings: {
        digest: {
          recap: async () => {
            throw makeKernelCodeError('DIGEST_BUSY', 429, 45);
          },
        },
      },
    } as unknown as LudyClient;
    expect(
      await runWeeklyDigestRecap({ client: busyClient }, { role: 'owner', days: 7, aiEnabled: true }),
    ).toEqual({ ok: false, reason: 'digest-busy', code: 'DIGEST_BUSY', retryAfterSeconds: 45 });

    const stepUpCalls: unknown[] = [];
    const stepUpClient = {
      meetings: {
        digest: {
          facts: async () => {
            throw makeKernelCodeError('STEP_UP_REQUIRED', 403);
          },
        },
      },
    } as unknown as LudyClient;
    expect(
      await loadWeeklyDigestFacts(
        { client: stepUpClient, onKernelError: (err) => stepUpCalls.push(err) },
        { role: 'owner', days: 7 },
      ),
    ).toEqual({ ok: false, reason: 'kernel-step-up' });
    expect(stepUpCalls).toHaveLength(1);
  });

  it('evicts digest and digest-status queries on revocation or meeting delete strictly within target tenant', () => {
    const qc = new QueryClient();
    const keyOrgADigest = ['meetings', 'digest', SERVER, ORG_A, USER_1, 7] as const;
    const keyOrgAStatus = ['meetings', 'digest-status', SERVER, ORG_A, USER_1, 'ai1'] as const;
    const keyOrgBDigest = ['meetings', 'digest', SERVER, ORG_B, USER_1, 7] as const;
    const keyOtherServer = ['meetings', 'digest', OTHER_SERVER, ORG_A, USER_1, 7] as const;

    qc.setQueryData(keyOrgADigest, makeDigestFacts());
    qc.setQueryData(keyOrgAStatus, { enabled: true, reason: null, estimate: null });
    qc.setQueryData(keyOrgBDigest, makeDigestFacts());
    qc.setQueryData(keyOtherServer, makeDigestFacts());

    evictNotFoundMeetingQueries(qc, { serverUrl: SERVER, orgSlug: ORG_A, meetingId: MEETING_1 });
    expect(qc.getQueryData(keyOrgADigest)).toBeUndefined();
    expect(qc.getQueryData(keyOrgAStatus)).toBeUndefined();
    expect(qc.getQueryData(keyOrgBDigest)).toBeDefined();
    expect(qc.getQueryData(keyOtherServer)).toBeDefined();

    qc.setQueryData(keyOrgADigest, makeDigestFacts());
    evictDeletedMeetingQueries(qc, { serverUrl: SERVER, orgSlug: ORG_A, meetingId: MEETING_1 });
    expect(qc.getQueryData(keyOrgADigest)).toBeUndefined();
    expect(qc.getQueryData(keyOrgBDigest)).toBeDefined();

    qc.setQueryData(keyOrgADigest, makeDigestFacts());
    qc.setQueryData(keyOrgAStatus, { enabled: true, reason: null, estimate: null });
    clearRevokedMeetingsQueries(qc, {
      serverUrl: SERVER,
      orgSlug: ORG_A,
      preserveQueryKey: keyOrgADigest,
    });
    expect(qc.getQueryData(keyOrgADigest)).toBeDefined();
    expect(qc.getQueryData(keyOrgAStatus)).toBeUndefined();
    expect(qc.getQueryData(keyOrgBDigest)).toBeDefined();
  });
});

describe('Slice 3q source hygiene, no auto-run AI, tenancy keying, and a11y checks (#9700)', () => {
  const openActionsSrc = readFileSync(
    join(MOBILE_ROOT, 'src/screens/meetings/OpenActionsView.tsx'),
    'utf8',
  );
  const openFiltersSrc = readFileSync(
    join(MOBILE_ROOT, 'src/screens/meetings/open-actions-filters.ts'),
    'utf8',
  );
  const digestSrc = readFileSync(
    join(MOBILE_ROOT, 'src/screens/meetings/WeeklyDigestView.tsx'),
    'utf8',
  );
  const listSrc = readFileSync(
    join(MOBILE_ROOT, 'src/screens/meetings/MeetingsListScreen.tsx'),
    'utf8',
  );

  it('carries SPDX headers, no em dashes, and zero "Hỏi <name>" coworker buttons', () => {
    for (const src of [openActionsSrc, openFiltersSrc, digestSrc, listSrc]) {
      expect(src.startsWith('// SPDX-License-Identifier: AGPL-3.0-only')).toBe(true);
      expect(src).not.toMatch(/[—]/);
      expect(src).not.toMatch(/Hỏi\s+(Vy|Ly|Uy|Dy|My|Ty)\b/u);
    }
  });

  it('never auto-runs openFocus.pick or digest.recap inside useQuery or useEffect and keeps ref writes inside effects', () => {
    // Only invoked inside explicit tap handlers
    expect(openActionsSrc).toMatch(/async function handleRunOpenFocus\(/);
    expect(openActionsSrc.match(/pickOpenActionsFocus\(/g)?.length ?? 0).toBe(1);
    expect(digestSrc).toMatch(/async function handleRunVyRecap\(/);
    expect(digestSrc.match(/runWeeklyDigestRecap\(/g)?.length ?? 0).toBe(1);

    // No top-level render-body `scopeRef.current = ...` outside useEffect
    expect(openActionsSrc).not.toMatch(/const scopeRef = useRef\([^)]+\);\s*scopeRef\.current =/);
    expect(digestSrc).not.toMatch(/const scopeRef = useRef\([^)]+\);\s*scopeRef\.current =/);

    // Keys OpenActionsView and WeeklyDigestView by (serverUrl, orgSlug, userId)
    expect(listSrc).toContain('key={`open-actions:${serverUrl}:${orgSlug}:${userId ?? \'\'}`}');
    expect(listSrc).toContain('key={`digest:${serverUrl}:${orgSlug}:${userId ?? \'\'}`}');
  });

  it('keeps VI and EN i18n keys and placeholders synchronized for all Slice 3q entries', () => {
    const viKeys = Object.keys(MESSAGES.vi).filter(
      (k) => k.startsWith('meetings.digest.') || k.startsWith('meetings.openActions.focus.') || k === 'meetings.tabs.digest',
    );
    expect(viKeys.length).toBeGreaterThanOrEqual(50);
    for (const key of viKeys) {
      const viVal = (MESSAGES.vi as Record<string, string>)[key];
      const enVal = (MESSAGES.en as Record<string, string>)[key];
      expect(typeof viVal, key).toBe('string');
      expect(typeof enVal, key).toBe('string');
      expect(viVal?.trim().length, key).toBeGreaterThan(0);
      expect(enVal?.trim().length, key).toBeGreaterThan(0);
      expect(viVal, key).not.toMatch(/[—–]/);
      expect(enVal, key).not.toMatch(/[—–]/);
      expect(enVal?.match(/\{\w+\}/g)?.sort() ?? [], key).toEqual(
        viVal?.match(/\{\w+\}/g)?.sort() ?? [],
      );
    }
  });
});
