// SPDX-License-Identifier: AGPL-3.0-only
// Pure unit tests for eSign Slice 7b-2 AST formula parser, conditional evaluator, graph validator, and formatting (#5695).
import { describe, expect, it } from 'vitest';
import {
  evaluateSignFieldLogic,
  extractSignFormulaReferences,
  formatSignNumericValue,
  parseSignFormulaAst,
  validateSignFieldLogicGraph,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import {
  buildPdfSealFields,
  buildPdfSealSigners,
  type SignFieldForSeal,
  type SignSignerForSeal,
} from '../src/index.ts';

describe('eSign Slice 7b-2 pure AST & decimal.js field logic', () => {
  it('parses arithmetic precedence, parentheses, unary ops, and extracts unique field references', () => {
    const parsed = parseSignFormulaAst('ROUND((don_gia * so_luong - giam_gia) + VAT(don_gia * so_luong, 8), 2)');
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.references).toEqual(['don_gia', 'so_luong', 'giam_gia']);
    expect(parsed.nodeCount).toBeLessThanOrEqual(64);
  });

  it('rejects unsupported syntax, unknown functions, literal division by zero, and excessive AST nodes/depth', () => {
    expect(parseSignFormulaAst('alert(1)').ok).toBe(false);
    expect(parseSignFormulaAst('don_gia / 0').ok).toBe(false);
    expect(parseSignFormulaAst('don_gia / (2 - 2)').ok).toBe(false);
    expect(parseSignFormulaAst('don_gia / VAT(100, 0)').ok).toBe(false);
    expect(parseSignFormulaAst('don_gia / SUM(1, -1)').ok).toBe(false);

    // > 64 AST nodes
    const longExpr = Array.from({ length: 40 }, () => 'a').join(' + ');
    expect(parseSignFormulaAst(longExpr).ok).toBe(false);

    // > 16 depth
    const deepExpr = `${'('.repeat(18)}1${')'.repeat(18)}`;
    expect(parseSignFormulaAst(deepExpr).ok).toBe(false);

    expect(extractSignFormulaReferences('invalid === syntax')).toEqual([]);
  });

  it('avoids IEEE-754 float drift using decimal.js precision 40 and half-up rounding', () => {
    const result = evaluateSignFieldLogic({
      Decimal,
      fields: [
        { id: 'f1', fieldKey: 'a', fieldType: 'number', required: true },
        { id: 'f2', fieldKey: 'b', fieldType: 'number', required: true },
        {
          id: 'f3',
          fieldKey: 'sum_ab',
          fieldType: 'formula',
          required: false,
          formula: { expression: 'a + b', decimals: 2, currency: 'USD' },
        },
        {
          id: 'f4',
          fieldKey: 'vat_8',
          fieldType: 'formula',
          required: false,
          formula: { expression: 'VAT(125005, 1)', decimals: 0, currency: 'VND' },
        },
      ],
      answers: {
        f1: { valueText: '0.1' },
        f2: { valueText: '0.2' },
      },
    });

    expect(result.formulaErrors).toEqual({});
    expect(result.computedFormulas.f3).toBe('0.30');
    expect(result.computedFormulas.f4).toBe('1250');
  });

  it('supports ROUND, MIN, MAX, SUM, IF comparison branches, and treats hidden/blank deps as 0', () => {
    const result = evaluateSignFieldLogic({
      Decimal,
      fields: [
        { id: 'f_chk', fieldKey: 'xuat_hoa_don', fieldType: 'checkbox', required: false },
        {
          id: 'f_qty',
          fieldKey: 'so_luong',
          fieldType: 'number',
          required: true,
          condition: {
            mode: 'all',
            rules: [{ fieldKey: 'xuat_hoa_don', op: 'is_checked' }],
          },
        },
        { id: 'f_price', fieldKey: 'don_gia', fieldType: 'number', required: true },
        {
          id: 'f_total',
          fieldKey: 'tong_cong',
          fieldType: 'formula',
          required: false,
          formula: {
            expression: 'IF(xuat_hoa_don = 1, SUM(don_gia * so_luong, MIN(50000, MAX(10000, 20000))), ROUND(don_gia / 3, 2))',
            decimals: 2,
            currency: 'VND',
          },
        },
      ],
      answers: {
        f_chk: { valueChecked: false },
        f_qty: { valueText: '99' }, // hidden because xuat_hoa_don is unchecked -> treated as 0
        f_price: { valueText: '100' },
      },
    });

    expect(result.visibleByFieldId.f_qty).toBe(false);
    expect(result.hiddenFieldIds).toEqual(['f_qty']);
    expect(result.formulaErrors).toEqual({});
    expect(result.computedFormulas.f_total).toBe('33.33');
  });

  it('detects dynamic division by zero during runtime evaluation', () => {
    const result = evaluateSignFieldLogic({
      Decimal,
      fields: [
        { id: 'f1', fieldKey: 'tu_so', fieldType: 'number', required: true },
        { id: 'f2', fieldKey: 'mau_so', fieldType: 'number', required: false },
        {
          id: 'f3',
          fieldKey: 'ty_le',
          fieldType: 'formula',
          required: false,
          formula: { expression: 'tu_so / mau_so', decimals: 2, currency: 'none' },
        },
      ],
      answers: {
        f1: { valueText: '100' },
        f2: { valueText: '' }, // blank -> 0 -> runtime DIVISION_BY_ZERO
      },
    });

    expect(result.formulaErrors.f3).toBe('DIVISION_BY_ZERO');
    expect(result.computedFormulas.f3).toBeUndefined();
  });

  it('rejects formula numeric overflow (>1e21) and oversized (>64 chars) numeric inputs deterministically', () => {
    const overflowMul = evaluateSignFieldLogic({
      Decimal,
      fields: [
        { id: 'f1', fieldKey: 'a', fieldType: 'number', required: true },
        { id: 'f2', fieldKey: 'b', fieldType: 'number', required: true },
        {
          id: 'f3',
          fieldKey: 'prod',
          fieldType: 'formula',
          required: false,
          formula: { expression: 'a * b', decimals: 0, currency: 'none' },
        },
        {
          id: 'f4',
          fieldKey: 'div_tiny',
          fieldType: 'formula',
          required: false,
          formula: { expression: 'a / 0.0001', decimals: 0, currency: 'none' },
        },
      ],
      answers: {
        f1: { valueText: '1000000000000000000' }, // 1e18
        f2: { valueText: '1000000' }, // 1e6 -> product 1e24 > 1e21
      },
    });
    expect(overflowMul.formulaErrors.f3).toBe('OVERFLOW');
    expect(overflowMul.formulaErrors.f4).toBe('OVERFLOW');
    expect(overflowMul.computedFormulas.f3).toBeUndefined();
    expect(overflowMul.computedFormulas.f4).toBeUndefined();

    const oversizedInput = evaluateSignFieldLogic({
      Decimal,
      fields: [
        { id: 'f1', fieldKey: 'a', fieldType: 'number', required: true },
        {
          id: 'f2',
          fieldKey: 'res',
          fieldType: 'formula',
          required: false,
          formula: { expression: 'a + 1', decimals: 0, currency: 'none' },
        },
      ],
      answers: {
        f1: { valueText: '9'.repeat(65) },
      },
    });
    expect(oversizedInput.formulaErrors.f2).toBe('NON_NUMERIC_DEPENDENCY');
    expect(oversizedInput.computedFormulas.f2).toBeUndefined();
  });

  it('validates unified condition + formula DAG, cycles, unconditional signature types, and sequential signingOrder', () => {
    const cycleRes = validateSignFieldLogicGraph(
      [
        {
          id: '1',
          fieldKey: 'a',
          fieldType: 'formula',
          ownerId: 's1',
          routingOrder: 1,
          formula: { expression: 'b + 1', decimals: 0, currency: 'VND' },
        },
        {
          id: '2',
          fieldKey: 'b',
          fieldType: 'number',
          ownerId: 's1',
          routingOrder: 1,
          condition: { mode: 'all', rules: [{ fieldKey: 'a', op: 'gt', value: '0' }] },
        },
      ],
      { routingMode: 'sequential' },
    );
    expect(cycleRes.ok).toBe(false);
    expect(cycleRes.errors.some((e) => e.includes('Cyclic'))).toBe(true);

    const sigCondRes = validateSignFieldLogicGraph(
      [
        { id: '1', fieldKey: 'flag', fieldType: 'checkbox', ownerId: 's1', routingOrder: 1 },
        {
          id: '2',
          fieldKey: 'chu_ky',
          fieldType: 'signature',
          ownerId: 's1',
          routingOrder: 1,
          condition: { mode: 'all', rules: [{ fieldKey: 'flag', op: 'is_checked' }] },
        },
      ],
      { routingMode: 'parallel' },
    );
    expect(sigCondRes.ok).toBe(false);

    const seqOrderBad = validateSignFieldLogicGraph(
      [
        {
          id: '1',
          fieldKey: 'tong',
          fieldType: 'formula',
          ownerId: 's1',
          routingOrder: 1,
          formula: { expression: 'phi_sau * 2', decimals: 0, currency: 'VND' },
        },
        { id: '2', fieldKey: 'phi_sau', fieldType: 'number', ownerId: 's2', routingOrder: 2 },
      ],
      { routingMode: 'sequential' },
    );
    expect(seqOrderBad.ok).toBe(false);

    const seqOrderGood = validateSignFieldLogicGraph(
      [
        { id: '1', fieldKey: 'phi_truoc', fieldType: 'number', ownerId: 's1', routingOrder: 1 },
        {
          id: '2',
          fieldKey: 'tong',
          fieldType: 'formula',
          ownerId: 's2',
          routingOrder: 2,
          formula: { expression: 'phi_truoc + VAT(phi_truoc, 8)', decimals: 0, currency: 'VND' },
        },
      ],
      { routingMode: 'sequential' },
    );
    expect(seqOrderGood.ok).toBe(true);

    for (const reserved of ['round', 'min', 'max', 'sum', 'if', 'vat']) {
      const reservedRes = validateSignFieldLogicGraph(
        [{ id: '1', fieldKey: reserved, fieldType: 'number', ownerId: 's1', routingOrder: 1 }],
        { routingMode: 'parallel' },
      );
      expect(reservedRes.ok).toBe(false);
    }
  });

  it('formats numeric and formula values and omits conditionally hidden fields from PDF sealing', () => {
    expect(formatSignNumericValue('12500000', { decimals: 0, currency: 'VND' })).toBe('12,500,000 VND');
    expect(formatSignNumericValue('1250.5', { decimals: 2, currency: 'USD' })).toBe('$1,250.50');
    expect(formatSignNumericValue('-99.1', { decimals: 2, currency: 'none' })).toBe('-99.10');

    const sealFields: SignFieldForSeal[] = [
      {
        id: '00000000-0000-7000-8000-000000000101',
        field_key: 'ma_so_thue',
        field_type: 'text',
        page_number: 1,
        x_norm: '0.1',
        y_norm: '0.1',
        w_norm: '0.2',
        h_norm: '0.05',
        required: true,
        font_size_pt: null,
        value_text: null,
        value_checked: null,
        signature_png_base64: null,
        attachment_file_id: null,
        filled_at: null,
        condition_json: { mode: 'all', rules: [{ fieldKey: 'xuat_hd', op: 'is_checked' }] },
        formula_json: null,
      },
      {
        id: '00000000-0000-7000-8000-000000000102',
        field_key: 'tong_cong',
        field_type: 'formula',
        page_number: 1,
        x_norm: '0.1',
        y_norm: '0.2',
        w_norm: '0.2',
        h_norm: '0.05',
        required: false,
        font_size_pt: null,
        value_text: '12500000',
        value_checked: null,
        signature_png_base64: null,
        attachment_file_id: null,
        filled_at: '2026-12-01T10:00:00Z',
        condition_json: null,
        formula_json: { expression: 'tam_tinh + VAT(tam_tinh, 8)', decimals: 0, currency: 'VND' },
      },
    ];

    const sealed = buildPdfSealFields(1, sealFields);
    expect(sealed).toHaveLength(1);
    expect(sealed[0]).toMatchObject({ type: 'text', text: '12,500,000 VND' });

    const hiddenAttachment: SignFieldForSeal = {
      id: '00000000-0000-7000-8000-000000000103',
      signer_id: '00000000-0000-7000-8000-000000000201',
      field_key: 'tep_dinh_kem',
      field_type: 'attachment',
      page_number: 1,
      x_norm: '0.1',
      y_norm: '0.3',
      w_norm: '0.2',
      h_norm: '0.05',
      label: 'Ho so an',
      required: true,
      font_size_pt: null,
      value_text: null,
      value_checked: null,
      signature_png_base64: null,
      attachment_file_id: '00000000-0000-7000-8000-000000000301',
      attachment_filename: 'stale.pdf',
      attachment_sha256: 'a'.repeat(64),
      filled_at: null,
      condition_json: { mode: 'all', rules: [{ fieldKey: 'xuat_hd', op: 'is_checked' }] },
      formula_json: null,
    };
    const signerRow: SignSignerForSeal = {
      id: '00000000-0000-7000-8000-000000000201',
      routing_order: 1,
      signer_role: 'signer',
      role_label: 'Ben A',
      name: 'Nguyen Van A',
      email: 'a@example.com',
      delivery_mode: 'link',
      require_email_otp: false,
      status: 'signed',
      signed_at: '2026-12-01T10:00:00Z',
      otp_verified_at: null,
      signature_kind: 'draw',
      signer_ip_hash: null,
      created_at: '2026-12-01T09:50:00Z',
    };
    expect(buildPdfSealFields(1, [hiddenAttachment])).toEqual([]);
    const certSigners = buildPdfSealSigners([signerRow], [hiddenAttachment]);
    expect(certSigners[0]?.attachments).toBeUndefined();
  });
});
