// SPDX-License-Identifier: AGPL-3.0-only
// What the model reads is judged as it is SENT (#9110, security review of the first #9113): the caps, the join of several meetings and the fields next to a title make neighbours that a check made before the
// caps and per meeting never compared. Each input of that review is a test here: deal minutes, quote check, portal update and chat recap.
import { describe, expect, it } from 'vitest';
import {
  DEAL_MINUTES_DECISIONS_MAX,
  DEAL_MINUTES_LINE_CHARS,
  MEETING_PORTAL_UPDATE_DECISIONS_MAX,
  QUOTE_CHECK_DECISIONS_MAX,
} from '@ludy/kernel-contract';
import { recapSource } from '../src/chat-recap.ts';
import { dealMinutesLines, guardSentDealLines } from '../src/deal-minutes.ts';
import { guardSentPortal } from '../src/portal-update.ts';
import { guardSentQuoteMinutes, quoteCheckMeetingFacts } from '../src/quote-check.ts';

const PHONE_HEAD = 'Gọi chị Lan 0901';
const PHONE_TAIL = '234 567 nếu cần';
const OK = ['Chốt gói A', 'Giao 15 xe', 'Họp lại thứ Sáu', 'Khách chê giá'];
const row = (n: number, title: string, who = 'An', when = 'thứ Sáu') => ({
  id: `0198a0b4-3c5d-7e6f-8a9b-${String(n).padStart(12, '0')}`,
  title,
  who_drafted: who,
  when_drafted: when,
});
const sentText = (value: unknown): string => JSON.stringify(value);
const noPhone = (value: unknown): void => {
  // Neither half of the number is sent, so the two never meet.
  expect(sentText(value)).not.toContain('0901');
  expect(sentText(value)).not.toContain('234 567');
};

describe('HIGH 1: the caps do not make neighbours that were never judged', () => {
  it('deal minutes: the last decision kept (cap 5) and the first item', () => {
    const decisions = [...OK, PHONE_HEAD, 'Chốt bố cục'];
    expect(decisions.length).toBeGreaterThan(DEAL_MINUTES_DECISIONS_MAX);
    const lines = dealMinutesLines({ summary: '', decisions, items: [PHONE_TAIL] });
    noPhone(lines);
    expect(lines.map((l) => l.text)).toContain('Chốt gói A');
  });

  it('quote check: the last decision kept (cap 30) and the first item', () => {
    const decisions = [...Array.from({ length: QUOTE_CHECK_DECISIONS_MAX - 1 }, (_, i) => `Quyết định số ${i + 1}.`), PHONE_HEAD, 'Chốt bố cục'];
    const out = quoteCheckMeetingFacts(decisions, [row(1, PHONE_TAIL)]);
    noPhone(out);
    expect(out.decisions.length).toBeGreaterThan(0);
  });

  it('portal update: the last decision kept (cap 10) and the first item, and the end of the summary and the first decision', () => {
    const decisions = [...Array.from({ length: MEETING_PORTAL_UPDATE_DECISIONS_MAX - 1 }, (_, i) => `Quyết định số ${i + 1}.`), PHONE_HEAD];
    const out = guardSentPortal({ summary: '', decisions, items: [{ id: 'a', title: PHONE_TAIL, whenDate: null }] });
    noPhone(out);
    expect(out.decisionsHeld).toBe(1);
    const fromSummary = guardSentPortal({ summary: `Nhóm đã họp. ${PHONE_HEAD}`, decisions: [PHONE_TAIL, 'Chốt bố cục'], items: [] });
    expect(fromSummary.summary).toBe('');
    expect(fromSummary.decisions).toEqual(['Chốt bố cục']);
  });
});

