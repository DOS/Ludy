// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for #11358 hardening of meeting-results-workbench pure helpers:
// invisible/format-char stripping + Unicode NFC normalization, embedded & invisible-split
// UUID scrubbing, runtime resilience & unknown-bucket fallbacks, case-insensitive
// active-edit retention, and scoped dismissed-draft taint gating.
import { describe, expect, it } from 'vitest';
import type { ActionItemView, MeetingResults } from '@ludy/kernel-contract';
import {
  buildResultsMinutesPlainText,
  filterActionItems,
  formatActionChecklistPlainText,
  isActionItemAssigned,
  isActionItemMine,
  isActionItemOverdue,
  isActionItemPending,
  isValidIsoDay,
  matchesActionItemBucket,
  resolveActionItemAssignee,
  selectCopyableChecklistItems,
  summarizeActionItems,
  type ActionItemMemberLike,
  type ActionItemTriageBucket,
  type BuildResultsMinutesPlainTextInput,
  type FilterActionItemsOptions,
  type FormatActionChecklistOptions,
} from '../src/lib/meeting-results-workbench.ts';

const UUID_LAN = '22222222-2222-4222-8222-222222222222';
const UUID_NAM = '33333333-3333-4333-8333-333333333333';
const UUID_ITEM = 'aabbccdd-1111-4111-8111-111111111111';
const UUID_ITEM_UPPER = UUID_ITEM.toUpperCase();
const UUID_LEAK = '99999999-aaaa-4999-8999-999999999999';
const UUID_LEAK_2 = '77777777-bbbb-4777-8777-777777777777';

const MEMBERS: readonly ActionItemMemberLike[] = [
  { userId: UUID_LAN, displayName: 'Chị Lan', email: 'lan@example.com' },
  { userId: UUID_NAM, displayName: null, email: 'nam@example.com' },
];

const makeItem = (id: string, over: Partial<ActionItemView> = {}): ActionItemView => ({
  id,
  updatedAt: '2026-12-21T08:00:00.000Z',
  stage: 'published',
  status: 'suggested',
  title: 'Gửi báo giá cho khách A',
  who: 'Lan',
  whoUserId: UUID_LAN,
  when: 'Thứ Sáu',
  whenDate: '2026-12-25',
  transcriptSeconds: 45,
  flags: [],
  tainted: false,
  taskId: null,
  positions: [],
  clean: false,
  suggestion: null,
  ...over,
});

const makeResult = (
  stage: 'draft' | 'published',
  summary: string,
  decisions: string[] = [],
  tainted = false,
): NonNullable<MeetingResults['published']> => ({
  id: `res-${stage}`,
  updatedAt: '2026-12-21T08:00:00.000Z',
  feature: 'manual',
  stage,
  summary,
  decisions,
  tainted,
});

