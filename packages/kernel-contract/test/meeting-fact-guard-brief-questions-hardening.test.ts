// SPDX-License-Identifier: AGPL-3.0-only
// Regression tests for #11712: Hermes-safe regexes across meeting-fact-guard.ts, meeting-brief.ts, and meeting-questions.ts;
// cutUtf16/factFlat truncation bounds & invisible/surrogate hygiene; factEligible/factsHeldBack runtime guards;
// Gregorian calendar validation on all 9 brief date fields & runtime guards; variation selectors, Khmer fillers, and surrogate-safe boundedTail in meeting-questions.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { cutUtf16, factEligible, factFlat, factsHeldBack, type FactHold, type FactHoldOptions } from '../src/meeting-fact-guard.ts';
import {
  briefItemDue,
  briefItemOwner,
  briefLines,
  briefTypedPieces,
  factsKeyOf,
  groupedAmount,
  vnDateOf,
  zBriefReceivable,
  zBriefReceivableInvoice,
  zBriefSignObligation,
  zBriefSignObligationItem,
  zBriefSupplier,
  zBriefSupplierBill,
  type BriefFacts,
} from '../src/meeting-brief.ts';
import { isQuestion } from '../src/meeting-questions.ts';

const ID = '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5b';

const baseFacts = (over: Partial<BriefFacts> = {}): BriefFacts => ({
  previous: { meetingId: ID, title: 'Giao ban', startedAt: '2026-11-10T02:00:00.000Z' },
  decisions: ['Chốt giá'],
  items: [
    {
      id: ID,
      title: 'Gửi báo giá',
      who: 'Nam',
      whoUserId: null,
      assigneeSeat: null,
      when: 'thứ sáu',
      whenDate: null,
      assigned: true,
      taskStatus: 'todo',
      due: null,
    },
  ],
  customer: { partyId: ID, name: 'Công ty A' },
  deals: [],
  supplier: null,
  receivable: null,
  sign: null,
  empty: false,
  ...over,
});

describe('Hermes regex safety and zero em dashes (#11712)', () => {
  it('contains zero Hermes-incompatible regex tokens and zero em dashes across all three contract files', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const files = ['../src/meeting-fact-guard.ts', '../src/meeting-brief.ts', '../src/meeting-questions.ts'];
    const forbidden = ['\\' + 'p{', '\\' + 'P{', '(?' + '<=', '(?' + '<!', '\u2014'];
    for (const rel of files) {
      const source = readFileSync(resolve(here, rel), 'utf8');
      for (const token of forbidden) {
        expect(source.includes(token), `${rel} contains forbidden token ${token}`).toBe(false);
      }
    }
  });
});

