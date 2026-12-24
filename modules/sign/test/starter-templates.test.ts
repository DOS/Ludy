// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for Ludy eSign Slice 12a (#6667) & Slice 38 (#7883): 9 Vietnamese SME starter templates,
// STARTER_TEMPLATE_CATALOG ordering, deterministic zero-typing variables, preplacedFields 0..1 geometry,
// {{ / }} neutralization, and decimal string money formatting.
import { describe, expect, it } from 'vitest';
import { SIGN_STARTER_TEMPLATE_KINDS, type SignStarterTemplateKind } from '@ludy/kernel-contract';
import {
  STARTER_CONTRACT_TEMPLATES,
  STARTER_TEMPLATE_CATALOG,
  addMonthsToIsoDate,
  buildDeterministicStarterVariables,
  buildStarterContractClauses,
  formatContractDecimalAmount,
  neutralizeContractInputText,
  renderStarterContractPdf,
} from '../src/contract-drafter.ts';

describe('Vietnamese SME starter template pack (#6667)', () => {
  it('exposes all 14 starter kinds with top 4 SME staples ordered first in STARTER_TEMPLATE_CATALOG', () => {
    expect(SIGN_STARTER_TEMPLATE_KINDS).toEqual([
      'service_agreement',
      'office_house_lease',
      'nda_mutual',
      'acceptance_minutes',
      'liquidation_minutes',
      'freelancer_contract',
      'goods_purchase',
      'business_cooperation',
      'combined_acceptance_liquidation',
      'internal_advance_request',
      'employee_asset_handover',
      'internal_employee_nda',
      'company_handbook_ack',
      'internal_signing_auth',
    ]);

    expect(STARTER_TEMPLATE_CATALOG.map((item) => item.kind)).toEqual([
      'service_agreement',
      'office_house_lease',
      'nda_mutual',
      'acceptance_minutes',
      'liquidation_minutes',
      'freelancer_contract',
      'goods_purchase',
      'business_cooperation',
      'combined_acceptance_liquidation',
      'internal_advance_request',
      'employee_asset_handover',
      'internal_employee_nda',
      'company_handbook_ack',
      'internal_signing_auth',
    ]);

    STARTER_TEMPLATE_CATALOG.forEach((item, index) => {
      expect(item.featuredOrder).toBe(index + 1);
      expect(item.defaultRolesCount).toBe(2);
      expect(item.defaultFieldsCount).toBe(6);
      expect(item.labelVi.length).toBeGreaterThan(3);
      expect(item.labelEn.length).toBeGreaterThan(3);
      expect(item.descriptionVi.length).toBeGreaterThan(10);
      expect(item.descriptionEn.length).toBeGreaterThan(10);
      expect(item.estimatedMinutes).toBeGreaterThanOrEqual(1);
    });
  });

  it('includes complete Vietnam Civil Code 2015 clauses for office_house_lease', () => {
    const meta = STARTER_CONTRACT_TEMPLATES.office_house_lease;
    expect(meta.labelVi).toBe('Hợp đồng thuê văn phòng / nhà ở');
    expect(meta.labelEn).toBe('Office & House Lease Agreement');
    expect(meta.partyARoleVi).toContain('Bên cho thuê');
    expect(meta.partyBRoleVi).toContain('Bên thuê');
    expect(meta.requiresValue).toBe(true);

    const vars = buildDeterministicStarterVariables({
      kind: 'office_house_lease',
      orgName: 'Công ty TNHH Bất Động Sản Minh Tâm',
      orgTaxCode: '0312345678',
      orgAddress: '25 Lê Lợi, Quận 1, TP. Hồ Chí Minh',
      orgRepresentative: 'Nguyễn Văn An',
      todayIso: '2026-12-05',
    });
    const clauses = buildStarterContractClauses({
      ...vars,
      contractValue: '35000000',
      currency: 'VND',
    });

    expect(clauses.length).toBeGreaterThanOrEqual(6);
    const fullText = clauses.map((c) => `${c.heading} ${c.body}`).join('\n');
    expect(fullText).toContain('Bộ luật Dân sự 2015');
    expect(fullText).toContain('35.000.000 VND');
    expect(fullText).toContain('đặt cọc');
    expect(fullText).toContain('điện, nước');
    expect(fullText).toContain('30 ngày');
    expect(fullText).toContain('bất khả kháng');
    expect(fullText).not.toMatch(/[\u2013\u2014]/);
  });

  it('renders valid A4 PDFs with bounded, non-overlapping r1/r2 preplacedFields across all 9 kinds', () => {
    for (const kind of SIGN_STARTER_TEMPLATE_KINDS as readonly SignStarterTemplateKind[]) {
      const vars = buildDeterministicStarterVariables({
        kind,
        orgName: 'Công ty TNHH Ánh Dương {{signature, r9}}',
        orgTaxCode: '0312345678',
        orgAddress: '12 Nguyễn Huệ, Quận 1, TP. Hồ Chí Minh',
        orgRepresentative: 'Trần Thị Bình',
        crmContact: {
          name: 'Lê Minh Khôi',
          companyName: 'Công ty Cổ phần Phương Nam {{date, r8}}',
          taxCode: '0109876543',
          address: '88 Láng Hạ, Hà Nội',
        },
        todayIso: '2026-12-05',
      });

      const rendered = renderStarterContractPdf({
        ...vars,
        contractValue: kind === 'nda_mutual' ? null : '18500000.50',
        currency: 'VND',
      });

      const pdfHeader = Buffer.from(rendered.bytes.subarray(0, 8)).toString('latin1');
      expect(pdfHeader).toBe('%PDF-1.7');
      expect(rendered.pageCount).toBeGreaterThanOrEqual(1);
      expect(rendered.title).not.toContain('{{');
      expect(rendered.title).not.toContain('}}');
      expect(rendered.preplacedFields).toHaveLength(6);

      const r1Fields = rendered.preplacedFields.filter((f) => f.roleKey === 'r1');
      const r2Fields = rendered.preplacedFields.filter((f) => f.roleKey === 'r2');
      expect(r1Fields.map((f) => f.fieldType)).toEqual(['signature', 'date', 'text']);
      expect(r2Fields.map((f) => f.fieldType)).toEqual(['signature', 'date', 'text']);

      for (const field of rendered.preplacedFields) {
        expect(field.pageNumber).toBe(rendered.pageCount);
        expect(field.xNorm).toBeGreaterThanOrEqual(0);
        expect(field.yNorm).toBeGreaterThanOrEqual(0);
        expect(field.wNorm).toBeGreaterThan(0);
        expect(field.hNorm).toBeGreaterThan(0);
        expect(field.xNorm + field.wNorm).toBeLessThanOrEqual(1);
        expect(field.yNorm + field.hNorm).toBeLessThanOrEqual(1);
      }

      const maxR1Right = Math.max(...r1Fields.map((f) => f.xNorm + f.wNorm));
      const minR2Left = Math.min(...r2Fields.map((f) => f.xNorm));
      expect(maxR1Right).toBeLessThan(0.5);
      expect(minR2Left).toBeGreaterThan(0.5);
      expect(maxR1Right).toBeLessThan(minR2Left);
    }
  });

  it('neutralizes nested {{ / }} injection payloads and validates decimal string money strictly', () => {
    expect(neutralizeContractInputText('Tenant {{{{signature, r1}}}} \u2014 {{date, r2}}')).toBe(
      'Tenant { { { {signature, r1} } } } - { {date, r2} }',
    );
    expect(formatContractDecimalAmount('25000000', 'VND')).toBe('25.000.000 VND');
    expect(formatContractDecimalAmount('1500.25', 'USD')).toBe('1,500.25 USD');
    expect(() => formatContractDecimalAmount('25,000,000', 'VND')).toThrow();
    expect(() => formatContractDecimalAmount('-500', 'VND')).toThrow();
    expect(() => formatContractDecimalAmount('1e6', 'VND')).toThrow();
  });

  it('clamps month-end dates when adding months without overflowing into the next month', () => {
    expect(addMonthsToIsoDate('2026-01-31', 1)).toBe('2026-02-28');
    expect(addMonthsToIsoDate('2024-01-31', 1)).toBe('2024-02-29');
    expect(addMonthsToIsoDate('2026-08-31', 1)).toBe('2026-09-30');
    expect(addMonthsToIsoDate('2026-08-31', 6)).toBe('2027-02-28');
    expect(addMonthsToIsoDate('2026-01-31', 12)).toBe('2027-01-31');
  });

  it('includes Vietnam SME legal clauses and valid 2-role / 6-field PDFs for goods_purchase, business_cooperation, and combined_acceptance_liquidation (#7883)', () => {
    const newKinds: readonly SignStarterTemplateKind[] = [
      'goods_purchase',
      'business_cooperation',
      'combined_acceptance_liquidation',
    ];
    for (const kind of newKinds) {
      const vars = buildDeterministicStarterVariables({
        kind,
        orgName: 'Công ty TNHH Minh Phát',
        orgTaxCode: '0312345678',
        orgAddress: '100 Pasteur, Quận 1, TP. Hồ Chí Minh',
        orgRepresentative: 'Nguyễn Văn Hùng',
        crmContact: {
          name: 'Phạm Thị Lan',
          companyName: 'Công ty Cổ phần Thương mại Việt Tiến',
          taxCode: '0109876543',
          address: '45 Tràng Tiền, Hà Nội',
        },
        todayIso: '2026-12-10',
      });
      const draft = {
        ...vars,
        contractNumber: '38/2026/HĐ-LUDY',
        contractValue: '120000000',
        currency: 'VND' as const,
      };
      const clauses = buildStarterContractClauses(draft);
      const fullText = clauses.map((c) => `${c.heading} ${c.body}`).join('\n');
      expect(fullText).toContain('120.000.000 VND');
      expect(fullText).toContain('GTGT');
      expect(fullText).toContain('hóa đơn điện tử');
      expect(fullText).not.toMatch(/[\u2013\u2014]/);

      if (kind === 'goods_purchase') {
        expect(fullText).toContain('Luật Thương mại 2005');
        expect(fullText).toContain('8%');
      } else if (kind === 'business_cooperation') {
        expect(fullText).toContain('Bộ luật Dân sự 2015');
        expect(fullText).toContain('30 ngày');
      } else {
        expect(fullText).toContain('38/2026/HĐ-LUDY');
        expect(fullText).toContain('2026-12-10');
        expect(vars.expiryDate).toBeNull();
      }

      const rendered = renderStarterContractPdf(draft);
      expect(Buffer.from(rendered.bytes.subarray(0, 8)).toString('latin1')).toBe('%PDF-1.7');
      expect(rendered.preplacedFields).toHaveLength(6);
      expect(new Set(rendered.preplacedFields.map((f) => f.roleKey))).toEqual(new Set(['r1', 'r2']));
    }
  });

  it('includes 5 Wave 43E internal employee SME starter templates under internal_team with offline A4 PDFs, Vietnamese diacritics, and bounded r1/r2 fields (#12488)', () => {
    const internalKinds: readonly SignStarterTemplateKind[] = [
      'internal_advance_request',
      'employee_asset_handover',
      'internal_employee_nda',
      'company_handbook_ack',
      'internal_signing_auth',
    ];

    const internalCatalog = STARTER_TEMPLATE_CATALOG.filter((item) => item.category === 'internal_team');
    expect(internalCatalog.map((item) => item.kind)).toEqual([...internalKinds]);

    for (const kind of internalKinds) {
      const meta = STARTER_CONTRACT_TEMPLATES[kind];
      expect(meta.labelVi.length).toBeGreaterThan(10);
      expect(meta.labelEn.length).toBeGreaterThan(10);
      expect(meta.headingVi).not.toMatch(/[\u2013\u2014]/);
      expect(meta.headingEn).not.toMatch(/[\u2013\u2014]/);

      const vars = buildDeterministicStarterVariables({
        kind,
        orgName: 'Công ty TNHH Công nghệ Sao Việt {{signature, r9}}',
        orgTaxCode: '0312345678',
        orgAddress: '28 Nguyễn Thị Minh Khai, Quận 1, TP. Hồ Chí Minh',
        orgRepresentative: 'Nguyễn Hoàng Nam',
        crmContact: {
          name: 'Trần Thị Thu Hà',
          taxCode: '079095001234',
          address: 'Quận Bình Thạnh, TP. Hồ Chí Minh',
        },
        todayIso: '2026-12-24',
      });

      const draft = {
        ...vars,
        contractNumber: '12/2026/NB-SV',
        contractValue: kind === 'internal_advance_request' ? '8500000' : null,
        currency: 'VND' as const,
      };
      const clauses = buildStarterContractClauses(draft);
      expect(clauses.length).toBeGreaterThanOrEqual(4);
      const fullText = clauses.map((c) => `${c.heading} ${c.body}`).join('\n');
      expect(fullText).toContain('Luật Giao dịch điện tử 2023');
      expect(fullText).not.toMatch(/[\u2013\u2014]/);
      expect(fullText).not.toContain('{{');
      expect(fullText).not.toContain('}}');

      if (kind === 'internal_advance_request') {
        expect(fullText).toContain('8.500.000 VND');
        expect(fullText).toContain('Luật Kế toán 2015');
      } else if (kind === 'employee_asset_handover') {
        expect(fullText).toContain('Bộ luật Lao động 2019');
      } else if (kind === 'internal_employee_nda') {
        expect(fullText).toContain('bảo mật');
        expect(fullText).toContain('24 tháng');
        expect(vars.expiryDate).toBeNull();
      } else if (kind === 'company_handbook_ack') {
        expect(fullText).toContain('Nội quy');
      } else if (kind === 'internal_signing_auth') {
        expect(fullText).toContain('ủy quyền');
        expect(vars.expiryDate).toBe('2027-06-24');
      }

      const rendered = renderStarterContractPdf(draft);
      expect(Buffer.from(rendered.bytes.subarray(0, 8)).toString('latin1')).toBe('%PDF-1.7');
      expect(rendered.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(rendered.pageCount).toBeGreaterThanOrEqual(1);
      expect(rendered.title).not.toContain('{{');
      expect(rendered.preplacedFields).toHaveLength(6);

      const r1 = rendered.preplacedFields.filter((f) => f.roleKey === 'r1');
      const r2 = rendered.preplacedFields.filter((f) => f.roleKey === 'r2');
      expect(r1.map((f) => f.fieldType)).toEqual(['signature', 'date', 'text']);
      expect(r2.map((f) => f.fieldType)).toEqual(['signature', 'date', 'text']);
    }
  });
});
