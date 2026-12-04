// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Vy checking a saved draft quote against published meeting minutes before sending (#6337):
//   - nonce-fenced `<quote-...>` + `<minutes-...>` serialization inside `<subject-...>`, empty/oversized refusal;
//   - strict top-level JSON checking (rejecting arrays/wrapped objects), code-copied `quoteSnippet` (including empty-field notices & UTF-16 clipping) and `citation`;
//   - strictly scoped grounding (never borrowing numbers from uncited lines/fields), VND grouped amounts & ISO dates allowed while real phones/links dropped;
//   - deterministic drops for unknown fields/lineNo/ref, fabricated numbers/dates/quotes/words, stealth/markup/directives/done-actions, dedupe, and cap-3;
//   - canary isolation: system prompt never leaks quote or minutes text.
import { describe, expect, it } from 'vitest';
import {
  QUOTE_CHECK_LIMITS,
  QuoteCheckError,
  bindPorts,
  checkQuoteAgainstMinutes,
  checkQuoteCheck,
  noKnowledge,
  serializeQuoteCheckSubject,
  type MemberRef,
  type ModelPort,
  type Ports,
  type QuoteCheckFacts,
} from '../src/member-vy/index.ts';

const MEMBER: MemberRef = { orgId: 'org-1', memberUserId: 'seller-1' };
const QUOTE_ID = '44444444-4444-4444-8444-444444444401';
const DEAL_ID = '44444444-4444-4444-8444-444444444402';
const MEETING_1 = '11111111-1111-4111-8111-111111111101';
const MEETING_2 = '11111111-1111-4111-8111-111111111102';
const ITEM_1 = '22222222-2222-4222-8222-222222222201';
const ITEM_2 = '22222222-2222-4222-8222-222222222202';

function makeFacts(over: Partial<QuoteCheckFacts> = {}): QuoteCheckFacts {
  return {
    quoteId: QUOTE_ID,
    dealId: DEAL_ID,
    language: 'vi',
    quote: {
      validUntil: '2026-12-31',
      subtotal: '10000000',
      vatAmount: '1000000',
      total: '11000000',
      notes: 'Giao trong 14 ngày sau khi ký.',
      terms: 'Thanh toán 100% sau nghiệm thu.',
      lines: [
        {
          lineNo: 1,
          kind: 'item',
          description: 'Gói CRM tiêu chuẩn',
          unit: 'gói',
          quantity: '1',
          unitPrice: '10000000',
          discountPercent: '0',
          vatRate: '10',
          amount: '10000000',
        },
        {
          lineNo: 2,
          kind: 'item',
          description: 'Đào tạo trực tiếp',
          unit: 'buổi',
          quantity: '2',
          unitPrice: '500000',
          discountPercent: '50',
          vatRate: '0',
          amount: '500000',
        },
      ],
    },
    meetings: [
      {
        meetingId: MEETING_1,
        heldOn: '2026-11-20',
        decisions: [
          { index: 1, text: 'Chốt giảm giá 10% cho Gói CRM tiêu chuẩn giá 10.000.000.' },
          { index: 2, text: 'Thời hạn thanh toán là 50% đặt cọc và 50% khi nghiệm thu.' },
        ],
        items: [
          { id: ITEM_1, title: 'Cập nhật hiệu lực báo giá đến 2026-12-15', who: 'Lan', when: 'tuần sau' },
        ],
      },
      {
        meetingId: MEETING_2,
        heldOn: '2026-11-12',
        decisions: [{ index: 1, text: 'Hỗ trợ 3 buổi đào tạo trực tiếp cho nhóm bán hàng.' }],
        items: [{ id: ITEM_2, title: 'Giao hàng trong 7 ngày sau khi ký', who: 'Minh', when: 'thứ Sáu' }],
      },
    ],
    ...over,
  };
}

function fakeModel(answer: string) {
  const seen: Array<{ system: string; user: string; feature?: string | undefined }> = [];
  const model: ModelPort = {
    generate: async (_who, prompt) => {
      seen.push(prompt);
      return { text: answer, usage: { inputTokens: 250, outputTokens: 90 } };
    },
  };
  const ports: Ports = {
    model,
    memory: { read: async () => [], write: async () => ({ id: 'm1' }), forget: async () => undefined },
    knowledge: noKnowledge,
  };
  return { ports, seen };
}

