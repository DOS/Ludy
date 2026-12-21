// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import type { ConversationDetail } from '../src/screens/conversations/model.ts';
import {
  buildContactSearchInput,
  buildContactWebPath,
  CONTACT_SEARCH_MAX,
  createSearchDebouncer,
  deriveQuickNoteTitle,
  extractLastConversationMessages,
  filterOpenDeals,
  formatDealAmount,
  mergeContactPages,
  normalizeContactSearchQuery,
  QUICK_NOTE_BODY_MAX,
  QUICK_NOTE_TITLE_MAX,
  resolveStageName,
  resolveVySummaryAvailability,
  sumDecimalMoneyStrings,
  validateQuickNoteInput,
  type ContactDeal,
  type ContactRecord,
  type PipelineStage,
} from '../src/screens/contacts/model.ts';

function fakeContact(id: string, overrides: Partial<ContactRecord> = {}): ContactRecord {
  return {
    id,
    kind: 'person',
    name: 'Nguyễn Văn An',
    taxCode: null,
    address: null,
    email: 'an@example.test',
    phone: '0912345678',
    jobTitle: null,
    website: null,
    version: 1,
    createdAt: '2026-11-20T08:00:00.000Z',
    company: null,
    peopleCount: 0,
    openDeals: 2,
    referrals: { customers: 0, won: 0 },
    actorOrigin: 'ui',
    tainted: false,
    ...overrides,
  };
}

function fakeDeal(overrides: Partial<ContactDeal> = {}): ContactDeal {
  return {
    id: '00000000-0000-4000-8000-000000000301',
    partyId: '00000000-0000-4000-8000-000000000101',
    partyName: 'Nguyễn Văn An',
    title: 'Gói triển khai Q4',
    amount: '15000000.50',
    currency: 'VND',
    stageId: '00000000-0000-4000-8000-000000000401',
    stageKind: 'open',
    expectedClose: '2026-12-15',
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
    ...overrides,
  };
}