describe('meeting-fact-guard hardening (#11712)', () => {
  it('preserves pinned whitespace/ZWSP collapsing while also collapsing variation selectors, invisible fillers, Unicode Tags, and lone surrogates', () => {
    expect(factFlat('a\u200b\tb\n\nc')).toBe('a b c');
    const tagPayload = String.fromCodePoint(0xe0001, 0xe0041, 0xe007f);
    const svs = String.fromCodePoint(0xe0100);
    expect(factFlat(`a\ufe0f${svs}\u2800\u3164\uffa0\u17b4\u17b5\u180f${tagPayload}\udc00\ud800b`)).toBe('a b');
    expect(factFlat(`\u200b\ufe0f${svs}\u2800\u3164${tagPayload}\udc00\ud800`)).toBe('');
    // Valid surrogate pairs stay intact.
    expect(factFlat('Họp 😀 xong')).toBe('Họp 😀 xong');
    expect(factFlat('\ud800😀\udc00')).toBe('😀');
  });

  it('guards cutUtf16 and factFlat against non-positive, fractional, non-finite max and non-string values', () => {
    for (const badMax of [0, -1, -100, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0.5]) {
      expect(cutUtf16('abc', badMax)).toBe('');
      expect(factFlat('abc', badMax)).toBe('');
      expect(factFlat('abc', badMax, true)).toBe('');
    }
    expect(cutUtf16(null as unknown as string, 10)).toBe('');
    expect(factFlat(undefined as unknown as string, 10)).toBe('');
    expect(cutUtf16('abcdef', 3.9)).toBe('abc');
    expect(factFlat('abcdef', 3.9)).toBe('abc');
    expect(factFlat('abcdef', 1, true)).toBe('…');
    expect(factFlat('😀', 1, true)).toBe('…');
    expect(factFlat('a', 1, true)).toBe('a');
    expect(factFlat('abcdef', 3.9, true)).toBe('ab…');
    expect(cutUtf16('😀', 1)).toBe('');
  });

  it('uses Hermes-safe opensSentence detection for Vietnamese, Unicode cased words, and link-tail splits', () => {
    const bare = (text: string): boolean => /\b[a-z0-9-]+\.(?:vn|com)\b/iu.test(text);
    expect(factsHeldBack(['Xem congty.', 'Vn/gia'], { holdsLink: bare })).toEqual([true, true]);
    expect(factsHeldBack(['Xem congty.', 'VN/gia'], { holdsLink: bare })).toEqual([true, true]);
    expect(factsHeldBack(['Xem congty.', 'Vn'], { holdsLink: bare })).toEqual([true, true]);
    expect(factsHeldBack(['Xem congty.', 'Com'], { holdsLink: bare })).toEqual([true, true]);
    expect(factsHeldBack(['Giá cao.', 'Đơn hàng mới'], { holdsLink: (t) => /cao\.đơn/iu.test(t) })).toEqual([false, false]);
    expect(factsHeldBack(['Giá cao.', 'Khách, hỏi thêm'], { holdsLink: (t) => /cao\.khách/iu.test(t) })).toEqual([false, false]);
    // Titlecase letters (Lt, surviving NFKC unchanged) must not open sentences as Lu.
    expect(factsHeldBack(['Xem congty.', '\u1f88vn x'], { holdsLink: (t) => /congty\.\u1f88vn/iu.test(t) })).toEqual([true, true]);
  });

  it('guards factEligible and factsHeldBack against malformed runtime inputs and non-finite paragraphs', () => {
    for (const bad of [null, undefined, 0, 42, {}, []]) {
      expect(factEligible(bad as unknown as string)).toBe(false);
    }
    expect(factEligible('\u200b\ufe0f\u2800')).toBe(false);
    expect(factEligible('Khách thấy giá cao', null as unknown as (t: string) => string)).toBe(true);

    expect(factsHeldBack(null as unknown as readonly string[])).toEqual([]);
    expect(factsHeldBack(undefined as unknown as readonly string[])).toEqual([]);
    expect(factsHeldBack('bad' as unknown as readonly string[])).toEqual([]);

    expect(
      factsHeldBack(
        ['Khách chê giá', null as unknown as string, undefined as unknown as string, 'Khách cần giao nhanh'],
        null as unknown as FactHold,
        null as unknown as FactHoldOptions,
      ),
    ).toEqual([false, true, true, false]);

    // Non-finite paragraph indices (NaN, Infinity, -Infinity) must not group unrelated facts together.
    const sentences = ['Họp về giá.', ' SĐT anh Nam: 090.', ' 1234567.', ' Chốt kế hoạch.'];
    expect(
      factsHeldBack(
        sentences,
        {},
        {
          paragraphs: [Number.NaN, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY],
          failClosedNeighbours: 'not-an-array' as unknown as readonly boolean[],
        },
      ),
    ).toEqual([false, true, true, false]);
  });
});