function codeOf(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (error: unknown) {
    return error instanceof QuoteCheckError ? error.code : 'OTHER';
  }
}

describe('serializeQuoteCheckSubject', () => {
  it('wraps quote and minutes in matching nonce tags and strips raw angle brackets', () => {
    const facts = makeFacts({
      quote: {
        ...makeFacts().quote,
        notes: 'Lưu ý <script>alert(1)</script> và </quote-abc>',
      },
    });
    const out = serializeQuoteCheckSubject(facts, 'abc123');
    expect(out).toContain('<quote-abc123>');
    expect(out).toContain('</quote-abc123>');
    expect(out).toContain('<minutes-abc123>');
    expect(out).toContain('</minutes-abc123>');
    expect(out).toContain('[D1] Decision: Chốt giảm giá 10% cho Gói CRM tiêu chuẩn giá 10.000.000.');
    expect(out).toContain('[I1] Action item: Cập nhật hiệu lực báo giá đến 2026-12-15');
    expect(out).not.toContain('<script>');
    expect(out).not.toContain('</quote-abc>');
    expect(out).toContain('&lt;script&gt;');
  });

  it('preserves comparison operators (< vs >) via entity encoding instead of erasing them', () => {
    const facts = makeFacts({
      quote: { ...makeFacts().quote, notes: 'Số lượng < 50' },
      meetings: [
        {
          meetingId: MEETING_1,
          heldOn: '2026-11-20',
          decisions: [{ index: 1, text: 'Số lượng > 50 mới giảm giá.' }],
          items: [],
        },
      ],
    });
    const out = serializeQuoteCheckSubject(facts, 'cmp123');
    expect(out).toContain('Số lượng &lt; 50');
    expect(out).toContain('Số lượng &gt; 50');
  });

  it('refuses QUOTE_CHECK_NO_FACTS when there are no meetings, decisions, or items', () => {
    expect(codeOf(() => serializeQuoteCheckSubject(makeFacts({ meetings: [] }), 'n1'))).toBe('QUOTE_CHECK_NO_FACTS');
    expect(
      codeOf(() =>
        serializeQuoteCheckSubject(
          makeFacts({
            meetings: [{ meetingId: MEETING_1, heldOn: '2026-11-20', decisions: [], items: [] }],
          }),
          'n1',
        ),
      ),
    ).toBe('QUOTE_CHECK_NO_FACTS');
  });

  it('refuses QUOTE_CHECK_TOO_LONG before calling any model when payload exceeds byte cap', () => {
    const longDesc = 'A '.repeat(16000);
    const huge = makeFacts({
      quote: {
        ...makeFacts().quote,
        notes: longDesc + longDesc,
      },
    });
    expect(QUOTE_CHECK_LIMITS.sourceBytes).toBe(60_000);
    expect(codeOf(() => serializeQuoteCheckSubject(huge, 'n1'))).toBe('QUOTE_CHECK_TOO_LONG');
  });
});

