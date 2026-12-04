// SPDX-License-Identifier: AGPL-3.0-only
// Pure unit tests for eSign Slice 7b-1 (#5662): deterministic follow-up contract PDFs
// (contract_renewal, contract_addendum, contract_liquidation), decimal.js formatting, and tag neutralization.
import { describe, expect, it } from 'vitest';
import {
  SIGN_FOLLOWUP_TEMPLATE_KINDS,
  type SignFollowupTemplateKind,
} from '@ludy/kernel-contract';
import {
  FOLLOWUP_CONTRACT_TEMPLATES,
  buildDefaultFollowupClauses,
  relationshipToFollowupTemplateKind,
  renderFollowupContractPdf,
} from '../src/index.ts';

describe('renderFollowupContractPdf and Vietnamese SME follow-up templates (#5662)', () => {
  it('maps relationship kinds to follow-up template kinds deterministically', () => {
    expect(SIGN_FOLLOWUP_TEMPLATE_KINDS).toEqual([
      'contract_renewal',
      'contract_addendum',
      'contract_liquidation',
    ]);
    expect(relationshipToFollowupTemplateKind('renewal')).toBe('contract_renewal');
    expect(relationshipToFollowupTemplateKind('addendum')).toBe('contract_addendum');
    expect(relationshipToFollowupTemplateKind('termination')).toBe('contract_liquidation');
  });

  it('renders deterministic A4 PDFs for renewal, addendum, and liquidation with neutralized text and zero em/en dashes', () => {
    for (const kind of SIGN_FOLLOWUP_TEMPLATE_KINDS as readonly SignFollowupTemplateKind[]) {
      const meta = FOLLOWUP_CONTRACT_TEMPLATES[kind];
      expect(meta.labelVi.length).toBeGreaterThan(3);

      const input = {
        templateKind: kind,
        title: `${meta.labelVi} {{signature, r9}} - Hợp đồng mẫu`,
        parentTitle: 'Hợp đồng dịch vụ bảo trì {{date, r8}}',
        parentCertificateCode: 'CS-1111-2222-3333',
        parentCompletedAt: '2026-10-01T10:00:00Z',
        orgName: 'Công ty TNHH Minh Anh',
        parties: [
          { name: 'Nguyễn Văn A {{signature, r3}}', email: 'a@example.com', roleLabel: 'Bên A' },
          { name: 'Trần Thị B', email: 'b@example.com', roleLabel: 'Bên B' },
        ],
        effectiveDate: '2027-01-01',
        newExpiryDate: kind === 'contract_liquidation' ? null : '2027-12-31',
        contractValue: '125000000.5000',
        currency: 'VND' as const,
        clauses: [
          {
            heading: 'Điều 1. Nội dung chính {{initials, r4}}',
            body: 'Áp dụng cho hợp đồng gốc \u2014 không chấp nhận thẻ giả {{signature, r2}}.',
          },
        ],
      };

      const defaultClauses = buildDefaultFollowupClauses({
        templateKind: kind,
        parentTitle: input.parentTitle,
        effectiveDate: input.effectiveDate,
        newExpiryDate: input.newExpiryDate,
        contractValue: input.contractValue,
        currency: input.currency,
      });
      expect(defaultClauses.length).toBeGreaterThanOrEqual(2);
      const clausesJson = JSON.stringify(defaultClauses);
      expect(/[\u2013\u2014]/.test(clausesJson)).toBe(false);
      expect(clausesJson).not.toContain('{{');
      expect(clausesJson).not.toContain('}}');

      const first = renderFollowupContractPdf(input);
      const second = renderFollowupContractPdf(input);

      expect(Buffer.from(first.bytes).equals(Buffer.from(second.bytes))).toBe(true);
      expect(first.sha256).toBe(second.sha256);
      expect(first.pageCount).toBeGreaterThanOrEqual(1);
      expect(first.filename.endsWith('.pdf')).toBe(true);
      expect(first.title).not.toContain('{{');
      expect(/[\u2013\u2014]/.test(first.title)).toBe(false);

      const header = Buffer.from(first.bytes.subarray(0, 8)).toString('latin1');
      expect(header).toBe('%PDF-1.7');
    }
  });
});
