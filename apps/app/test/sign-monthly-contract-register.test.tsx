// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for Wave 46C (Slice 151, #12699): Monthly Completed Contract Register Export
// (CSV & Printable Audit Sheet). Covers month/quarter ICT period filtering, party extraction,
// Excel-safe UTF-8 BOM CSV with formula-injection neutralization, 1-page printable audit binder sheet
// with SHA-256 verification hashes, AI-off parity, and EN/VI i18n key parity.
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi as vitest } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { SignEnvelopeSummary } from '../src/lib/sign-api.ts';

vitest.mock('@ludy/ui/components/sheet', () => ({
  Sheet: ({ children }: { children?: ReactNode }) => createElement('div', { 'data-mock': 'sheet' }, children),
  SheetContent: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
    createElement('div', { 'data-mock': 'sheet-content', 'data-testid': rest['data-testid'] }, children),
  SheetHeader: ({ children }: { children?: ReactNode }) => createElement('header', null, children),
  SheetTitle: ({ children }: { children?: ReactNode }) => createElement('h1', null, children),
  SheetDescription: ({ children }: { children?: ReactNode }) => createElement('p', null, children),
  SheetBody: ({ children }: { children?: ReactNode }) => createElement('div', { 'data-mock': 'sheet-body' }, children),
}));

vitest.mock('@tanstack/react-router', () => ({
  Link: ({ children, className, 'data-testid': testId }: { children?: ReactNode; className?: string; 'data-testid'?: string }) =>
    createElement('a', { className, 'data-testid': testId }, children),
}));

vitest.mock('../src/lib/api.ts', async () => {
  const { QueryClient: Client } = await import('@tanstack/react-query');
  return {
    queryClient: new Client({ defaultOptions: { queries: { retry: false } } }),
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => 'demo',
    orpc: {},
  };
});

vitest.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({ status: 'off' as const, reason: 'ai_off' }),
}));

vitest.mock('../src/lib/coworker-names.ts', () => ({
  useCoworkerNames: () => ({
    gm: 'Vy',
    finance: 'Ly',
    sales: 'Uy',
    marketing: 'Dy',
    analytics: 'Ty',
  }),
}));

vitest.mock('../src/components/ai-action-button.tsx', async () => {
  const { createElement: h } = await import('react');
  return {
    AiActionButton: ({
      children,
      'data-testid': testId,
      disabled,
    }: {
      children?: ReactNode;
      'data-testid'?: string;
      disabled?: boolean;
    }) => h('button', { type: 'button', 'data-testid': testId, disabled }, children),
  };
});

import {
  MonthlyContractRegisterDrawer,
  buildMonthlyRegisterCsv,
  buildMonthlyRegisterPrintHtml,
  buildMonthlyRegisterRows,
  collectCompletedRegisterYears,
  describeMonthlyRegisterPeriod,
  extractEnvelopeParties,
  monthlyRegisterCsvFilename,
  monthlyRegisterPrintFilename,
  sanitizeMonthlyRegisterCsvCell,
  shiftVietnamPeriod,
  type MonthlyRegisterHashInfo,
  type MonthlyRegisterPeriod,
} from '../src/components/sign/monthly-contract-register.tsx';

function makeEnvelope(overrides: Partial<SignEnvelopeSummary> = {}): SignEnvelopeSummary {
  return {
    id: '00000000-0000-7000-8000-000000000001',
    title: 'Hợp đồng cung cấp dịch vụ 01/2026',
    status: 'completed',
    routingMode: 'parallel',
    sourceKind: 'crm_order',
    sourceId: null,
    sourceFileId: null,
    inspectStatus: 'passed',
    sealStatus: 'sealed',
    certificateCode: 'CS-2026-0011',
    pageCount: 5,
    expiresAt: null,
    sentAt: '2026-11-28T02:00:00.000Z',
    completedAt: '2026-12-05T03:30:00.000Z',
    voidedAt: null,
    expiredAt: null,
    version: 1,
    createdBy: 'user-owner',
    createdAt: '2026-11-28T01:55:00.000Z',
    updatedAt: '2026-12-05T03:30:00.000Z',
    signerSummary: { total: 2, signed: 2, waitingForMe: false },
    folderName: '2026 - Q4',
    recipients: [
      {
        displayName: 'Công ty TNHH Minh An',
        initials: 'MA',
        status: 'signed',
        signerRole: 'signer',
        viewedAt: '2026-12-05T03:00:00.000Z',
        signedAt: '2026-12-05T03:10:00.000Z',
      },
      {
        displayName: 'Nguyễn Thị Hoa',
        initials: 'NH',
        status: 'signed',
        signerRole: 'signer',
        viewedAt: '2026-12-05T03:20:00.000Z',
        signedAt: '2026-12-05T03:30:00.000Z',
      },
    ],
    ...overrides,
  };
}

