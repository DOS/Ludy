// SPDX-License-Identifier: AGPL-3.0-only
// The unit cost a person types in the stock screens (DESIGN.md 4.2): the three forms of an amount, up to four decimals, never a JS number.
import { describe, expect, it } from 'vitest';
import { parseUnitCostInput, tidyUnitCostInput, unitCostText } from '../src/lib/stock-unit-cost.ts';

describe('parseUnitCostInput', () => {
  it('reads the forms of a money amount', () => {
    expect(parseUnitCostInput('32832000')).toBe('32832000');
    expect(parseUnitCostInput('32.832.000')).toBe('32832000');
    expect(parseUnitCostInput('32,832,000')).toBe('32832000');
    expect(parseUnitCostInput(' 20,5 ')).toBe('20.5');
    expect(parseUnitCostInput('20.5')).toBe('20.5');
    expect(parseUnitCostInput('5.000.000,50')).toBe('5000000.50');
  });

  it('reads three and four decimals in the forms that cannot be mistaken for a group', () => {
    expect(parseUnitCostInput('12,3456')).toBe('12.3456');
    expect(parseUnitCostInput('12.3456')).toBe('12.3456');
    expect(parseUnitCostInput('1.234,567')).toBe('1234.567');
    // Three digits after a dot or comma is a group mark, as everywhere else.
    expect(parseUnitCostInput('12.345')).toBe('12345');
  });

  it('reads four decimals after a leading-zero whole part (DOScout, #7344)', () => {
    expect(parseUnitCostInput('0,1250')).toBe('0.1250');
    expect(parseUnitCostInput('0.1250')).toBe('0.1250');
    expect(parseUnitCostInput('0,0001')).toBe('0.0001');
    expect(parseUnitCostInput('0.0001')).toBe('0.0001');
    expect(parseUnitCostInput('0,125')).toBe('0.125');
    expect(parseUnitCostInput('0,0000')).toBeNull();
  });

  it('refuses what is not a unit cost', () => {
    for (const bad of ['', '  ', 'abc', '0', '0,0', '12,34567', '1.234,5678,1', '-5', '1e3', '12,3.4']) expect(parseUnitCostInput(bad)).toBeNull();
  });

  it('keeps every digit of a large amount', () => {
    expect(parseUnitCostInput('9007199254740993')).toBe('9007199254740993');
  });
});

describe('tidyUnitCostInput', () => {
  it('writes a valid cost the Vietnamese way and leaves an invalid one as typed', () => {
    expect(tidyUnitCostInput('32832000')).toBe('32.832.000');
    expect(tidyUnitCostInput('12.3456')).toBe('12,3456');
    expect(tidyUnitCostInput('12,3456')).toBe('12,3456');
    expect(tidyUnitCostInput('abc')).toBe('abc');
  });
});

describe('unitCostText (a canonical cost written for the field, as an imported sheet cell is)', () => {
  it('writes a value so that reading it back gives the same value', () => {
    for (const canonical of ['12.345', '0.125', '5.125', '1234.567', '12.3456', '0.0001', '20.5', '5000000', '32832000', '5000000.50', '999.999', '1']) {
      const text = unitCostText(canonical);
      expect(parseUnitCostInput(text), `${canonical} -> ${text}`).toBe(canonical.includes('.') && canonical.split('.')[1]?.length === 3 ? `${canonical}0` : canonical);
    }
  });

  it('pads three decimals to four so they are not read as a group', () => {
    expect(unitCostText('12.345')).toBe('12,3450');
    expect(unitCostText('0.125')).toBe('0,1250');
    expect(unitCostText('1234.567')).toBe('1.234,5670');
  });

  it('leaves what is not a unit cost as it is', () => {
    for (const bad of ['', 'abc', '0', '0.0', '12.34567', '-1']) expect(unitCostText(bad)).toBe(bad);
  });

  it('tidies a typed three-decimal cost without changing its value', () => {
    expect(parseUnitCostInput(tidyUnitCostInput('1.234,567'))).toBe('1234.5670');
  });
});
