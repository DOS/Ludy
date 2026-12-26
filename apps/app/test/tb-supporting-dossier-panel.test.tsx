// SPDX-License-Identifier: AGPL-3.0-only
// Component and helper tests for Wave 8B-2 (issue #11097):
// Balance-Sheet Supporting-Docs Roll-Forward (7 accounts: TK 131/141/242/244/331/335/341)
// & 1-Click 5-Folder Tax-Audit Dossier ZIP UI.
// Covers KPI StatStrip, 7-row collapsible table with MoneyText/decimal.js, conditional aria-controls,
// linked source items with originPeriodYm/carriedFromPeriodYm (zero raw UUID leaks), contextual deep-links,
// OPC zero-state, scope toggle (month vs fiscal_year), includeOriginalFiles toggle, 5-folder live preview,
// DECLARATION_NOT_SENT banner, missing-source warnings, 1-click ZIP download & SHA-256 copy with polite live region,
// double-click & stale-scope export guards, fail-closed RBAC (loading/viewer vs member/admin/owner),
// AI-off deterministic Ly readiness brief (zero "Hoi Ly"), mobile 360px wrapping & 44px touch targets, and vi/en i18n parity.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TAX_AUDIT_DOSSIER_NON_FILING_BANNER_VI,
  type TaxAuditDossierExportAsk,
  type TaxAuditDossierExportOut,
  type TaxAuditDossierPreviewOut,
  type TaxAuditDossierReadinessOut,
  type TbSupportingAccountRowContract,
  type TbSupportingRollForwardOut,
} from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { createScopedDomHarness, FakeDomNode } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  cache: null as unknown as QueryClient,
  aiStatus: 'off' as 'off' | 'ready' | 'budgetStop' | 'unknown',
  exportCalls: [] as TaxAuditDossierExportAsk[],
  exportHandler: null as null | ((input: TaxAuditDossierExportAsk) => Promise<TaxAuditDossierExportOut>),
  toasts: [] as Array<{ message: string; tone?: string | undefined }>,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.cache = new QC({
    defaultOptions: { queries: { retry: false } },
  });
  const orpcNode = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts?.input !== undefined ? [...path, opts.input] : path,
            queryFn: () => new Promise(() => undefined),
            retryOnMount: false,
          });
        }
        if (prop === 'key') return () => path;
        return orpcNode([...path, prop]);
      },
    });
  return {
    orpc: orpcNode([]),
    client: {
      financeMonthEnd: {
        taxAuditDossierExport: (input: TaxAuditDossierExportAsk) => {
          testState.exportCalls.push(input);
          if (testState.exportHandler) return testState.exportHandler(input);
          return Promise.reject(new Error('No export handler configured'));
        },
      },
    },
    queryClient: testState.cache,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

vi.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({ status: testState.aiStatus, resetAt: null, percent: null }),
}));

vi.mock('../src/lib/toast.ts', () => ({
  toast: (message: string, tone?: string) => {
    testState.toasts.push({ message, tone });
  },
}));

vi.mock('@ludy/ui/components/switch', async () => {
  const { createElement } = await import('react');
  return {
    Switch: ({
      checked,
      disabled,
      onCheckedChange,
      ...rest
    }: Record<string, unknown> & {
      checked?: boolean;
      disabled?: boolean;
      onCheckedChange?: (next: boolean) => void;
    }) =>
      createElement('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': String(Boolean(checked)),
        disabled: Boolean(disabled),
        onClick: () => {
          if (!disabled) onCheckedChange?.(!checked);
        },
        ...rest,
      }),
  };
});

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    search,
    children,
    className,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    search?: Record<string, string>;
    children?: ReactNode;
    className?: string;
  } & Record<string, unknown>) => {
    let href = to;
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        href = href.replace(`$${k}`, v);
      }
    }
    if (search && Object.keys(search).length > 0) {
      href += `?${new URLSearchParams(search).toString()}`;
    }
    return (
      <a href={href} className={className} {...rest}>
        {children}
      </a>
    );
  },
}));

const {
  TbSupportingDossierPanel,
  canExportTaxAuditDossier,
  computeTaxAuditDossierPreviewDigest,
  computeTbRollForwardKpis,
  formatSignedMoneyDelta,
  formatSignedVndDelta,
  resolveDossierPeriod,
  sanitizeDossierDisplayText,
} = await import('../src/components/finance/tb-supporting-dossier-panel.tsx');

const ENTITY_ID = '0190a000-0000-7000-8000-000000000001';
const RAW_LEAK_UUID = '550e8400-e29b-41d4-a716-446655440000';
const ZIP_SHA256 = 'a1b2c3d4'.repeat(8);
const MANIFEST_SHA256 = 'f9e8d7c6'.repeat(8);

function makeAccountRow(
  overrides: Partial<TbSupportingAccountRowContract> & {
    accountCode: TbSupportingAccountRowContract['accountCode'];
  },
): TbSupportingAccountRowContract {
  return {
    accountNameVi: `Tài khoản ${overrides.accountCode}`,
    accountNameEn: `Account ${overrides.accountCode}`,
    normalSide: 'debit',
    priorClosingNet: '0',
    currentClosingNet: '0',
    deltaNet: '0',
    balanceChange: 'unchanged',
    folderStatus: 'no_balance',
    originPeriodYm: null,
    carriedFromPeriodYm: null,
    currentPeriodEvidenceCount: 0,
    carriedEvidenceCount: 0,
    totalEvidenceCount: 0,
    evidenceTruncated: false,
    guidanceVi: `Hướng dẫn giải trình cho TK ${overrides.accountCode}.`,
    guidanceEn: `Guidance for account ${overrides.accountCode}.`,
    evidence: [],
    ...overrides,
  };
}