function renderDrawer(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('Wave 46C MonthlyContractRegister (#12699)', () => {
  const sampleSha = 'a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef0123456789abcdef0';
  const decEnvelope = makeEnvelope({
    id: '00000000-0000-7000-8000-000000000101',
    title: 'Hợp đồng dịch vụ kế toán 12/2026',
    completedAt: '2026-12-10T04:00:00.000Z',
    certificateCode: 'CS-2026-0101',
  });
  const novEnvelope = makeEnvelope({
    id: '00000000-0000-7000-8000-000000000102',
    title: 'Hợp đồng thuê văn phòng Q4/2026',
    completedAt: '2026-11-15T06:00:00.000Z',
    certificateCode: 'CS-2026-0102',
  });
  const draftEnvelope = makeEnvelope({
    id: '00000000-0000-7000-8000-000000000103',
    title: 'Bản nháp chưa hoàn tất',
    status: 'draft',
    completedAt: null,
  });

  const decPeriod: MonthlyRegisterPeriod = { mode: 'month', year: 2026, month: 12, quarter: 4 };
  const q4Period: MonthlyRegisterPeriod = { mode: 'quarter', year: 2026, month: 10, quarter: 4 };

  it('filters completed envelopes by month and quarter in ICT and excludes non-completed envelopes', () => {
    const monthRows = buildMonthlyRegisterRows([decEnvelope, novEnvelope, draftEnvelope], decPeriod, 'vi');
    expect(monthRows).toHaveLength(1);
    expect(monthRows[0]?.envelopeId).toBe(decEnvelope.id);

    const quarterRows = buildMonthlyRegisterRows([decEnvelope, novEnvelope, draftEnvelope], q4Period, 'vi');
    expect(quarterRows).toHaveLength(2);
    expect(quarterRows.map((r) => r.envelopeId)).toEqual([decEnvelope.id, novEnvelope.id]);
  });

  it('handles ICT timezone boundary around month end accurately', () => {
    // 2026-11-30T17:30:00.000Z is 2026-12-01 00:30 ICT -> belongs to December 2026
    const ictDecFirst = makeEnvelope({
      id: '00000000-0000-7000-8000-000000000199',
      completedAt: '2026-11-30T17:30:00.000Z',
    });
    const decRows = buildMonthlyRegisterRows([ictDecFirst], decPeriod, 'vi');
    expect(decRows).toHaveLength(1);
    expect(decRows[0]?.completedYmd).toBe('2026-12-01');
  });

  it('shifts month and quarter periods across year boundaries cleanly', () => {
    const jan2026: MonthlyRegisterPeriod = { mode: 'month', year: 2026, month: 1, quarter: 1 };
    expect(shiftVietnamPeriod(jan2026, -1)).toEqual({ mode: 'month', year: 2025, month: 12, quarter: 4 });

    const q1_2026: MonthlyRegisterPeriod = { mode: 'quarter', year: 2026, month: 1, quarter: 1 };
    expect(shiftVietnamPeriod(q1_2026, -1)).toEqual({ mode: 'quarter', year: 2025, month: 10, quarter: 4 });
  });

  it('extracts deduplicated signer party names and collects completed years descending', () => {
    const parties = extractEnvelopeParties(decEnvelope, 'vi');
    expect(parties).toEqual(['Công ty TNHH Minh An', 'Nguyễn Thị Hoa']);

    const years = collectCompletedRegisterYears(
      [
        decEnvelope,
        makeEnvelope({ id: '00000000-0000-7000-8000-000000000205', completedAt: '2024-05-01T00:00:00.000Z' }),
      ],
      new Date('2026-12-25T00:00:00.000Z'),
    );
    expect(years).toEqual([2026, 2024]);
  });

  it('neutralizes CSV formula injection for =, +, -, @, tab, and CR and emits UTF-8 BOM', () => {
    expect(sanitizeMonthlyRegisterCsvCell('=CMD()')).toBe("'=CMD()");
    expect(sanitizeMonthlyRegisterCsvCell('+SUM(A1:A2)')).toBe("'+SUM(A1:A2)");
    expect(sanitizeMonthlyRegisterCsvCell('-1+2')).toBe("'-1+2");
    expect(sanitizeMonthlyRegisterCsvCell('@evil')).toBe("'@evil");
    expect(sanitizeMonthlyRegisterCsvCell('\t123')).toBe("'\t123");
    expect(sanitizeMonthlyRegisterCsvCell('\r123')).toBe(`"'\r123"`);
    expect(sanitizeMonthlyRegisterCsvCell('  =HYPERLINK("http://x")')).toBe(`"'  =HYPERLINK(""http://x"")"`);

    const formulaEnv = makeEnvelope({
      id: '00000000-0000-7000-8000-000000000301',
      title: '=HYPERLINK("https://evil.example","Click")',
      completedAt: '2026-12-10T04:00:00.000Z',
      recipients: [
        { displayName: '@Attacker', initials: 'AT', status: 'signed', signerRole: 'signer' },
      ],
    });
    const hashes: Record<string, MonthlyRegisterHashInfo> = {
      [formulaEnv.id]: { sha256: sampleSha, hashKind: 'sealed', verified: true, status: 'verified' },
    };
    const rows = buildMonthlyRegisterRows([formulaEnv], decPeriod, 'en', hashes);
    const csv = buildMonthlyRegisterCsv(rows, 'en');

    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain(`"'=HYPERLINK(""https://evil.example"",""Click"")"`);
    expect(csv).toContain("'@Attacker");
    expect(csv).toContain(sampleSha);
    expect(csv).toContain('Verified');
    expect(monthlyRegisterCsvFilename('2026-12', '2026-12-25')).toBe('ludy-contract-register-2026-12-2026-12-25.csv');
    expect(monthlyRegisterPrintFilename('2026-Q4', '2026-12-25')).toBe('ludy-contract-register-2026-Q4-2026-12-25.html');
  });

  it('builds a clean 1-page printable audit binder HTML with escaped HTML, SHA-256 hash, and optional Vy note', () => {
    const xssEnv = makeEnvelope({
      id: '00000000-0000-7000-8000-000000000401',
      title: 'Hợp đồng <script>alert(1)</script>',
      completedAt: '2026-12-10T04:00:00.000Z',
    });
    const hashes: Record<string, MonthlyRegisterHashInfo> = {
      [xssEnv.id]: { sha256: sampleSha, hashKind: 'sealed', verified: true, status: 'verified' },
    };
    const rows = buildMonthlyRegisterRows([xssEnv], decPeriod, 'vi', hashes);
    const periodRange = describeMonthlyRegisterPeriod(decPeriod, 'vi');
    const html = buildMonthlyRegisterPrintHtml({
      periodRange,
      rows,
      orgName: 'Công ty TNHH Sao Việt',
      generatedAtLabel: '25/12/2026 10:00',
      locale: 'vi',
      vySummaryText: 'Tất cả hợp đồng tháng 12 đã đủ chứng thư và mã băm SHA-256.',
    });

    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('Sổ đăng ký hợp đồng đã hoàn tất');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain(sampleSha);
    expect(html).toContain('Tất cả hợp đồng tháng 12 đã đủ chứng thư và mã băm SHA-256.');
    expect(html).not.toMatch(/[\u2014\u2013]/);
  });

  it('renders drawer SSR with AI off, 44px touch targets, and no non-Vy coworker chat buttons', () => {
    const hashes: Record<string, MonthlyRegisterHashInfo> = {
      [decEnvelope.id]: { sha256: sampleSha, hashKind: 'sealed', verified: true, status: 'verified' },
    };
    const html = renderDrawer(
      <MonthlyContractRegisterDrawer
        open
        onOpenChange={() => {}}
        envelopes={[decEnvelope, novEnvelope]}
        slug="demo"
        orgName="Công ty TNHH Demo"
        initialHashes={hashes}
      />,
      'vi',
    );

    expect(html).toContain('data-testid="sign-monthly-register-drawer"');
    expect(html).toContain('data-testid="sign-monthly-register-export-csv-btn"');
    expect(html).toContain('data-testid="sign-monthly-register-print-btn"');
    expect(html).toContain('data-testid="sign-monthly-register-ai-off-notice"');
    expect(html).toContain('min-h-11');
    expect(html).not.toMatch(/Hỏi\s+(Ly|Uy|Dy|My|Ty)/i);
    expect(html).not.toMatch(/[\u2014\u2013]/);
  });

  it('maintains strict EN/VI i18n key parity, <= 140 char copy ratchet, and zero em dashes', () => {
    const enKeys = Object.keys(en.sign.monthlyRegister).sort();
    const viKeys = Object.keys(vi.sign.monthlyRegister).sort();
    expect(enKeys).toEqual(viKeys);

    for (const key of enKeys) {
      const enVal = en.sign.monthlyRegister[key as keyof typeof en.sign.monthlyRegister];
      const viVal = vi.sign.monthlyRegister[key as keyof typeof vi.sign.monthlyRegister];
      expect(enVal.length).toBeLessThanOrEqual(140);
      expect(viVal.length).toBeLessThanOrEqual(140);
      expect(enVal).not.toMatch(/[\u2014\u2013]/);
      expect(viVal).not.toMatch(/[\u2014\u2013]/);
    }
  });
});