describe('HIGH 2: the meetings are joined in the prompt', () => {
  it('deal minutes: the last line of one meeting and the first of the next', () => {
    const lines = guardSentDealLines([
      { kind: 'decision', text: 'Chốt 20 bộ' },
      { kind: 'item', text: PHONE_HEAD },
      { kind: 'summary', text: '234 567 là số mới của chị' },
      { kind: 'decision', text: 'Giao trước thứ Sáu' },
    ]);
    noPhone(lines);
    expect(lines.map((l) => l.text)).toEqual(['Chốt 20 bộ', 'Giao trước thứ Sáu']);
  });

  it('quote check: an item of one meeting and a decision of the next', () => {
    const a = {
      meetingId: 'a',
      heldOn: '2026-12-01',
      decisions: [{ index: 1, text: 'Chốt 20 bộ' }],
      items: [{ id: 'i1', title: PHONE_HEAD, who: '', when: '' }],
    };
    const b = {
      meetingId: 'b',
      heldOn: '2026-12-02',
      decisions: [
        { index: 1, text: '234 567 là số mới của chị' },
        { index: 2, text: 'Giao trước thứ Sáu' },
      ],
      items: [],
    };
    const out = guardSentQuoteMinutes([a, b]);
    noPhone(out);
    expect(out.map((m) => m.meetingId)).toEqual(['a', 'b']);
    expect(out[1]?.decisions.map((d) => d.text)).toEqual(['Giao trước thứ Sáu']);
  });
});

describe('MEDIUM 3: the joins read the form that is sent', () => {
  it('deal minutes: a decision whose first 200 characters end on the first half of a number', () => {
    const head = ` ${PHONE_HEAD}`;
    const decision = `${'a'.repeat(DEAL_MINUTES_LINE_CHARS - head.length)}${head} rồi hẹn lại`;
    const lines = dealMinutesLines({ summary: '', decisions: ['Chốt 20 bộ', decision], items: [PHONE_TAIL] });
    noPhone(lines);
    expect(lines.map((l) => l.text)).toContain('Chốt 20 bộ');
  });

  it('portal update: a decision whose first 300 characters end on the first half of a number, and a summary cut at 2400', () => {
    const head = ` ${PHONE_HEAD}`;
    const decision = `${'a'.repeat(300 - head.length)}${head} rồi hẹn lại`;
    const out = guardSentPortal({ summary: '', decisions: [decision], items: [{ id: 'a', title: PHONE_TAIL, whenDate: null }] });
    noPhone(out);
    const summary = `${'b'.repeat(2400 - head.length)}${head} rồi hẹn lại`;
    expect(guardSentPortal({ summary, decisions: [PHONE_TAIL], items: [] })).toMatchObject({ summary: '', decisions: [] });
  });
});

describe('MEDIUM 4: chat recap reads the decisions and the items as one sequence, and the owner and the date as facts', () => {
  it('a decision and the first item', () => {
    const out = recapSource(['Chốt bố cục', PHONE_HEAD], [{ id: 'a', title: PHONE_TAIL, who: 'An', when: '' }]);
    noPhone(out);
    expect(out.decisions).toEqual(['Chốt bố cục']);
  });

  it('the owner of one item and the title of the next', () => {
    const out = recapSource(
      [],
      [
        { id: 'a', title: 'Soạn hợp đồng', who: 'chị Lan 0901', when: '' },
        { id: 'b', title: PHONE_TAIL, who: 'An', when: '' },
        { id: 'c', title: 'Gửi báo giá', who: 'An', when: '' },
      ],
    );
    noPhone(out);
    expect(out.items.map((i) => i.title)).toEqual(['Gửi báo giá']);
  });
});

describe('MEDIUM 5: the quote check contact-checks the owner and the date', () => {
  it('blanks an owner or a date that holds a contact detail, and keeps the item', () => {
    const out = quoteCheckMeetingFacts([], [row(1, 'Soạn hợp đồng', 'chị Lan 0901 234 567', 'lan@example.com'), row(2, 'Gửi báo giá')]);
    expect(out.items.map((i) => [i.title, i.who, i.when])).toEqual([
      ['Soạn hợp đồng', '', ''],
      ['Gửi báo giá', 'An', 'thứ Sáu'],
    ]);
  });
});