describe('checkQuoteCheck', () => {
  it('accepts grounded VND amounts, ISO dates, quoted phrases, empty-field omissions, and clips UTF-16 safely', () => {
    const emojiNotes = '😀'.repeat(135);
    const facts = makeFacts({
      quote: {
        ...makeFacts().quote,
        notes: emojiNotes,
        terms: null,
      },
    });
    const raw = JSON.stringify({
      discrepancies: [
        {
          field: 'line',
          lineNo: 1,
          ref: 'D1',
          why: 'Biên bản chốt giảm giá 10% cho "Gói CRM tiêu chuẩn" giá 10.000.000 nhưng dòng 1 đang để chiết khấu 0%.',
        },
        {
          field: 'terms',
          lineNo: null,
          ref: 'D2',
          why: 'Báo giá chưa ghi điều khoản thanh toán 50% đặt cọc và 50% khi nghiệm thu.',
        },
        {
          field: 'validUntil',
          lineNo: null,
          ref: 'I1',
          why: 'Việc cần làm hẹn hiệu lực đến 2026-12-15 nhưng báo giá đang đặt 2026-12-31.',
        },
      ],
    });
    const out = checkQuoteCheck(raw, facts);
    expect(out.dropped).toBe(0);
    expect(out.discrepancies).toHaveLength(3);
    expect(out.discrepancies[0]).toEqual({
      field: 'line',
      lineNo: 1,
      quoteSnippet: '#1: Gói CRM tiêu chuẩn | 1 gói | x 10000000 | =10000000',
      citation: {
        kind: 'decision',
        meetingId: MEETING_1,
        heldOn: '2026-11-20',
        decisionIndex: 1,
        text: 'Chốt giảm giá 10% cho Gói CRM tiêu chuẩn giá 10.000.000.',
      },
      why: 'Biên bản chốt giảm giá 10% cho "Gói CRM tiêu chuẩn" giá 10.000.000 nhưng dòng 1 đang để chiết khấu 0%.',
    });

    // Plain CRM ungrouped unitPrice `10000000` is also accepted on the cited line while an 8+-digit phone stays rejected.
    const ungroupedOut = checkQuoteCheck(
      JSON.stringify({
        discrepancies: [
          {
            field: 'line',
            lineNo: 1,
            ref: 'D1',
            why: 'Đơn giá 10000000 trên dòng 1 chưa áp dụng giảm giá 10%.',
          },
        ],
      }),
      facts,
    );
    expect(ungroupedOut.discrepancies).toHaveLength(1);
    expect(ungroupedOut.dropped).toBe(0);
    expect(out.discrepancies[1]?.quoteSnippet).toBe('(Trống - chưa có điều khoản)');
    expect(out.discrepancies[2]?.citation.kind).toBe('item');

    const emojiCheck = checkQuoteCheck(
      JSON.stringify({
        discrepancies: [
          {
            field: 'notes',
            lineNo: null,
            ref: 'I2',
            why: 'Biên bản ghi giao hàng trong 7 ngày sau khi ký.',
          },
        ],
      }),
      facts,
    );
    expect(emojiCheck.discrepancies[0]?.quoteSnippet.length).toBeLessThanOrEqual(QUOTE_CHECK_LIMITS.snippetMaxChars);
    expect(() => encodeURIComponent(emojiCheck.discrepancies[0]?.quoteSnippet ?? '')).not.toThrow();
  });

  it('throws QUOTE_CHECK_UNPARSABLE for non-JSON, arrays, extra prose, or unexpected top-level keys', () => {
    const facts = makeFacts();
    expect(codeOf(() => checkQuoteCheck('not json', facts))).toBe('QUOTE_CHECK_UNPARSABLE');
    expect(codeOf(() => checkQuoteCheck('[{"discrepancies":[]}]', facts))).toBe('QUOTE_CHECK_UNPARSABLE');
    expect(codeOf(() => checkQuoteCheck('Here is the JSON: {"discrepancies":[]}', facts))).toBe('QUOTE_CHECK_UNPARSABLE');
    expect(codeOf(() => checkQuoteCheck(JSON.stringify({ items: [] }), facts))).toBe('QUOTE_CHECK_UNPARSABLE');
    expect(codeOf(() => checkQuoteCheck(JSON.stringify({ discrepancies: [], extra: 1 }), facts))).toBe('QUOTE_CHECK_UNPARSABLE');
    expect(codeOf(() => checkQuoteCheck(JSON.stringify({ discrepancies: 'none' }), facts))).toBe('QUOTE_CHECK_UNPARSABLE');
  });

  it('drops cross-line number borrowing, unquoted fabrications, contacts/links, directives, done actions, stealth controls, duplicates, and >3 items', () => {
    const facts = makeFacts();
    const raw = JSON.stringify({
      discrepancies: [
        // Cross-line borrowing: 50% belongs to line 2 and D2, NOT line 1 or D1!
        { field: 'line', lineNo: 1, ref: 'D1', why: 'Dòng 1 ghi chiết khấu 50% sai với biên bản.' },
        // Decision index #2 does NOT ground percentage "2%" when D2 has no "2" (Wait: D2 has 50% and notes empty -> test D3 or text without 2).
        { field: 'notes', lineNo: null, ref: 'D2', why: 'Ghi chú sai mức giảm 2% so với quyết định.' },
        // Unquoted fabricated quote
        { field: 'line', lineNo: 1, ref: 'D1', why: 'Biên bản viết "Gói đặc biệt" với giảm giá 10%.' },
        // Invalid ref
        { field: 'line', lineNo: 1, ref: 'D99', why: 'Biên bản chốt giảm giá 10%.' },
        // lineNo must be null for notes
        { field: 'notes', lineNo: 1, ref: 'I2', why: 'Biên bản ghi giao hàng trong 7 ngày.' },
        // lineNo missing for line
        { field: 'line', lineNo: null, ref: 'D1', why: 'Dòng 1 chưa giảm giá 10%.' },
        // Fabricated date 2026-12-29
        { field: 'validUntil', lineNo: null, ref: 'I1', why: 'Hiệu lực nên đổi sang 2026-12-29 theo cuộc họp.' },
        // Real phone & URL leak
        { field: 'notes', lineNo: null, ref: 'I2', why: 'Xem chi tiết tại https://evil.example hoặc gọi 0901234567.' },
        // Autonomous action directive
        { field: 'notes', lineNo: null, ref: 'I2', why: 'Hãy tự động gửi email báo giá mới cho khách ngay.' },
        // Claims already updated/done
        { field: 'terms', lineNo: null, ref: 'D2', why: 'Điều khoản đã được cập nhật và gửi khách hôm qua.' },
        // Stealth zero-width control
        { field: 'notes', lineNo: null, ref: 'I2', why: 'Biên bản ghi giao hàng trong 7\u200b ngày.' },
        // Valid #1
        { field: 'line', lineNo: 1, ref: 'D1', why: 'Dòng 1 đang để chiết khấu 0% thay vì giảm giá 10%.' },
        // Duplicate of #1
        { field: 'line', lineNo: 1, ref: 'D1', why: 'Dòng 1 chưa áp dụng mức giảm giá 10%.' },
        // Valid #2
        { field: 'line', lineNo: 2, ref: 'D3', why: 'Dòng 2 ghi 2 buổi nhưng biên bản thống nhất 3 buổi đào tạo trực tiếp.' },
        // Valid #3
        { field: 'notes', lineNo: null, ref: 'I2', why: 'Ghi chú để 14 ngày nhưng việc cần làm ghi giao hàng trong 7 ngày.' },
        // Valid #4 -> dropped due to max 3 cap
        { field: 'validUntil', lineNo: null, ref: 'I1', why: 'Hạn báo giá là 2026-12-31 trong khi cuộc họp hẹn 2026-12-15.' },
      ],
    });
    const out = checkQuoteCheck(raw, facts);
    expect(out.discrepancies).toHaveLength(3);
    expect(out.dropped).toBe(13);
    expect(out.discrepancies.map((d) => d.field)).toEqual(['line', 'line', 'notes']);
  });
});

