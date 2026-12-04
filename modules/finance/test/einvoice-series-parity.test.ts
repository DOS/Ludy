// SPDX-License-Identifier: AGPL-3.0-only
// @ludy/l10n-vn, @ludy/einvoice, and @ludy/kernel-contract intentionally have no cross-dependencies;
// this test pins exact parity of EINVOICE_SERIES_KINDS and classifyEInvoiceSeries across all three packages.
import { describe, expect, it } from 'vitest';
import { classifyEInvoiceSeries as classifyEinvoice, EINVOICE_SERIES_KINDS as EINVOICE_KINDS } from '@ludy/einvoice';
import { classifyEInvoiceSeries as classifyContract, EINVOICE_SERIES_KINDS as CONTRACT_KINDS } from '@ludy/kernel-contract';
import { classifyEInvoiceSeries as classifyL10n, EINVOICE_SERIES_KINDS as L10N_KINDS } from '@ludy/l10n-vn';

const CASES: ReadonlyArray<readonly [string, string | null]> = [
  ['C26TSB', 'standard_coded'],
  ['1C26TSB', 'standard_coded'],
  ['2C26TSM', 'standard_coded'],
  ['0C26AAB', 'standard_coded'],
  ['K26TSB', 'non_coded'],
  ['1K26TSB', 'non_coded'],
  ['2K26T12', 'non_coded'],
  ['C26MSB', 'cash_register'],
  ['1C26MSB', 'cash_register'],
  ['K26MSB', 'cash_register'],
  ['1K26MSB', 'cash_register'],
  [' 1C26MSB ', 'cash_register'],
  ['', null],
  ['C26TS', null],
  ['X26TSB', null],
  ['C2TSB1', null],
  ['c26tsb', null],
  ['1/C26TSB', null],
  ['12C26TSB', null],
  ['C26TSBB', null],
];

describe('classifyEInvoiceSeries parity across packages', () => {
  it('exports the exact same EINVOICE_SERIES_KINDS list', () => {
    expect(EINVOICE_KINDS).toEqual(L10N_KINDS);
    expect(CONTRACT_KINDS).toEqual(L10N_KINDS);
  });

  it('classifies every input identically across @ludy/l10n-vn, @ludy/einvoice, and @ludy/kernel-contract', () => {
    for (const [input, expected] of CASES) {
      expect(classifyL10n(input), `l10n-vn(${JSON.stringify(input)})`).toBe(expected);
      expect(classifyEinvoice(input), `einvoice(${JSON.stringify(input)})`).toBe(expected);
      expect(classifyContract(input), `kernel-contract(${JSON.stringify(input)})`).toBe(expected);
    }
  });
});
