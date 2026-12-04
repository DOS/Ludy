// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import {
  PayPromiseError,
  bindPorts,
  checkMeetingPayPromise,
  extractGroundedPayDates,
  noKnowledge,
  proposeMeetingPayPromise,
  type ModelPrompt,
} from '../src/member-vy/index.ts';

const BASE = {
  meetingDay: '2026-12-03', // Thursday
  today: '2026-12-03',
  maxDay: '2028-12-02',
  overdueInvoiceCount: 2,
  language: 'vi' as const,
};

const line = (text: string, extra?: { sourceKind?: 'decision' | 'action_item'; sourceIndex?: number | null; itemId?: string | null; whenDrafted?: string | null }) => ({
  sourceKind: extra?.sourceKind ?? 'decision',
  sourceIndex: extra?.sourceIndex === undefined ? 0 : extra.sourceIndex,
  itemId: extra?.itemId ?? null,
  text,
  ...(extra?.whenDrafted !== undefined ? { whenDrafted: extra.whenDrafted } : {}),
});

describe('extractGroundedPayDates (#6098 step 2)', () => {
  it('resolves Vietnamese and English relative weekdays and periods from Monday-first weeks', () => {
    // 2026-12-03 is Thursday; Monday of this week is 2026-11-30; next Monday is 2026-12-07.
    expect(extractGroundedPayDates('Khách hẹn thứ Sáu tuần sau em chuyển khoản.', '2026-12-03')).toEqual({ dates: ['2026-12-11'], invalid: false });
    expect(extractGroundedPayDates('Khách hẹn thứ Hai tuần tới thanh toán.', '2026-12-03')).toEqual({ dates: ['2026-12-07'], invalid: false });
    expect(extractGroundedPayDates('Sang đầu tuần khách chuyển khoản công nợ.', '2026-12-03')).toEqual({ dates: ['2026-12-07'], invalid: false });
    expect(extractGroundedPayDates('Cuối tuần này bên mua thanh toán.', '2026-12-03')).toEqual({ dates: ['2026-12-06'], invalid: false });
    expect(extractGroundedPayDates('Khách hẹn cuối tháng này thanh toán đủ.', '2026-12-03')).toEqual({ dates: ['2026-12-31'], invalid: false });
    expect(extractGroundedPayDates('Ngày mai khách chuyển khoản phần còn lại.', '2026-12-03')).toEqual({ dates: ['2026-12-04'], invalid: false });
    expect(extractGroundedPayDates('Customer promised to pay next Friday.', '2026-12-03')).toEqual({ dates: ['2026-12-11'], invalid: false });
    expect(extractGroundedPayDates('Will settle at the end of this month.', '2026-12-03')).toEqual({ dates: ['2026-12-31'], invalid: false });
  });

  it('ignores bare Mai (person/company name), vague week references, dot decimals/percents, and named months after cuoi thang', () => {
    expect(extractGroundedPayDates('Chị Mai phụ trách đối soát chuyển khoản.', '2026-12-03')).toEqual({ dates: [], invalid: false });
    expect(extractGroundedPayDates('Tuần sau khách sẽ chuyển khoản.', '2026-12-03')).toEqual({ dates: [], invalid: false });
    expect(extractGroundedPayDates('Khách hẹn cuối tuần sau thanh toán 5.12 triệu (tăng 5.5%, tối đa 12.50%).', '2026-12-03')).toEqual({
      dates: ['2026-12-13'],
      invalid: false,
    });
    expect(extractGroundedPayDates('Khách hẹn cuối tuần sau thanh toán trước 5.5% giá trị.', '2026-12-03')).toEqual({
      dates: ['2026-12-13'],
      invalid: false,
    });
    expect(extractGroundedPayDates('Khách hẹn thanh toán lãi suất lên đến 12.50% vào ngày mai.', '2026-12-03')).toEqual({
      dates: ['2026-12-04'],
      invalid: false,
    });
    expect(extractGroundedPayDates('Khách hẹn thanh toán vào ngày 2026-12-20.', '2026-12-03')).toEqual({
      dates: ['2026-12-20'],
      invalid: false,
    });
    expect(extractGroundedPayDates('Khách hẹn thanh toán vào ngày 20/12/2026.', '2026-12-03')).toEqual({
      dates: ['2026-12-20'],
      invalid: false,
    });
    expect(extractGroundedPayDates('Khách hẹn thanh toán vào ngày 20.12.2026.', '2026-12-03')).toEqual({
      dates: ['2026-12-20'],
      invalid: false,
    });
    expect(extractGroundedPayDates('Khách hẹn thanh toán vào cuối tháng 3 năm 2027.', '2026-12-03')).toEqual({ dates: [], invalid: false });
    expect(extractGroundedPayDates('Cuối tháng, sau khi đối soát xong, khách thanh toán.', '2026-12-03')).toEqual({
      dates: ['2026-12-31'],
      invalid: false,
    });
  });

  it('rejects past week or conflicting week modifiers', () => {
    expect(extractGroundedPayDates('Thứ Sáu tuần trước đã hẹn thanh toán.', '2026-12-03')).toEqual({ dates: [], invalid: true });
    expect(extractGroundedPayDates('Thứ Hai tuần này hoặc thứ Sáu tuần sau thanh toán.', '2026-12-03')).toEqual({ dates: [], invalid: true });
    expect(extractGroundedPayDates('Khách hẹn thứ Hai ngày 11/12/2026 chuyển khoản.', '2026-12-03')).toEqual({ dates: [], invalid: true });
    expect(extractGroundedPayDates('Khách hẹn thứ Sáu tuần sau 04/12/2026 chuyển khoản.', '2026-12-03')).toEqual({ dates: [], invalid: true });
    expect(extractGroundedPayDates('Khách hẹn cuối tháng này 15/12/2026 thanh toán.', '2026-12-03')).toEqual({ dates: [], invalid: true });
    expect(extractGroundedPayDates('Khách hẹn thứ Sáu 2 tuần nữa 18/12/2026 thanh toán.', '2026-12-03')).toEqual({ dates: [], invalid: true });
    expect(extractGroundedPayDates('Khách hẹn cuối tháng này 31/12/2026 thanh toán.', '2026-12-03')).toEqual({ dates: ['2026-12-31'], invalid: false });
  });
});

