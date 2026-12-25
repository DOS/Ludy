// SPDX-License-Identifier: AGPL-3.0-only
// UI & domain-preview unit tests for Recurring Customer Invoices panel (Wave 25-5; Refs #12904):
// - Multi-currency decimal.js line totals (VND, USD, JPY, KWD) without JS floating-point drift
// - i18n key parity between en.ts and vi.ts under salesInvoices.recurringPanel
// - Structural UX & safety checks (fail-closed orgMatchesSlug, [slug, legalEntityId] reset, zero coworker chat controls)
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/lib/api.ts', () => ({
  client: {},
  errorMessage: (e: unknown) => String(e),
  orpc: {},
  queryClient: { invalidateQueries: () => Promise.resolve() },
}));

import {
  computeRecurringTemplatePreview,
  recurringCurrencyMinorUnits,
} from '../src/components/finance/recurring-invoices-panel.tsx';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

function flatKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...flatKeys(v as Record<string, unknown>, path));
    } else {
      keys.push(path);
    }
  }
  return keys.sort();
}

describe('RecurringInvoicesPanel (Wave 25-5)', () => {
  it('computes deterministic decimal.js line totals across VND and Global ISO 4217 currencies', () => {
    expect(recurringCurrencyMinorUnits('VND')).toBe(0);
    expect(recurringCurrencyMinorUnits('USD')).toBe(2);
    expect(recurringCurrencyMinorUnits('JPY')).toBe(0);
    expect(recurringCurrencyMinorUnits('KWD')).toBe(3);

    const vnd = computeRecurringTemplatePreview(
      [
        { description: 'Monthly retainer', unit: 'tháng', quantity: '1', unitPrice: '5000000', vatRate: '10%' },
        { description: 'Addon support', unit: 'giờ', quantity: '2.5', unitPrice: '400000', vatRate: '8%' },
      ],
      'VND',
    );
    expect(vnd).toEqual({
      subtotal: '6000000',
      vatAmount: '580000',
      total: '6580000',
      valid: true,
    });

    const usd = computeRecurringTemplatePreview(
      [{ description: 'Cloud subscription', unit: 'seat', quantity: '3', unitPrice: '19.99', vatRate: '0%' }],
      'USD',
    );
    expect(usd).toEqual({
      subtotal: '59.97',
      vatAmount: '0.00',
      total: '59.97',
      valid: true,
    });

    const kwd = computeRecurringTemplatePreview(
      [{ description: 'Consulting', unit: 'hr', quantity: '1.5', unitPrice: '10.125', vatRate: '5%' }],
      'KWD',
    );
    expect(kwd).toEqual({
      subtotal: '15.188',
      vatAmount: '0.759',
      total: '15.947',
      valid: true,
    });

    const ukVat = computeRecurringTemplatePreview(
      [{ description: 'UK Retainer', unit: 'mo', quantity: '1', unitPrice: '1000', vatRate: '20%' }],
      'GBP',
      true,
    );
    expect(ukVat).toEqual({
      subtotal: '1000.00',
      vatAmount: '200.00',
      total: '1200.00',
      valid: true,
    });
  });

  it('maintains 1:1 en.ts and vi.ts i18n keys for salesInvoices.recurringPanel', () => {
    const enPanel = (enMessages.salesInvoices as Record<string, unknown>).recurringPanel as Record<string, unknown>;
    const viPanel = (viMessages.salesInvoices as Record<string, unknown>).recurringPanel as Record<string, unknown>;
    expect(enPanel).toBeDefined();
    expect(viPanel).toBeDefined();
    expect(flatKeys(viPanel)).toEqual(flatKeys(enPanel));
  });

  it('enforces fail-closed orgMatchesSlug, [slug, legalEntityId] reset, and zero coworker chat buttons', () => {
    const panelPath = fileURLToPath(
      new URL('../src/components/finance/recurring-invoices-panel.tsx', import.meta.url),
    );
    const source = readFileSync(panelPath, 'utf8');
    expect(source).toContain('enabled: orgMatchesSlug');
    expect(source).toContain('[slug, legalEntityId');
    expect(source).toContain('min-h-11');
    expect(source).toContain('tabular-nums');
    expect(source).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/);
    expect(source).not.toMatch(/An\s*Nh[âa]n/);
  });
});