describe('meeting-brief hardening (#11712)', () => {
  it('enforces Gregorian calendar dates on all 9 bare YYYY-MM-DD brief schemas', () => {
    const badDates = ['2026-02-31', '2026-02-29', '2100-02-29', '2026-04-31', '2026-13-01', '0000-01-01'];
    const goodDates = ['2024-02-29', '2000-02-29', '2026-12-31'];

    for (const bad of badDates) {
      // 1. zBriefSupplierBill.date
      expect(
        zBriefSupplierBill.safeParse({ id: ID, number: 'HD-1', date: bad, total: '1000', currency: 'VND', paid: false }).success,
        `bill.date ${bad}`,
      ).toBe(false);
      // 2. zBriefSupplier.oldestPayableDate
      expect(
        zBriefSupplier.safeParse({ partyId: ID, payableCount: 1, payableTotals: [], oldestPayableDate: bad, recentBills: [] }).success,
        `supplier.oldestPayableDate ${bad}`,
      ).toBe(false);
      // 3. zBriefReceivableInvoice.issuedOn
      expect(
        zBriefReceivableInvoice.safeParse({ id: ID, number: 'BH-1', issuedOn: bad, dueOn: '2026-12-31', total: '1000', currency: 'VND', status: 'open' }).success,
        `invoice.issuedOn ${bad}`,
      ).toBe(false);
      // 4. zBriefReceivableInvoice.dueOn
      expect(
        zBriefReceivableInvoice.safeParse({ id: ID, number: 'BH-1', issuedOn: '2026-11-01', dueOn: bad, total: '1000', currency: 'VND', status: 'open' }).success,
        `invoice.dueOn ${bad}`,
      ).toBe(false);
      // 5. zBriefReceivable.oldestOverdueDate
      expect(
        zBriefReceivable.safeParse({
          partyId: ID,
          openCount: 0,
          overdueCount: 0,
          openTotals: [],
          overdueTotals: [],
          oldestOverdueDate: bad,
          lastPaidDate: null,
          recentInvoices: [],
        }).success,
        `receivable.oldestOverdueDate ${bad}`,
      ).toBe(false);
      // 6. zBriefReceivable.lastPaidDate
      expect(
        zBriefReceivable.safeParse({
          partyId: ID,
          openCount: 0,
          overdueCount: 0,
          openTotals: [],
          overdueTotals: [],
          oldestOverdueDate: null,
          lastPaidDate: bad,
          recentInvoices: [],
        }).success,
        `receivable.lastPaidDate ${bad}`,
      ).toBe(false);
      // 7. zBriefSignObligationItem.dueDate
      expect(
        zBriefSignObligationItem.safeParse({ id: 'o1', title: 'Nộp hồ sơ', dueDate: bad, overdue: false }).success,
        `obligationItem.dueDate ${bad}`,
      ).toBe(false);
      // 8. zBriefSignObligation.expiryDate
      expect(
        zBriefSignObligation.safeParse({
          envelopeId: ID,
          title: 'HĐ',
          expiryDate: bad,
          renewalNoticeDate: null,
          autoRenew: false,
          contractValue: null,
          currency: 'VND',
          pendingCount: 0,
          overdueCount: 0,
          pendingItems: [],
        }).success,
        `obligation.expiryDate ${bad}`,
      ).toBe(false);
      // 9. zBriefSignObligation.renewalNoticeDate
      expect(
        zBriefSignObligation.safeParse({
          envelopeId: ID,
          title: 'HĐ',
          expiryDate: null,
          renewalNoticeDate: bad,
          autoRenew: false,
          contractValue: null,
          currency: 'VND',
          pendingCount: 0,
          overdueCount: 0,
          pendingItems: [],
        }).success,
        `obligation.renewalNoticeDate ${bad}`,
      ).toBe(false);
    }

    for (const good of goodDates) {
      expect(zBriefSupplierBill.safeParse({ id: ID, number: 'HD-1', date: good, total: '1000', currency: 'VND', paid: false }).success).toBe(true);
      expect(zBriefReceivableInvoice.safeParse({ id: ID, number: 'BH-1', issuedOn: good, dueOn: good, total: '1000', currency: 'VND', status: 'open' }).success).toBe(true);
      expect(zBriefSignObligationItem.safeParse({ id: 'o1', title: 'Nộp hồ sơ', dueDate: good, overdue: false }).success).toBe(true);
    }
  });

  it('sanitizes controls, BiDi, variation selectors, invisible fillers, Unicode Tags, lone surrogates, and normalizes NFC in briefLines', () => {
    const tagPayload = String.fromCodePoint(0xe0001, 0xe0041, 0xe007f);
    const svs = String.fromCodePoint(0xe0100);
    const nfdDecision = `Quye\u0302\u0301t\u200B đi\u0323nh\u202E\ufe0f${svs}\u2800\u3164${tagPayload}\ud800\u0007\ncho\u0302\u0301t`;
    const lines = briefLines(
      baseFacts({
        decisions: [nfdDecision],
        items: [],
        customer: { partyId: ID, name: `Co\u0302ng\u200B ty\u202E\ufe0f A\ud800` },
        deals: [{ id: ID, title: `Go\u0301i\u200B na\u0306m\u17b4\u180f`, stage: 'Mo\u031B\u0301i\u2066', amount: '15000000', expectedClose: '2026-12-31' }],
      }),
    );

    expect(lines[0]?.text).toBe('Decision of the last meeting: Quyết định chốt');
    expect(lines[0]?.text).toBe(lines[0]?.text.normalize('NFC'));
    expect(lines[1]?.text).toBe('Open deal for Công ty A: Gói năm (stage: Mới; amount: 15.000.000 VND; expected close: 2026-12-31)');
    expect(lines[1]?.title).toBe('Gói năm');
  });

  it('guards vnDateOf, briefItemDue, briefItemOwner, groupedAmount, factsKeyOf, briefLines, and briefTypedPieces against malformed runtime inputs', () => {
    expect(vnDateOf('not-a-date')).toBe('');
    expect(vnDateOf('')).toBe('');
    expect(vnDateOf(null as unknown as string)).toBe('');
    expect(vnDateOf(undefined as unknown as string)).toBe('');
    expect(vnDateOf(123 as unknown as string)).toBe('');

    expect(briefItemDue(null as unknown as { due: string | null; whenDate: string | null })).toBeNull();
    expect(briefItemDue({ due: 'not-a-date', whenDate: '2026-12-05' })).toBe('2026-12-05');
    expect(briefItemDue({ due: 'not-a-date', whenDate: null })).toBeNull();

    expect(briefItemOwner(null as unknown as { who: string; whoUserId: string | null; assigneeSeat: string | null })).toBe('');
    expect(briefItemOwner({ who: 123 as unknown as string, whoUserId: null, assigneeSeat: null })).toBe('');

    expect(groupedAmount('')).toBe('0');
    expect(groupedAmount('   ')).toBe('0');
    expect(groupedAmount(null as unknown as string)).toBe('0');
    expect(groupedAmount(undefined as unknown as string)).toBe('0');
    expect(groupedAmount('-15000000.50')).toBe('-15.000.000,50');
    expect(groupedAmount('-15000000.00')).toBe('-15.000.000');

    expect(factsKeyOf(null as unknown as readonly string[])).toBe(factsKeyOf([]));
    expect(factsKeyOf([null as unknown as string, Symbol('x') as unknown as string])).toMatch(/^[0-9a-f]{16}$/);

    expect(briefLines(null as unknown as BriefFacts)).toEqual([]);
    expect(briefLines(undefined as unknown as BriefFacts)).toEqual([]);
    expect(briefLines({} as unknown as BriefFacts)).toEqual([]);
    expect(briefTypedPieces(null as unknown as BriefFacts)).toEqual([]);

    // Malformed contract expiresAt/completedAt must not throw or emit empty "expires: " / "completed: " fragments.
    const contractLines = briefLines(
      baseFacts({
        previous: null,
        decisions: [],
        items: [],
        sign: {
          partyId: ID,
          contracts: [
            { id: ID, title: 'HĐ 1', status: 'in_progress', signedCount: 1, signerCount: 2, expiresAt: 'not-a-date', completedAt: null },
            { id: ID, title: 'HĐ 2', status: 'completed', signedCount: 2, signerCount: 2, expiresAt: null, completedAt: 'not-a-date' },
          ],
          obligations: [],
        },
      }),
    );
    expect(contractLines[0]?.text).toBe('eSign contract for Công ty A: HĐ 1 (in progress; signed: 1 of 2)');
    expect(contractLines[1]?.text).toBe('eSign contract for Công ty A: HĐ 2 (completed; signed: 2 of 2)');
  });
});