const SAMPLE_ROLL_FORWARD: TbSupportingRollForwardOut = {
  month: '2026-10',
  priorMonth: '2026-09',
  legalEntityId: ENTITY_ID,
  asOfDate: '2026-10-31',
  summary: {
    trackedAccountCount: 7,
    completeCount: 1,
    carriedForwardCount: 2,
    needsEvidenceCount: 1,
    needsNewEvidenceCount: 1,
    partialSettlementCheckCount: 1,
    settledCount: 1,
    noBalanceCount: 0,
    attentionRequiredCount: 3,
    totalEvidenceCount: 5,
  },
  accounts: [
    makeAccountRow({
      accountCode: '131',
      accountNameVi: 'Phải thu của khách hàng',
      accountNameEn: 'Trade receivables',
      priorClosingNet: '50000000',
      currentClosingNet: '50000000',
      deltaNet: '0',
      balanceChange: 'unchanged',
      folderStatus: 'carried_forward',
      originPeriodYm: '2026-08',
      carriedFromPeriodYm: '2026-09',
      currentPeriodEvidenceCount: 0,
      carriedEvidenceCount: 1,
      totalEvidenceCount: 1,
      guidanceVi: 'Số dư TK 131 giữ nguyên, kế thừa biên bản đối chiếu công nợ kỳ trước.',
      evidence: [
        {
          id: RAW_LEAK_UUID,
          source: 'balance_confirmation_request',
          date: '2026-09-30',
          periodYm: '2026-09',
          reference: `doc:${RAW_LEAK_UUID}`,
          summary: `Đối chiếu công nợ Công ty ABC (${RAW_LEAK_UUID})`,
          amount: '50000000',
          status: 'confirmed',
          fileId: null,
          filename: 'BBDC_131_2026-09.pdf',
          carriedForward: true,
        },
      ],
    }),
    makeAccountRow({
      accountCode: '141',
      accountNameVi: 'Tạm ứng nhân viên',
      accountNameEn: 'Employee advances',
      priorClosingNet: '10000000',
      currentClosingNet: '15000000',
      deltaNet: '5000000',
      balanceChange: 'increased',
      folderStatus: 'needs_new_evidence',
      originPeriodYm: '2026-09',
      carriedFromPeriodYm: '2026-09',
      currentPeriodEvidenceCount: 0,
      carriedEvidenceCount: 1,
      totalEvidenceCount: 1,
      guidanceVi: 'TK 141 tăng thêm 5.000.000 ₫, cần bổ sung đề nghị tạm ứng phát sinh kỳ 2026-10.',
      evidence: [
        {
          id: 'ev-141-1',
          source: 'employee_advance',
          date: '2026-09-12',
          periodYm: '2026-09',
          reference: 'TU-2026-09-01',
          summary: 'Tạm ứng công tác Nguyễn Văn A',
          amount: '10000000',
          status: 'approved',
          fileId: null,
          filename: null,
          carriedForward: true,
        },
      ],
    }),
    makeAccountRow({
      accountCode: '242',
      accountNameVi: 'Chi phí trả trước',
      accountNameEn: 'Prepaid expenses',
      priorClosingNet: '24000000',
      currentClosingNet: '20000000',
      deltaNet: '-4000000',
      balanceChange: 'decreased',
      folderStatus: 'complete',
      originPeriodYm: '2026-07',
      carriedFromPeriodYm: '2026-09',
      currentPeriodEvidenceCount: 1,
      carriedEvidenceCount: 1,
      totalEvidenceCount: 2,
      guidanceVi: 'Đủ bảng phân bổ chi phí trả trước kỳ 2026-10.',
      evidence: [
        {
          id: 'ev-242-1',
          source: 'depreciation_line',
          date: '2026-10-31',
          periodYm: '2026-10',
          reference: 'PB242-2026-10',
          summary: 'Phân bổ chi phí thuê văn phòng tháng 10',
          amount: '4000000',
          status: 'posted',
          fileId: null,
          filename: null,
          carriedForward: false,
        },
      ],
    }),
    makeAccountRow({
      accountCode: '244',
      accountNameVi: 'Cầm cố, thế chấp, ký quỹ, ký cược',
      accountNameEn: 'Deposits and collaterals',
      priorClosingNet: '30000000',
      currentClosingNet: '30000000',
      deltaNet: '0',
      balanceChange: 'unchanged',
      folderStatus: 'carried_forward',
      originPeriodYm: '2026-01',
      carriedFromPeriodYm: '2026-09',
      currentPeriodEvidenceCount: 0,
      carriedEvidenceCount: 1,
      totalEvidenceCount: 1,
      guidanceVi: 'Kế thừa hợp đồng đặt cọc thuê văn phòng từ kỳ 2026-01.',
      evidence: [],
    }),
    makeAccountRow({
      accountCode: '331',
      accountNameVi: 'Phải trả cho người bán',
      accountNameEn: 'Trade payables',
      normalSide: 'credit',
      priorClosingNet: '40000000',
      currentClosingNet: '25000000',
      deltaNet: '-15000000',
      balanceChange: 'decreased',
      folderStatus: 'partial_settlement_check',
      originPeriodYm: '2026-09',
      carriedFromPeriodYm: '2026-09',
      currentPeriodEvidenceCount: 0,
      carriedEvidenceCount: 0,
      totalEvidenceCount: 0,
      guidanceVi: 'TK 331 giảm 15.000.000 ₫ nhưng còn số dư, kiểm tra chứng từ thanh toán một phần.',
      evidence: [],
    }),
    makeAccountRow({
      accountCode: '335',
      accountNameVi: 'Chi phí phải trả',
      accountNameEn: 'Accrued expenses',
      normalSide: 'credit',
      priorClosingNet: '0',
      currentClosingNet: '12000000',
      deltaNet: '12000000',
      balanceChange: 'new_balance',
      folderStatus: 'needs_evidence',
      originPeriodYm: '2026-10',
      carriedFromPeriodYm: null,
      currentPeriodEvidenceCount: 0,
      carriedEvidenceCount: 0,
      totalEvidenceCount: 0,
      guidanceVi: 'Phát sinh mới TK 335, cần bổ sung bảng tính trích trước và hợp đồng.',
      evidence: [],
    }),
    makeAccountRow({
      accountCode: '341',
      accountNameVi: 'Vay và nợ thuê tài chính',
      accountNameEn: 'Borrowings and finance leases',
      normalSide: 'credit',
      priorClosingNet: '100000000',
      currentClosingNet: '0',
      deltaNet: '-100000000',
      balanceChange: 'settled_zero',
      folderStatus: 'settled',
      originPeriodYm: '2026-01',
      carriedFromPeriodYm: null,
      currentPeriodEvidenceCount: 0,
      carriedEvidenceCount: 0,
      totalEvidenceCount: 0,
      guidanceVi: 'Khoản vay TK 341 đã tất toán về 0 trong kỳ.',
      evidence: [],
    }),
  ],
};

const ZERO_ROLL_FORWARD: TbSupportingRollForwardOut = {
  month: '2026-10',
  priorMonth: '2026-09',
  legalEntityId: ENTITY_ID,
  asOfDate: '2026-10-31',
  summary: {
    trackedAccountCount: 7,
    completeCount: 0,
    carriedForwardCount: 0,
    needsEvidenceCount: 0,
    needsNewEvidenceCount: 0,
    partialSettlementCheckCount: 0,
    settledCount: 0,
    noBalanceCount: 7,
    attentionRequiredCount: 0,
    totalEvidenceCount: 0,
  },
  accounts: (['131', '141', '242', '244', '331', '335', '341'] as const).map((code) =>
    makeAccountRow({ accountCode: code }),
  ),
};

const SAMPLE_PREVIEW_MONTH: TaxAuditDossierPreviewOut = {
  scope: 'month',
  period: '2026-10',
  fiscalYearEndMonth: 12,
  periods: ['2026-10'],
  legalEntityId: ENTITY_ID,
  status: 'DECLARATION_NOT_SENT',
  humanSigningRequired: true,
  autoSigned: false,
  autoFiled: false,
  nonFilingBannerVi: TAX_AUDIT_DOSSIER_NON_FILING_BANNER_VI,
  folderCounts: {
    invoices: 2,
    bankReconciliation: 3,
    tbSupportingDocs: 16,
    citExpenseEvidence: 2,
    taxFilings: 3,
  },
  tbAccountStatuses: [
    { accountCode: '131', folderStatus: 'carried_forward', balanceChange: 'unchanged', evidenceCount: 1 },
    { accountCode: '141', folderStatus: 'needs_new_evidence', balanceChange: 'increased', evidenceCount: 1 },
    { accountCode: '242', folderStatus: 'complete', balanceChange: 'decreased', evidenceCount: 2 },
    { accountCode: '244', folderStatus: 'carried_forward', balanceChange: 'unchanged', evidenceCount: 1 },
    { accountCode: '331', folderStatus: 'partial_settlement_check', balanceChange: 'decreased', evidenceCount: 0 },
    { accountCode: '335', folderStatus: 'needs_evidence', balanceChange: 'new_balance', evidenceCount: 0 },
    { accountCode: '341', folderStatus: 'settled', balanceChange: 'settled_zero', evidenceCount: 0 },
  ],
  periodStatuses: [
    {
      periodYm: '2026-10',
      locked: false,
      invoiceCount: 12,
      bankAccountCheckCount: 1,
      bankMismatchedCount: 0,
      tbAttentionCount: 3,
      citFlaggedInvoiceCount: 2,
      citIncompleteInvoiceCount: 1,
      taxFilingReceiptCount: 0,
      hasVatDraftXml: true,
      hasAnyData: true,
    },
  ],
  missingSourcePeriods: [],
  missingSourceFindings: [
    {
      code: 'TB_EVIDENCE_MISSING',
      folder: '03_TB_Supporting_Docs',
      periodYm: '2026-10',
      severity: 'warning',
      messageVi: 'Kỳ 2026-10 có 3 tài khoản CĐKT cần bổ sung hoặc rà soát chứng từ gốc.',
      messageEn: 'Period 2026-10 has 3 balance-sheet account(s) requiring supporting documents.',
    },
    {
      code: 'NO_TAX_FILING_RECEIPT',
      folder: '05_Tax_Filings',
      periodYm: '2026-10',
      severity: 'info',
      messageVi: 'Kỳ 2026-10 chưa lưu biên nhận nộp tờ khai điện tử.',
      messageEn: 'Period 2026-10 has no stored electronic tax filing receipt yet.',
    },
  ],
  originalFileCandidateCount: 4,
  estimatedOriginalFilesBytes: 1_572_864,
};