describe('meeting-results-workbench hardening (#11358)', () => {
  describe('1. Invisible/format-char stripping & Unicode NFC normalization', () => {
    const INVISIBLE_SAMPLES = [
      '\u00AD\u200B\u200C\u200D\u2060\uFEFF',
      '\u2800\u3164\uFFA0',
      '\u034F\u115F\u1160\u17B4\u17B5\u180E',
      '\u061C\u200E\u200F\u202A\u202E\u2066\u2069',
      '\u0000\u0007\u001B\u007F\u009F\u200B\u2800   ',
    ];

    it('treats invisible-only titles, summaries, and decisions as empty', () => {
      for (const invisible of INVISIBLE_SAMPLES) {
        const ghostItem = makeItem('ghost', { title: invisible, who: 'Lan', whoUserId: UUID_LAN });
        expect(selectCopyableChecklistItems([ghostItem])).toEqual([]);
        expect(formatActionChecklistPlainText([ghostItem], { language: 'vi', members: MEMBERS })).toBe('');
        expect(
          buildResultsMinutesPlainText({
            title: 'Họp tuần',
            language: 'vi',
            isRecorder: false,
            published: makeResult('published', invisible, [invisible, `${invisible}\n${invisible}`]),
            draft: null,
            items: [ghostItem],
            members: MEMBERS,
          }),
        ).toBe('');
      }

      // Multiline summary made of invisible fillers across multiple lines is treated as empty.
      expect(
        buildResultsMinutesPlainText({
          title: 'Họp tuần',
          language: 'vi',
          isRecorder: true,
          published: null,
          draft: makeResult('draft', '\u200B\r\n\u2800\n\u3164\uFFA0', ['\u00AD\u2060']),
          items: [makeItem('d-ghost', { stage: 'draft', title: '\u200C\u200D\u3164' })],
          members: MEMBERS,
        }),
      ).toBe('');
    });

    it('normalizes Vietnamese NFD text to NFC and strips embedded zero-width/filler characters', () => {
      const nfdTitle = 'Gu\u031B\u0309i\u200B ba\u0301o\u00AD gia\u0301\u2800 kha\u0301ch A';
      const nfdWho = 'Chi\u0323\u200C Lan\u3164';
      const nfdWhen = 'Thu\u031B\u0301\u2060 Sa\u0301u\uFFA0';
      const nfdMeetingTitle = 'Ho\u0323p\u200D tua\u0302\u0300n';
      const nfdSummary = '\u2800\nTho\u0302\u0301ng nha\u0302\u0301t gia\u0301\u200B.\r\n\u3164\nGiao ha\u0300ng tua\u0302\u0300n sau.\n\u200B';
      const nfdDecision = 'Cho\u0302\u0301t\u00AD go\u0301i chua\u0302\u0309n';

      const item = makeItem('nfd-1', {
        title: nfdTitle,
        who: nfdWho,
        whoUserId: null,
        when: nfdWhen,
        whenDate: null,
      });

      const resolvedWho = resolveActionItemAssignee(item, []);
      expect(resolvedWho).toBe('Chị Lan');
      expect(resolvedWho).toBe(resolvedWho.normalize('NFC'));

      const checklist = formatActionChecklistPlainText([item], { language: 'vi' });
      expect(checklist).toBe('- [ ] Gửi báo giá khách A (Chị Lan · Hạn Thứ Sáu)');
      expect(checklist).toBe(checklist.normalize('NFC'));
      expect(checklist).not.toMatch(/[\u00AD\u200B-\u200F\u2060\u2800\u3164\uFFA0\uFEFF]/u);

      const minutes = buildResultsMinutesPlainText({
        title: nfdMeetingTitle,
        language: 'vi',
        isRecorder: false,
        published: makeResult('published', nfdSummary, [nfdDecision, '\u2800\u200B']),
        draft: null,
        items: [item],
        members: [],
      });
      expect(minutes).toBe(minutes.normalize('NFC'));
      expect(minutes).toContain('Họp tuần');
      expect(minutes).toContain('Tóm tắt:\nThống nhất giá.\n\nGiao hàng tuần sau.');
      expect(minutes).toContain('Quyết định:\n1. Chốt gói chuẩn');
      expect(minutes).not.toContain('2.');
      expect(minutes).toContain('1. Gửi báo giá khách A (Chị Lan · Hạn: Thứ Sáu)');
      expect(minutes).not.toMatch(/[\u00AD\u200B-\u200F\u2060\u2800\u3164\uFFA0\uFEFF]/u);
    });
  });

  describe('2. Embedded, parenthesized, and invisible-split raw UUID scrubbing', () => {
    const SPLIT_UUID = '9999\u200B9999-aa\u2060aa-4999-\u00AD8999-9999\uFEFF99999999';

    it('scrubs standalone, embedded, parenthesized, email, and invisible-split UUIDs in assignee resolution', () => {
      // Embedded and parenthesized UUIDs in spoken name are removed cleanly.
      expect(resolveActionItemAssignee({ who: `Chị Lan (${UUID_LEAK})`, whoUserId: null }, [])).toBe('Chị Lan');
      expect(resolveActionItemAssignee({ who: `Chị Lan ( ${UUID_LEAK.toUpperCase()} )`, whoUserId: null }, [])).toBe('Chị Lan');
      expect(resolveActionItemAssignee({ who: `Chị Lan ${UUID_LEAK}`, whoUserId: null }, [])).toBe('Chị Lan');
      expect(resolveActionItemAssignee({ who: `(${UUID_LEAK})`, whoUserId: null }, [])).toBe('');
      expect(resolveActionItemAssignee({ who: SPLIT_UUID, whoUserId: null }, [])).toBe('');
      expect(resolveActionItemAssignee({ who: `Chị Lan (${SPLIT_UUID})`, whoUserId: null }, [])).toBe('Chị Lan');
      expect(resolveActionItemAssignee({ who: `${UUID_LEAK}@acme.vn`, whoUserId: null }, [])).toBe('');

      // Member displayName with embedded UUID is scrubbed; UUID-only displayName falls back to email.
      expect(
        resolveActionItemAssignee(
          { who: 'Fallback', whoUserId: UUID_LAN },
          [{ userId: UUID_LAN, displayName: `Chị Lan (${UUID_LAN})`, email: 'lan@example.com' }],
        ),
      ).toBe('Chị Lan');
      expect(
        resolveActionItemAssignee(
          { who: 'Fallback', whoUserId: UUID_LAN },
          [{ userId: UUID_LAN, displayName: `(${SPLIT_UUID})`, email: 'lan@example.com' }],
        ),
      ).toBe('lan@example.com');
      expect(
        resolveActionItemAssignee(
          { who: 'Fallback', whoUserId: UUID_LAN },
          [{ userId: UUID_LAN, displayName: SPLIT_UUID, email: `${UUID_LAN}@internal.local` }],
        ),
      ).toBe('Fallback');

      // Custom resolver returning embedded or invisible-split UUID is scrubbed or falls back.
      expect(
        resolveActionItemAssignee(
          { who: 'Lan', whoUserId: UUID_LAN },
          MEMBERS,
          () => `Anh Minh (${UUID_LEAK})`,
        ),
      ).toBe('Anh Minh');
      expect(
        resolveActionItemAssignee(
          { who: 'Lan', whoUserId: UUID_LAN },
          MEMBERS,
          () => `(${SPLIT_UUID})`,
        ),
      ).toBe('Chị Lan');
    });

    it('scrubs embedded and invisible-split UUIDs across checklist and minutes plain-text copy outputs', () => {
      const uuidOnlyItem = makeItem('uuid-only', {
        title: `(${SPLIT_UUID})`,
        who: 'Lan',
        whoUserId: UUID_LAN,
        when: UUID_LEAK,
        whenDate: null,
      });
      const embeddedItem = makeItem('emb-1', {
        title: `Gửi hợp đồng (${UUID_LEAK}) cho khách ${SPLIT_UUID}`,
        who: `Anh Sơn (${UUID_LEAK_2})`,
        whoUserId: null,
        when: `Thứ Sáu (${UUID_LEAK})`,
        whenDate: null,
      });
      const uuidOnlyDueItem = makeItem('emb-2', {
        title: 'Xác nhận thanh toán',
        who: `Chị Mai ${UUID_LEAK_2}`,
        whoUserId: null,
        when: `(${SPLIT_UUID})`,
        whenDate: null,
      });

      // UUID-only title is excluded so no empty `- [ ] ` bullet is emitted.
      expect(selectCopyableChecklistItems([uuidOnlyItem, embeddedItem, uuidOnlyDueItem]).map((i) => i.id)).toEqual([
        'emb-1',
        'emb-2',
      ]);

      const checklist = formatActionChecklistPlainText([uuidOnlyItem, embeddedItem, uuidOnlyDueItem], {
        language: 'vi',
        members: MEMBERS,
      });
      expect(checklist).toBe(
        [
          '- [ ] Gửi hợp đồng cho khách (Anh Sơn · Hạn Thứ Sáu)',
          '- [ ] Xác nhận thanh toán (Chị Mai)',
        ].join('\n'),
      );
      expect(checklist).not.toContain(UUID_LEAK);
      expect(checklist).not.toContain(UUID_LEAK_2);
      expect(checklist).not.toContain('99999999');

      // Minutes plain text scrubs meeting title, summary, decisions, item title, assignee, and due text.
      const minutes = buildResultsMinutesPlainText({
        title: `Họp chốt (${UUID_LEAK})`,
        language: 'vi',
        isRecorder: false,
        published: makeResult(
          'published',
          `Thống nhất với Lan (${UUID_LAN})\nMã nội bộ ${SPLIT_UUID}\nBắt đầu từ thứ Hai.`,
          [`Chốt báo giá (${UUID_LEAK_2})`, UUID_LEAK, `(${SPLIT_UUID})`],
        ),
        draft: null,
        items: [uuidOnlyItem, embeddedItem, uuidOnlyDueItem],
        members: MEMBERS,
      });
      expect(minutes).toContain('Họp chốt');
      expect(minutes).toContain('Tóm tắt:\nThống nhất với Lan\nMã nội bộ\nBắt đầu từ thứ Hai.');
      expect(minutes).toContain('Quyết định:\n1. Chốt báo giá');
      expect(minutes).not.toContain('2. 9999');
      expect(minutes).toContain('1. Gửi hợp đồng cho khách (Anh Sơn · Hạn: Thứ Sáu)');
      expect(minutes).toContain('2. Xác nhận thanh toán (Chị Mai)');
      expect(minutes).not.toContain(UUID_LAN);
      expect(minutes).not.toContain(UUID_LEAK);
      expect(minutes).not.toContain(UUID_LEAK_2);
      expect(minutes).not.toContain('99999999');

      // Published record containing only UUIDs yields empty string rather than heading-only output.
      expect(
        buildResultsMinutesPlainText({
          title: 'Họp tuần',
          language: 'vi',
          isRecorder: false,
          published: makeResult('published', `(${SPLIT_UUID})`, [UUID_LEAK]),
          draft: null,
          items: [uuidOnlyItem],
          members: MEMBERS,
        }),
      ).toBe('');
    });
  });

  describe('3. Runtime null/non-array/corrupt-item resilience & unknown-bucket fallback', () => {
    it('guards all exported functions against null, undefined, non-array, and corrupt elements without throwing', () => {
      const badValues: unknown[] = [null, undefined, 42, 'bad', true, []];
      for (const bad of badValues) {
        expect(isActionItemPending(bad as ActionItemView)).toBe(false);
        expect(isActionItemAssigned(bad as ActionItemView)).toBe(false);
        expect(isActionItemMine(bad as ActionItemView, UUID_LAN)).toBe(false);
        expect(isActionItemOverdue(bad as ActionItemView, '2026-12-21')).toBe(false);
        expect(matchesActionItemBucket(bad as ActionItemView, 'all', UUID_LAN, '2026-12-21')).toBe(false);
        expect(resolveActionItemAssignee(bad as ActionItemView, bad as ActionItemMemberLike[])).toBe('');
      }

      const emptyCounts = {
        all: 0,
        pending: 0,
        mine: 0,
        overdue: 0,
        assigned: 0,
        dismissed: 0,
        active: 0,
        assignedPercent: 0,
      };
      expect(summarizeActionItems(null as unknown as ActionItemView[], UUID_LAN, '2026-12-21')).toEqual(emptyCounts);
      expect(summarizeActionItems('bad' as unknown as ActionItemView[], UUID_LAN, '2026-12-21')).toEqual(emptyCounts);
      expect(filterActionItems(null as unknown as ActionItemView[], { bucket: 'all' })).toEqual([]);
      expect(filterActionItems([makeItem('a')], null as unknown as FilterActionItemsOptions)).toEqual([]);
      expect(selectCopyableChecklistItems(null as unknown as ActionItemView[])).toEqual([]);
      expect(
        selectCopyableChecklistItems([makeItem('a')], null as unknown as { isRecorder?: boolean }),
      ).toHaveLength(1);
      expect(formatActionChecklistPlainText(null as unknown as ActionItemView[])).toBe('');
      expect(
        formatActionChecklistPlainText([makeItem('a')], null as unknown as FormatActionChecklistOptions),
      ).toContain('Gửi báo giá cho khách A');
      expect(buildResultsMinutesPlainText(null as unknown as BuildResultsMinutesPlainTextInput)).toBe('');
      expect(buildResultsMinutesPlainText(undefined as unknown as BuildResultsMinutesPlainTextInput)).toBe('');

      // Corrupt elements inside items, members, and decisions arrays are skipped cleanly.
      const validItem = makeItem('ok-1', {
        status: 'suggested',
        whoUserId: UUID_LAN,
        whenDate: '2026-12-20',
      });
      const corruptItems = [null, undefined, 'x', 123, [], validItem] as unknown as ActionItemView[];
      const corruptMembers = [null, undefined, 'bad', { userId: 123 }, ...MEMBERS] as unknown as ActionItemMemberLike[];

      expect(summarizeActionItems(corruptItems, UUID_LAN, '2026-12-21')).toEqual({
        all: 1,
        pending: 1,
        mine: 1,
        overdue: 1,
        assigned: 0,
        dismissed: 0,
        active: 1,
        assignedPercent: 0,
      });

      // bucket === 'all' filters out corrupt entries when present, while keeping fast path for clean arrays.
      const filteredAll = filterActionItems(corruptItems, { bucket: 'all' });
      expect(filteredAll).toEqual([validItem]);
      const cleanList = [validItem];
      expect(filterActionItems(cleanList, { bucket: 'all' })).toBe(cleanList);

      expect(resolveActionItemAssignee(validItem, corruptMembers, 'not-a-fn' as unknown as (u: string, f: string) => string)).toBe(
        'Chị Lan',
      );
      expect(
        formatActionChecklistPlainText(corruptItems, {
          language: 'vi',
          members: corruptMembers,
          resolveMemberLabel: null as unknown as (u: string, f: string) => string,
        }),
      ).toBe('- [ ] Gửi báo giá cho khách A (Chị Lan · Hạn 20/12/2026)');

      const minutes = buildResultsMinutesPlainText({
        title: 'Họp kiểm thử',
        language: 'vi',
        isRecorder: false,
        published: {
          ...makeResult('published', 'Tóm tắt hợp lệ'),
          decisions: [null, 42, 'Chốt phương án'] as unknown as string[],
        },
        draft: null,
        items: corruptItems,
        members: corruptMembers,
        resolveMemberLabel: {} as unknown as (u: string, f: string) => string,
      });
      expect(minutes).toContain('Tóm tắt:\nTóm tắt hợp lệ');
      expect(minutes).toContain('Quyết định:\n1. Chốt phương án');
      expect(minutes).toContain('1. Gửi báo giá cho khách A (Chị Lan · Hạn: 20/12/2026)');

      // Non-array decisions on published/draft does not throw.
      expect(
        buildResultsMinutesPlainText({
          title: 'Họp kiểm thử',
          language: 'vi',
          isRecorder: false,
          published: {
            ...makeResult('published', 'Chỉ có tóm tắt'),
            decisions: null as unknown as string[],
          },
          draft: null,
          items: null as unknown as ActionItemView[],
          members: null as unknown as ActionItemMemberLike[],
        }),
      ).toContain('Chỉ có tóm tắt');
    });

    it('fails closed on unknown triage buckets and keeps strict Gregorian isValidIsoDay validation', () => {
      const item = makeItem(UUID_ITEM, { status: 'suggested', whoUserId: UUID_LAN, whenDate: '2026-12-20' });
      const unknownBucket = 'archived' as unknown as ActionItemTriageBucket;

      expect(matchesActionItemBucket(item, unknownBucket, UUID_LAN, '2026-12-21')).toBe(false);
      expect(filterActionItems([item], { bucket: unknownBucket, currentUserId: UUID_LAN, today: '2026-12-21' })).toEqual([]);
      expect(
        filterActionItems([item], {
          bucket: unknownBucket,
          editingItemIds: new Set([UUID_ITEM]),
        }),
      ).toEqual([]);

      // Strict Gregorian validation (including year >= 1) remains intact.
      expect(isValidIsoDay('0001-01-01')).toBe(true);
      expect(isValidIsoDay('0004-02-29')).toBe(true);
      expect(isValidIsoDay('2024-02-29')).toBe(true);
      expect(isValidIsoDay('0000-01-01')).toBe(false);
      expect(isValidIsoDay('2026-02-29')).toBe(false);
      expect(isValidIsoDay(' 2026-12-21 ')).toBe(false);
      expect(isValidIsoDay(null as unknown as string)).toBe(false);
    });
  });

  describe('4. Case-insensitive editingItemIds retention', () => {
    it('retains items whose UUID differs in case or surrounding whitespace across filter changes', () => {
      const editingItem = makeItem(`  ${UUID_ITEM_UPPER}  `, {
        status: 'suggested',
        whoUserId: UUID_NAM,
        whenDate: '2099-12-30',
      });
      const assignedItem = makeItem('other-assigned', {
        status: 'accepted',
        whoUserId: UUID_LAN,
        whenDate: '2099-12-30',
      });
      const blankIdItem = makeItem('   ', {
        status: 'suggested',
        whoUserId: UUID_NAM,
        whenDate: '2099-12-30',
      });

      const editingSet = new Set([` ${UUID_ITEM} `, '   ', '\u200B']);

      expect(
        filterActionItems([editingItem, assignedItem, blankIdItem], {
          bucket: 'assigned',
          currentUserId: UUID_LAN,
          editingItemIds: editingSet,
          today: '2026-12-21',
        }).map((i) => i.id),
      ).toEqual([`  ${UUID_ITEM_UPPER}  `, 'other-assigned']);

      expect(
        filterActionItems([editingItem, assignedItem, blankIdItem], {
          bucket: 'overdue',
          currentUserId: UUID_LAN,
          editingItemIds: new Set([UUID_ITEM_UPPER]),
          today: '2026-12-21',
        }).map((i) => i.id),
      ).toEqual([`  ${UUID_ITEM_UPPER}  `]);

      // Non-Set runtime value in editingItemIds does not throw.
      expect(
        filterActionItems([editingItem, assignedItem], {
          bucket: 'assigned',
          editingItemIds: [UUID_ITEM] as unknown as ReadonlySet<string>,
        }).map((i) => i.id),
      ).toEqual(['other-assigned']);
    });
  });

  describe('5. Scoped active-draft taint gate in buildResultsMinutesPlainText', () => {
    it('allows copying clean reviewed draft minutes when only dismissed draft items are tainted', () => {
      const cleanDraft = makeResult('draft', 'Bản nháp đã rà soát.', ['Chốt lịch giao hàng'], false);
      const cleanDraftItem = makeItem('d-clean', {
        stage: 'draft',
        status: 'suggested',
        tainted: false,
        title: 'Gửi xác nhận đơn hàng',
      });
      const dismissedTaintedDraft = makeItem('d-dismissed', {
        stage: 'draft',
        status: 'dismissed',
        tainted: true,
        title: 'Đề xuất AI đã bỏ qua',
      });

      const minutes = buildResultsMinutesPlainText({
        title: 'Họp giao ban',
        language: 'vi',
        isRecorder: true,
        published: null,
        draft: cleanDraft,
        items: [cleanDraftItem, dismissedTaintedDraft],
        members: MEMBERS,
      });

      expect(minutes).toContain('Họp giao ban (Bản nháp)');
      expect(minutes).toContain('Bản nháp đã rà soát.');
      expect(minutes).toContain('1. Gửi xác nhận đơn hàng');
      expect(minutes).not.toContain('Đề xuất AI đã bỏ qua');

      // Also works when only clean draft summary exists and all draft items are dismissed tainted items.
      const summaryOnlyMinutes = buildResultsMinutesPlainText({
        title: 'Họp giao ban',
        language: 'vi',
        isRecorder: true,
        published: null,
        draft: cleanDraft,
        items: [dismissedTaintedDraft],
        members: MEMBERS,
      });
      expect(summaryOnlyMinutes).toContain('Bản nháp đã rà soát.');
    });

    it('still fails closed on tainted draft summary or any active tainted draft item (including blank/invisible title)', () => {
      const cleanDraft = makeResult('draft', 'Bản nháp sạch.', [], false);
      const taintedDraft = makeResult('draft', 'Vy viết chưa duyệt.', [], true);
      const dismissedTainted = makeItem('d-dis', {
        stage: 'draft',
        status: 'dismissed',
        tainted: true,
        title: 'Đã bỏ qua',
      });

      // Tainted draft summary blocks even when all draft items are dismissed.
      expect(
        buildResultsMinutesPlainText({
          title: 'Họp tuần',
          language: 'vi',
          isRecorder: true,
          published: null,
          draft: taintedDraft,
          items: [dismissedTainted],
          members: MEMBERS,
        }),
      ).toBe('');

      // Active tainted draft item with blank or invisible-only title still blocks copying.
      for (const blankTitle of ['   ', '\u200B\u2800', UUID_LEAK]) {
        expect(
          buildResultsMinutesPlainText({
            title: 'Họp tuần',
            language: 'vi',
            isRecorder: true,
            published: null,
            draft: cleanDraft,
            items: [
              makeItem('d-active-blank', {
                stage: 'draft',
                status: 'suggested',
                tainted: true,
                title: blankTitle,
              }),
            ],
            members: MEMBERS,
          }),
        ).toBe('');
      }

      // Active accepted tainted draft item also blocks copying.
      expect(
        buildResultsMinutesPlainText({
          title: 'Họp tuần',
          language: 'vi',
          isRecorder: true,
          published: null,
          draft: cleanDraft,
          items: [
            makeItem('d-active-accepted', {
              stage: 'draft',
              status: 'accepted',
              tainted: true,
              title: 'Đầu việc nháp chưa duyệt',
            }),
          ],
          members: MEMBERS,
        }),
      ).toBe('');
    });
  });
});
