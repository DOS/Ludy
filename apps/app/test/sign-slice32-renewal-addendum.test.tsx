// SPDX-License-Identifier: AGPL-3.0-only
// Unit & UI rendering tests for eSign Slice 32 (#7853):
// smart renewal date calculation (+1d, +6m/+12m/+24m), installment date shifting with decimal.js,
// deterministic 3-point changeSummary formatting, and FollowupEnvelopeDialog snapshot/chips/carryover UI.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { SignEnvelopeInstallmentRecordContract, SignInstallmentListResult } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import {
  addDaysIso,
  addMonthsIso,
  buildClientDeterministicChangeSummary,
  computeSmartRenewalDates,
  formatChangeSummaryForMessage,
  formatDecimalMoneyDisplay,
  shiftInstallmentsForRenewal,
  sumInstallmentAmountsDecimal,
} from '../src/lib/sign-renewal-helpers.ts';

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement } = await import('react');
  const wrap =
    (tag: string) =>
    ({ children, ...rest }: { children?: ReactNode | undefined } & Record<string, unknown>) =>
      createElement(
        tag,
        typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : null,
        children,
      );
  return {
    Dialog: wrap('div'),
    DialogClose: wrap('button'),
    DialogContent: wrap('div'),
    DialogDescription: wrap('p'),
    DialogFooter: wrap('div'),
    DialogHeader: wrap('div'),
    DialogTitle: wrap('h2'),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? path : [...path, options.input],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: new QC(),
    client: {},
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

const { FollowupEnvelopeDialog } = await import('../src/components/sign/followup-envelope-dialog.tsx');

function renderLocale(locale: 'vi' | 'en', node: ReactNode, client = new QueryClient()): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

const PARENT_ID = '01900000-0000-7000-8000-000000000032';

function makeInstallment(
  overrides: Partial<SignEnvelopeInstallmentRecordContract> & { seq: number; label: string; amount: string },
): SignEnvelopeInstallmentRecordContract {
  return {
    id: `01900000-0000-7000-8000-00000000010${overrides.seq}`,
    orgId: '01900000-0000-7000-8000-000000000001',
    envelopeId: PARENT_ID,
    currency: 'VND',
    percent: '50',
    dueDate: '2026-01-15',
    dueTrigger: null,
    paymentCode: `PAY${overrides.seq}`,
    status: 'paid',
    paidAt: null,
    paidBy: null,
    paidNote: null,
    autoRemindEnabled: false,
    preDueRemindedAt: null,
    overdueRemindedAt: null,
    lastRemindedAt: null,
    reminderCount: 0,
    emvcoPayload: null,
    createdBy: null,
    updatedBy: null,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

describe('eSign Slice 32: smart renewal dates, installment shifting, and change summary (#7853)', () => {
  it('computes smart renewal dates (+1d effective, +6m/+12m/+24m) and clamps month ends', () => {
    expect(addDaysIso('2026-12-31', 1)).toBe('2027-01-01');
    expect(addMonthsIso('2027-01-01', 6)).toBe('2027-07-01');
    expect(addMonthsIso('2027-01-01', 12)).toBe('2028-01-01');
    expect(addMonthsIso('2027-01-01', 24)).toBe('2029-01-01');
    // End-of-month clamping (Jan 31 + 1m -> Feb 28 / leap Feb 29)
    expect(addMonthsIso('2027-01-31', 1)).toBe('2027-02-28');
    expect(addMonthsIso('2028-01-31', 1)).toBe('2028-02-29');

    const smart = computeSmartRenewalDates({
      parentExpiryDate: '2026-12-31',
      todayIso: '2026-12-10',
      relationshipKind: 'renewal',
    });
    expect(smart).toEqual({ effectiveDate: '2027-01-01', newExpiryDate: '2028-01-01' });

    const fallbackToday = computeSmartRenewalDates({
      parentExpiryDate: null,
      todayIso: '2026-12-10',
      relationshipKind: 'addendum',
      durationMonths: 6,
    });
    expect(fallbackToday).toEqual({ effectiveDate: '2026-12-10', newExpiryDate: '2027-06-10' });

    const termination = computeSmartRenewalDates({
      parentExpiryDate: '2026-12-31',
      todayIso: '2026-12-10',
      relationshipKind: 'termination',
    });
    expect(termination).toEqual({ effectiveDate: '2026-12-10', newExpiryDate: '' });
  });

  it('shifts installment due dates accurately and preserves exact decimal.js amounts', () => {
    const parentItems = [
      makeInstallment({ seq: 1, label: 'Đợt 1 - Tạm ứng', amount: '12000000.0000', dueDate: '2026-01-15' }),
      makeInstallment({ seq: 2, label: 'Đợt 2 - Nghiệm thu', amount: '12000000', dueDate: '2026-06-15' }),
    ];

    const shifted = shiftInstallmentsForRenewal(parentItems, {
      parentEffectiveDate: '2026-01-01',
      parentExpiryDate: '2026-12-31',
      newEffectiveDate: '2027-01-01',
    });

    expect(shifted).toEqual([
      { label: 'Đợt 1 - Tạm ứng', amount: '12000000', percent: '50', dueDate: '2027-01-15' },
      { label: 'Đợt 2 - Nghiệm thu', amount: '12000000', percent: '50', dueDate: '2027-06-15' },
    ]);
    expect(sumInstallmentAmountsDecimal(shifted)).toBe('24000000');
    expect(formatDecimalMoneyDisplay('24000000', 'VND')).toBe('24.000.000 VND');
  });

  it('builds and formats deterministic 3-point changeSummary cleanly with AI off', () => {
    const summaryVi = buildClientDeterministicChangeSummary({
      locale: 'vi',
      relationshipKind: 'renewal',
      parentExpiryDate: '2026-12-31',
      effectiveDate: '2027-01-01',
      newExpiryDate: '2028-01-01',
      parentContractValue: '24000000',
      parentCurrency: 'VND',
      proposedContractValue: '24000000',
      proposedCurrency: 'VND',
      installmentCount: 2,
      carryoverInstallments: true,
    });
    expect(summaryVi).toHaveLength(3);
    expect(summaryVi[0]?.after).toBe('2027-01-01 -> 2028-01-01');
    expect(summaryVi[1]?.after).toContain('24.000.000 VND');
    expect(summaryVi[1]?.after).toContain('2 đợt thanh toán');

    const msg = formatChangeSummaryForMessage(summaryVi, 'vi');
    expect(msg).toContain('1. Thời hạn hiệu lực:');
    expect(msg).toContain('2027-01-01 -> 2028-01-01');
    expect(/[\u2013\u2014]/.test(msg)).toBe(false);
  });

  it('renders FollowupEnvelopeDialog with smart dates, duration chips, parent snapshot, carryover installments, and 3-point summary card', () => {
    const client = new QueryClient();
    const cachedInstallments: SignInstallmentListResult = {
      envelopeId: PARENT_ID,
      items: [
        makeInstallment({ seq: 1, label: 'Đợt 1', amount: '10000000', dueDate: '2026-01-15' }),
        makeInstallment({ seq: 2, label: 'Đợt 2', amount: '14000000', dueDate: '2026-06-15' }),
      ],
      bank: null,
      totalAmount: '24000000',
      paidAmount: '24000000',
      pendingAmount: '0',
      waivedAmount: '0',
    };
    client.setQueryData(['sign', 'installments', PARENT_ID], cachedInstallments);

    const html = renderLocale(
      'vi',
      <FollowupEnvelopeDialog
        parentEnvelopeId={PARENT_ID}
        parentTitle="Hợp đồng dịch vụ 2026"
        defaultRelationshipKind="renewal"
        parentEffectiveDate="2026-01-01"
        defaultExpiryDate="2026-12-31"
        defaultContractValue="24000000"
        defaultCurrency="VND"
        parentSigners={[
          { name: 'Nguyễn Văn An', roleLabel: 'Bên A' },
          { name: 'Trần Thị Bình', roleLabel: 'Bên B' },
        ]}
        onClose={vi.fn()}
        onCreated={vi.fn()}
      />,
      client,
    );

    expect(html).toContain('data-testid="followup-parent-snapshot"');
    expect(html).toContain('data-testid="followup-parent-signers-summary"');
    expect(html).toContain('Nguyễn Văn An, Trần Thị Bình');
    expect(html).toContain('value="2027-01-01"');
    expect(html).toContain('value="2028-01-01"');
    expect(html).toContain('data-testid="followup-duration-6m"');
    expect(html).toContain('data-testid="followup-duration-12m"');
    expect(html).toContain('data-testid="followup-duration-24m"');
    expect(html).toContain('min-h-11');
    expect(html).toContain('data-testid="followup-change-summary-card"');
    expect(html).toContain('data-testid="followup-apply-summary-btn"');
    expect(html).toContain('data-testid="followup-cover-message-input"');
    expect(html).toContain('data-testid="followup-installments-preview"');
    expect(html).toContain('data-testid="followup-carryover-installments-checkbox"');
    expect(html).toContain('2027-01-15');
    expect(html).toContain('24.000.000 VND');
  });
});
