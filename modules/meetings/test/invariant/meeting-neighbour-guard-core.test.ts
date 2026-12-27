// SPDX-License-Identifier: AGPL-3.0-only
// Security invariants for shared neighbour and sent-sequence guarding across chat recap, deal minutes, quote check, and portal update (#9110).
// Self-contained: imports only vitest, @ludy/kernel-contract constants, and the modules under test.
import { describe, expect, it } from 'vitest';
import {
  CHAT_RECAP_DECISIONS_MAX,
  CHAT_RECAP_ITEMS_MAX,
  DEAL_MINUTES_DECISIONS_MAX,
  DEAL_MINUTES_LINE_CHARS,
  MEETING_PORTAL_UPDATE_DECISIONS_MAX,
  MEETING_PORTAL_UPDATE_ITEMS_MAX,
  QUOTE_CHECK_DECISIONS_MAX,
  QUOTE_CHECK_ITEMS_MAX,
  QUOTE_CHECK_LINE_CHARS_MAX,
} from '@ludy/kernel-contract';
import { recapSource } from '../../src/chat-recap.ts';
import { dealMinutesLines, guardSentDealLines } from '../../src/deal-minutes.ts';
import { minuteFactsHeldBack } from '../../src/minute-facts.ts';
import { guardSentPortal, portalUpdateFacts } from '../../src/portal-update.ts';
import { guardSentQuoteMinutes, quoteCheckMeetingFacts } from '../../src/quote-check.ts';

const itemId = (n: number): string => `0198a0b4-3c5d-7e6f-8a9b-${String(n).padStart(12, '0')}`;
const quoteItem = (n: number, title: string, who = 'An', when = 'thứ Sáu') => ({
  id: itemId(n),
  title,
  who_drafted: who,
  when_drafted: when,
});
const FOUR_PART_PHONE = ['Gọi 09', '01', '23', '4567'] as const;
const DEEP_NESTED = [...Array.from({ length: 17 }, () => 'Gọi 0901.'), ...Array.from({ length: 17 }, () => '234.567 nhé')];
const expectNoPhoneFragments = (value: unknown): void => {
  const serialized = JSON.stringify(value);
  expect(serialized).not.toContain('0901');
  expect(serialized).not.toContain('234 567');
  expect(serialized).not.toContain('234.567');
  expect(serialized).not.toContain('4567');
};

