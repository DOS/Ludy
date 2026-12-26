// SPDX-License-Identifier: AGPL-3.0-only
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it } from 'vitest';
import { GlobalFinanceInfoNote } from '../src/components/vn-only-notice.tsx';
import {
  ALL_NAV,
  VN_ONLY_SHELL_ROUTES,
  installedApps,
  isShellItemHidden,
  visibleApps,
} from '../src/lib/apps.ts';
import {
  VN_ONLY_FINANCE_REPORT_IDS,
  filterFinanceReports,
  getFrequentFinanceReports,
} from '../src/lib/finance-reports-catalog.ts';

const ALL_MODULES = [
  'finance',
  'hr',
  'crm',
  'social',
  'ads',
  'email',
  'projects',
  'notes',
  'meetings',
  'sign',
  'messenger',
] as const;

describe('Global Mode v1 Slice 2 UI gating (#11156)', () => {
  it('hides Vietnam-only statutory routes for Global orgs while preserving operational apps, Core Finance, and Core HR', () => {
    const installed = installedApps(ALL_MODULES);
    const vnVisibility = { manager: true, hrMember: true, showAiConnections: true, isGlobalPack: false };
    const globalVisibility = { manager: true, hrMember: true, showAiConnections: true, isGlobalPack: true };

    const vnApps = visibleApps(installed, vnVisibility);
    const globalApps = visibleApps(installed, globalVisibility);

    // Every operational app plus Finance and HR remains active for Global orgs.
    expect(globalApps.map((a) => a.id)).toEqual(vnApps.map((a) => a.id));

    const globalNavPaths = new Set<string>(
      ALL_NAV.filter((item) => !isShellItemHidden(item, globalVisibility)).map((i) => i.to),
    );
    const vnNavPaths = new Set<string>(
      ALL_NAV.filter((item) => !isShellItemHidden(item, vnVisibility)).map((i) => i.to),
    );

    // All remaining VN-only statutory routes (VAT, FCT, Form 01/TNDN, Portal Invoices, HR declarations) are hidden in Global mode;
    // Period-End Close Hub (month-end, #12017) and Risk Control Hub (#12644) are international-ready.
    expect(VN_ONLY_SHELL_ROUTES.has('/$slug/vat')).toBe(true);
    expect(VN_ONLY_SHELL_ROUTES.has('/$slug/accounting/month-end')).toBe(false);
    expect(VN_ONLY_SHELL_ROUTES.has('/$slug/accounting/risk-control')).toBe(false);
    for (const vnRoute of VN_ONLY_SHELL_ROUTES) {
      expect(globalNavPaths.has(vnRoute)).toBe(false);
    }

    // Core Finance and Core HR routes remain visible in Global mode.
    for (const coreRoute of [
      '/$slug/accounting',
      '/$slug/bank',
      '/$slug/sales-invoices',
      '/$slug/vendors',
      '/$slug/journal',
      '/$slug/ledger',
      '/$slug/budgets',
      '/$slug/hr/employees',
      '/$slug/hr/attendance',
      '/$slug/hr/my',
    ]) {
      expect(globalNavPaths.has(coreRoute)).toBe(true);
      expect(vnNavPaths.has(coreRoute)).toBe(true);
    }

    // Vietnam orgs keep VN statutory routes visible.
    expect(vnNavPaths.has('/$slug/vat')).toBe(true);
    expect(vnNavPaths.has('/$slug/hr/declarations')).toBe(true);
    expect(vnNavPaths.has('/$slug/hr/bank-templates')).toBe(true);
  });

  it('filters Vietnam statutory reports out of Reports Hub and Frequent Reports for Global orgs only', () => {
    const vnReports = filterFinanceReports('', 'all', [], { isGlobalPack: false });
    const globalReports = filterFinanceReports('', 'all', [], { isGlobalPack: true });

    expect(vnReports.some((r) => r.id === 'vat_return')).toBe(true);
    expect(vnReports.some((r) => r.id === 'form_01_tndn')).toBe(true);
    expect(vnReports.some((r) => r.id === 'fct_01_ntnn')).toBe(true);

    for (const r of globalReports) {
      expect(VN_ONLY_FINANCE_REPORT_IDS.has(r.id)).toBe(false);
    }
    expect(globalReports.some((r) => r.id === 'trial_balance')).toBe(true);
    expect(globalReports.some((r) => r.id === 'cash_bank')).toBe(true);

    const vnFrequent = getFrequentFinanceReports({ isGlobalPack: false });
    const globalFrequent = getFrequentFinanceReports({ isGlobalPack: true });
    expect(vnFrequent.some((r) => r.id === 'vat_return')).toBe(true);
    expect(globalFrequent.some((r) => VN_ONLY_FINANCE_REPORT_IDS.has(r.id))).toBe(false);
    expect(globalFrequent.some((r) => r.id === 'trial_balance')).toBe(true);
  });

  it('renders GlobalFinanceInfoNote cleanly in English and Vietnamese', () => {
    const enHtml = renderToStaticMarkup(
      <IntlProvider locale="en" messages={{}}>
        <GlobalFinanceInfoNote />
      </IntlProvider>,
    );
    expect(enHtml).toContain('Core Multi-Currency Finance is active');
    expect(enHtml).toContain('data-testid="global-finance-info-note"');

    const viHtml = renderToStaticMarkup(
      <IntlProvider locale="vi" messages={{}}>
        <GlobalFinanceInfoNote />
      </IntlProvider>,
    );
    expect(viHtml).toContain('Tài chính đa tiền tệ cốt lõi');
  });
});