describe('contact search normalization, bounds, and debouncer', () => {
  it('bounds search queries to CONTACT_SEARCH_MAX, strips NUL bytes, and builds crm.contacts.list input', () => {
    const oversized = 'a'.repeat(CONTACT_SEARCH_MAX + 25);
    const normalized = normalizeContactSearchQuery(`  ${oversized}\u0000  `);
    expect(normalized.truncated).toBe(true);
    expect(normalized.hasInvalidChar).toBe(true);
    expect(normalized.query.length).toBe(CONTACT_SEARCH_MAX);

    // Emoji-heavy query is bounded in UTF-16 code units without splitting surrogate pairs (matches z.string().max(100)).
    const emojiQuery = '😀'.repeat(60); // 120 UTF-16 code units
    const emojiNormalized = normalizeContactSearchQuery(emojiQuery);
    expect(emojiNormalized.truncated).toBe(true);
    expect(emojiNormalized.query.length).toBeLessThanOrEqual(CONTACT_SEARCH_MAX);
    expect(emojiNormalized.query.length % 2).toBe(0);

    const emptyInput = buildContactSearchInput('   ');
    expect(emptyInput).toEqual({
      sort: { field: 'updated', dir: 'desc' },
      limit: 20,
    });

    const phoneInput = buildContactSearchInput('  +84 912 345 678  ', { cursor: 'cur-1', limit: 15 });
    expect(phoneInput).toEqual({
      filters: {
        v: 1,
        all: [{ field: 'search', op: 'contains', value: '+84 912 345 678' }],
      },
      sort: { field: 'name', dir: 'asc' },
      limit: 15,
      cursor: 'cur-1',
    });
  });

  it('coalesces rapid keystrokes, supports flush and cancel on org switch/unmount', () => {
    let nextId = 1;
    const scheduled = new Map<number, { fn: () => void; ms: number }>();
    const fired: string[] = [];

    const debouncer = createSearchDebouncer(300, {
      setTimeout: (fn, ms) => {
        const id = nextId++;
        scheduled.set(id, { fn, ms });
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: (id) => {
        scheduled.delete(id as unknown as number);
      },
    });

    debouncer.schedule('ng', (q) => fired.push(q));
    debouncer.schedule('nguy', (q) => fired.push(q));
    debouncer.schedule('  nguyễn  ', (q) => fired.push(q));
    expect(scheduled.size).toBe(1);
    expect(debouncer.pending()).toBe(true);
    expect(fired).toEqual([]);

    const [firstEntry] = scheduled.entries();
    expect(firstEntry).toBeDefined();
    expect(firstEntry?.[1].ms).toBe(300);
    if (firstEntry) {
      scheduled.delete(firstEntry[0]);
      firstEntry[1].fn();
    }
    expect(fired).toEqual(['nguyễn']);
    expect(debouncer.pending()).toBe(false);
    expect(scheduled.size).toBe(0);

    // Flush fires immediately and clears timer.
    debouncer.schedule('0912', (q) => fired.push(q));
    debouncer.flush();
    expect(fired).toEqual(['nguyễn', '0912']);
    expect(scheduled.size).toBe(0);

    // Cancel drops pending callback cleanly (org switch / sign-out).
    debouncer.schedule('should-not-fire', (q) => fired.push(q));
    debouncer.cancel();
    expect(debouncer.pending()).toBe(false);
    expect(scheduled.size).toBe(0);
    expect(fired).toEqual(['nguyễn', '0912']);
  });

  it('deduplicates contact pages by id while preserving order', () => {
    const c1 = fakeContact('00000000-0000-4000-8000-000000000101', { name: 'An' });
    const c2 = fakeContact('00000000-0000-4000-8000-000000000102', { name: 'Bình' });
    const merged = mergeContactPages([
      { items: [c1, c2], next: 'c2' },
      { items: [c2], next: null },
    ]);
    expect(merged.map((c) => c.id)).toEqual([c1.id, c2.id]);
  });
});

describe('open deals decimal-string money and formatting', () => {
  it('sums arbitrary-precision decimal strings without JS floating-point precision loss', () => {
    // 9007199254740993 exceeds Number.MAX_SAFE_INTEGER (2^53 - 1 = 9007199254740991).
    expect(sumDecimalMoneyStrings(['9007199254740993.25', '0.75', '1000000'])).toBe('9007199255740994');
    expect(sumDecimalMoneyStrings(['0.1', '0.2'])).toBe('0.3');
    expect(sumDecimalMoneyStrings(['12500000.50', '7500000.25'])).toBe('20000000.75');
    expect(sumDecimalMoneyStrings(['invalid', '', null, undefined, '5000'])).toBe('5000');

    expect(formatDealAmount('9007199254740993.25', 'VND', 'vi')).toBe('9.007.199.254.740.993,25 ₫');
    expect(formatDealAmount('15000000', 'VND', 'en')).toBe('15,000,000 ₫');
  });

  it('filters open deals and resolves pipeline stage names with localized fallback', () => {
    const stages: PipelineStage[] = [
      { id: 's-open', name: 'Báo giá', kind: 'open', position: 2, winProbability: 0 },
      { id: 's-won', name: 'Thắng', kind: 'won', position: 5, winProbability: 100 },
    ];
    const open = fakeDeal({ id: 'd1', stageId: 's-open', stageKind: 'open' });
    const won = fakeDeal({ id: 'd2', stageId: 's-won', stageKind: 'won' });

    expect(filterOpenDeals([open, won]).map((d) => d.id)).toEqual(['d1']);
    expect(resolveStageName('s-open', 'open', stages, 'vi')).toBe('Báo giá');
    expect(resolveStageName('missing', 'open', stages, 'vi')).toBe('Đang mở');
    expect(resolveStageName('missing', 'open', stages, 'en')).toBe('Open');
  });
});

describe('conversation preview extraction and contact web paths', () => {
  it('extracts newest visible messages in chronological order and skips removed/hidden rows', () => {
    const detail = {
      messages: [
        { id: 'm1', body: 'first', removed: false, hidden: false },
        { id: 'm2', body: 'deleted', removed: true, hidden: false },
        { id: 'm3', body: 'second', removed: false, hidden: false },
        { id: 'm4', body: 'hidden', removed: false, hidden: true },
        { id: 'm5', body: 'third', removed: false, hidden: false },
        { id: 'm6', body: 'fourth', removed: false, hidden: false },
      ],
    } as unknown as Pick<ConversationDetail, 'messages'>;

    const extracted = extractLastConversationMessages(detail, 3);
    expect(extracted.map((m) => m.id)).toEqual(['m3', 'm5', 'm6']);
  });

  it('builds safe org-relative web paths for people and companies and rejects invalid ids', () => {
    const validId = '00000000-0000-4000-8000-000000000101';
    expect(buildContactWebPath({ id: validId, kind: 'person' })).toBe(`/contacts?c=${validId}`);
    expect(buildContactWebPath({ id: validId, kind: 'organization' })).toBe(`/companies?c=${validId}`);
    expect(buildContactWebPath({ id: '../evil', kind: 'person' })).toBeNull();
  });
});

describe('Vy draft summary availability and AI-off graceful fallback', () => {
  it('disables Vy summary cleanly when deployment AI is off regardless of linked sources', () => {
    const availability = resolveVySummaryAvailability({
      aiEnabled: false,
      isOffline: false,
      role: 'owner',
      latestMeeting: {
        linkId: 'l1',
        meetingId: 'm1',
        title: 'Họp báo giá',
        startedAt: '2026-11-26T08:00:00.000Z',
        status: 'ready',
        visibility: 'org',
        recorderUserId: 'u1',
      } as never,
      meetingBriefStatus: { enabled: true, reason: null, estimate: null },
      latestNote: { id: 'n1', title: 'Ghi chú gọi điện' } as never,
      noteVyStatus: { available: true, reason: null, resetOn: null },
      latestConversationDetail: {
        conversation: { channel: { displayName: 'Zalo OA' } },
        draft: { id: 'dr1', state: 'live', source: 'asked', body: 'Chào anh...', tainted: true },
      } as unknown as ConversationDetail,
      locale: 'vi',
    });

    expect(availability).toEqual({ available: false, reason: 'ai-off' });
  });

  it('prefers strictly read-only meeting brief or note summary and fails closed on paused/budget/forbidden', () => {
    const fromMeeting = resolveVySummaryAvailability({
      aiEnabled: true,
      isOffline: false,
      role: 'member',
      latestMeeting: { meetingId: 'm1', title: 'Trao đổi hợp đồng' } as never,
      meetingBriefStatus: { enabled: true, reason: null, estimate: null },
      latestNote: { id: 'n1', title: 'Ghi chú cũ' } as never,
      noteVyStatus: { available: true, reason: null, resetOn: null },
      latestConversationDetail: null,
      locale: 'vi',
    });
    expect(fromMeeting).toEqual({
      available: true,
      requestSource: { kind: 'meeting-brief', meetingId: 'm1', label: 'Trao đổi hợp đồng' },
      liveConversationDraft: null,
    });

    const fromNote = resolveVySummaryAvailability({
      aiEnabled: true,
      isOffline: false,
      role: 'member',
      latestMeeting: null,
      meetingBriefStatus: null,
      latestNote: { id: 'n1', title: 'Ghi chú gọi điện' } as never,
      noteVyStatus: { available: true, reason: null, resetOn: null },
      latestConversationDetail: null,
      locale: 'vi',
    });
    expect(fromNote).toEqual({
      available: true,
      requestSource: { kind: 'note-summary', noteId: 'n1', label: 'Ghi chú gọi điện' },
      liveConversationDraft: null,
    });

    const paused = resolveVySummaryAvailability({
      aiEnabled: true,
      isOffline: false,
      role: 'owner',
      latestMeeting: null,
      meetingBriefStatus: null,
      latestNote: { id: 'n1', title: 'Ghi chú' } as never,
      noteVyStatus: { available: false, reason: 'paused', resetOn: null },
      latestConversationDetail: null,
      locale: 'vi',
    });
    expect(paused).toEqual({ available: false, reason: 'paused' });

    const forbidden = resolveVySummaryAvailability({
      aiEnabled: true,
      isOffline: false,
      role: 'member',
      latestMeeting: { meetingId: 'm1', title: 'Họp' } as never,
      meetingBriefStatus: { enabled: false, reason: 'forbidden', estimate: null },
      latestNote: null,
      noteVyStatus: null,
      latestConversationDetail: null,
      locale: 'vi',
    });
    expect(forbidden).toEqual({ available: false, reason: 'forbidden' });
  });
});

describe('quick note title derivation and validation', () => {
  it('derives clean titles when omitted and enforces empty, NUL, and max length checks', () => {
    expect(deriveQuickNoteTitle('', 'Khách hẹn gọi lại chiều thứ Sáu\nCần báo giá mới', 'Minh Anh', 'vi')).toBe(
      'Khách hẹn gọi lại chiều thứ Sáu',
    );
    expect(deriveQuickNoteTitle('', '', 'Minh Anh', 'vi')).toBe('Ghi chú nhanh - Minh Anh');
    expect(deriveQuickNoteTitle('', '', 'Minh Anh', 'en')).toBe('Quick note - Minh Anh');

    expect(
      validateQuickNoteInput({ body: '   ', contactName: 'An', locale: 'vi', targetMode: 'notes' }),
    ).toEqual({ ok: false, reason: 'empty' });

    expect(
      validateQuickNoteInput({ body: 'hello\u0000world', contactName: 'An', locale: 'vi', targetMode: 'notes' }),
    ).toEqual({ ok: false, reason: 'invalid-char' });

    expect(
      validateQuickNoteInput({
        title: 't'.repeat(QUICK_NOTE_TITLE_MAX + 1),
        body: 'ok',
        contactName: 'An',
        locale: 'vi',
        targetMode: 'notes',
      }),
    ).toEqual({ ok: false, reason: 'title-too-long', max: QUICK_NOTE_TITLE_MAX });

    expect(
      validateQuickNoteInput({
        body: 'b'.repeat(QUICK_NOTE_BODY_MAX + 1),
        contactName: 'An',
        locale: 'vi',
        targetMode: 'notes',
      }),
    ).toEqual({ ok: false, reason: 'body-too-long', max: QUICK_NOTE_BODY_MAX });

    expect(
      validateQuickNoteInput({
        title: 'Gọi xác nhận',
        body: 'Khách đồng ý điều khoản',
        contactName: 'An',
        locale: 'vi',
        targetMode: 'conversation',
      }),
    ).toEqual({ ok: true, title: '', body: 'Gọi xác nhận\nKhách đồng ý điều khoản' });
  });
});