const SAMPLE_PREVIEW_FY: TaxAuditDossierPreviewOut = {
  ...SAMPLE_PREVIEW_MONTH,
  scope: 'fiscal_year',
  period: '2026',
  periods: [
    '2026-01',
    '2026-02',
    '2026-03',
    '2026-04',
    '2026-05',
    '2026-06',
    '2026-07',
    '2026-08',
    '2026-09',
    '2026-10',
    '2026-11',
    '2026-12',
  ],
  missingSourcePeriods: ['2026-11', '2026-12'],
  folderCounts: {
    invoices: 2,
    bankReconciliation: 3,
    tbSupportingDocs: 16,
    citExpenseEvidence: 2,
    taxFilings: 14,
  },
};

const SAMPLE_EXPORT_RESULT: TaxAuditDossierExportOut = {
  scope: 'month',
  period: '2026-10',
  legalEntityId: ENTITY_ID,
  status: 'DECLARATION_NOT_SENT',
  humanSigningRequired: true,
  autoSigned: false,
  autoFiled: false,
  nonFilingBannerVi: TAX_AUDIT_DOSSIER_NON_FILING_BANNER_VI,
  fileName: 'ludy-tax-audit-dossier-2026-10.zip',
  contentType: 'application/zip',
  sizeBytes: 524_288,
  zipSha256: ZIP_SHA256,
  manifestSha256: MANIFEST_SHA256,
  entryCount: 28,
  folderCounts: SAMPLE_PREVIEW_MONTH.folderCounts,
  missingSourcePeriods: [],
  missingSourceFindings: SAMPLE_PREVIEW_MONTH.missingSourceFindings,
  originalFilesIncludedCount: 3,
  originalFilesSkippedCount: 1,
  contentBase64: Buffer.from('PK\x03\x04mock-zip-content').toString('base64'),
};

function clickFakeNode(node: FakeDomNode | null | undefined): void {
  if (!node) throw new Error('Expected DOM node to click');
  node.dispatchEvent({ type: 'click', bubbles: true, cancelable: true });
}

function collectNestedKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...collectNestedKeys(v as Record<string, unknown>, path));
    } else {
      keys.push(path);
    }
  }
  return keys.sort();
}

function seedQueries(opts: {
  role?: string | null;
  rollForward?: TbSupportingRollForwardOut;
  previewMonth?: TaxAuditDossierPreviewOut;
  previewFy?: TaxAuditDossierPreviewOut;
  month?: string;
  readinessMonth?: TaxAuditDossierReadinessOut;
}) {
  const month = opts.month ?? '2026-10';
  if (opts.role !== undefined && opts.role !== null) {
    testState.cache.setQueryData(['org', 'get'], { role: opts.role });
  }
  if (opts.rollForward) {
    testState.cache.setQueryData(
      ['financeMonthEnd', 'tbSupportingRollForward', { month, legalEntityId: ENTITY_ID }],
      opts.rollForward,
    );
  }
  if (opts.previewMonth) {
    testState.cache.setQueryData(
      ['financeMonthEnd', 'taxAuditDossierPreview', { scope: 'month', period: month, legalEntityId: ENTITY_ID }],
      opts.previewMonth,
    );
    if (opts.readinessMonth) {
      const digest = computeTaxAuditDossierPreviewDigest(opts.previewMonth);
      testState.cache.setQueryData(
        [
          'financeMonthEnd',
          'taxAuditDossierReadiness',
          { scope: 'month', period: month, legalEntityId: ENTITY_ID, lang: 'vi' },
          digest,
        ],
        opts.readinessMonth,
      );
    }
  }
  if (opts.previewFy) {
    testState.cache.setQueryData(
      [
        'financeMonthEnd',
        'taxAuditDossierPreview',
        { scope: 'fiscal_year', period: opts.previewFy.period, legalEntityId: ENTITY_ID },
      ],
      opts.previewFy,
    );
  }
}

const domHarness = createScopedDomHarness();

beforeEach(() => {
  testState.cache.clear();
  testState.aiStatus = 'off';
  testState.exportCalls = [];
  testState.exportHandler = null;
  testState.toasts = [];
});

afterEach(async () => {
  await domHarness.teardownScopedDom();
});

describe('TbSupportingDossierPanel pure helpers (#11097)', () => {
  it('enforces fail-closed RBAC matching finance.tax_audit_dossier.export (owner/admin/member only)', () => {
    expect(canExportTaxAuditDossier('owner', false)).toBe(false);
    expect(canExportTaxAuditDossier('admin', false)).toBe(false);
    expect(canExportTaxAuditDossier('member', false)).toBe(false);
    expect(canExportTaxAuditDossier('viewer', true)).toBe(false);
    expect(canExportTaxAuditDossier(null, true)).toBe(false);
    expect(canExportTaxAuditDossier(undefined, true)).toBe(false);
    expect(canExportTaxAuditDossier('owner', true)).toBe(true);
    expect(canExportTaxAuditDossier('admin', true)).toBe(true);
    expect(canExportTaxAuditDossier('member', true)).toBe(true);
  });

  it('resolves month and fiscal_year periods honoring fiscalYearEndMonth', () => {
    expect(resolveDossierPeriod('month', '2026-10', 12)).toBe('2026-10');
    expect(resolveDossierPeriod('fiscal_year', '2026-10', 12)).toBe('2026');
    expect(resolveDossierPeriod('fiscal_year', '2026-10', 3)).toBe('2027');
    expect(resolveDossierPeriod('fiscal_year', '2026-02', 3)).toBe('2026');
  });

  it('computes deterministic preview digest, KPIs, signed VND deltas, and strips raw UUIDs', () => {
    const d1 = computeTaxAuditDossierPreviewDigest(SAMPLE_PREVIEW_MONTH);
    const d2 = computeTaxAuditDossierPreviewDigest(SAMPLE_PREVIEW_MONTH);
    const d3 = computeTaxAuditDossierPreviewDigest({
      ...SAMPLE_PREVIEW_MONTH,
      folderCounts: { ...SAMPLE_PREVIEW_MONTH.folderCounts, taxFilings: 4 },
    });
    const d4 = computeTaxAuditDossierPreviewDigest({
      ...SAMPLE_PREVIEW_MONTH,
      periodStatuses: [
        { ...SAMPLE_PREVIEW_MONTH.periodStatuses[0]!, bankMismatchedCount: 2 },
      ],
    });
    expect(d1).toBe(d2);
    expect(d1).not.toBe(d3);
    expect(d1).not.toBe(d4);

    const kpis = computeTbRollForwardKpis(SAMPLE_ROLL_FORWARD);
    expect(kpis.accountsWithBalance).toBe(7);
    expect(kpis.readyOrCarriedCount).toBe(3);
    expect(kpis.attentionRequiredCount).toBe(3);
    expect(kpis.settledCount).toBe(1);
    expect(kpis.allZero).toBe(false);
    expect(computeTbRollForwardKpis(ZERO_ROLL_FORWARD).allZero).toBe(true);

    expect(formatSignedVndDelta('5000000', 'vi')).toMatch(/^\+5[.,\s]000[.,\s]000/);
    expect(formatSignedVndDelta('-4000000', 'vi')).toMatch(/^-4[.,\s]000[.,\s]000/);
    expect(formatSignedVndDelta('0', 'vi')).not.toMatch(/^[+-]/);

    expect(formatSignedMoneyDelta('1250.50', 'en', 'USD')).toMatch(/^\+(?:US)?\$1,250\.50$/);
    expect(formatSignedMoneyDelta('-320.25', 'en', 'USD')).toMatch(/^-(?:US)?\$320\.25$/);
    expect(formatSignedMoneyDelta('0', 'en', 'USD')).toMatch(/^(?:US)?\$0\.00$/);
    expect(formatSignedMoneyDelta('999.99', 'en', 'GBP')).toBe('+£999.99');

    expect(sanitizeDossierDisplayText(`doc:${RAW_LEAK_UUID}`, '#')).toBe('#');
    expect(sanitizeDossierDisplayText(`Công ty ABC (${RAW_LEAK_UUID})`, '#')).toBe('Công ty ABC');
    expect(sanitizeDossierDisplayText('   ', '#')).toBe('#');
  });

  it('maintains 1:1 i18n key parity between vi and en for taxAuditDossier and month-end dossier tab', () => {
    const viKeys = collectNestedKeys(viMessages.taxAuditDossier as unknown as Record<string, unknown>);
    const enKeys = collectNestedKeys(enMessages.taxAuditDossier as unknown as Record<string, unknown>);
    expect(viKeys).toEqual(enKeys);
    expect(viMessages.financeMonthEndHub.tabs.dossier).toBeTruthy();
    expect(enMessages.financeMonthEndHub.tabs.dossier).toBeTruthy();
  });
});

