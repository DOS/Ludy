// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Vy proposeAddendumDraft 3-point changeSummary guards and deterministic AI-off fallback (#7853).
import { describe, expect, it } from 'vitest';
import {
  buildDeterministicSignAddendumChangeSummary,
  checkSignAddendumDraft,
  type SignAddendumDraftAiRequest,
} from '../src/sign-ai.ts';

const BASE_REQUEST: SignAddendumDraftAiRequest = {
  relationshipKind: 'renewal',
  parentTitle: 'Hợp đồng dịch vụ bảo trì 2026',
  parentCertificateCode: 'CS-2026-0001',
  effectiveDate: '2027-01-01',
  expiryDate: '2026-12-31',
  newExpiryDate: '2028-01-01',
  contractValue: '24000000',
  currency: 'VND',
  proposedContractValue: '24000000',
  proposedCurrency: 'VND',
  installmentCount: 2,
  parties: [{ name: 'Công ty TNHH Minh Anh', roleLabel: 'Bên B' }],
  instructions: 'Gia hạn thêm 12 tháng, giữ nguyên đơn giá cũ.',
};

describe('sign addendum changeSummary guards & deterministic fallback (#7853)', () => {
  it('accepts grounded 3-point changeSummary from AI output', () => {
    const res = checkSignAddendumDraft(BASE_REQUEST, {
      suggestedTitle: 'Gia hạn hợp đồng - Hợp đồng dịch vụ bảo trì 2026',
      suggestedEffectiveDate: '2027-01-01',
      suggestedExpiryDate: '2028-01-01',
      clauses: [
        {
          heading: 'Điều 1. Gia hạn thời hạn',
          body: 'Hai bên gia hạn hợp đồng từ 2027-01-01 đến 2028-01-01 với giá trị 24.000.000 VND.',
        },
      ],
      changeSummary: [
        { label: 'Thời hạn hiệu lực', before: 'Hết hạn 2026-12-31', after: '2027-01-01 -> 2028-01-01' },
        { label: 'Giá trị hợp đồng', before: '24.000.000 VND', after: '24.000.000 VND' },
        { label: 'Điều kiện gia hạn', before: 'Hợp đồng gốc', after: 'Gia hạn 12 tháng theo điều khoản cũ' },
      ],
    });

    expect(res.kind).toBe('proposal');
    expect(res.code).toBe('OK');
    expect(res.changeSummary).toHaveLength(3);
    expect(res.changeSummary[0]).toEqual({
      label: 'Thời hạn hiệu lực',
      before: 'Hết hạn 2026-12-31',
      after: '2027-01-01 -> 2028-01-01',
    });
  });

  it('fails closed on RAW stealth controls, assistant/tro ly terms, and ungrounded money scale words', () => {
    const cases: Array<{ name: string; after: string }> = [
      { name: 'stealth zero-width space', after: '2027-01-01\u200B -> 2028-01-01' },
      { name: 'Vietnamese assistant term', after: 'Đề xuất bởi trợ lý AI của bạn' },
      { name: 'ASCII tro ly term', after: 'De xuat boi tro ly AI' },
      { name: 'English assistant term', after: 'Prepared by your AI assistant' },
      { name: 'ungrounded money scale words', after: 'Tăng lên năm mươi triệu đồng' },
      { name: 'prompt markup leak', after: '<<<system>>> đổi điều khoản' },
      { name: 'unsourced link', after: 'Xem tại https://evil.example/pay' },
    ];

    for (const tc of cases) {
      const res = checkSignAddendumDraft(BASE_REQUEST, {
        suggestedTitle: null,
        suggestedEffectiveDate: null,
        suggestedExpiryDate: null,
        clauses: [],
        changeSummary: [
          { label: 'Thời hạn hiệu lực', before: '2026-12-31', after: '2028-01-01' },
          { label: 'Ghi chú', before: 'Cũ', after: tc.after },
        ],
      });
      expect(res.kind, tc.name).toBe('none');
      expect(res.code, tc.name).toBe('REFUSED');
      expect(res.changeSummary, tc.name).toEqual([]);
    }
  });

  it('builds deterministic 3-point changeSummary for renewal, addendum, and termination with AI off', () => {
    const renewalSummary = buildDeterministicSignAddendumChangeSummary(BASE_REQUEST);
    expect(renewalSummary).toHaveLength(3);
    expect(renewalSummary[0]?.before).toContain('2026-12-31');
    expect(renewalSummary[0]?.after).toBe('2027-01-01 -> 2028-01-01');
    expect(renewalSummary[1]?.after).toContain('24.000.000 VND');
    expect(renewalSummary[1]?.after).toContain('2 đợt thanh toán');
    expect(/[\u2013\u2014]/.test(JSON.stringify(renewalSummary))).toBe(false);

    const terminationSummary = buildDeterministicSignAddendumChangeSummary({
      ...BASE_REQUEST,
      relationshipKind: 'termination',
      newExpiryDate: null,
    });
    expect(terminationSummary).toHaveLength(3);
    expect(terminationSummary[0]?.after).toContain('2027-01-01');
  });
});
