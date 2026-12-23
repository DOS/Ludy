// SPDX-License-Identifier: AGPL-3.0-only
// Contract unit tests for CRM custom field parsing, validation, CSV/XLSX formatting, and Zod schemas (#12122, Wave D2).
import { describe, expect, it } from 'vitest';
import {
  formatCustomFieldExportValue,
  parseCustomFieldCsvCell,
  parseCustomFieldManualInput,
  validateCustomFieldValue,
  zCrmCustomFieldFillProposal,
  zCrmCustomFieldValueItem,
} from '../src/index.ts';

const ID_TEXT = '01900000-0000-7000-8000-000000000101';
const ID_DECIMAL = '01900000-0000-7000-8000-000000000103';

describe('CRM custom fields contract helpers (#12122)', () => {
  it('enforces unambiguous CSV/XLSX numeric parsing, manual input parsing, and lossless export round-tripping', () => {
    const decimalDef = { fieldType: 'decimal' as const, options: null };
    const numberDef = { fieldType: 'number' as const, options: null };

    // Decimal CSV parsing: leading-zero decimals stay unambiguous; single-group [1-9]d{0,2}[.,]d{3} is rejected.
    expect(parseCustomFieldCsvCell(decimalDef, '0,125')).toEqual({ ok: true, value: '0.125' });
    expect(parseCustomFieldCsvCell(decimalDef, '-0,125')).toEqual({ ok: true, value: '-0.125' });
    expect(parseCustomFieldCsvCell(decimalDef, '0.125')).toEqual({ ok: true, value: '0.125' });
    expect(parseCustomFieldCsvCell(decimalDef, '1.500')).toEqual({ ok: false, code: 'ambiguous_decimal' });
    expect(parseCustomFieldCsvCell(decimalDef, '1,500')).toEqual({ ok: false, code: 'ambiguous_decimal' });
    expect(parseCustomFieldCsvCell(decimalDef, '2.125')).toEqual({ ok: false, code: 'ambiguous_decimal' });
    expect(parseCustomFieldCsvCell(decimalDef, '2,125')).toEqual({ ok: false, code: 'ambiguous_decimal' });
    expect(parseCustomFieldCsvCell(decimalDef, '12.500,50')).toEqual({ ok: true, value: '12500.5' });
    expect(parseCustomFieldCsvCell(decimalDef, '1,234,567')).toEqual({ ok: true, value: '1234567' });
    expect(parseCustomFieldCsvCell(decimalDef, '1,500.50')).toEqual({ ok: true, value: '1500.5' });
    expect(parseCustomFieldCsvCell(decimalDef, '2.1250')).toEqual({ ok: true, value: '2.125' });

    // Native XLSX numeric cells bypass locale grouping and validate canonically.
    expect(parseCustomFieldCsvCell(decimalDef, '2.125', { numericCell: true })).toEqual({ ok: true, value: '2.125' });
    expect(parseCustomFieldCsvCell(numberDef, '1.125', { numericCell: true })).toEqual({ ok: false, code: 'invalid_number' });

    // Integer CSV parsing rejects leading-zero decimals instead of turning them into integers.
    expect(parseCustomFieldCsvCell(numberDef, '0.125')).toEqual({ ok: false, code: 'invalid_number' });
    expect(parseCustomFieldCsvCell(numberDef, '0,125')).toEqual({ ok: false, code: 'invalid_number' });
    expect(parseCustomFieldCsvCell(numberDef, '1,500')).toEqual({ ok: true, value: '1500' });
    expect(parseCustomFieldCsvCell(numberDef, '1.500')).toEqual({ ok: true, value: '1500' });

    // Manual input accepts canonical 3-decimal dot values like `2.125`, and CSV export emits `2.1250` for lossless round-trip.
    expect(parseCustomFieldManualInput(decimalDef, '2.125')).toEqual({ ok: true, value: '2.125' });
    expect(parseCustomFieldManualInput(decimalDef, '0,125')).toEqual({ ok: true, value: '0.125' });
    expect(parseCustomFieldManualInput(decimalDef, '1.500.000')).toEqual({ ok: true, value: '1500000' });
    expect(formatCustomFieldExportValue(decimalDef, '2.125')).toBe('2.1250');
    expect(parseCustomFieldCsvCell(decimalDef, formatCustomFieldExportValue(decimalDef, '2.125'))).toEqual({
      ok: true,
      value: '2.125',
    });
  });

  it('rejects ambiguous duplicate select labels on CSV import and exports colliding select options by key', () => {
    const duplicateLabelDef = {
      fieldType: 'select' as const,
      options: [
        { key: 'vip_north', label: 'VIP', colorToken: 'slate' as const },
        { key: 'vip_south', label: 'vip', colorToken: 'slate' as const },
        { key: 'standard', label: 'Tiêu chuẩn', colorToken: 'slate' as const },
      ],
    };

    // Ambiguous label must fail instead of silently picking the first option.
    expect(parseCustomFieldCsvCell(duplicateLabelDef, 'VIP')).toEqual({ ok: false, code: 'ambiguous_option' });
    expect(parseCustomFieldCsvCell(duplicateLabelDef, 'vip')).toEqual({ ok: false, code: 'ambiguous_option' });
    // Explicit key match succeeds unambiguously.
    expect(parseCustomFieldCsvCell(duplicateLabelDef, 'vip_south')).toEqual({ ok: true, value: 'vip_south' });
    // Unique label match succeeds.
    expect(parseCustomFieldCsvCell(duplicateLabelDef, 'Tiêu chuẩn')).toEqual({ ok: true, value: 'standard' });
    // Unknown option still returns invalid_option.
    expect(parseCustomFieldCsvCell(duplicateLabelDef, 'khong_ton_tai')).toEqual({ ok: false, code: 'invalid_option' });

    // Export emits key when multiple options share a label, and label when unique, so export -> import round-trips losslessly.
    expect(formatCustomFieldExportValue(duplicateLabelDef, 'vip_south')).toBe('vip_south');
    expect(parseCustomFieldCsvCell(duplicateLabelDef, formatCustomFieldExportValue(duplicateLabelDef, 'vip_south'))).toEqual({
      ok: true,
      value: 'vip_south',
    });
    expect(formatCustomFieldExportValue(duplicateLabelDef, 'standard')).toBe('Tiêu chuẩn');
    expect(parseCustomFieldCsvCell(duplicateLabelDef, formatCustomFieldExportValue(duplicateLabelDef, 'standard'))).toEqual({
      ok: true,
      value: 'standard',
    });

    // Export also emits key when an option's label collides with another option's key (case-insensitively).
    const crossKeyLabelDef = {
      fieldType: 'select' as const,
      options: [
        { key: 'vip', label: 'Gold', colorToken: 'slate' as const },
        { key: 'gold', label: 'Silver', colorToken: 'slate' as const },
      ],
    };
    expect(formatCustomFieldExportValue(crossKeyLabelDef, 'vip')).toBe('vip');
    expect(parseCustomFieldCsvCell(crossKeyLabelDef, formatCustomFieldExportValue(crossKeyLabelDef, 'vip'))).toEqual({
      ok: true,
      value: 'vip',
    });
    expect(formatCustomFieldExportValue(crossKeyLabelDef, 'gold')).toBe('Silver');
    expect(parseCustomFieldCsvCell(crossKeyLabelDef, formatCustomFieldExportValue(crossKeyLabelDef, 'gold'))).toEqual({
      ok: true,
      value: 'gold',
    });

    // Export also emits key when a select option label starts with a spreadsheet formula prefix (+, -, =, @).
    const formulaLabelDef = {
      fieldType: 'select' as const,
      options: [
        { key: 'vip', label: '+VIP', colorToken: 'slate' as const },
        { key: 'basic', label: 'Basic', colorToken: 'slate' as const },
      ],
    };
    expect(formatCustomFieldExportValue(formulaLabelDef, 'vip')).toBe('vip');
    expect(parseCustomFieldCsvCell(formulaLabelDef, formatCustomFieldExportValue(formulaLabelDef, 'vip'))).toEqual({
      ok: true,
      value: 'vip',
    });
    expect(formatCustomFieldExportValue(formulaLabelDef, 'basic')).toBe('Basic');
  });

  it('rejects blank proposal values, NUL characters, and over-500-char CSV cells', () => {
    const blankProposal = zCrmCustomFieldFillProposal.safeParse({
      entityType: 'contact',
      entityId: ID_TEXT,
      values: [{ fieldId: ID_DECIMAL, value: '   ', citation: 'Trích dẫn' }],
    });
    expect(blankProposal.success).toBe(false);

    expect(zCrmCustomFieldValueItem.safeParse({ fieldId: ID_TEXT, value: 'abc\u0000def' }).success).toBe(false);
    expect(
      zCrmCustomFieldFillProposal.safeParse({
        entityType: 'contact',
        entityId: ID_TEXT,
        values: [{ fieldId: ID_TEXT, value: 'abc\u0000def', citation: 'Trích dẫn' }],
      }).success,
    ).toBe(false);
    expect(validateCustomFieldValue({ fieldType: 'text', options: null }, 'abc\u0000def')).toEqual({
      ok: false,
      code: 'invalid_nul_character',
    });

    expect(parseCustomFieldCsvCell({ fieldType: 'text', options: null }, 'a'.repeat(501))).toEqual({
      ok: false,
      code: 'text_too_long',
    });
  });
});