describe('checkMeetingPayPromise (#6098 step 2)', () => {
  it('accepts a grounded relative payment promise and copies cited line from input', () => {
    const out = checkMeetingPayPromise(`\`\`\`json\n${JSON.stringify({ proposal: { n: 1, date: '2026-12-11' } })}\n\`\`\``, {
      ...BASE,
      lines: [line('  Khách hẹn thứ Sáu tuần sau\nem chuyển khoản.  ')],
    });
    expect(out).toEqual({
      proposal: {
        promisedOn: '2026-12-11',
        citedLine: 'Khách hẹn thứ Sáu tuần sau em chuyển khoản.',
        sourceKind: 'decision',
        sourceIndex: 0,
        itemId: null,
      },
      dropped: 0,
    });
  });

  it('supports action_item whenDrafted fallback', () => {
    const itemId = '11111111-1111-4111-8111-111111111101';
    const out = checkMeetingPayPromise(JSON.stringify({ proposal: { n: 1, date: '2026-12-20' } }), {
      ...BASE,
      lines: [line('Khách sẽ chuyển khoản công nợ', { sourceKind: 'action_item', sourceIndex: null, itemId, whenDrafted: '2026-12-20' })],
    });
    expect(out.proposal).toEqual({
      promisedOn: '2026-12-20',
      citedLine: 'Khách sẽ chuyển khoản công nợ (2026-12-20)',
      sourceKind: 'action_item',
      sourceIndex: null,
      itemId,
    });
  });

  it('returns PAY_PROMISE_EMPTY with dropped = 0 when model cleanly says null', () => {
    let err: unknown;
    try {
      checkMeetingPayPromise(JSON.stringify({ proposal: null }), {
        ...BASE,
        lines: [line('Hai bên thống nhất lịch giao hàng.')],
      });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(PayPromiseError);
    expect((err as PayPromiseError).code).toBe('PAY_PROMISE_EMPTY');
    expect((err as PayPromiseError).dropped).toBe(0);
  });

  it('rejects hallucinated dates, out-of-bounds dates, negated lines, and conflicting two lines (dropped = 1)', () => {
    const capture = (fn: () => unknown): PayPromiseError => {
      try {
        fn();
      } catch (e) {
        return e as PayPromiseError;
      }
      throw new Error('Expected throw');
    };

    const mismatch = capture(() =>
      checkMeetingPayPromise(JSON.stringify({ proposal: { n: 1, date: '2026-12-12' } }), {
        ...BASE,
        lines: [line('Khách hẹn thứ Sáu tuần sau em chuyển khoản.')],
      }),
    );
    expect(mismatch.code).toBe('PAY_PROMISE_EMPTY');
    expect(mismatch.dropped).toBe(1);

    const outOfBounds = capture(() =>
      checkMeetingPayPromise(JSON.stringify({ proposal: { n: 1, date: '2030-01-01' } }), {
        ...BASE,
        lines: [line('Khách hẹn thanh toán vào ngày 2030-01-01.')],
      }),
    );
    expect(outOfBounds.code).toBe('PAY_PROMISE_EMPTY');
    expect(outOfBounds.dropped).toBe(1);

    const negated = capture(() =>
      checkMeetingPayPromise(JSON.stringify({ proposal: { n: 1, date: '2026-12-20' } }), {
        ...BASE,
        lines: [line('Khách chưa thanh toán trước ngày 2026-12-20.')],
      }),
    );
    expect(negated.code).toBe('PAY_PROMISE_EMPTY');
    expect(negated.dropped).toBe(1);

    for (const negLine of [
      'Khách không thể thanh toán vào ngày 20/12/2026.',
      'Khách không đồng ý thanh toán vào ngày 20/12/2026.',
      'Customer will never settle on 2026-12-20.',
    ]) {
      const modalNeg = capture(() =>
        checkMeetingPayPromise(JSON.stringify({ proposal: { n: 1, date: '2026-12-20' } }), {
          ...BASE,
          lines: [line(negLine)],
        }),
      );
      expect(modalNeg.code, negLine).toBe('PAY_PROMISE_EMPTY');
      expect(modalNeg.dropped, negLine).toBe(1);
    }

    const conflictingLines = capture(() =>
      checkMeetingPayPromise(JSON.stringify({ proposal: { n: 1, date: '2026-12-11' } }), {
        ...BASE,
        lines: [
          line('Khách hẹn thứ Sáu tuần sau em chuyển khoản.', { sourceIndex: 0 }),
          line('Chốt dời hạn thanh toán sang 20/12/2026.', { sourceIndex: 1 }),
        ],
      }),
    );
    expect(conflictingLines.code).toBe('PAY_PROMISE_EMPTY');
    expect(conflictingLines.dropped).toBe(1);

    for (const reminderLine of [
      'Nhắc khách thứ Sáu tuần sau chuyển khoản.',
      'Nhớ gửi nhắc trả vào thứ Sáu tuần sau.',
      'Nhắc thu công nợ thứ Sáu tuần sau.',
      'Remind customer to pay next Friday.',
      'Follow up on customer payment at the end of this month.',
    ]) {
      const reminderErr = capture(() =>
        checkMeetingPayPromise(JSON.stringify({ proposal: { n: 1, date: '2026-12-11' } }), {
          ...BASE,
          lines: [line(reminderLine)],
        }),
      );
      expect(reminderErr.code, reminderLine).toBe('PAY_PROMISE_EMPTY');
      expect(reminderErr.dropped, reminderLine).toBe(1);
    }

    const reiterated = checkMeetingPayPromise(JSON.stringify({ proposal: { n: 1, date: '2026-12-15' } }), {
      ...BASE,
      lines: [line('Khách nhắc lại: sẽ thanh toán vào 15/12/2026')],
    });
    expect(reiterated.proposal.promisedOn).toBe('2026-12-15');

    const musicCompany = checkMeetingPayPromise(JSON.stringify({ proposal: { n: 1, date: '2026-12-15' } }), {
      ...BASE,
      lines: [line('Cong ty Am nhac Hoa Mai se thanh toan 15/12/2026')],
    });
    expect(musicCompany.proposal.promisedOn).toBe('2026-12-15');
  });

  it('rejects unparsable output and stealth control characters', () => {
    expect(() =>
      checkMeetingPayPromise('not json', { ...BASE, lines: [line('Khách hẹn thanh toán 2026-12-11')] }),
    ).toThrowError('PAY_PROMISE_UNPARSABLE');
    expect(() =>
      checkMeetingPayPromise(`{"proposal":{"n":1,"date":"2026-12-11"}}\u200B`, {
        ...BASE,
        lines: [line('Khách hẹn thanh toán 2026-12-11')],
      }),
    ).toThrowError('PAY_PROMISE_UNPARSABLE');
  });
});

describe('proposeMeetingPayPromise (#6098 step 2)', () => {
  it('fails closed with PAY_PROMISE_NOTHING before any model call when lines or overdue invoices are empty', async () => {
    let calls = 0;
    const ports = bindPorts(
      { orgId: 'o1', memberUserId: 'u1' },
      {
        model: {
          async generate() {
            calls += 1;
            return { text: '{"proposal":null}', usage: { inputTokens: 1, outputTokens: 1 } };
          },
        },
        memory: { read: async () => [], write: async () => ({ id: 'm1' }), forget: async () => undefined },
        knowledge: noKnowledge,
      },
    );
    await expect(proposeMeetingPayPromise({ ...BASE, overdueInvoiceCount: 0, lines: [line('Khách hẹn 2026-12-11 thanh toán.')] }, ports)).rejects.toThrowError('PAY_PROMISE_NOTHING');
    await expect(proposeMeetingPayPromise({ ...BASE, lines: [] }, ports)).rejects.toThrowError('PAY_PROMISE_NOTHING');
    expect(calls).toBe(0);
  });

  it('calls meetings.pay_promise with overdueInvoiceCount and zero amounts', async () => {
    const seen: ModelPrompt[] = [];
    const ports = bindPorts(
      { orgId: 'o1', memberUserId: 'u1' },
      {
        model: {
          async generate(_who, prompt) {
            seen.push(prompt);
            return { text: JSON.stringify({ proposal: { n: 1, date: '2026-12-11' } }), usage: { inputTokens: 12, outputTokens: 8 } };
          },
        },
        memory: { read: async () => [], write: async () => ({ id: 'm1' }), forget: async () => undefined },
        knowledge: noKnowledge,
      },
    );
    const res = await proposeMeetingPayPromise(
      { ...BASE, lines: [line('Khách hẹn thứ Sáu tuần sau em chuyển khoản.')] },
      ports,
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]?.feature).toBe('meetings.pay_promise');
    expect(seen[0]?.user).toContain('"overdueInvoiceCount":2');
    expect(res.answer.proposal.promisedOn).toBe('2026-12-11');
  });
});