describe('meetings neighbour-guard security invariants (#9110)', () => {
  it('chat recap holds 2-, 3-, and 4+-fact splits, cross-field/decision-item joins, cap-straddling pairs, and deep nested layers', () => {
    const fourPart = recapSource(['Chốt gói A.', ...FOUR_PART_PHONE, 'Giao hàng sớm.'], []);
    expect(fourPart.decisions).toEqual(['Chốt gói A.', 'Giao hàng sớm.']);

    const crossBoundary = recapSource(
      ['Chốt bố cục', 'Gọi chị Lan 0901'],
      [{ id: itemId(1), title: '234 567 nếu cần', who: 'An', when: '' }],
    );
    expectNoPhoneFragments(crossBoundary);
    expect(crossBoundary.decisions).toEqual(['Chốt bố cục']);
    expect(crossBoundary.items).toEqual([]);

    const acrossWho = recapSource(
      [],
      [
        { id: itemId(1), title: 'Soạn hợp đồng', who: 'chị Lan 0901', when: '' },
        { id: itemId(2), title: '234 567 nếu cần', who: 'An', when: '' },
        { id: itemId(3), title: 'Gửi báo giá', who: 'An', when: '' },
      ],
    );
    expectNoPhoneFragments(acrossWho);
    expect(acrossWho.items.map((i) => i.title)).toEqual(['Gửi báo giá']);

    const decisionCap = [
      ...Array.from({ length: CHAT_RECAP_DECISIONS_MAX - 1 }, (_, i) => `Quyết định số ${i + 1}.`),
      'Gọi 0901',
      '234 567',
    ];
    expectNoPhoneFragments(recapSource(decisionCap, []));

    const itemCap = [
      ...Array.from({ length: CHAT_RECAP_ITEMS_MAX - 1 }, (_, i) => ({ id: itemId(i + 1), title: `Việc ${i + 1}`, who: '', when: '' })),
      { id: itemId(900), title: 'Gọi 0901', who: '', when: '' },
      { id: itemId(901), title: '234 567', who: '', when: '' },
    ];
    expectNoPhoneFragments(recapSource([], itemCap));

    const deep = recapSource(DEEP_NESTED, []);
    expect(deep.decisions).toEqual([]);
  });

  it('deal minutes holds 4+-fact splits, cross-kind/cap/cross-meeting joins, cut-exposed domains, and deep nested layers', () => {
    const fourPart = dealMinutesLines({
      summary: 'Chốt tiến độ.',
      decisions: ['Giao trước thứ Sáu'],
      items: ['Soạn hợp đồng', ...FOUR_PART_PHONE, 'Gửi lịch giao'],
    });
    expect(fourPart.map((l) => l.text)).toEqual(['Chốt tiến độ.', 'Giao trước thứ Sáu', 'Soạn hợp đồng', 'Gửi lịch giao']);

    const capCross = dealMinutesLines({
      summary: '',
      decisions: [...Array.from({ length: DEAL_MINUTES_DECISIONS_MAX - 1 }, (_, i) => `Quyết định ${i + 1}`), 'Gọi 0901', 'Chốt bố cục'],
      items: ['234 567 nếu cần', 'Soạn hợp đồng'],
    });
    expectNoPhoneFragments(capCross);
    expect(capCross.map((l) => l.text)).toContain('Soạn hợp đồng');

    const crossMeeting = guardSentDealLines([
      { kind: 'decision', text: 'Chốt 20 bộ' },
      { kind: 'item', text: 'Gọi chị Lan 0901' },
      { kind: 'summary', text: '234 567 là số mới' },
      { kind: 'decision', text: 'Giao trước thứ Sáu' },
    ]);
    expect(crossMeeting.map((l) => l.text)).toEqual(['Chốt 20 bộ', 'Giao trước thứ Sáu']);

    const head = 'Khách hỏi giá ';
    const cutDomain = `${head}${'a'.repeat(DEAL_MINUTES_LINE_CHARS - head.length - 1 - 'acme.com'.length)} acme.com1 rồi`;
    const cutOut = dealMinutesLines({ summary: '', decisions: [cutDomain, 'Chốt 20 bộ'], items: [cutDomain, 'Soạn hợp đồng'] });
    expect(cutOut.map((l) => l.text)).toEqual(['Chốt 20 bộ', 'Soạn hợp đồng']);

    expect(guardSentDealLines(DEEP_NESTED.map((text) => ({ kind: 'item' as const, text })))).toEqual([]);
  });

  it('quote check holds 4+-fact splits, cap/cross-meeting joins, who/when contacts, cut-exposed domains, and deep nested layers', () => {
    const fourPart = quoteCheckMeetingFacts(
      ['Chốt giảm giá 10%.'],
      [quoteItem(1, 'Gửi lịch giao'), ...FOUR_PART_PHONE.map((t, i) => quoteItem(i + 2, t)), quoteItem(9, 'Soạn hợp đồng')],
    );
    expect(fourPart.items.map((i) => i.title)).toEqual(['Gửi lịch giao', 'Soạn hợp đồng']);
    expect(fourPart.cut).toBe(0);

    const capCross = quoteCheckMeetingFacts(
      [...Array.from({ length: QUOTE_CHECK_DECISIONS_MAX - 1 }, (_, i) => `Quyết định ${i + 1}.`), 'Gọi 0901', 'Chốt bố cục'],
      [quoteItem(1, '234 567 nếu cần')],
    );
    expectNoPhoneFragments(capCross);

    const crossMeeting = guardSentQuoteMinutes([
      { meetingId: 'a', heldOn: '2026-12-01', decisions: [{ index: 1, text: 'Chốt 20 bộ' }], items: [{ id: itemId(1), title: 'Gọi chị Lan 0901', who: '', when: '' }] },
      { meetingId: 'b', heldOn: '2026-12-02', decisions: [{ index: 1, text: '234 567 là số mới' }, { index: 2, text: 'Giao trước thứ Sáu' }], items: [] },
    ]);
    expectNoPhoneFragments(crossMeeting);
    expect(crossMeeting[1]?.decisions.map((d) => d.text)).toEqual(['Giao trước thứ Sáu']);

    const whoWhen = quoteCheckMeetingFacts([], [quoteItem(1, 'Soạn hợp đồng', 'chị Lan 0901 234 567', 'lan@example.com')]);
    expect(whoWhen.items).toEqual([{ id: itemId(1), title: 'Soạn hợp đồng', who: '', when: '' }]);

    const head = 'Khách hỏi giá ';
    const cutDomain = `${head}${'a'.repeat(QUOTE_CHECK_LINE_CHARS_MAX - head.length - 1 - 'acme.com'.length)} acme.com1 rồi`;
    const cutOut = quoteCheckMeetingFacts([cutDomain, 'Chốt 20 bộ'], [quoteItem(1, cutDomain), quoteItem(2, 'Soạn hợp đồng')]);
    expect(cutOut.decisions.map((d) => d.text)).toEqual(['Chốt 20 bộ']);
    expect(cutOut.items.map((i) => i.title)).toEqual(['Soạn hợp đồng']);

    const deep = guardSentQuoteMinutes([
      {
        meetingId: 'deep',
        heldOn: '2026-12-01',
        decisions: DEEP_NESTED.map((text, i) => ({ index: i + 1, text })),
        items: [],
      },
    ]);
    expect(deep).toEqual([]);
  });

  it('portal update holds 4+-fact splits, summary/decision/item boundaries, item-cap straddling (including control-char obfuscation), and deep nested layers', () => {
    const fourPart = portalUpdateFacts({
      summary: 'Chốt giao diện.',
      decisions: ['Chốt bản thiết kế'],
      items: [
        { id: itemId(1), title: 'Hoàn thiện màn hình', whenDate: null },
        ...FOUR_PART_PHONE.map((title, i) => ({ id: itemId(i + 2), title, whenDate: null })),
        { id: itemId(9), title: 'Soạn hợp đồng', whenDate: null },
      ],
    });
    expect(fourPart.items.map((i) => i.title)).toEqual(['Hoàn thiện màn hình', 'Soạn hợp đồng']);

    // Regression invariant for PR #9113 thread PRRT_kwDOT_fCws7EvZ9o:
    // item 15 (last slot under MEETING_PORTAL_UPDATE_ITEMS_MAX) + item 16 straddling the item cap, plain and control-char obfuscated.
    for (const [tailA, tailB] of [
      ['Gọi 0901', '234 567'],
      ['Gọi 0901\u0001', '234 567'],
    ] as const) {
      const read = portalUpdateFacts({
        summary: '',
        decisions: [],
        items: [
          ...Array.from({ length: MEETING_PORTAL_UPDATE_ITEMS_MAX - 1 }, (_, i) => ({ id: itemId(i + 1), title: `Việc ${i + 1}`, whenDate: null })),
          { id: itemId(100), title: tailA, whenDate: null },
          { id: itemId(101), title: tailB, whenDate: null },
        ],
      });
      const sent = guardSentPortal({
        summary: read.summary,
        decisions: read.decisions,
        items: read.items.slice(0, MEETING_PORTAL_UPDATE_ITEMS_MAX),
      });
      expect(sent.items).toHaveLength(MEETING_PORTAL_UPDATE_ITEMS_MAX - 1);
      expectNoPhoneFragments(sent);
    }

    const decisionCap = portalUpdateFacts({
      summary: '',
      decisions: [
        ...Array.from({ length: MEETING_PORTAL_UPDATE_DECISIONS_MAX - 1 }, (_, i) => `Quyết định ${i + 1}.`),
        'Gọi 0901',
        '234 567',
      ],
      items: [],
    });
    expect(decisionCap.decisions).toHaveLength(MEETING_PORTAL_UPDATE_DECISIONS_MAX - 1);
    expectNoPhoneFragments(decisionCap);

    const deep = guardSentPortal({
      summary: '',
      decisions: DEEP_NESTED,
      items: [],
    });
    expect(deep.decisions).toEqual([]);
  });

  it('re-checks newly adjacent survivors when whole-item eviction removes unflagged sibling fields in chat recap and quote check', () => {
    // Chat recap: dropping items whose `who` or `title` formed an inner contact evicts unflagged sibling fields,
    // bringing an outer phone split back together across the decision -> item boundary.
    const recapPhone = recapSource(
      ['Gọi chị Lan 0901'],
      [
        { id: itemId(1), title: 'Gửi báo giá', who: 'Gọi 0987', when: '' },
        { id: itemId(2), title: '654 321 sau', who: 'An', when: '' },
        { id: itemId(3), title: '234 567 nếu cần', who: '', when: '' },
      ],
    );
    expectNoPhoneFragments(recapPhone);

    const recapDomain = recapSource(
      ['Gọi 0901'],
      [
        { id: itemId(1), title: 'Soạn hợp đồng', who: 'xem acme.', when: '' },
        { id: itemId(2), title: 'vn nhé', who: '', when: '' },
        { id: itemId(3), title: '234 567', who: '', when: '' },
      ],
    );
    expectNoPhoneFragments(recapDomain);

    // Quote check: dropping an item whose title was flagged evicts its unflagged `who`/`when` across meetings,
    // making the outer phone halves newly adjacent.
    const quoteAcross = guardSentQuoteMinutes([
      {
        meetingId: 'm1',
        heldOn: '2026-12-01',
        decisions: [],
        items: [{ id: itemId(1), title: 'Soạn hợp đồng', who: 'Gọi chị Lan 0901', when: 'Gọi 0987' }],
      },
      {
        meetingId: 'm2',
        heldOn: '2026-12-02',
        decisions: [],
        items: [
          { id: itemId(2), title: '654 321 sau', who: 'An', when: 'thứ Sáu' },
          { id: itemId(3), title: '234 567 nếu cần', who: '', when: '' },
        ],
      },
    ]);
    expectNoPhoneFragments(quoteAcross);

    const quoteDomainAcross = guardSentQuoteMinutes([
      {
        meetingId: 'm1',
        heldOn: '2026-12-01',
        decisions: [
          { index: 1, text: 'Gọi 0901' },
          { index: 2, text: 'xem acme.' },
        ],
        items: [],
      },
      {
        meetingId: 'm2',
        heldOn: '2026-12-02',
        decisions: [],
        items: [
          { id: itemId(1), title: 'vn nhé', who: 'An', when: 'thứ Sáu' },
          { id: itemId(2), title: '234 567', who: '', when: '' },
        ],
      },
    ]);
    expectNoPhoneFragments(quoteDomainAcross);
  });

  it('quote check holds decisions where NFKC ligature expansion plus 500-char prompt clipping exposes a domain', () => {
    const ligatureCut = `\ufb01${'a'.repeat(QUOTE_CHECK_LINE_CHARS_MAX - 11)} acme.com1`;
    const fromFacts = quoteCheckMeetingFacts([ligatureCut, 'Chốt điều khoản thanh toán'], []);
    expect(fromFacts.decisions.map((d) => d.text)).toEqual(['Chốt điều khoản thanh toán']);

    const fromGuard = guardSentQuoteMinutes([
      {
        meetingId: 'm-lig',
        heldOn: '2026-12-01',
        decisions: [
          { index: 1, text: ligatureCut },
          { index: 2, text: 'Chốt điều khoản thanh toán' },
        ],
        items: [],
      },
    ]);
    expect(fromGuard.flatMap((m) => m.decisions.map((d) => d.text))).toEqual(['Chốt điều khoản thanh toán']);
  });

  it('checks item owner/due fields before applying item caps in quote check and chat recap', () => {
    const quoteItems = [
      ...Array.from({ length: QUOTE_CHECK_ITEMS_MAX - 1 }, (_, i) => quoteItem(i + 1, `Việc ${i + 1}`)),
      quoteItem(QUOTE_CHECK_ITEMS_MAX, 'Chốt hợp đồng', 'Gọi 0901', ''),
      quoteItem(QUOTE_CHECK_ITEMS_MAX + 1, '234 567 nếu cần', '', ''),
    ];
    const quoteOut = quoteCheckMeetingFacts([], quoteItems);
    expectNoPhoneFragments(quoteOut);

    const recapItems = [
      ...Array.from({ length: CHAT_RECAP_ITEMS_MAX - 1 }, (_, i) => ({
        id: itemId(i + 1),
        title: `Việc ${i + 1}`,
        who: 'An',
        when: 'thứ Sáu',
      })),
      { id: itemId(CHAT_RECAP_ITEMS_MAX), title: 'Chốt hợp đồng', who: 'Gọi 0901', when: '' },
      { id: itemId(CHAT_RECAP_ITEMS_MAX + 1), title: '234 567 nếu cần', who: '', when: '' },
    ];
    const recapOut = recapSource([], recapItems);
    expectNoPhoneFragments(recapOut);
  });

  it('minuteFactsHeldBack preserves distinct per-index shown forms when two facts share the same raw text', () => {
    const held = minuteFactsHeldBack([
      { raw: 'same', shown: 'clean' },
      { raw: 'same', shown: 'Gọi 0901' },
      { raw: 'other', shown: '234 567' },
    ]);
    expect(held).toEqual([false, true, true]);

    // Real caller scenario: summary (cut at 2400) equals decision 10 (cut at 300 right after "Gọi 0901"),
    // followed by decision 11 starting with "234 567" past MEETING_PORTAL_UPDATE_DECISIONS_MAX.
    const prefix = `${'a'.repeat(291)} Gọi 0901`;
    const sharedRaw = `${prefix} kết thúc bình thường cho phần tóm tắt nội bộ`;
    const portal = portalUpdateFacts({
      summary: sharedRaw,
      decisions: [
        ...Array.from({ length: MEETING_PORTAL_UPDATE_DECISIONS_MAX - 1 }, (_, i) => `Quyết định ${i + 1}.`),
        sharedRaw,
        '234 567',
      ],
      items: [],
    });
    expect(portal.decisions).toHaveLength(MEETING_PORTAL_UPDATE_DECISIONS_MAX - 1);
    expectNoPhoneFragments(portal.decisions);
  });
});