describe('meeting-questions hardening (#11712)', () => {
  it('strips BMP variation selectors, Supplemental Variation Selectors, Mongolian FVS4, and Khmer invisible inherent vowels', () => {
    const svs = String.fromCodePoint(0xe0100);
    const svsEnd = String.fromCodePoint(0xe01ef);
    expect(isQuestion(`Anh gửi báo giá chưa\ufe0f`)).toBe(true);
    expect(isQuestion(`Anh gửi báo giá ch\ufe00ưa${svs}`)).toBe(true);
    expect(isQuestion(`Anh đi đâu\u180f ạ${svsEnd}`)).toBe(true);
    expect(isQuestion(`Bao nhiêu\u17b4 tiền\u17b5?`)).toBe(true);
    expect(isQuestion(`Anh biết kh\u17b4ông\u17b5`)).toBe(true);
    expect(isQuestion(`\ufe0f${svs}\u180f\u17b4\u17b5?`)).toBe(false);
  });

  it('handles apostrophe words, Unicode scripts, astral letters, and punctuation endings without property-escape regexes', () => {
    expect(isQuestion("Don't you know?")).toBe(true);
    expect(isQuestion('Anh đi đâu')).toBe(true);
    expect(isQuestion('Anh đi đâu ạ')).toBe(true);
    expect(isQuestion('Anh đi đâu.')).toBe(false);
    expect(isQuestion('Anh đi đâu 😀')).toBe(false);
    expect(isQuestion('你好吗？')).toBe(true);
    expect(isQuestion('𠀀 không')).toBe(true);
    expect(isQuestion("a''b chưa")).toBe(true);
    expect(isQuestion("chưa'")).toBe(false);
  });

  it('advances boundedTail past a split low surrogate without breaking question detection', () => {
    // Length = 2 + 16_378 + 5 = 16_385 so start = 16_385 - 16_384 = 1 lands on the low surrogate (0xDE00) of '😀'.
    const splitEmojiQuestion = `😀${'a'.repeat(16_378)} chưa`;
    expect(splitEmojiQuestion.length).toBe(16_385);
    const emojiStart = splitEmojiQuestion.length - 16_384;
    expect(splitEmojiQuestion.charCodeAt(emojiStart)).toBeGreaterThanOrEqual(0xdc00);
    expect(splitEmojiQuestion.charCodeAt(emojiStart)).toBeLessThanOrEqual(0xdfff);
    expect(isQuestion(splitEmojiQuestion)).toBe(true);

    // Length = 2 + 16_382 + 1 = 16_385 so start = 1 lands on the low surrogate (0xDC00) of astral letter '𠀀'.
    const splitAstralQuestionMarkOnly = `𠀀${' '.repeat(16_382)}?`;
    expect(splitAstralQuestionMarkOnly.length).toBe(16_385);
    const astralStart = splitAstralQuestionMarkOnly.length - 16_384;
    expect(splitAstralQuestionMarkOnly.charCodeAt(astralStart)).toBeGreaterThanOrEqual(0xdc00);
    expect(splitAstralQuestionMarkOnly.charCodeAt(astralStart)).toBeLessThanOrEqual(0xdfff);
    expect(isQuestion(splitAstralQuestionMarkOnly)).toBe(false);
  });
});