describe('TbSupportingDossierPanel rendering & interactions (#11097)', () => {
  it('renders 7-account table, KPIs, 5-folder preview, DECLARATION_NOT_SENT banner, missing-source warnings, AI-off fallback (zero Hoi Ly), and mobile a11y classes', () => {
    testState.aiStatus = 'off';
    seedQueries({
      role: 'owner',
      rollForward: SAMPLE_ROLL_FORWARD,
      previewMonth: SAMPLE_PREVIEW_MONTH,
      readinessMonth: {
        ai: 'used',
        summary: 'STALE_AI_BRIEF_MUST_NOT_LEAK_WHEN_AI_OFF',
        fallback: false,
      },
    });

    const html = renderToStaticMarkup(
      <QueryClientProvider client={testState.cache}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <TbSupportingDossierPanel
            slug="demo"
            month="2026-10"
            legalEntityId={ENTITY_ID}
            ready={true}
          />
        </IntlProvider>
      </QueryClientProvider>,
    );

    // Card 1: KPI StatStrip + all 7 balance-sheet accounts + MoneyText + keyboard-focusable scroll table
    expect(html).toContain('data-testid="tb-rollforward-stat-strip"');
    expect(html).toContain('data-slot="table-container"');
    expect(html).toContain('data-testid="tb-rollforward-table"');
    expect(html).toContain('tabindex="0"');
    expect(html).toContain('role="region"');
    for (const code of ['131', '141', '242', '244', '331', '335', '341']) {
      expect(html).toContain(`data-testid="tb-account-row-${code}"`);
      expect(html).toContain(`TK ${code}`);
    }
    expect(html).toContain('Kế thừa kỳ trước');
    expect(html).toContain('Cần bổ sung');
    expect(html).toContain('Kiểm tra tất toán một phần');
    expect(html).toContain('Đã tất toán');

    // Card 2: 5 folders, DECLARATION_NOT_SENT banner, missing-source warnings
    for (const folder of [
      '01_Invoices',
      '02_Bank_Reconciliation',
      '03_TB_Supporting_Docs',
      '04_CIT_Expense_Evidence',
      '05_Tax_Filings',
    ]) {
      expect(html).toContain(`data-testid="dossier-folder-${folder}"`);
    }
    expect(html).toContain('data-testid="dossier-non-filing-banner"');
    expect(html).toContain('DECLARATION_NOT_SENT');
    expect(html).toContain('data-testid="dossier-missing-sources-warning"');
    expect(html).toContain('data-testid="dossier-missing-finding-TB_EVIDENCE_MISSING"');

    // AI-off deterministic Ly readiness brief (no stale AI leak, ZERO "Hoi Ly", never "tro ly")
    expect(html).toContain('data-testid="dossier-ly-readiness"');
    expect(html).toContain('data-ai-mode="fallback"');
    expect(html).not.toContain('STALE_AI_BRIEF_MUST_NOT_LEAK_WHEN_AI_OFF');
    expect(html).not.toMatch(/Hỏi\s+Ly|Hoi\s+Ly|Ask\s+Ly/i);
    expect(html.toLowerCase()).not.toContain('trợ lý');

    // Mobile 360px wrapping & 44px touch targets
    expect(html).toContain('min-h-11');
    expect(html).toContain('h-auto');
    expect(html).toContain('whitespace-normal');
  });

  it('renders clean OPC zero-state when all 7 accounts have zero prior and current balances', () => {
    seedQueries({
      role: 'owner',
      rollForward: ZERO_ROLL_FORWARD,
      previewMonth: SAMPLE_PREVIEW_MONTH,
    });

    const html = renderToStaticMarkup(
      <QueryClientProvider client={testState.cache}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <TbSupportingDossierPanel
            slug="demo"
            month="2026-10"
            legalEntityId={ENTITY_ID}
            ready={true}
          />
        </IntlProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('data-testid="tb-rollforward-zero-state"');
    expect(html).not.toContain('data-testid="tb-rollforward-table"');
  });

  it('supports row expand/collapse with conditional aria-controls, UUID sanitization, deep-links, scope toggle, original files toggle, 1-click ZIP download, SHA-256 copy, and double-click/stale-scope guards', async () => {
    const body = domHarness.installScopedDom();
    const copiedTexts: string[] = [];
    const createdUrls: string[] = [];
    const originalNavigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;

    Object.defineProperty(globalThis, 'navigator', {
      value: {
        clipboard: {
          writeText: async (text: string) => {
            copiedTexts.push(text);
          },
        },
      },
      configurable: true,
      writable: true,
    });
    URL.createObjectURL = vi.fn(() => {
      const url = `blob:ludy-test-${createdUrls.length + 1}`;
      createdUrls.push(url);
      return url;
    });
    URL.revokeObjectURL = vi.fn();

    try {
      testState.aiStatus = 'ready';
      seedQueries({
        role: 'member',
        rollForward: SAMPLE_ROLL_FORWARD,
        previewMonth: SAMPLE_PREVIEW_MONTH,
        previewFy: SAMPLE_PREVIEW_FY,
        readinessMonth: {
          ai: 'used',
          summary: 'Hồ sơ kỳ 2026-10 cần bổ sung chứng từ cho 3 tài khoản trước khi lưu trữ.',
          fallback: false,
        },
      });

      let resolveFirstExport!: (res: TaxAuditDossierExportOut) => void;
      testState.exportHandler = () =>
        new Promise<TaxAuditDossierExportOut>((resolve) => {
          resolveFirstExport = resolve;
        });

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container as unknown as Element);
      domHarness.setMountedRoot(root);

      const renderTree = (monthValue: string) => (
        <QueryClientProvider client={testState.cache}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <TbSupportingDossierPanel
              slug="demo"
              month={monthValue}
              legalEntityId={ENTITY_ID}
              ready={true}
            />
          </IntlProvider>
        </QueryClientProvider>
      );

      await act(async () => {
        root.render(renderTree('2026-10'));
      });

      // AI-used mode rendered cleanly
      expect(body.querySelector('[data-testid="dossier-ly-readiness"]')?.getAttribute('data-ai-mode')).toBe('ai');
      expect(body.querySelector('[data-testid="dossier-ly-readiness-text"]')?.textContent).toContain(
        'Hồ sơ kỳ 2026-10',
      );

      // Expand TK 131: conditional aria-controls, provenance periods, sanitized UUIDs, AR + GL deep-links
      const toggle131 = body.querySelector('[data-testid="tb-account-toggle-131"]');
      expect(toggle131?.getAttribute('aria-expanded')).toBe('false');
      expect(toggle131?.getAttribute('aria-controls')).toBeNull();

      await act(async () => {
        clickFakeNode(toggle131);
      });
      expect(toggle131?.getAttribute('aria-expanded')).toBe('true');
      const details131Id = toggle131?.getAttribute('aria-controls');
      expect(details131Id).toBeTruthy();
      expect(body.querySelector(`[id="${details131Id}"]`)).not.toBeNull();
      expect(body.querySelector('[data-testid="tb-origin-period-131"]')?.textContent).toContain('2026-08');
      expect(body.querySelector('[data-testid="tb-carried-period-131"]')?.textContent).toContain('2026-09');
      // ZERO raw UUIDs in rendered details
      expect(body.querySelector('[data-testid="tb-account-details-131"]')?.textContent).not.toContain(
        RAW_LEAK_UUID,
      );
      expect(body.querySelector('[data-testid="tb-link-131-customers"]')?.getAttribute('href')).toBe(
        '/demo/customers',
      );
      expect(body.querySelector('[data-testid="tb-link-131-ledger"]')?.getAttribute('href')).toBe(
        '/demo/ledger?period=2026-10&report=generalLedger&account=131',
      );

      // Expand TK 141, 242, 331 to verify contextual deep-links
      await act(async () => {
        clickFakeNode(body.querySelector('[data-testid="tb-account-toggle-141"]'));
        clickFakeNode(body.querySelector('[data-testid="tb-account-toggle-242"]'));
        clickFakeNode(body.querySelector('[data-testid="tb-account-toggle-331"]'));
      });
      expect(body.querySelector('[data-testid="tb-link-141-advances"]')?.getAttribute('href')).toBe(
        '/demo/accounting/advances',
      );
      expect(body.querySelector('[data-testid="tb-link-141-intake"]')?.getAttribute('href')).toBe(
        '/demo/intake',
      );
      expect(body.querySelector('[data-testid="tb-link-242-fixed-assets"]')?.getAttribute('href')).toBe(
        '/demo/fixed-assets?period=2026-10',
      );
      expect(body.querySelector('[data-testid="tb-link-331-vendors"]')?.getAttribute('href')).toBe(
        '/demo/vendors',
      );

      // Toggle includeOriginalFiles on and trigger 1-click export; second click during flight is ignored (double-click guard)
      await act(async () => {
        clickFakeNode(body.querySelector('[data-testid="dossier-include-originals-switch"]'));
      });
      const exportBtn = body.querySelector('[data-testid="dossier-export-btn"]');
      await act(async () => {
        clickFakeNode(exportBtn);
        clickFakeNode(exportBtn);
      });
      expect(testState.exportCalls).toHaveLength(1);
      expect(testState.exportCalls[0]).toEqual({
        scope: 'month',
        period: '2026-10',
        legalEntityId: ENTITY_ID,
        includeOriginalFiles: true,
      });

      await act(async () => {
        resolveFirstExport(SAMPLE_EXPORT_RESULT);
      });

      expect(createdUrls).toHaveLength(1);
      expect(body.querySelector('[data-testid="dossier-export-result"]')).not.toBeNull();
      expect(body.querySelector('[data-testid="dossier-export-originals-summary"]')?.textContent).toContain('3');
      expect(body.querySelector('[data-testid="dossier-export-originals-summary"]')?.textContent).toContain('1');
      expect(body.querySelector('[data-testid="dossier-zip-sha256"]')?.getAttribute('title')).toBe(ZIP_SHA256);
      expect(body.querySelector('[data-testid="dossier-manifest-sha256"]')?.getAttribute('title')).toBe(
        MANIFEST_SHA256,
      );
      expect(body.querySelector('[data-testid="dossier-copy-zip-sha256"]')?.getAttribute('aria-label')).toContain(
        'ZIP SHA-256',
      );
      expect(
        body.querySelector('[data-testid="dossier-copy-manifest-sha256"]')?.getAttribute('aria-label'),
      ).toContain('MANIFEST SHA-256');

      // Copy both SHA-256 digests and verify polite status live region
      await act(async () => {
        clickFakeNode(body.querySelector('[data-testid="dossier-copy-zip-sha256"]'));
      });
      await act(async () => {
        clickFakeNode(body.querySelector('[data-testid="dossier-copy-manifest-sha256"]'));
      });
      expect(copiedTexts).toEqual([ZIP_SHA256, MANIFEST_SHA256]);
      expect(body.querySelector('[data-testid="dossier-status-feedback"]')?.textContent).toContain(
        'MANIFEST SHA-256',
      );

      // Start an export, then switch scope to fiscal_year BEFORE it resolves -> stale response is discarded!
      let resolveStaleExport!: (res: TaxAuditDossierExportOut) => void;
      testState.exportHandler = () =>
        new Promise<TaxAuditDossierExportOut>((resolve) => {
          resolveStaleExport = resolve;
        });

      await act(async () => {
        clickFakeNode(body.querySelector('[data-testid="dossier-export-btn"]'));
      });
      expect(testState.exportCalls).toHaveLength(2);

      await act(async () => {
        clickFakeNode(body.querySelector('[data-testid="dossier-scope-fiscal_year"]'));
      });
      // Switching scope resets expanded rows and prior export result cleanly
      expect(body.querySelector('[data-testid="tb-account-details-131"]')).toBeNull();
      expect(body.querySelector('[data-testid="dossier-export-result"]')).toBeNull();
      expect(body.querySelector('[data-testid="dossier-fiscal-year-range"]')?.textContent).toContain('2026-01');
      expect(body.querySelector('[data-testid="dossier-missing-periods"]')?.textContent).toContain('2026-11');

      // Resolving the stale month export must NOT trigger download or overwrite fiscal_year UI state
      await act(async () => {
        resolveStaleExport(SAMPLE_EXPORT_RESULT);
      });
      expect(createdUrls).toHaveLength(1);
      expect(body.querySelector('[data-testid="dossier-export-result"]')).toBeNull();
    } finally {
      URL.createObjectURL = originalCreateObjectURL;
      URL.revokeObjectURL = originalRevokeObjectURL;
      if (originalNavigatorDescriptor) {
        Object.defineProperty(globalThis, 'navigator', originalNavigatorDescriptor);
      } else {
        delete (globalThis as Record<string, unknown>).navigator;
      }
    }
  });

  it('disables 1-click export while org role is loading and for viewer role (fail-closed RBAC)', async () => {
    const body = domHarness.installScopedDom();
    seedQueries({
      role: null,
      rollForward: SAMPLE_ROLL_FORWARD,
      previewMonth: SAMPLE_PREVIEW_MONTH,
    });

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const mountTree = () => (
      <QueryClientProvider client={testState.cache}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <TbSupportingDossierPanel
            slug="demo"
            month="2026-10"
            legalEntityId={ENTITY_ID}
            ready={true}
          />
        </IntlProvider>
      </QueryClientProvider>
    );

    // 1. Org not loaded yet -> button disabled, no viewer notice flashed prematurely
    await act(async () => {
      root.render(mountTree());
    });
    const exportBtn = body.querySelector('[data-testid="dossier-export-btn"]');
    expect(exportBtn?.disabled).toBe(true);
    expect(body.querySelector('[data-testid="dossier-export-viewer-readonly"]')).toBeNull();

    // 2. Org loaded as viewer -> button remains disabled + explicit read-only notice visible
    await act(async () => {
      testState.cache.setQueryData(['org', 'get'], { role: 'viewer' });
      root.render(mountTree());
    });
    expect(body.querySelector('[data-testid="dossier-export-btn"]')?.disabled).toBe(true);
    expect(body.querySelector('[data-testid="dossier-export-viewer-readonly"]')).not.toBeNull();
    expect(testState.exportCalls).toHaveLength(0);
  });

  it('preserves non-December fiscalYearEndMonth per entity without clobbering on cached entity switch', async () => {
    const ENTITY_B = '0190a000-0000-7000-8000-000000000002';
    const body = domHarness.installScopedDom();
    testState.cache.setQueryData(['org', 'get'], { role: 'owner' });
    testState.cache.setQueryData(
      ['financeMonthEnd', 'tbSupportingRollForward', { month: '2026-10', legalEntityId: ENTITY_ID }],
      SAMPLE_ROLL_FORWARD,
    );
    testState.cache.setQueryData(
      ['financeMonthEnd', 'tbSupportingRollForward', { month: '2026-10', legalEntityId: ENTITY_B }],
      { ...SAMPLE_ROLL_FORWARD, legalEntityId: ENTITY_B },
    );
    testState.cache.setQueryData(
      ['financeMonthEnd', 'taxAuditDossierPreview', { scope: 'month', period: '2026-10', legalEntityId: ENTITY_ID }],
      { ...SAMPLE_PREVIEW_MONTH, fiscalYearEndMonth: 3 },
    );
    testState.cache.setQueryData(
      ['financeMonthEnd', 'taxAuditDossierPreview', { scope: 'month', period: '2026-10', legalEntityId: ENTITY_B }],
      { ...SAMPLE_PREVIEW_MONTH, legalEntityId: ENTITY_B, fiscalYearEndMonth: 3 },
    );

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const mountEntity = (entityId: string) => (
      <QueryClientProvider client={testState.cache}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <TbSupportingDossierPanel
            slug="demo"
            month="2026-10"
            legalEntityId={entityId}
            ready={true}
          />
        </IntlProvider>
      </QueryClientProvider>
    );

    await act(async () => {
      root.render(mountEntity(ENTITY_ID));
    });
    expect(body.querySelector('[data-testid="dossier-scope-fiscal_year"]')?.textContent).toContain('FY 2027');

    // Switch to Entity B (which also has cached fiscalYearEndMonth = 3) -> must retain FY 2027, not fall back to FY 2026
    await act(async () => {
      root.render(mountEntity(ENTITY_B));
    });
    expect(body.querySelector('[data-testid="dossier-scope-fiscal_year"]')?.textContent).toContain('FY 2027');
  });

  it('keeps taxAuditDossierReadiness gated off when AI status is unknown (only ai.status === ready) (#11233)', () => {
    testState.aiStatus = 'unknown';
    seedQueries({
      role: 'owner',
      rollForward: SAMPLE_ROLL_FORWARD,
      previewMonth: SAMPLE_PREVIEW_MONTH,
      readinessMonth: {
        ai: 'used',
        summary: 'STALE_AI_READINESS_WHILE_UNKNOWN',
        fallback: false,
      },
    });

    const html = renderToStaticMarkup(
      <QueryClientProvider client={testState.cache}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <TbSupportingDossierPanel
            slug="demo"
            month="2026-10"
            legalEntityId={ENTITY_ID}
            ready={true}
          />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(html).toContain('data-ai-mode="fallback"');
    expect(html).not.toContain('STALE_AI_READINESS_WHILE_UNKNOWN');
  });
});

const SAMPLE_GLOBAL_ROLL_FORWARD: TbSupportingRollForwardOut = {
  month: '2026-10',
  priorMonth: '2026-09',
  legalEntityId: ENTITY_ID,
  asOfDate: '2026-10-31',
  regime: 'us_gaap',
  bookCurrency: 'USD',
  summary: {
    trackedAccountCount: 7,
    completeCount: 1,
    carriedForwardCount: 2,
    needsEvidenceCount: 1,
    needsNewEvidenceCount: 1,
    partialSettlementCheckCount: 1,
    settledCount: 1,
    noBalanceCount: 0,
    attentionRequiredCount: 3,
    totalEvidenceCount: 3,
  },
  accounts: [
    makeAccountRow({
      accountCode: '131',
      displayAccountCode: '1100',
      accountNameVi: 'Phải thu của khách hàng',
      accountNameEn: 'Accounts Receivable',
      priorClosingNet: '12500.50',
      currentClosingNet: '12500.50',
      deltaNet: '0',
      balanceChange: 'unchanged',
      folderStatus: 'carried_forward',
      originPeriodYm: '2026-08',
      carriedFromPeriodYm: '2026-09',
      currentPeriodEvidenceCount: 0,
      carriedEvidenceCount: 1,
      totalEvidenceCount: 1,
      guidanceVi: 'Số dư Tài khoản 1100 không đổi so với kỳ trước.',
      guidanceEn: 'Account 1100 balance is unchanged from prior period.',
      evidence: [
        {
          id: 'ev-global-1100',
          source: 'balance_confirmation_request',
          date: '2026-09-30',
          periodYm: '2026-09',
          reference: 'BCR-1100-2026-09-30',
          summary: 'Balance confirmation: Acme Corp',
          amount: '12500.50',
          status: 'confirmed',
          fileId: null,
          filename: 'AR_1100_2026-09.pdf',
          carriedForward: true,
        },
      ],
    }),
    makeAccountRow({
      accountCode: '141',
      displayAccountCode: '1130',
      accountNameVi: 'Tạm ứng nhân viên',
      accountNameEn: 'Employee Advances',
      priorClosingNet: '1000.00',
      currentClosingNet: '1500.25',
      deltaNet: '500.25',
      balanceChange: 'increased',
      folderStatus: 'needs_new_evidence',
      guidanceVi: 'Tài khoản 1130 tăng thêm trong kỳ 2026-10.',
      guidanceEn: 'Account 1130 balance increased in 2026-10.',
    }),
    makeAccountRow({
      accountCode: '242',
      displayAccountCode: '1300',
      accountNameVi: 'Chi phí trả trước',
      accountNameEn: 'Prepaid Expenses',
      priorClosingNet: '6000.00',
      currentClosingNet: '5000.00',
      deltaNet: '-1000.00',
      balanceChange: 'decreased',
      folderStatus: 'complete',
      currentPeriodEvidenceCount: 1,
      totalEvidenceCount: 1,
      guidanceVi: 'Tài khoản 1300 giảm số dư trong kỳ 2026-10.',
      guidanceEn: 'Account 1300 balance decreased in 2026-10.',
    }),
    makeAccountRow({
      accountCode: '244',
      displayAccountCode: '1350',
      accountNameVi: 'Tiền đặt cọc, ký quỹ đã trả',
      accountNameEn: 'Security Deposits Paid',
      priorClosingNet: '3000.00',
      currentClosingNet: '3000.00',
      deltaNet: '0',
      balanceChange: 'unchanged',
      folderStatus: 'carried_forward',
      carriedEvidenceCount: 1,
      totalEvidenceCount: 1,
      guidanceVi: 'Tài khoản 1350 kế thừa hợp đồng đặt cọc.',
      guidanceEn: 'Account 1350 carries forward lease deposit contract.',
    }),
    makeAccountRow({
      accountCode: '331',
      displayAccountCode: '2000',
      accountNameVi: 'Phải trả cho người bán',
      accountNameEn: 'Accounts Payable',
      normalSide: 'credit',
      priorClosingNet: '8000.00',
      currentClosingNet: '5500.75',
      deltaNet: '-2499.25',
      balanceChange: 'decreased',
      folderStatus: 'partial_settlement_check',
      guidanceVi: 'Tài khoản 2000 giảm một phần trong kỳ 2026-10.',
      guidanceEn: 'Account 2000 balance decreased partially in 2026-10.',
    }),
    makeAccountRow({
      accountCode: '335',
      displayAccountCode: '2100',
      accountNameVi: 'Chi phí phải trả',
      accountNameEn: 'Accrued Expenses',
      normalSide: 'credit',
      priorClosingNet: '0',
      currentClosingNet: '2200.00',
      deltaNet: '2200.00',
      balanceChange: 'new_balance',
      folderStatus: 'needs_evidence',
      guidanceVi: 'Tài khoản 2100 phát sinh số dư mới trong kỳ 2026-10.',
      guidanceEn: 'Account 2100 has a new balance in 2026-10.',
    }),
    makeAccountRow({
      accountCode: '341',
      displayAccountCode: '2400/2500',
      accountNameVi: 'Vay ngắn hạn và dài hạn',
      accountNameEn: 'Short-Term & Long-Term Debt',
      normalSide: 'credit',
      priorClosingNet: '45000.00',
      currentClosingNet: '0',
      deltaNet: '-45000.00',
      balanceChange: 'settled_zero',
      folderStatus: 'settled',
      guidanceVi: 'Tài khoản 2400/2500 đã tất toán về 0 trong kỳ 2026-10.',
      guidanceEn: 'Account 2400/2500 was settled to zero in 2026-10.',
    }),
  ],
};

const SAMPLE_GLOBAL_PREVIEW_MONTH: TaxAuditDossierPreviewOut = {
  ...SAMPLE_PREVIEW_MONTH,
  regime: 'us_gaap',
  bookCurrency: 'USD',
  tbAccountStatuses: [
    { accountCode: '131', displayAccountCode: '1100', folderStatus: 'carried_forward', balanceChange: 'unchanged', evidenceCount: 1 },
    { accountCode: '141', displayAccountCode: '1130', folderStatus: 'needs_new_evidence', balanceChange: 'increased', evidenceCount: 0 },
    { accountCode: '242', displayAccountCode: '1300', folderStatus: 'complete', balanceChange: 'decreased', evidenceCount: 1 },
    { accountCode: '244', displayAccountCode: '1350', folderStatus: 'carried_forward', balanceChange: 'unchanged', evidenceCount: 1 },
    { accountCode: '331', displayAccountCode: '2000', folderStatus: 'partial_settlement_check', balanceChange: 'decreased', evidenceCount: 0 },
    { accountCode: '335', displayAccountCode: '2100', folderStatus: 'needs_evidence', balanceChange: 'new_balance', evidenceCount: 0 },
    { accountCode: '341', displayAccountCode: '2400/2500', folderStatus: 'settled', balanceChange: 'settled_zero', evidenceCount: 0 },
  ],
  missingSourceFindings: [
    {
      code: 'NO_BANK_RECONCILIATION',
      folder: '02_Bank_Reconciliation',
      periodYm: '2026-10',
      severity: 'warning',
      messageVi: 'Kỳ 2026-10 chưa có số dư sao kê ngân hàng (1010) để đối chiếu với sổ cái.',
      messageEn: 'Period 2026-10 has no imported bank statement running balance (1010) for reconciliation.',
    },
  ],
};

describe('TbSupportingDossierPanel Global pack, currency, slug guard & WCAG 2.5.3 (#12513)', () => {
  it('renders Global 4-digit codes (1100..2400/2500), USD formatting, international framing, and hides VN Decree 441 / 01/GTGT / TK 112 copy', () => {
    testState.cache.setQueryData(['org', 'get'], {
      slug: 'acme-us',
      role: 'owner',
      localizationPack: 'global',
      baseCurrency: 'USD',
      countryCode: 'US',
    });
    testState.cache.setQueryData(
      ['financeMonthEnd', 'tbSupportingRollForward', { month: '2026-10', legalEntityId: ENTITY_ID }],
      SAMPLE_GLOBAL_ROLL_FORWARD,
    );
    testState.cache.setQueryData(
      ['financeMonthEnd', 'taxAuditDossierPreview', { scope: 'month', period: '2026-10', legalEntityId: ENTITY_ID }],
      SAMPLE_GLOBAL_PREVIEW_MONTH,
    );

    const htmlEn = renderToStaticMarkup(
      <QueryClientProvider client={testState.cache}>
        <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
          <TbSupportingDossierPanel
            slug="acme-us"
            month="2026-10"
            legalEntityId={ENTITY_ID}
            ready={true}
          />
        </IntlProvider>
      </QueryClientProvider>,
    );

    for (const code of ['1100', '1130', '1300', '1350', '2000', '2100', '2400/2500']) {
      expect(htmlEn).toContain(code);
    }
    expect(htmlEn).not.toContain('TK 131');
    expect(htmlEn).not.toContain('TK 112');
    expect(htmlEn).not.toContain('Decree 441');
    expect(htmlEn).not.toContain('01/GTGT');
    expect(htmlEn).not.toContain('VAT XML');
    expect(htmlEn).not.toContain('CIT deductible');
    expect(htmlEn).toMatch(/(?:US)?\$12,500\.50/);
    expect(htmlEn).toMatch(/\+(?:US)?\$500\.25/);
    expect(htmlEn).toMatch(/-(?:US)?\$2,499\.25/);
    expect(htmlEn).not.toContain('₫');
    expect(htmlEn).toContain('Export month-end supporting pack (5-folder ZIP)');
    expect(htmlEn).toContain('Bank account (1010)');
    expect(htmlEn).not.toMatch(/Hỏi\s+Ly|Ask\s+Ly/i);

    const htmlVi = renderToStaticMarkup(
      <QueryClientProvider client={testState.cache}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="UTC">
          <TbSupportingDossierPanel
            slug="acme-us"
            month="2026-10"
            legalEntityId={ENTITY_ID}
            ready={true}
          />
        </IntlProvider>
      </QueryClientProvider>,
    );

    expect(htmlVi).toContain('2400/2500');
    expect(htmlVi).not.toContain('TK 131');
    expect(htmlVi).not.toContain('TK 112');
    expect(htmlVi).not.toContain('TNDN');
    expect(htmlVi).not.toContain('tờ khai GTGT');
    expect(htmlVi).not.toContain('cơ quan thuế');
    expect(htmlVi).toContain('Xuất bộ hồ sơ chứng từ cuối kỳ (ZIP 5 thư mục)');
  });

  it('links Global rows using display account codes (including dual 2400 & 2500 GL links), formats evidence in USD, and satisfies WCAG 2.5.3 Label in Name in EN & VI', async () => {
    const body = domHarness.installScopedDom();
    testState.cache.setQueryData(['org', 'get'], {
      slug: 'acme-us',
      role: 'owner',
      localizationPack: 'global',
      baseCurrency: 'USD',
      countryCode: 'US',
    });
    testState.cache.setQueryData(
      ['financeMonthEnd', 'tbSupportingRollForward', { month: '2026-10', legalEntityId: ENTITY_ID }],
      SAMPLE_GLOBAL_ROLL_FORWARD,
    );
    testState.cache.setQueryData(
      ['financeMonthEnd', 'taxAuditDossierPreview', { scope: 'month', period: '2026-10', legalEntityId: ENTITY_ID }],
      SAMPLE_GLOBAL_PREVIEW_MONTH,
    );

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    const renderLocale = (loc: 'en' | 'vi', currentSlug = 'acme-us', entityId = ENTITY_ID) => (
      <QueryClientProvider client={testState.cache}>
        <IntlProvider locale={loc} messages={catalog(loc)} timeZone="UTC">
          <TbSupportingDossierPanel
            slug={currentSlug}
            month="2026-10"
            legalEntityId={entityId}
            ready={true}
          />
        </IntlProvider>
      </QueryClientProvider>
    );

    await act(async () => {
      root.render(renderLocale('en'));
    });

    // Check WCAG 2.5.3 Label in Name on every button with aria-label (EN)
    const assertLabelInName = () => {
      for (const code of ['131', '141', '242', '244', '331', '335', '341']) {
        const btn = body.querySelector(`[data-testid="tb-account-toggle-${code}"]`);
        expect(btn).not.toBeNull();
        const ariaLabel = btn?.getAttribute('aria-label') ?? '';
        const visibleText = (btn?.textContent ?? '').replace(/\s+/g, ' ').trim();
        expect(ariaLabel.startsWith(visibleText), `${code}: "${ariaLabel}" must start with "${visibleText}"`).toBe(true);
      }
    };
    assertLabelInName();

    // Expand 131 (1100) and 341 (2400/2500)
    await act(async () => {
      clickFakeNode(body.querySelector('[data-testid="tb-account-toggle-131"]'));
      clickFakeNode(body.querySelector('[data-testid="tb-account-toggle-341"]'));
      clickFakeNode(body.querySelector('[data-testid="dossier-include-originals-switch"]'));
    });

    // Expanded row aria-label still satisfies Label in Name
    assertLabelInName();

    expect(body.querySelector('[data-testid="tb-evidence-item-131-0"]')?.textContent).toMatch(
      /(?:US)?\$12,500\.50/,
    );
    expect(body.querySelector('[data-testid="tb-evidence-item-131-0"]')?.textContent).not.toContain('₫');
    expect(body.querySelector('[data-testid="tb-link-131-customers"]')?.textContent).toContain('(1100)');
    expect(body.querySelector('[data-testid="tb-link-131-ledger"]')?.getAttribute('href')).toBe(
      '/acme-us/ledger?period=2026-10&report=generalLedger&account=1100',
    );
    expect(body.querySelector('[data-testid="tb-link-341-ledger"]')?.getAttribute('href')).toBe(
      '/acme-us/ledger?period=2026-10&report=generalLedger&account=2400',
    );
    expect(body.querySelector('[data-testid="tb-link-341-ledger-2500"]')?.getAttribute('href')).toBe(
      '/acme-us/ledger?period=2026-10&report=generalLedger&account=2500',
    );
    expect(
      body.querySelector('[data-testid="dossier-include-originals-switch"]')?.getAttribute('aria-checked'),
    ).toBe('true');

    // Switch to VI and verify Label in Name in VI too
    await act(async () => {
      root.render(renderLocale('vi'));
    });
    assertLabelInName();

    // Switch org slug to a mismatched org -> fail-closed slug guard hides stale data and resets state
    await act(async () => {
      root.render(renderLocale('en', 'different-org'));
    });
    expect(body.querySelector('[data-testid="tb-rollforward-table"]')).toBeNull();
    expect(body.querySelector('[data-testid="dossier-export-btn"]')).toBeNull();
    expect(body.querySelector('[data-testid="tb-account-details-131"]')).toBeNull();
    expect(
      body.querySelector('[data-testid="dossier-include-originals-switch"]')?.getAttribute('aria-checked'),
    ).toBe('false');
  });

  it('renders Global zero-state with 1100..2400/2500 codes instead of VN 131..341 codes', () => {
    testState.cache.setQueryData(['org', 'get'], {
      slug: 'acme-uk',
      role: 'owner',
      localizationPack: 'global',
      baseCurrency: 'GBP',
      countryCode: 'GB',
    });
    testState.cache.setQueryData(
      ['financeMonthEnd', 'tbSupportingRollForward', { month: '2026-10', legalEntityId: ENTITY_ID }],
      {
        ...ZERO_ROLL_FORWARD,
        regime: 'uk_gaap',
        bookCurrency: 'GBP',
      },
    );
    testState.cache.setQueryData(
      ['financeMonthEnd', 'taxAuditDossierPreview', { scope: 'month', period: '2026-10', legalEntityId: ENTITY_ID }],
      {
        ...SAMPLE_GLOBAL_PREVIEW_MONTH,
        regime: 'uk_gaap',
        bookCurrency: 'GBP',
      },
    );

    const html = renderToStaticMarkup(
      <QueryClientProvider client={testState.cache}>
        <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
          <TbSupportingDossierPanel
            slug="acme-uk"
            month="2026-10"
            legalEntityId={ENTITY_ID}
            ready={true}
          />
        </IntlProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('data-testid="tb-rollforward-zero-state"');
    expect(html).toContain('1100, 1130, 1300, 1350, 2000, 2100, 2400/2500');
    expect(html).not.toContain('131, 141, 242, 244, 331, 335, 341');
  });

  it('follows resolved server regime (tt133) over Global localizationPack before configure_global_books() runs (#12513)', () => {
    testState.cache.setQueryData(['org', 'get'], {
      slug: 'acme-unconfigured',
      role: 'owner',
      localizationPack: 'global',
      baseCurrency: 'USD',
      countryCode: 'US',
    });
    testState.cache.setQueryData(
      ['financeMonthEnd', 'tbSupportingRollForward', { month: '2026-10', legalEntityId: ENTITY_ID }],
      {
        ...SAMPLE_ROLL_FORWARD,
        regime: 'tt133',
        bookCurrency: 'USD',
      },
    );
    testState.cache.setQueryData(
      ['financeMonthEnd', 'taxAuditDossierPreview', { scope: 'month', period: '2026-10', legalEntityId: ENTITY_ID }],
      {
        ...SAMPLE_PREVIEW_MONTH,
        regime: 'tt133',
        bookCurrency: 'USD',
      },
    );

    const html = renderToStaticMarkup(
      <QueryClientProvider client={testState.cache}>
        <IntlProvider locale="en" messages={catalog('en')} timeZone="UTC">
          <TbSupportingDossierPanel
            slug="acme-unconfigured"
            month="2026-10"
            legalEntityId={ENTITY_ID}
            ready={true}
          />
        </IntlProvider>
      </QueryClientProvider>,
    );

    // Server returned tt133 -> stays aligned with 131..341 / TK 112 / Tax-Audit Dossier framing
    expect(html).toContain('TK 131');
    expect(html).toContain('Export tax-audit dossier (5-folder ZIP)');
    expect(html).not.toContain('Export month-end supporting pack (5-folder ZIP)');
    expect(html).not.toContain('Bank account (1010)');
  });
});
