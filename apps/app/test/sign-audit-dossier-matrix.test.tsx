// SPDX-License-Identifier: AGPL-3.0-only
// Unit & SSR tests for eSign Wave 55A (#13134):
//   - 4-piece Vietnam tax completeness matrix filtering & counts
//   - Formula-safe 4/4 CSV columns in buildAccountingHandoverCsv
//   - AuditDossierDialog SSR markup (4/4 chips, filter chips, touch targets, confidential Vy note)
//   - VI/EN i18n key parity under sign.dossier.taxMatrix
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi as vitest } from 'vitest';
import type { SignDossierEnvelopeReadiness, SignDossierReadinessResult } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  buildAccountingHandoverCsv,
  computeTaxAuditFilterCounts,
  filterEnvelopesByTaxAuditFilter,
} from '../src/lib/sign-accounting-handover.ts';

const testState = vitest.hoisted(() => ({
  readiness: null as SignDossierReadinessResult | null,
}));

vitest.mock('@tanstack/react-query', async () => {
  const actual = await vitest.importActual<typeof import('@tanstack/react-query')>(
    '@tanstack/react-query',
  );
  return {
    ...actual,
    useQuery: () => ({
      data: testState.readiness,
      isFetching: false,
      isError: false,
      error: null,
      refetch: vitest.fn(),
    }),
    useMutation: () => ({
      isPending: false,
      mutate: vitest.fn(),
    }),
  };
});

vitest.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children: ReactNode }) =>
    open ? <div data-testid="mock-dialog">{children}</div> : null,
  DialogContent: ({ children, className, ...props }: { children: ReactNode; className?: string }) => (
    <div className={className} {...props}>
      {children}
    </div>
  ),
  DialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  DialogDescription: ({ children }: { children: ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children, className }: { children: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
}));

vitest.mock('../src/lib/api-base.ts', () => ({
  apiUrl: (path: string) => path,
  normalizeApiBase: (raw: string | undefined) => (raw ?? '').trim(),
  serverOrigin: () => 'http://localhost',
}));

vitest.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  return {
    orpc: {},
    queryClient: new QC(),
    client: {},
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    apiFetch: vitest.fn(),
    takeOrgLeftNotice: () => null,
  };
});

vitest.mock('../src/components/ai-meter.tsx', () => ({
  AiMeter: () => null,
}));

vitest.mock('../src/components/ai-action-button.tsx', () => ({
  AiActionButton: ({ children, ...props }: { children: ReactNode; [key: string]: unknown }) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
}));

const { AuditDossierDialog } = await import(
  '../src/components/sign/audit-dossier-dialog.tsx'
);

function renderLocale(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      {node}
    </IntlProvider>,
  );
}

function collectLeafKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...collectLeafKeys(v as Record<string, unknown>, next));
    } else {
      keys.push(next);
    }
  }
  return keys.sort();
}

function makeItem(
  overrides: Partial<SignDossierEnvelopeReadiness> = {},
): SignDossierEnvelopeReadiness {
  return {
    envelopeId: '11111111-1111-4111-8111-111111111111',
    title: 'Hợp đồng dịch vụ kế toán Q2',
    status: 'completed',
    sealStatus: 'sealed',
    certificateCode: 'CS-2026-0001-TAX',
    sourceKind: 'crm_order',
    counterpartyName: 'Công ty TNHH Minh Anh',
    taxCode: '0312345678',
    contractValue: '25000000',
    formulaTotal: '25000000',
    currency: 'VND',
    sentAt: '2026-04-02T02:00:00.000Z',
    completedAt: '2026-04-05T03:00:00.000Z',
    effectiveDate: '2026-04-05',
    expiryDate: '2026-12-31',
    depositMemo: null,
    depositAmount: null,
    depositCurrency: null,
    hasDepositProof: false,
    kycStatus: 'matched',
    hasChildFollowup: true,
    readinessStatus: 'ready',
    missingItems: [],
    issues: [],
    taxAuditMatrix: {
      applicable: true,
      completeCount: 4,
      totalCount: 4,
      isComplete: true,
      contract: { status: 'present', source: 'sealed_envelope' },
      acceptance: { status: 'present', source: 'child_acceptance' },
      invoice: { status: 'present', source: 'post_seal_sales_invoice' },
      bankProof: { status: 'present', source: 'paid_installment' },
      missingPieces: [],
    },
    ...overrides,
  };
}

