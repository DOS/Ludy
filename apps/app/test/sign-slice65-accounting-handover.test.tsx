// SPDX-License-Identifier: AGPL-3.0-only
// Unit & SSR tests for eSign Wave 14 Package AZ / Slice 65:
//   - Fiscal quarter date bounds (including leap year Feb 29 handling in ICT)
//   - Current Vietnam (Asia/Ho_Chi_Minh) fiscal period detection across UTC midnight boundaries
//   - Deterministic 5-gate SME accounting completeness scorecard + exact Decimal currency totals
//   - Formula-safe UTF-8 BOM CSV export (CRLF, ^[=+\-@\t\r\n] neutralization on raw & trimStart)
//   - Printable A4 handover minutes HTML (strict XSS escaping, optional Vy notes, 3-column signature block)
//   - AuditHandoverPackBar SSR rendering and VI/EN i18n key parity
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi as vitest } from 'vitest';
import type {
  SignDossierEnvelopeReadiness,
  SignDossierReadinessResult,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  ACCOUNTING_CSV_UTF8_BOM,
  buildAccountingHandoverCsv,
  buildAccountingHandoverMinutesHtml,
  computeAccountingHandoverSummary,
  escapeHtml,
  formatDecimalAmount,
  getCurrentVietnamFiscalPeriod,
  getFiscalQuarterDateBounds,
  matchFiscalQuarterFromRange,
  neutralizeAccountingCsvCell,
} from '../src/lib/sign-accounting-handover.ts';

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

const { AuditHandoverPackBar } = await import(
  '../src/components/sign/audit-handover-pack-bar.tsx'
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
    title: 'Hop dong Dich vu Ke toan Q1',
    status: 'completed',
    sealStatus: 'sealed',
    certificateCode: 'CS-2026-0001-AAAA',
    sourceKind: 'crm_order',
    counterpartyName: 'Cong ty TNHH Minh Anh',
    taxCode: '0312345678',
    contractValue: '15000000',
    formulaTotal: '15000000',
    currency: 'VND',
    sentAt: '2026-01-10T02:00:00.000Z',
    completedAt: '2026-01-12T05:30:00.000Z',
    effectiveDate: '2026-01-15',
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
    ...overrides,
  };
}

describe('sign-accounting-handover: fiscal quarter bounds and Vietnam ICT period', () => {
  it('computes exact Q1-Q4 date bounds and labels for standard and leap years', () => {
    expect(getFiscalQuarterDateBounds(2024, 1)).toEqual({
      year: 2024,
      quarter: 1,
      dateFrom: '2024-01-01',
      dateTo: '2024-03-31',
      labelVi: 'Quý 1/2024',
      labelEn: 'Q1 2024',
    });
    expect(getFiscalQuarterDateBounds(2024, 2)).toMatchObject({
      dateFrom: '2024-04-01',
      dateTo: '2024-06-30',
      labelVi: 'Quý 2/2024',
      labelEn: 'Q2 2024',
    });
    expect(getFiscalQuarterDateBounds(2025, 3)).toMatchObject({
      dateFrom: '2025-07-01',
      dateTo: '2025-09-30',
    });
    expect(getFiscalQuarterDateBounds(2026, 4)).toMatchObject({
      dateFrom: '2026-10-01',
      dateTo: '2026-12-31',
    });
  });

  it('detects Vietnam (Asia/Ho_Chi_Minh, UTC+7) fiscal period including leap day Feb 29 and quarter rollovers', () => {
    // Leap year Feb 29 in ICT (17:00 ICT) -> Q1 2024
    expect(getCurrentVietnamFiscalPeriod(new Date('2024-02-29T10:00:00.000Z'))).toEqual({
      year: 2024,
      quarter: 1,
    });
    // Leap year Feb 29 18:00 UTC = Mar 1 01:00 ICT -> still Q1 2024
    expect(getCurrentVietnamFiscalPeriod(new Date('2024-02-29T18:00:00.000Z'))).toEqual({
      year: 2024,
      quarter: 1,
    });
    // Mar 31 17:30 UTC = Apr 1 00:30 ICT -> Q2 2024
    expect(getCurrentVietnamFiscalPeriod(new Date('2024-03-31T17:30:00.000Z'))).toEqual({
      year: 2024,
      quarter: 2,
    });
    // Dec 31 17:30 UTC = Jan 1 00:30 ICT next year -> Q1 2025
    expect(getCurrentVietnamFiscalPeriod(new Date('2024-12-31T17:30:00.000Z'))).toEqual({
      year: 2025,
      quarter: 1,
    });
  });

  it('matches exact quarter bounds and returns null for custom ranges', () => {
    expect(matchFiscalQuarterFromRange('2026-04-01', '2026-06-30')).toMatchObject({
      year: 2026,
      quarter: 2,
      labelVi: 'Quý 2/2026',
    });
    expect(matchFiscalQuarterFromRange('2026-04-01', '2026-05-15')).toBeNull();
    expect(matchFiscalQuarterFromRange('', '')).toBeNull();
  });
});

