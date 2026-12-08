// SPDX-License-Identifier: AGPL-3.0-only
// The company's tax code on Cài đặt > Công ty can be looked up in the tax registry, and an empty address is filled from it (#7227).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const fields = readFileSync(new URL('../src/routes/settings/fields.tsx', import.meta.url), 'utf8');
const pages = readFileSync(new URL('../src/routes/settings/pages.tsx', import.meta.url), 'utf8');

describe('settings tax code lookup (#7227)', () => {
  it('reuses the party lookup hook, only for owners and admins, on the typed code while editing and the saved code otherwise', () => {
    expect(fields).toMatch(/usePartyTaxLookup\(editing \? value : \(taxCode \?\? ''\), canManage\)/);
  });

  it('puts the lookup button beside the input and beside the saved code', () => {
    expect(fields).toMatch(/<TaxCodeFieldRow lookup=\{lookup\}>/);
    expect(fields).toMatch(/canManage && lookup\.canLookup && <TaxLookupButton /);
  });

  it('fills the address through org.setAddress only when the address on file is empty, never the name or the code', () => {
    expect(fields).toMatch(/orpc\.org\.setAddress\.mutationOptions/);
    expect(fields).toMatch(/if \(!address\?\.trim\(\)\) fillAddress\.mutate\(\{ address: next \}\)/);
    expect(fields).toMatch(/currentName=\{name\}/);
    expect(fields).toMatch(/currentAddress=\{address \?\? ''\}/);
  });

  it('the company card hands the field its name and address', () => {
    expect(pages).toMatch(/<TaxCodeField [^>]*name=\{org\.name\} address=\{org\.address \?\? null\} \/>/);
  });
});