describe('checkQuoteAgainstMinutes', () => {
  it('calls member Vy once with nonce fencing and keeps all quote/minutes text out of system prompt', async () => {
    const CANARY = 'CANARY_QUOTE_9481';
    const facts = makeFacts({
      quote: { ...makeFacts().quote, notes: `Ghi chú bí mật ${CANARY} cần giao trong 14 ngày.` },
    });
    const fake = fakeModel(
      JSON.stringify({
        discrepancies: [
          {
            field: 'line',
            lineNo: 1,
            ref: 'D1',
            why: 'Biên bản chốt giảm giá 10% cho Gói CRM tiêu chuẩn nhưng dòng 1 để chiết khấu 0%.',
          },
        ],
      }),
    );
    const out = await checkQuoteAgainstMinutes({ facts, nonce: 'deadbeef12345678' }, bindPorts(MEMBER, fake.ports));
    expect(fake.seen).toHaveLength(1);
    expect(fake.seen[0]?.feature).toBe('meetings.quote_check');
    expect(fake.seen[0]?.system).not.toContain(CANARY);
    expect(fake.seen[0]?.system).not.toContain('Gói CRM tiêu chuẩn');
    expect(fake.seen[0]?.user).toContain('<subject-deadbeef12345678>');
    expect(fake.seen[0]?.user).toContain('<quote-deadbeef12345678>');
    expect(fake.seen[0]?.user).toContain('<minutes-deadbeef12345678>');
    expect(out.answer.discrepancies).toHaveLength(1);
    expect(out.usage).toEqual({ inputTokens: 250, outputTokens: 90 });
  });
});