describe('sign-accounting-handover: scorecard, Decimal totals, and source breakdown', () => {
  it('computes all 5 SME accounting gates, source counts, and zero-float-drift Decimal sums', () => {
    const readiness: SignDossierReadinessResult = {
      totalMatched: 5,
      truncated: false,
      readyCount: 2,
      incompleteCount: 2,
      attentionCount: 1,
      items: [
        // 1. Ready CRM order with deposit proof attached (USD decimal precision check)
        makeItem({
          envelopeId: '11111111-1111-4111-8111-111111111111',
          sourceKind: 'crm_order',
          contractValue: '0.10',
          formulaTotal: '0.10',
          currency: 'USD',
          depositAmount: '0.05',
          hasDepositProof: true,
          readinessStatus: 'ready',
          issues: [],
        }),
        // 2. Ready project acceptance (USD 0.20 -> 0.10 + 0.20 must equal exact '0.3', never '0.30000000000000004')
        makeItem({
          envelopeId: '22222222-2222-4222-8222-222222222222',
          sourceKind: 'project_acceptance',
          contractValue: '0.20',
          formulaTotal: '0.20',
          currency: 'USD',
          readinessStatus: 'ready',
          issues: [],
        }),
        // 3. Paper archived missing KYC and missing termination followup (VND)
        makeItem({
          envelopeId: '33333333-3333-4333-8333-333333333333',
          sourceKind: 'external_archived',
          sealStatus: null,
          contractValue: '99999999999999990',
          formulaTotal: null,
          currency: 'VND',
          kycStatus: null,
          hasChildFollowup: false,
          readinessStatus: 'incomplete',
          issues: [
            { code: 'kyc_missing', severity: 'warn', detail: 'Missing KYC' },
            { code: 'missing_followup_termination', severity: 'warn', detail: 'No termination' },
          ],
        }),
        // 4. Standalone missing seal, formula mismatch, and missing deposit proof (VND)
        makeItem({
          envelopeId: '44444444-4444-4444-8444-444444444444',
          sourceKind: 'standalone',
          sealStatus: 'pending',
          contractValue: '10',
          formulaTotal: '20',
          currency: 'VND',
          depositAmount: '5',
          hasDepositProof: false,
          readinessStatus: 'attention',
          issues: [
            { code: 'not_sealed', severity: 'critical', detail: 'Not sealed' },
            { code: 'formula_value_mismatch', severity: 'critical', detail: 'Mismatch' },
            { code: 'deposit_missing_proof', severity: 'warn', detail: 'No deposit proof' },
          ],
        }),
        // 5. HR contract (other source), missing contract value and not completed
        makeItem({
          envelopeId: '55555555-5555-4555-8555-555555555555',
          sourceKind: 'hr_contract',
          status: 'sent',
          contractValue: null,
          formulaTotal: null,
          currency: 'VND',
          readinessStatus: 'incomplete',
          issues: [
            { code: 'not_completed', severity: 'critical', detail: 'Not completed' },
            { code: 'missing_contract_value', severity: 'warn', detail: 'Missing value' },
          ],
        }),
      ],
    };

    const summary = computeAccountingHandoverSummary(readiness);

    expect(summary.totalContracts).toBe(5);
    expect(summary.readyCount).toBe(2);
    expect(summary.missingCount).toBe(3);
    expect(summary.overallPct).toBe(40);

    // Exact Decimal totals: VND sorted first, zero float drift for both huge VND and 0.10 + 0.20 USD
    expect(summary.currencyTotals).toEqual([
      { currency: 'VND', total: '100000000000000000', count: 2 },
      { currency: 'USD', total: '0.3', count: 2 },
    ]);

    expect(summary.sourceBreakdown).toEqual({
      crm: 1,
      project: 1,
      paper: 1,
      standalone: 1,
      other: 1,
    });

    const gateByKey = Object.fromEntries(summary.gates.map((g) => [g.key, g]));
    expect(gateByKey.sealed_certified).toEqual({
      key: 'sealed_certified',
      passed: 3,
      total: 5,
      pct: 60,
    });
    expect(gateByKey.value_formula).toEqual({
      key: 'value_formula',
      passed: 3,
      total: 5,
      pct: 60,
    });
    expect(gateByKey.kyc_mst).toEqual({
      key: 'kyc_mst',
      passed: 4,
      total: 5,
      pct: 80,
    });
    expect(gateByKey.deposit_proof).toEqual({
      key: 'deposit_proof',
      passed: 1,
      total: 2,
      pct: 50,
    });
    expect(gateByKey.acceptance_linked).toEqual({
      key: 'acceptance_linked',
      passed: 4,
      total: 5,
      pct: 80,
    });
  });

  it('formats Decimal amounts cleanly per locale without Number precision loss', () => {
    expect(formatDecimalAmount('125000000', 'VND', 'vi')).toBe('125.000.000 VND');
    expect(formatDecimalAmount('125000000', 'VND', 'en')).toBe('125,000,000 VND');
    expect(formatDecimalAmount('1250.50', 'USD', 'vi')).toBe('1.250,5 USD');
    expect(formatDecimalAmount('1250.50', 'USD', 'en')).toBe('1,250.5 USD');
  });
});

