// SPDX-License-Identifier: AGPL-3.0-only
// Unit tests for eSign Wave 37A-1 (Slice 103, #11263):
// 10 curated offline Vietnam SME starter templates, variable schemas, hr_contract statutory disclaimer,
// deterministic blank-clause inspection, {{ / }} neutralization, and A4 PDF rendering with bounded preplacedFields.
import { describe, expect, it } from 'vitest';
import {
  SIGN_VN_SME_STARTER_CATEGORIES,
  SIGN_VN_SME_STARTER_KEYS,
  type SignVnSmeStarterKey,
} from '@ludy/kernel-contract';
import {
  VN_SME_STARTER_TEMPLATES,
  getVnSmeStarterTemplate,
  inspectVnSmeStarterBlanks,
  listVnSmeStarterTemplates,
  neutralizeStarterText,
  renderVnSmeStarterPdf,
} from '../src/starter-templates.ts';

describe('Vietnam SME 15 offline starter templates (#11263, #12488)', () => {
  it('exposes all 15 curated starter templates with valid metadata, schemas, and zero em dashes', () => {
    expect(SIGN_VN_SME_STARTER_KEYS).toHaveLength(15);
    expect(VN_SME_STARTER_TEMPLATES).toHaveLength(15);

    const listed = listVnSmeStarterTemplates();
    expect(listed).toHaveLength(15);
    expect(listed.map((item) => item.key)).toEqual([...SIGN_VN_SME_STARTER_KEYS]);

    for (const item of listed) {
      expect(SIGN_VN_SME_STARTER_CATEGORIES).toContain(item.category);
      expect(item.title.length).toBeGreaterThan(5);
      expect(item.titleEn.length).toBeGreaterThan(5);
      expect(item.description.length).toBeGreaterThan(15);
      expect(item.variableCount).toBe(item.variables.length);
      expect(item.variableCount).toBeGreaterThanOrEqual(8);
      expect(item.fieldCount).toBe(6);
      expect(item.roleCount).toBe(2);

      const def = getVnSmeStarterTemplate(item.key);
      const joined = [
        def.title,
        def.titleEn,
        def.description,
        def.descriptionEn,
        def.disclaimerVi,
        def.disclaimerEn,
        ...def.clauses.map((c) => `${c.heading} ${c.body}`),
      ].join('\n');
      expect(joined).not.toMatch(/[\u2013\u2014]/);
    }

    const freelancer = getVnSmeStarterTemplate('freelancer_contract');
    expect(freelancer.disclaimerVi).toContain('hr_contract');
    expect(freelancer.disclaimerVi).toContain('Bộ luật Lao động 2019');
    expect(freelancer.disclaimerEn).toContain('hr_contract');
  });

  it('filters starter templates cleanly by category', () => {
    const commercial = listVnSmeStarterTemplates('commercial');
    expect(commercial.map((item) => item.key)).toEqual(['service_agreement', 'goods_purchase']);

    const handover = listVnSmeStarterTemplates('handover');
    expect(handover.map((item) => item.key)).toEqual(['acceptance_handover', 'liquidation_minutes']);

    const poa = listVnSmeStarterTemplates('corporate');
    expect(poa.map((item) => item.key)).toEqual(['corporate_poa']);

    const internalTeam = listVnSmeStarterTemplates('internal_team');
    expect(internalTeam.map((item) => item.key)).toEqual([
      'internal_advance_request',
      'employee_asset_handover',
      'internal_employee_nda',
      'company_handbook_ack',
      'internal_signing_auth',
    ]);
  });

  it('inspects blank required variables and blank clauses deterministically without AI', () => {
    const emptyCheck = inspectVnSmeStarterBlanks('service_agreement', {});
    expect(emptyCheck.filledCount).toBe(0);
    expect(emptyCheck.blankVariables).toContain('ten_ben_a');
    expect(emptyCheck.blankVariables).toContain('pham_vi_dich_vu');
    expect(emptyCheck.blankClauses.length).toBeGreaterThanOrEqual(2);

    const filledCheck = inspectVnSmeStarterBlanks('service_agreement', {
      ten_ben_a: 'Công ty TNHH Minh Phát',
      dai_dien_ben_a: 'Nguyễn Văn An',
      ten_ben_b: 'Công ty Cổ phần Phương Nam',
      dai_dien_ben_b: 'Trần Thị Bình',
      so_hop_dong: '01/2026/HĐDV',
      pham_vi_dich_vu: 'Thiết kế và vận hành website',
      gia_tri_hop_dong: '45.000.000 VND',
      ngay_hieu_luc: '2026-12-21',
    });
    expect(filledCheck.blankVariables).toEqual([]);
    expect(filledCheck.blankClauses).toEqual([]);
    expect(filledCheck.filledCount).toBe(8);
  });

  it('neutralizes {{ / }} tag injection and em dashes in user values', () => {
    expect(neutralizeStarterText('Bên A {{{{signature, r9}}}} \u2014 {{date, r8}}')).toBe(
      'Bên A { { { {signature, r9} } } } - { {date, r8} }',
    );
  });

  it('renders valid A4 PDFs with 6 bounded non-overlapping preplacedFields for all 15 templates', () => {
    for (const key of SIGN_VN_SME_STARTER_KEYS as readonly SignVnSmeStarterKey[]) {
      const rendered = renderVnSmeStarterPdf(key, {
        ten_ben_a: 'Công ty TNHH Ánh Dương {{signature, r9}}',
        dai_dien_ben_a: 'Nguyễn Văn An',
        ten_ben_b: 'Công ty Cổ phần Phương Nam {{date, r8}}',
        dai_dien_ben_b: 'Trần Thị Bình',
        ngay_hieu_luc: '2026-12-21',
      });

      const header = Buffer.from(rendered.bytes.subarray(0, 8)).toString('latin1');
      expect(header).toBe('%PDF-1.7');
      expect(rendered.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(rendered.pageCount).toBeGreaterThanOrEqual(1);
      expect(rendered.pageDimensions).toHaveLength(rendered.pageCount);
      expect(rendered.preplacedFields).toHaveLength(6);

      const r1 = rendered.preplacedFields.filter((f) => f.roleKey === 'r1');
      const r2 = rendered.preplacedFields.filter((f) => f.roleKey === 'r2');
      expect(r1.map((f) => f.fieldType)).toEqual(['signature', 'date', 'text']);
      expect(r2.map((f) => f.fieldType)).toEqual(['signature', 'date', 'text']);

      for (const field of rendered.preplacedFields) {
        expect(field.pageNumber).toBe(rendered.pageCount);
        expect(field.xNorm).toBeGreaterThanOrEqual(0);
        expect(field.yNorm).toBeGreaterThanOrEqual(0);
        expect(field.wNorm).toBeGreaterThan(0);
        expect(field.hNorm).toBeGreaterThan(0);
        expect(field.xNorm + field.wNorm).toBeLessThanOrEqual(1);
        expect(field.yNorm + field.hNorm).toBeLessThanOrEqual(1);
      }

      const maxR1Right = Math.max(...r1.map((f) => f.xNorm + f.wNorm));
      const minR2Left = Math.min(...r2.map((f) => f.xNorm));
      expect(maxR1Right).toBeLessThan(0.5);
      expect(minR2Left).toBeGreaterThan(0.5);
      expect(maxR1Right).toBeLessThan(minR2Left);
    }
  });
});
