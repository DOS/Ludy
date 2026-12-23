// SPDX-License-Identifier: AGPL-3.0-only
// Focused SSR render tests for Decree441ChecklistDialog (#12020):
// verifies the structured 4-item Decree 441 evidence checklist, explicit non-auto-decision
// disclaimer, candidate table accessibility, UUID sanitization, bilingual vi/en parity,
// >= 44px touch targets, and zero coworker chat controls.
import { RouterProvider, createMemoryHistory, createRootRoute, createRouter } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { TaxRiskDecree441CandidateContract, TaxRiskFindingContract } from '@ludy/kernel-contract';

const capturedSheetProps = vi.hoisted(() => ({
  current: null as Record<string, unknown> | null,
}));

vi.mock('../src/lib/api.ts', () => ({
  orpc: {},
  client: {},
  queryClient: {},
  errorMessage: String,
  uploadFiles: vi.fn(),
}));

vi.mock('@ludy/ui/components/sheet', () => ({
  Sheet: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <>{children}</> : null),
  SheetContent: ({
    children,
    closeLabel,
    finalFocus,
    ...rest
  }: {
    children?: ReactNode;
    closeLabel?: string;
    finalFocus?: unknown;
    [k: string]: unknown;
  }) => {
    capturedSheetProps.current = { closeLabel, finalFocus, ...rest };
    return (
      <div role="dialog" aria-label={closeLabel} {...rest}>
        {children}
      </div>
    );
  },
  SheetHeader: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
  SheetTitle: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <h1 {...rest}>{children}</h1>
  ),
  SheetDescription: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <p {...rest}>{children}</p>
  ),
  SheetBody: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
  SheetFooter: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
}));

const { Decree441ChecklistDialog } = await import(
  '../src/components/finance/decree-441-checklist-dialog.tsx'
);
const { catalog } = await import('../src/i18n/runtime.ts');

async function renderDialog(
  element: ReactNode,
  locale: 'vi' | 'en' = 'vi',
): Promise<string> {
  capturedSheetProps.current = null;
  const root = createRootRoute({
    component: () => (
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {element}
      </IntlProvider>
    ),
  });
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: ['/'] }),
  });
  await router.load();
  return renderToString(<RouterProvider router={router} />);
}

const PURCHASE_FINDING: TaxRiskFindingContract = {
  pair: 'cit_deductibility_provisional',
  code: 'cit_decree441_cash_purchase_review',
  severity: 'medium',
  hardBlocker: false,
  count: 2,
  amount: '5500000',
  legalRefId: 'vn/nd/441-2026-nd-cp/art-1',
  asOfDate: '2026-12-31',
};

const PAYROLL_FINDING: TaxRiskFindingContract = {
  pair: 'cit_deductibility_provisional',
  code: 'cit_decree441_cash_payroll_review',
  severity: 'medium',
  hardBlocker: false,
  count: 1,
  amount: '7500000',
  legalRefId: 'vn/nd/441-2026-nd-cp/art-1',
  asOfDate: '2026-12-31',
};

const RAW_UUID = '550e8400-e29b-41d4-a716-446655440000';

const SAMPLE_CANDIDATES: TaxRiskDecree441CandidateContract[] = [
  {
    id: RAW_UUID,
    findingCode: 'cit_decree441_cash_purchase_review',
    sourceKind: 'cash_voucher',
    reference: 'PC00001',
    transactionDate: '2026-12-15',
    counterparty: 'Nguyen Van Nong Dan',
    amount: '3000000',
    groupDayTotal: '5500000',
    category: 'agricultural_or_01_tndn_cash_purchase',
    triggerReason: 'same_day_total',
    legalRefId: 'vn/nd/441-2026-nd-cp/art-1',
  },
  {
    id: '0190a000-0000-7000-8000-000000000002',
    findingCode: 'cit_decree441_cash_purchase_review',
    sourceKind: 'cash_voucher',
    reference: 'PC00002',
    transactionDate: '2026-12-15',
    counterparty: RAW_UUID,
    amount: '2500000',
    groupDayTotal: '5500000',
    category: 'agricultural_or_01_tndn_cash_purchase',
    triggerReason: 'same_day_total',
    legalRefId: 'vn/nd/441-2026-nd-cp/art-1',
  },
  {
    id: '0190a000-0000-7000-8000-000000000003',
    findingCode: 'cit_decree441_cash_payroll_review',
    sourceKind: 'cash_voucher',
    reference: 'PC00003',
    transactionDate: '2026-12-25',
    counterparty: 'Le Thi Nhan Vien',
    amount: '7500000',
    groupDayTotal: '7500000',
    category: 'difficult_area_cash_payroll_bonus',
    triggerReason: 'cash_payroll_bonus',
    legalRefId: 'vn/nd/441-2026-nd-cp/art-1',
  },
];