describe('sign-accounting-handover: CSV formula-injection neutralization and BOM', () => {
  it('neutralizes all formula triggers on raw and trimStart values', () => {
    expect(neutralizeAccountingCsvCell('=HYPERLINK("http://evil","x")')).toBe(
      '\'=HYPERLINK("http://evil","x")',
    );
    expect(neutralizeAccountingCsvCell('  +1+2')).toBe("'  +1+2");
    expect(neutralizeAccountingCsvCell('-2*3')).toBe("'-2*3");
    expect(neutralizeAccountingCsvCell('@SUM(A1:A2)')).toBe("'@SUM(A1:A2)");
    expect(neutralizeAccountingCsvCell('\t=1')).toBe("'\t=1");
    expect(neutralizeAccountingCsvCell('\n=1')).toBe("'\n=1");
    expect(neutralizeAccountingCsvCell('\r=1')).toBe("'\r=1");
    expect(neutralizeAccountingCsvCell('Cong ty Minh Anh')).toBe('Cong ty Minh Anh');
    expect(neutralizeAccountingCsvCell('15000000')).toBe('15000000');
  });

  it('builds UTF-8 BOM CRLF CSV with localized headers and neutralized cells', () => {
    const readiness: SignDossierReadinessResult = {
      totalMatched: 1,
      truncated: false,
      readyCount: 1,
      incompleteCount: 0,
      attentionCount: 0,
      items: [
        makeItem({
          title: '=HYPERLINK("https://evil.example","Click")',
          counterpartyName: '  +CMD|" /C calc"!A0',
          taxCode: '-0312345678',
          certificateCode: '@CERT-01',
          // 2026-03-31T18:30:00Z is 2026-04-01 01:30 ICT
          completedAt: '2026-03-31T18:30:00.000Z',
        }),
      ],
    };

    const csvVi = buildAccountingHandoverCsv(readiness, 'Quý 1/2026', 'vi');
    expect(csvVi.startsWith(ACCOUNTING_CSV_UTF8_BOM)).toBe(true);
    expect(csvVi.includes('\r\n')).toBe(true);
    expect(csvVi).toContain('Kỳ kế toán,Mã chứng chỉ,Tên hợp đồng');
    expect(csvVi).toContain(`"'=HYPERLINK(""https://evil.example"",""Click"")"`);
    expect(csvVi).toContain(`"'  +CMD|"" /C calc""!A0"`);
    expect(csvVi).toContain("'-0312345678");
    expect(csvVi).toContain("'@CERT-01");
    expect(csvVi).toContain(',2026-04-01,');

    const csvEn = buildAccountingHandoverCsv(readiness, 'Q1 2026', 'en');
    expect(csvEn).toContain('Accounting Period,Certificate Code,Contract Title');
  });
});

