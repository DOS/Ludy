// SPDX-License-Identifier: AGPL-3.0-only
// Staff dates on the HR screens are the shared DateInput (#7469, DESIGN.md 5.5): dd/mm/yyyy in every browser, and a save never sends the last valid date while another one is half typed.
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { datesBlockSave } from '../src/components/date-input.tsx';

const source = (name: string) => readFileSync(new URL(`../src/routes/${name}`, import.meta.url), 'utf8');
const peekSheetSource = () =>
  readFileSync(new URL('../src/components/hr/hr-employee-peek-sheet.tsx', import.meta.url), 'utf8');
const FILES = ['hr-employees.tsx', 'hr-recruiting.tsx', 'hr-my.tsx'] as const;

describe('HR date fields use the shared DateInput (#7469)', () => {
  it.each(FILES)('%s has no native date input left but the interview time', (name) => {
    const text = source(name);
    expect(text).not.toMatch(/type=["']date["']/);
    expect(text).toContain("from '../components/date-input.tsx'");
  });

  it('hr-employee-peek-sheet.tsx uses the shared DateInput with zero native date inputs', () => {
    const text = peekSheetSource();
    expect(text).not.toMatch(/type=["']date["']/);
    expect(text).toContain("from '../date-input.tsx'");
  });

  it('keeps the test ids and the bounds the native fields had', () => {
    const employees = `${source('hr-employees.tsx')}\n${peekSheetSource()}`;
    expect(employees).toMatch(/<DateInput[^>]*id="hr-edit-birth"|<DateInput\s+id="hr-edit-birth"/);
    expect(employees).toMatch(/min="1900-01-01"\s+max=\{vietnamToday\(\)\}/);
    expect(source('hr-my.tsx')).toMatch(/<DateInput\s+id="hr-my-end-on"[\s\S]*?min=\{startOn\}/);
  });

  it('the saves of the noValidate forms and of the button blocks stop on a half-typed date', () => {
    const employees = `${source('hr-employees.tsx')}\n${peekSheetSource()}`;
    // The edit and add forms are noValidate, so their submit asks.
    expect(employees.match(/hasInvalidDate\(event\.currentTarget\)/g)).toHaveLength(2);
    // The button saves (terms, dependent, end of employment) sit in a marked block and ask through datesBlockSave.
    expect(employees.match(/datesBlockSave\(ev\.currentTarget\)/g)).toHaveLength(3);
    expect(employees.match(/data-date-block/g)).toHaveLength(3);
    const recruiting = source('hr-recruiting.tsx');
    expect(recruiting.match(/datesBlockSave\(ev\.currentTarget\)/g)).toHaveLength(2);
    expect(recruiting.match(/data-date-block/g)).toHaveLength(2);
  });
});

describe('datesBlockSave', () => {
  const block = (invalid: boolean) => {
    const focus = vi.fn();
    const node = {
      querySelectorAll: () => [{ validity: { customError: false } }, { validity: { customError: invalid } }],
      querySelector: () => ({ focus }),
    };
    const button = { closest: (selector: string) => (selector === '[data-date-block]' ? node : null) } as unknown as Element;
    return { button, focus };
  };

  it('stops the save and focuses the bad field when a date is half typed', () => {
    const { button, focus } = block(true);
    expect(datesBlockSave(button)).toBe(true);
    expect(focus).toHaveBeenCalledTimes(1);
  });

  it('lets the save go when every date is whole, or the button sits in no marked block', () => {
    const { button, focus } = block(false);
    expect(datesBlockSave(button)).toBe(false);
    expect(focus).not.toHaveBeenCalled();
    expect(datesBlockSave({ closest: () => null } as unknown as Element)).toBe(false);
  });
});