describe('Decree441ChecklistDialog (#12020)', () => {
  it('renders Vietnamese purchase checklist, explicit disclaimer, candidate table, and forwards drawerId/finalFocus', async () => {
    const focusRef = { current: null };
    const html = await renderDialog(
      <Decree441ChecklistDialog
        open
        onClose={() => undefined}
        finding={PURCHASE_FINDING}
        candidates={SAMPLE_CANDIDATES}
        period="2026-12"
        slug="demo"
        drawerId="decree441-drawer-id"
        finalFocus={focusRef}
        onExportCsv={() => undefined}
      />,
      'vi',
    );

    expect(capturedSheetProps.current?.id).toBe('decree441-drawer-id');
    expect(capturedSheetProps.current?.finalFocus).toBe(focusRef);
    expect(capturedSheetProps.current?.closeLabel).toBe('Đóng danh mục hồ sơ Nghị định 441');

    // Explicit Decree 441 verification badge + non-auto-decision disclaimer
    expect(html).toContain('data-testid="decree441-drawer-verify-badge"');
    expect(html).toContain('Cần kế toán xác minh ngoại lệ Nghị định 441/2026/NĐ-CP');
    expect(html).toContain('data-testid="decree441-drawer-disclaimer"');
    expect(html).toContain('Không tự quyết định chi phí được trừ thuế TNDN');

    // All 4 required evidence checklist items rendered inside semantic <ol>
    expect(html).toContain('<ol');
    expect(html).toContain('data-testid="decree441-checklist-item-form01Tndn"');
    expect(html).toContain('data-testid="decree441-checklist-item-sellerIdResidence"');
    expect(html).toContain('data-testid="decree441-checklist-item-difficultArea"');
    expect(html).toContain('data-testid="decree441-checklist-item-signedCashVoucher"');

    // Candidate table with accessible scroll container, sr-only caption, voucher codes, and UUID sanitization
    expect(html).toContain('data-testid="decree441-drawer-candidates-table"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('role="region"');
    expect(html).toContain('PC00001');
    expect(html).toContain('PC00002');
    expect(html).not.toContain('PC00003');
    expect(html).toContain('Nguyen Van Nong Dan');
    expect(html).toContain('Chưa gắn đối tác');
    expect(html).toContain('Tổng cùng ngày:');
    expect(html).not.toContain(RAW_UUID);

    // Action links, CSV export, >= 44px touch targets, zero coworker chat controls
    expect(html).toContain('/demo/accounting/form-01-tndn');
    expect(html).toContain('/demo/vouchers');
    expect(html).toContain('data-testid="decree441-drawer-export-csv"');
    expect(html).toContain('data-testid="decree441-drawer-close-btn"');
    expect(html).toContain('min-h-11');
    expect(html).not.toMatch(/Hỏi\s+Ly|Hoi\s+Ly|Ask\s+Ly/i);
  });

  it('renders English payroll checklist, truncation warning, and aggregate fallback cleanly when candidates are empty', async () => {
    const html = await renderDialog(
      <Decree441ChecklistDialog
        open
        onClose={() => undefined}
        finding={PAYROLL_FINDING}
        candidates={[]}
        truncated
        period="2026-12"
        slug="demo"
        onExportCsv={() => undefined}
      />,
      'en',
    );

    expect(html).toContain('Needs accountant verification under Decree 441/2026/ND-CP');
    expect(html).toContain('CIT tax deductibility is never auto-decided');
    expect(html).toContain('data-testid="decree441-drawer-truncated-warning"');
    expect(html).toContain('Partial scan: exceeded the 10,000-record period cap');
    expect(html).toContain('Difficult socio-economic area eligibility');
    expect(html).toContain('Signed cash payment voucher and source records');
    expect(html).toContain('data-testid="decree441-drawer-aggregate-summary"');
    expect(html).not.toContain('data-testid="decree441-drawer-candidates-table"');
    expect(html).not.toContain('data-testid="decree441-drawer-link-01-tndn"');
    expect(html).toContain('data-testid="decree441-drawer-link-vouchers"');
    expect(html).toContain('Export Decree 441 review list (CSV)');
    expect(html).not.toMatch(/Hỏi\s+Ly|Hoi\s+Ly|Ask\s+Ly/i);
  });
});