describe('sign-accounting-handover: printable A4 minutes HTML', () => {
  it('escapes XSS payloads in every dynamic field and renders 3-column signature block', () => {
    const xss = '<script>alert(1)</script>"onerror="evil()';
    const readiness: SignDossierReadinessResult = {
      totalMatched: 1,
      truncated: false,
      readyCount: 0,
      incompleteCount: 1,
      attentionCount: 0,
      items: [
        makeItem({
          title: `HD ${xss}`,
          counterpartyName: `Partner ${xss}`,
          certificateCode: `CS-${xss}`,
          readinessStatus: 'incomplete',
          issues: [{ code: 'kyc_missing', severity: 'warn', detail: xss }],
        }),
      ],
    };
    const summary = computeAccountingHandoverSummary(readiness);

    const html = buildAccountingHandoverMinutesHtml({
      readiness,
      summary,
      orgLabel: `Org ${xss}`,
      periodLabel: `Quý 1/2026 ${xss}`,
      locale: 'vi',
      vySummaryLines: [`Vy note ${xss}`],
      generatedAtIso: '2026-04-01T02:00:00.000Z',
    });

    expect(html).not.toContain('<script>');
    expect(html).not.toContain('"onerror=');
    expect(html).toContain(escapeHtml(xss));
    expect(html).toContain('Biên bản bàn giao hồ sơ hợp đồng');
    expect(html).toContain('Người lập biểu');
    expect(html).toContain('Kế toán trưởng');
    expect(html).toContain('Giám đốc');
    expect(html).toContain('tabular-nums');
    expect(html).toContain('@page');
    expect(html).toContain('Vy note');
  });

  it('omits the Vy advisory section when vySummaryLines is empty or undefined', () => {
    const readiness: SignDossierReadinessResult = {
      totalMatched: 1,
      truncated: false,
      readyCount: 1,
      incompleteCount: 0,
      attentionCount: 0,
      items: [makeItem()],
    };
    const summary = computeAccountingHandoverSummary(readiness);

    const htmlEn = buildAccountingHandoverMinutesHtml({
      readiness,
      summary,
      orgLabel: 'Ludy Demo Co.',
      periodLabel: 'Q1 2026',
      locale: 'en',
      vySummaryLines: [],
      generatedAtIso: '2026-04-01T02:00:00.000Z',
    });

    expect(htmlEn).toContain('Quarterly Contract Accounting Handover Minutes');
    expect(htmlEn).toContain('Prepared by');
    expect(htmlEn).toContain('Chief Accountant');
    expect(htmlEn).toContain('Director');
    expect(htmlEn).not.toContain('class="vy-box"');
    expect(htmlEn).not.toContain('Vy readiness notes');
  });
});

describe('AuditHandoverPackBar SSR & VI/EN i18n parity', () => {
  it('renders period selector, 5 scorecard gates, currency totals, and export buttons in VI and EN', () => {
    const readiness: SignDossierReadinessResult = {
      totalMatched: 2,
      truncated: false,
      readyCount: 1,
      incompleteCount: 1,
      attentionCount: 0,
      items: [
        makeItem(),
        makeItem({
          envelopeId: '22222222-2222-4222-8222-222222222222',
          sourceKind: 'external_archived',
          contractValue: '5000000',
          currency: 'VND',
          readinessStatus: 'incomplete',
          issues: [{ code: 'kyc_missing', severity: 'warn', detail: 'Missing KYC' }],
        }),
      ],
    };

    const htmlVi = renderLocale(
      <AuditHandoverPackBar
        dateFrom="2026-01-01"
        dateTo="2026-03-31"
        locale="vi"
        orgLabel="Ludy SME"
        readiness={readiness}
        onSelectPeriod={() => {}}
      />,
      'vi',
    );

    expect(htmlVi).toContain('data-testid="sign-handover-pack-bar"');
    expect(htmlVi).toContain('data-testid="sign-handover-year-select"');
    expect(htmlVi).toContain('data-testid="sign-handover-q1-btn"');
    expect(htmlVi).toContain('data-testid="sign-handover-q4-btn"');
    expect(htmlVi).toContain('data-testid="sign-dossier-export-csv-btn"');
    expect(htmlVi).toContain('data-testid="sign-dossier-print-minutes-btn"');
    expect(htmlVi).toContain('data-testid="sign-handover-scorecard"');
    expect(htmlVi).toContain('data-testid="sign-handover-gate-sealed_certified"');
    expect(htmlVi).toContain('data-testid="sign-handover-gate-acceptance_linked"');
    expect(htmlVi).toContain('20.000.000 VND');
    expect(htmlVi).toContain('Xuất bảng kê CSV');
    expect(htmlVi).toContain('In biên bản bàn giao (A4)');

    const htmlEn = renderLocale(
      <AuditHandoverPackBar
        dateFrom="2026-01-01"
        dateTo="2026-03-31"
        locale="en"
        orgLabel="Ludy SME"
        readiness={readiness}
        onSelectPeriod={() => {}}
      />,
      'en',
    );

    expect(htmlEn).toContain('20,000,000 VND');
    expect(htmlEn).toContain('Export accounting CSV');
    expect(htmlEn).toContain('Print handover minutes (A4)');
  });

  it('maintains exact VI and EN i18n key parity for sign.accountingHandover', () => {
    const viKeys = collectLeafKeys(
      viMessages.sign.accountingHandover as unknown as Record<string, unknown>,
    );
    const enKeys = collectLeafKeys(
      en.sign.accountingHandover as unknown as Record<string, unknown>,
    );
    expect(viKeys).toEqual(enKeys);
    expect(viKeys.length).toBeGreaterThan(15);
  });
});
