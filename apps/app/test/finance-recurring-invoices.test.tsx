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
  isValidRecurringPeriodMonth,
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
  it('computes deterministic decimal.js line totals across VND and Global ISO 4217 currencies (including 4-minor-unit CLF)', () => {
    expect(recurringCurrencyMinorUnits('VND')).toBe(0);
    expect(recurringCurrencyMinorUnits('USD')).toBe(2);
    expect(recurringCurrencyMinorUnits('JPY')).toBe(0);
    expect(recurringCurrencyMinorUnits('KWD')).toBe(3);
    expect(recurringCurrencyMinorUnits('CLF')).toBe(4);

    const clf = computeRecurringTemplatePreview(
      [{ description: 'Indexed lease', unit: 'mo', quantity: '2', unitPrice: '12.3456', vatRate: '19%' }],
      'CLF',
      true,
    );
    expect(clf).toEqual({
      subtotal: '24.6912',
      vatAmount: '4.6913',
      total: '29.3825',
      valid: true,
    });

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

  it('validates controlled period month strings cleanly for empty and partial edits', () => {
    expect(isValidRecurringPeriodMonth('2026-12')).toBe(true);
    expect(isValidRecurringPeriodMonth('2027-01')).toBe(true);
    expect(isValidRecurringPeriodMonth('')).toBe(false);
    expect(isValidRecurringPeriodMonth('2026-')).toBe(false);
    expect(isValidRecurringPeriodMonth('2026-00')).toBe(false);
    expect(isValidRecurringPeriodMonth('2026-13')).toBe(false);
  });

  it('maintains 1:1 en.ts and vi.ts i18n keys across Wave 25-26 Accounting UI namespaces', () => {
    const enPanel = (enMessages.salesInvoices as Record<string, unknown>).recurringPanel as Record<string, unknown>;
    const viPanel = (viMessages.salesInvoices as Record<string, unknown>).recurringPanel as Record<string, unknown>;
    expect(enPanel).toBeDefined();
    expect(viPanel).toBeDefined();
    expect(flatKeys(viPanel)).toEqual(flatKeys(enPanel));

    const enPeriodReview = (enMessages.financeMonthEndHub as Record<string, unknown>).periodReview as Record<string, unknown>;
    const viPeriodReview = (viMessages.financeMonthEndHub as Record<string, unknown>).periodReview as Record<string, unknown>;
    expect(flatKeys(viPeriodReview)).toEqual(flatKeys(enPeriodReview));

    const enDisbursement = (enMessages.vendors as Record<string, unknown>).disbursement as Record<string, unknown>;
    const viDisbursement = (viMessages.vendors as Record<string, unknown>).disbursement as Record<string, unknown>;
    expect(flatKeys(viDisbursement)).toEqual(flatKeys(enDisbursement));

    const enBridge = (enMessages.financeOverview as Record<string, unknown>).bridge as Record<string, unknown>;
    const viBridge = (viMessages.financeOverview as Record<string, unknown>).bridge as Record<string, unknown>;
    expect(flatKeys(viBridge)).toEqual(flatKeys(enBridge));

    const enTingee = enMessages.tingeeCollection as Record<string, unknown>;
    const viTingee = viMessages.tingeeCollection as Record<string, unknown>;
    expect(flatKeys(viTingee)).toEqual(flatKeys(enTingee));
  });

  it('uses searchable PartyCombobox, invalidates recurring invoices on draft deletion, and upholds Wave 25-26 Visual UX guardrails', () => {
    const panelPath = fileURLToPath(
      new URL('../src/components/finance/recurring-invoices-panel.tsx', import.meta.url),
    );
    const panelSource = readFileSync(panelPath, 'utf8');
    expect(panelSource).toContain('CURRENCY_MINOR_UNITS');
    expect(panelSource).toContain('<PartyCombobox');
    expect(panelSource).not.toContain('orpc.parties.customers');
    expect(panelSource).toContain('enabled={orgMatchesSlug && formOpen}');
    expect(panelSource).toContain('enabled: orgMatchesSlug');
    expect(panelSource).toContain('[slug, legalEntityId');
    expect(panelSource).toContain('setMonthInput');
    expect(panelSource).toContain('min-h-11');
    expect(panelSource).toContain('tabular-nums');
    expect(panelSource).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/);
    expect(panelSource).not.toMatch(/An\s*Nh[âa]n/);

    const salesInvoicesPath = fileURLToPath(new URL('../src/routes/sales-invoices.tsx', import.meta.url));
    const salesInvoicesSource = readFileSync(salesInvoicesPath, 'utf8');
    expect(salesInvoicesSource).toContain('orpc.financeRecurringInvoices.key()');

    const wave2526Files = [
      '../src/components/finance/tingee-collection-card.tsx',
      '../src/components/finance/virtual-account-panel.tsx',
      '../src/components/finance/external-accountant-review-hub.tsx',
      '../src/components/finance/global-bank-feed-forms.tsx',
      '../src/components/supplier-disbursement-panel.tsx',
      '../src/components/cash-vs-accrual-bridge.tsx',
    ];
    for (const relPath of wave2526Files) {
      const source = readFileSync(fileURLToPath(new URL(relPath, import.meta.url)), 'utf8');
      expect(source).toContain('min-w-0');
      expect(source).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/);
      expect(source).not.toMatch(/An\s*Nh[âa]n/);
    }
  });
});
