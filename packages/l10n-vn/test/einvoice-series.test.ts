// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { checkInvoice, classifyEInvoiceSeries, EINVOICE_SERIES_KINDS, type ParsedInvoice } from '../src/index.ts';

const parsed = JSON.parse(readFileSync(new URL('./fixtures/einvoice-basic.parsed.json', import.meta.url), 'utf8')) as ParsedInvoice;
const invoice = (change: (i: ParsedInvoice) => void = () => {}): ParsedInvoice => {
  const copy = structuredClone(parsed);
  change(copy);
  return copy;
};

describe('classifyEInvoiceSeries', () => {
  it('lists all three canonical series kinds', () => {
    expect(EINVOICE_SERIES_KINDS).toEqual(['standard_coded', 'non_coded', 'cash_register']);
  });

  it('classifies 6-character symbols and 7-character full series strings', () => {
    expect(classifyEInvoiceSeries('C26TSB')).toBe('standard_coded');
    expect(classifyEInvoiceSeries('1C26TSB')).toBe('standard_coded');
    expect(classifyEInvoiceSeries('2C26TSM')).toBe('standard_coded');
    expect(classifyEInvoiceSeries('K26TSB')).toBe('non_coded');
    expect(classifyEInvoiceSeries('1K26TSB')).toBe('non_coded');
    expect(classifyEInvoiceSeries('C26MSB')).toBe('cash_register');
    expect(classifyEInvoiceSeries('1C26MSB')).toBe('cash_register');
    expect(classifyEInvoiceSeries('K26MSB')).toBe('cash_register');
    expect(classifyEInvoiceSeries('1K26MSB')).toBe('cash_register');
    expect(classifyEInvoiceSeries(' 1K26TSB ')).toBe('non_coded');
  });

  it('returns null for malformed inputs', () => {
    for (const bad of ['', 'C26TS', 'X26TSB', 'C2TSB1', 'c26tsb', 'k26tsb', '1/C26TSB', '12C26TSB', 'C26TSBB']) {
      expect(classifyEInvoiceSeries(bad), bad).toBeNull();
    }
  });
});

describe('checkInvoice tax_authority_code for non-coded series', () => {
  it('passes with tax_authority_code.non_coded when series is K and taxAuthorityCode is null', () => {
    for (const series of ['K26TSB', '1K26TSB']) {
      const checks = checkInvoice(
        invoice((i) => {
          i.series = series;
          i.taxAuthorityCode = null;
        }),
        '2026-10-13',
      );
      expect(checks.find((c) => c.id === 'tax_authority_code')).toEqual({
        id: 'tax_authority_code',
        status: 'pass',
        code: 'tax_authority_code.non_coded',
        message: 'Hóa đơn không có mã của cơ quan thuế',
      });
    }
  });

  it('still warns tax_authority_code.missing when a standard coded (C) invoice has no taxAuthorityCode', () => {
    const checks = checkInvoice(
      invoice((i) => {
        i.series = 'C26TSB';
        i.taxAuthorityCode = null;
      }),
      '2026-10-13',
    );
    expect(checks.find((c) => c.id === 'tax_authority_code')).toEqual({
      id: 'tax_authority_code',
      status: 'warn',
      code: 'tax_authority_code.missing',
      message: 'Không có mã của cơ quan thuế',
    });
  });

  it('passes with tax_authority_code.present when cash-register (M) carries its POS code', () => {
    const checks = checkInvoice(
      invoice((i) => {
        i.series = 'C26MSB';
        i.taxAuthorityCode = 'M1-26-ABCDE-00000000001';
      }),
      '2026-10-13',
    );
    expect(checks.find((c) => c.id === 'tax_authority_code')).toEqual({
      id: 'tax_authority_code',
      status: 'pass',
      code: 'tax_authority_code.present',
      message: 'Có mã của cơ quan thuế',
    });
  });
});
