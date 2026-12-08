// SPDX-License-Identifier: AGPL-3.0-only
// The stock (Kho) screens against the written rules of DESIGN.md: money typed in the three forms and sent as a decimal string (4.2), dates as dd/mm/yyyy (5.5), a failed list read with a retry (5.3),
// and controls that are the shared ones with a 44 px target on a phone (4.1, 7).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

const read = (path: string): string => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8');
const FILES = ['routes/stock.tsx', 'components/stock-ai.tsx', 'components/stock-counts.tsx', 'components/stock-opening-panel.tsx', 'components/stock-transfers.tsx', 'components/stock-warehouses.tsx'];

describe('stock screens (DESIGN.md 4.1, 4.2, 5.3, 5.5, 7)', () => {
  it('has no native date input and no raw checkbox', () => {
    for (const file of FILES) {
      const source = read(file);
      expect(source, file).not.toContain('type="date"');
      expect(source, file).not.toContain('type="checkbox"');
    }
  });

  it('reads a unit cost through parseUnitCostInput, in the opening panel and in the count form', () => {
    const opening = read('components/stock-opening-panel.tsx');
    expect(opening).toContain('parseUnitCostInput(unitCost)');
    expect(opening).toContain('unitCost: parseUnitCostInput(r.unitCost) ?? r.unitCost.trim()');
    expect(opening).not.toContain('zStockUnitCost');
    // A number cell of the xlsx import is canonical, not typed text: it goes through unitCostText, never the typed-text parser.
    expect(opening).toContain('unitCost: unitCostText(row.unitCost)');
    const counts = read('components/stock-counts.tsx');
    expect(counts).toContain("unitCost: parseUnitCostInput(costs[r.itemId] ?? '') ??");
    // The save stays off while a typed cost is not an amount.
    expect(counts).toContain('!lines.every((r) => costOk(r.itemId))');
  });

  it('shows a failed list read with a retry, not a bare message', () => {
    expect(read('routes/stock.tsx')).toContain('<LoadError error={items.error}');
    const counts = read('components/stock-counts.tsx');
    expect(counts).toContain('<LoadError error={preview.error}');
    expect(counts).toContain('<LoadError error={counts.error}');
    const transfers = read('components/stock-transfers.tsx');
    expect(transfers).toContain('<LoadError error={suggestions.error}');
    expect(transfers).toContain('<LoadError error={transfers.error}');
    expect(read('components/stock-ai.tsx')).toContain('<LoadError error={low.error}');
  });

  it('stops a save button outside a form on a half-typed day instead of sending the last whole one', () => {
    expect(read('components/stock-opening-panel.tsx')).toContain('hasInvalidDate(block)');
    expect(read('components/stock-transfers.tsx')).toContain('hasInvalidDate(block)');
  });

  it('keeps the opening draft key when a unit cost field is only tidied on leaving it', () => {
    expect(read('components/stock-opening-panel.tsx')).toMatch(/onBlur=\{\(\) => setRows\(/);
  });

  it('has the invalid unit cost message in both languages', () => {
    expect(viMessages.stock.counts.unitCostInvalid).toBeTruthy();
    expect(en.stock.counts.unitCostInvalid).toBeTruthy();
    expect(viMessages.stock.opening.unitCostInvalid).toBeTruthy();
    expect(en.stock.opening.unitCostInvalid).toBeTruthy();
  });
});