describe('sign-audit-dossier-matrix: filtering, CSV export, and SSR UI (#13134)', () => {
  it('counts and filters envelopes by missing tax-audit piece and excludes confidential items', () => {
    const complete = makeItem();
    const missingBankAndInv = makeItem({
      envelopeId: '22222222-2222-4222-8222-222222222222',
      title: 'Hợp đồng mua sắm vật tư',
      taxAuditMatrix: {
        applicable: true,
        completeCount: 2,
        totalCount: 4,
        isComplete: false,
        contract: { status: 'present', source: 'sealed_envelope' },
        acceptance: { status: 'present', source: 'parent_envelope' },
        invoice: { status: 'missing', source: 'none' },
        bankProof: { status: 'missing', source: 'none' },
        missingPieces: ['invoice', 'bank_proof'],
      },
    });
    const confidential = makeItem({
      envelopeId: '33333333-3333-4333-8333-333333333333',
      sourceKind: 'hr_contract',
      title: 'Hợp đồng lao động',
      taxAuditMatrix: {
        applicable: false,
        completeCount: 0,
        totalCount: 0,
        isComplete: false,
        contract: { status: 'not_applicable', source: 'none' },
        acceptance: { status: 'not_applicable', source: 'none' },
        invoice: { status: 'not_applicable', source: 'none' },
        bankProof: { status: 'not_applicable', source: 'none' },
        missingPieces: [],
      },
    });

    const items = [complete, missingBankAndInv, confidential];
    expect(computeTaxAuditFilterCounts(items)).toEqual({
      all: 3,
      incomplete_4: 1,
      contract: 0,
      acceptance: 0,
      invoice: 1,
      bank_proof: 1,
    });
    expect(filterEnvelopesByTaxAuditFilter(items, 'all')).toHaveLength(3);
    expect(filterEnvelopesByTaxAuditFilter(items, 'incomplete_4').map((i) => i.envelopeId)).toEqual([
      missingBankAndInv.envelopeId,
    ]);
    expect(filterEnvelopesByTaxAuditFilter(items, 'invoice').map((i) => i.envelopeId)).toEqual([
      missingBankAndInv.envelopeId,
    ]);
    expect(filterEnvelopesByTaxAuditFilter(items, 'acceptance')).toEqual([]);
  });

  it('appends formula-safe 4/4 tax matrix columns to buildAccountingHandoverCsv', () => {
    const readiness: SignDossierReadinessResult = {
      totalMatched: 2,
      truncated: false,
      readyCount: 1,
      incompleteCount: 1,
      attentionCount: 0,
      items: [
        makeItem({ title: '=SUM(A1:A2)' }),
        makeItem({
          envelopeId: '22222222-2222-4222-8222-222222222222',
          sourceKind: 'meeting_minutes',
          title: '@evil-minutes',
          taxAuditMatrix: {
            applicable: false,
            completeCount: 0,
            totalCount: 0,
            isComplete: false,
            contract: { status: 'not_applicable', source: 'none' },
            acceptance: { status: 'not_applicable', source: 'none' },
            invoice: { status: 'not_applicable', source: 'none' },
            bankProof: { status: 'not_applicable', source: 'none' },
            missingPieces: [],
          },
        }),
      ],
    };

    const csvVi = buildAccountingHandoverCsv(readiness, 'Quý 2/2026', 'vi');
    expect(csvVi).toContain('Hồ sơ thuế (4/4),Thuế: Hợp đồng,Thuế: Nghiệm thu,Thuế: Hóa đơn VAT / Phiếu chi,Thuế: Chứng từ ngân hàng,Thuế: Hạng mục thiếu');
    expect(csvVi).toContain("'=SUM(A1:A2)");
    expect(csvVi).toContain('4 trên 4,Có,Có,Có,Có,');
    expect(csvVi).toContain("'@evil-minutes");
    expect(csvVi).toContain('Không áp dụng,Không áp dụng,Không áp dụng,Không áp dụng,Không áp dụng,');

    const csvEn = buildAccountingHandoverCsv(readiness, 'Q2 2026', 'en');
    expect(csvEn).toContain('Tax Audit (4/4),Tax: Contract,Tax: Acceptance,Tax: VAT Invoice / Bill,Tax: Bank Proof,Tax: Missing Pieces');
    expect(csvEn).toContain('4 of 4,Present,Present,Present,Present,');
  });

  it('renders 4/4 badges, missing-piece filters, and accessible mobile touch targets in AuditDossierDialog', () => {
    const complete = makeItem();
    const partial = makeItem({
      envelopeId: '22222222-2222-4222-8222-222222222222',
      title: 'Hợp đồng thiếu hóa đơn',
      taxAuditMatrix: {
        applicable: true,
        completeCount: 2,
        totalCount: 4,
        isComplete: false,
        contract: { status: 'present', source: 'sealed_envelope' },
        acceptance: { status: 'present', source: 'child_acceptance' },
        invoice: { status: 'missing', source: 'post_seal_sales_invoice_draft' },
        bankProof: { status: 'missing', source: 'paid_installment_unverified' },
        missingPieces: ['invoice', 'bank_proof'],
      },
    });
    const confidential = makeItem({
      envelopeId: '33333333-3333-4333-8333-333333333333',
      sourceKind: 'hr_contract',
      title: 'Hợp đồng nhân sự mật',
      taxAuditMatrix: {
        applicable: false,
        completeCount: 0,
        totalCount: 0,
        isComplete: false,
        contract: { status: 'not_applicable', source: 'none' },
        acceptance: { status: 'not_applicable', source: 'none' },
        invoice: { status: 'not_applicable', source: 'none' },
        bankProof: { status: 'not_applicable', source: 'none' },
        missingPieces: [],
      },
    });

    testState.readiness = {
      totalMatched: 3,
      truncated: false,
      readyCount: 1,
      incompleteCount: 2,
      attentionCount: 0,
      items: [complete, partial, confidential],
    };

    const html = renderLocale(
      <AuditDossierDialog open onOpenChange={() => {}} orgSlug="acme" canUseVy />,
      'vi',
    );
    expect(html).toContain('data-testid="sign-audit-tax-matrix-filters"');
    expect(
      html.match(/role="group" aria-label="Lọc theo chứng từ còn thiếu \(4\/4\)"/g),
    ).toHaveLength(1);
    expect(html).toContain('data-testid="sign-audit-tax-filter-invoice"');
    expect(html).toContain('data-testid="sign-audit-tax-filter-bank_proof"');
    expect(html).toContain('data-testid="sign-dossier-matrix-score-11111111-1111-4111-8111-111111111111"');
    expect(html).toContain('4/4');
    expect(html).toContain('2/4');
    expect(html).toContain('Nháp');
    expect(html).toContain('Đã ghi thu (thiếu tệp)');
    expect(html).toContain('Không áp dụng');
    expect(html).toContain('min-h-11');
    expect(html).toContain('[overflow-wrap:anywhere]');
    expect(html).not.toContain('Hỏi Ly');
    expect(html).not.toContain('Hỏi Uy');
  });

  it('renders unverified attachment warning badges without granting present status', () => {
    const unverifiedAttachment = makeItem({
      envelopeId: '44444444-4444-4444-8444-444444444444',
      title: 'Hợp đồng có tệp chưa xác minh',
      taxAuditMatrix: {
        applicable: true,
        completeCount: 2,
        totalCount: 4,
        isComplete: false,
        contract: { status: 'present', source: 'sealed_envelope' },
        acceptance: { status: 'present', source: 'child_acceptance' },
        invoice: { status: 'missing', source: 'attachment_invoice_unverified' },
        bankProof: { status: 'missing', source: 'attachment_bank_proof_unverified' },
        missingPieces: ['invoice', 'bank_proof'],
      },
    });
    testState.readiness = {
      totalMatched: 1,
      truncated: false,
      readyCount: 0,
      incompleteCount: 1,
      attentionCount: 0,
      items: [unverifiedAttachment],
    };

    const html = renderLocale(
      <AuditDossierDialog open onOpenChange={() => {}} orgSlug="acme" canUseVy />,
      'vi',
    );
    expect(html).toContain('Chưa xác minh tệp');
    expect(html).toMatch(
      /data-testid="sign-dossier-matrix-score-44444444-4444-4444-8444-444444444444"[^>]*>2\/4</,
    );

    const csvVi = buildAccountingHandoverCsv(testState.readiness, 'Quý 2/2026', 'vi');
    expect(csvVi).toContain('Thiếu (tệp chưa xác minh)');
    const csvEn = buildAccountingHandoverCsv(testState.readiness, 'Q2 2026', 'en');
    expect(csvEn).toContain('Missing (unverified file)');
  });

  it('keeps VI and EN taxMatrix i18n keys in exact parity without em dashes', () => {
    const viKeys = collectLeafKeys(viMessages.sign.dossier.taxMatrix as unknown as Record<string, unknown>);
    const enKeys = collectLeafKeys(en.sign.dossier.taxMatrix as unknown as Record<string, unknown>);
    expect(viKeys).toEqual(enKeys);
    expect(JSON.stringify(viMessages.sign.dossier.taxMatrix)).not.toContain('\u2014');
    expect(JSON.stringify(en.sign.dossier.taxMatrix)).not.toContain('\u2014');
  });
});
