// SPDX-License-Identifier: AGPL-3.0-only
// Unit and component tests for Wave 52B 1-Screen Batch Review & Confirm Table + Renewal Radar Pending Banner (#12961).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { SignObligationPendingProposalItem } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import {
  buildBatchConfirmPayload,
  buildBulkReviewRowFromArchiveItem,
  buildBulkReviewRowFromProposal,
  isValidMstDigits,
  mergeReviewRowWithIncoming,
  parseDecimalMoneyInput,
  prescanPdfPagesDeterministic,
  validateBulkReviewRow,
  validateSelectedBulkReviewRows,
  type BulkReviewRow,
} from '../src/features/sign/bulk-archive-review.ts';
import type { BulkArchiveQueueItem } from '../src/lib/sign-bulk-archive.ts';

vi.mock('@ludy/ui/components/sheet', async () => {
  const { createElement } = await import('react');
  const wrap =
    (tag: string) =>
    ({ children, className, ...rest }: { children?: ReactNode; className?: string } & Record<string, unknown>) =>
      createElement(
        tag,
        {
          ...(className ? { className } : {}),
          ...(typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : {}),
        },
        children,
      );
  return {
    Sheet: ({ open = false, children }: { open?: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-slot': 'sheet' }, children) : null,
    SheetContent: wrap('div'),
    SheetDescription: wrap('p'),
    SheetHeader: wrap('div'),
    SheetTitle: wrap('h2'),
  };
});

vi.mock('../src/lib/coworker-names.ts', () => ({
  useCoworkerNames: () => ({
    gm: 'Vy',
    finance: 'Ly',
    sales: 'Uy',
    marketing: 'Dy',
    hr: 'My',
    operations: 'Ty',
  }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const makeOrpcProxy = (): unknown =>
    new Proxy(() => ({ queryKey: ['mock'], queryFn: async () => ({}) }), {
      get: (_target, prop) => {
        if (prop === 'queryOptions') return () => ({ queryKey: ['mock'], queryFn: async () => ({}) });
        return makeOrpcProxy();
      },
    });
  return {
    queryClient: new QC({ defaultOptions: { queries: { retry: false } } }),
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => 'acme',
    orpc: makeOrpcProxy(),
  };
});

vi.mock('../src/lib/sign-api.ts', () => ({
  signApi: {
    batchConfirmObligations: vi.fn(),
    listPendingObligationProposals: vi.fn(),
  },
}));

const { BulkArchiveReviewTable } = await import('../src/components/sign/bulk-archive-review-table.tsx');
const { PendingObligationsBanner } = await import('../src/components/sign/pending-obligations-banner.tsx');

function renderWithLocale(locale: 'vi' | 'en', node: ReactNode): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function makeSampleRow(overrides: Partial<BulkReviewRow> = {}): BulkReviewRow {
  return {
    envelopeId: '11111111-1111-4111-8111-111111111111',
    title: 'Hop dong thue van phong 2026',
    counterpartyName: 'Cong ty TNHH An Khang',
    counterpartyTaxCode: '0312345678',
    contractValue: '120000000',
    currency: 'VND',
    effectiveDate: '2026-01-01',
    expiryDate: '2026-12-31',
    renewalNoticeDays: '30',
    autoRenew: true,
    selected: true,
    proposedByAi: true,
    deterministicPrefill: false,
    citations: [
      {
        field: 'counterpartyTaxCode',
        pageNumber: 1,
        quoteExcerpt: 'MST: 0312345678 - Cong ty TNHH An Khang',
      },
    ],
    obligations: [],
    confirmed: false,
    ...overrides,
  };
}

describe('Wave 52B deterministic pre-scan and validation helpers', () => {
  it('validates 10-digit and 13-digit MST tax codes and rejects invalid inputs', () => {
    expect(isValidMstDigits('0312345678')).toBe(true);
    expect(isValidMstDigits('0312345678-001')).toBe(true);
    expect(isValidMstDigits('0312345678001')).toBe(true);
    expect(isValidMstDigits('123456789')).toBe(false);
    expect(isValidMstDigits('123456789012')).toBe(false);
    expect(isValidMstDigits('031234567A')).toBe(false);
  });

  it('parses decimal money strings via Decimal without float drift and rejects invalid or dot-grouped values', () => {
    expect(parseDecimalMoneyInput('120000000')).toBe('120000000');
    expect(parseDecimalMoneyInput('120.000')).toBeNull();
    expect(parseDecimalMoneyInput('50.000')).toBeNull();
    expect(parseDecimalMoneyInput('1.250', { allowDotThousands: true })).toBe('1.25');
    expect(parseDecimalMoneyInput('1250.50')).toBe('1250.5');
    expect(parseDecimalMoneyInput('999999999999999.9999')).toBe('999999999999999.9999');
    expect(parseDecimalMoneyInput('-500')).toBeNull();
    expect(parseDecimalMoneyInput('12.34567')).toBeNull();
    expect(parseDecimalMoneyInput('abc')).toBeNull();
  });

  it('deterministically pre-scans single-line PDF text (matching extractPdfPagesText) for MST, dates, VND, notice days, and auto-renew', () => {
    const pages = [
      {
        page: 1,
        text: [
          'HỢP ĐỒNG DỊCH VỤ',
          'Bên A: Công ty TNHH Minh Phát MST: 0101234567',
          'Bên B: Công ty TNHH Sao Mai',
          'Mã số thuế: 0312345678-001',
          'Giá trị hợp đồng: 250.000.000 VNĐ',
          'Ngày hiệu lực: 01/03/2026',
          'Ngày hết hạn: 28/02/2027',
          'Hợp đồng tự động gia hạn nếu không thông báo trước 30 ngày.',
        ].join(' '),
      },
    ];
    const result = prescanPdfPagesDeterministic(pages);
    expect(result.matchedAny).toBe(true);
    expect(result.counterpartyName).toBe('Công ty TNHH Sao Mai');
    expect(result.counterpartyTaxCode).toBe('0312345678001');
    expect(result.contractValue).toBe('250000000');
    expect(result.currency).toBe('VND');
    expect(result.effectiveDate).toBe('2026-03-01');
    expect(result.expiryDate).toBe('2027-02-28');
    expect(result.renewalNoticeDays).toBe(30);
    expect(result.autoRenew).toBe(true);
  });

  it('handles leading USD/$ currency prefixes, unlabeled VNĐ, BÊN BÁN headings, and ignores Thông tin phone numbers', () => {
    const usdDollar = prescanPdfPagesDeterministic([{ page: 1, text: 'Contract value: $50,000' }]);
    expect(usdDollar.contractValue).toBe('50000');
    expect(usdDollar.currency).toBe('USD');

    const usdCode = prescanPdfPagesDeterministic([{ page: 1, text: 'Total amount: USD 50,000' }]);
    expect(usdCode.contractValue).toBe('50000');
    expect(usdCode.currency).toBe('USD');

    const unlabeledVnd = prescanPdfPagesDeterministic([
      { page: 1, text: 'BÊN BÁN: CÔNG TY TNHH AN BÌNH Thông tin: 0901234567 Thanh toán 250.000.000 VNĐ' },
    ]);
    expect(unlabeledVnd.counterpartyName).toBe('CÔNG TY TNHH AN BÌNH');
    expect(unlabeledVnd.counterpartyTaxCode).toBeNull();
    expect(unlabeledVnd.contractValue).toBe('250000000');
    expect(unlabeledVnd.currency).toBe('VND');

    const attachedDong = prescanPdfPagesDeterministic([
      { page: 1, text: 'Giá trị hợp đồng: 50.000.000đ, thanh toán chuyển khoản.' },
    ]);
    expect(attachedDong.contractValue).toBe('50000000');
    expect(attachedDong.currency).toBe('VND');

    const trailingComma = prescanPdfPagesDeterministic([
      { page: 1, text: 'Tổng giá trị: 250.000.000, chưa gồm VAT.' },
    ]);
    expect(trailingComma.contractValue).toBe('250000000');

    const tinInCompanyName = prescanPdfPagesDeterministic([
      {
        page: 1,
        text: 'Bên B: Công ty TNHH Tin học Sao Mai có hiệu lực từ ngày ký đến hết ngày 31/12/2026',
      },
    ]);
    expect(tinInCompanyName.counterpartyName).toBe('Công ty TNHH Tin học Sao Mai');
    expect(tinInCompanyName.effectiveDate).toBeNull();
    expect(tinInCompanyName.expiryDate).toBe('2026-12-31');

    const longFormVnDates = prescanPdfPagesDeterministic([
      {
        page: 1,
        text: 'Hợp đồng có hiệu lực từ ngày 01 tháng 03 năm 2026 đến hết ngày 28 tháng 02 năm 2027. Hợp đồng không được tự động gia hạn.',
      },
    ]);
    expect(longFormVnDates.effectiveDate).toBe('2026-03-01');
    expect(longFormVnDates.expiryDate).toBe('2027-02-28');
    expect(longFormVnDates.autoRenew).toBe(false);

    const trailingDollar = prescanPdfPagesDeterministic([{ page: 1, text: 'Contract value: 50,000 $' }]);
    expect(trailingDollar.contractValue).toBe('50000');
    expect(trailingDollar.currency).toBe('USD');

    const vnUsdWords = prescanPdfPagesDeterministic([{ page: 1, text: 'Giá trị hợp đồng: 50.000 đô la Mỹ' }]);
    expect(vnUsdWords.contractValue).toBe('50000');
    expect(vnUsdWords.currency).toBe('USD');

    const unsupportedAud = prescanPdfPagesDeterministic([{ page: 1, text: 'Contract value: 50,000 AUD' }]);
    expect(unsupportedAud.contractValue).toBeNull();

    const benAOnlyMst = prescanPdfPagesDeterministic([
      { page: 1, text: 'Bên A: Công ty TNHH Minh Phát MST: 0101234567 Bên B: Ông Nguyễn Văn A' },
    ]);
    expect(benAOnlyMst.counterpartyName).toBe('Ông Nguyễn Văn A');
    expect(benAOnlyMst.counterpartyTaxCode).toBeNull();
  });

  it('merges fresh AI proposal obligations and untouched fields into a partially edited row without wiping AI obligations', () => {
    const prefilled = makeSampleRow({
      counterpartyName: 'Edited by user',
      proposedByAi: false,
      deterministicPrefill: true,
      obligations: [],
      citations: [],
      editedFields: ['counterpartyName'],
      selected: true,
    });
    const incomingAi = makeSampleRow({
      counterpartyName: 'AI Name',
      counterpartyTaxCode: '0309998887',
      proposedByAi: true,
      deterministicPrefill: false,
      obligations: [
        {
          title: 'Deliver quarterly report',
          dueDate: '2026-06-30',
          status: 'pending',
          pageNumber: 2,
          quoteExcerpt: 'Deliver quarterly report by June 30',
          proposedByAi: true,
        },
      ],
    });
    const merged = mergeReviewRowWithIncoming(prefilled, incomingAi);
    expect(merged.counterpartyName).toBe('Edited by user');
    expect(merged.counterpartyTaxCode).toBe('0309998887');
    expect(merged.proposedByAi).toBe(true);
    expect(merged.obligations).toHaveLength(1);
    expect(merged.obligations[0]?.title).toBe('Deliver quarterly report');
  });

  it('preserves confirmedOnServer even if manualSaved was cleared and clamps AI-tainted obligations bounds', () => {
    const item: BulkArchiveQueueItem = {
      id: 'q-2',
      file: null,
      fileName: 'Scan-1.pdf',
      sizeBytes: 1024,
      title: 'Scan-1',
      signedDate: '2026-04-15',
      status: 'archived',
      errorMessage: null,
      envelopeId: '55555555-5555-4555-8555-555555555555',
      inspectStatus: 'passed',
      extractStatus: 'scan_manual',
      extractCount: 0,
      extractedExpiryDate: null,
      extractNote: null,
      manualSaved: false,
      confirmedOnServer: true,
    };
    const built = buildBulkReviewRowFromArchiveItem({ item, defaultSignedDate: '2026-04-15' });
    expect(built?.confirmed).toBe(true);

    const rowWithDirtyAi = makeSampleRow({
      counterpartyName: 'A'.repeat(350),
      obligations: [
        {
          id: 'id-'.repeat(40),
          title: 'T'.repeat(350),
          dueDate: '2026-02-31',
          status: 'pending',
          pageNumber: 9999,
          quoteExcerpt: 'Q'.repeat(1200),
          proposedByAi: true,
        },
      ],
    });
    const payload = buildBatchConfirmPayload([rowWithDirtyAi]);
    expect(payload[0]?.counterpartyName?.length).toBe(300);
    expect(payload[0]?.obligations[0]?.title.length).toBe(300);
    expect(payload[0]?.obligations[0]?.id?.length).toBe(80);
    expect(payload[0]?.obligations[0]?.dueDate).toBeNull();
    expect(payload[0]?.obligations[0]?.pageNumber).toBeNull();
    expect(payload[0]?.obligations[0]?.quoteExcerpt?.length).toBe(1000);
  });

  it('falls back to filename title and batch signedDate when PDF has no extractable text (AI off)', () => {
    const item: BulkArchiveQueueItem = {
      id: 'q-1',
      file: null,
      fileName: 'HD-Thue-Kho-Q1.pdf',
      sizeBytes: 2048,
      title: 'HD-Thue-Kho-Q1',
      signedDate: '2026-04-15',
      status: 'archived',
      errorMessage: null,
      envelopeId: '22222222-2222-4222-8222-222222222222',
      inspectStatus: 'passed',
      extractStatus: 'ai_blocked',
      extractCount: 0,
      extractedExpiryDate: null,
      extractNote: 'off',
    };
    const row = buildBulkReviewRowFromArchiveItem({
      item,
      defaultSignedDate: '2026-04-10',
      prescan: prescanPdfPagesDeterministic([]),
      index: 0,
    });
    expect(row).not.toBeNull();
    expect(row?.title).toBe('HD-Thue-Kho-Q1');
    expect(row?.effectiveDate).toBe('2026-04-15');
    expect(row?.proposedByAi).toBe(false);
    expect(row?.deterministicPrefill).toBe(true);
    expect(row?.selected).toBe(true);
  });

  it('validates row fields and builds normalized batch_confirm payload', () => {
    const invalidRow = makeSampleRow({
      envelopeId: '33333333-3333-4333-8333-333333333333',
      counterpartyTaxCode: '12345',
      contractValue: '-100',
      effectiveDate: '2026-06-01',
      expiryDate: '2026-05-01',
      renewalNoticeDays: '500',
    });
    const errs = validateBulkReviewRow(invalidRow);
    expect(errs.counterpartyTaxCode).toBe('invalid_mst');
    expect(errs.contractValue).toBe('invalid_value');
    expect(errs.expiryDate).toBe('expiry_before_effective');
    expect(errs.renewalNoticeDays).toBe('invalid_notice_days');

    const validRow = makeSampleRow({
      counterpartyTaxCode: '0312345678-001',
      contractValue: '150000000.50',
      renewalNoticeDays: '45',
    });
    const summary = validateSelectedBulkReviewRows([validRow]);
    expect(summary.hasAnyError).toBe(false);
    expect(summary.selectedCount).toBe(1);

    const payload = buildBatchConfirmPayload([validRow]);
    expect(payload).toHaveLength(1);
    expect(payload[0]?.counterpartyTaxCode).toBe('0312345678001');
    expect(payload[0]?.contractValue).toBe('150000000.5');
    expect(payload[0]?.renewalNoticeDays).toBe(45);
    expect(payload[0]?.autoRenew).toBe(true);
  });
});

describe('Wave 52B UI components SSR rendering', () => {
  it('renders BulkArchiveReviewTable with Vy proposal attribution, citation trigger, editable inputs, and confirm CTA in VI and EN', () => {
    const row = makeSampleRow();
    const htmlVi = renderWithLocale(
      'vi',
      <BulkArchiveReviewTable
        rows={[row]}
        onChangeRow={() => {}}
        onToggleAll={() => {}}
        onConfirmSelected={() => {}}
      />,
    );
    expect(htmlVi).toContain('Duyệt 1 hợp đồng đã chọn');
    expect(htmlVi).toContain('Đề xuất');
    expect(htmlVi).toContain('sign-bulk-review-mst-11111111-1111-4111-8111-111111111111');
    expect(htmlVi).toContain('sign-bulk-review-value-11111111-1111-4111-8111-111111111111');
    expect(htmlVi).toContain('sign-bulk-review-citation-btn-11111111-1111-4111-8111-111111111111');
    expect(htmlVi).toContain('min-h-11');

    const htmlEn = renderWithLocale(
      'en',
      <BulkArchiveReviewTable
        rows={[row]}
        onChangeRow={() => {}}
        onToggleAll={() => {}}
        onConfirmSelected={() => {}}
        aiOffFallback
      />,
    );
    expect(htmlEn).toContain('Confirm 1 selected contracts');
    expect(htmlEn).toContain('AI is off');
  });

  it('renders PendingObligationsBanner when pending proposals exist and hides cleanly when count is 0', () => {
    const pendingItem = {
      envelope: {
        id: '44444444-4444-4444-8444-444444444444',
        title: 'HD Cung cap dich vu 2026',
        status: 'completed',
        routingMode: 'parallel',
        sourceKind: 'external_archived',
        sourceId: null,
        sourceFileId: 'file-1',
        inspectStatus: 'passed',
        sealStatus: null,
        certificateCode: null,
        pageCount: 3,
        expiresAt: null,
        sentAt: null,
        completedAt: '2026-04-01T00:00:00.000Z',
        createdAt: '2026-04-01T00:00:00.000Z',
        updatedAt: '2026-04-01T00:00:00.000Z',
      },
      obligation: {
        envelopeId: '44444444-4444-4444-8444-444444444444',
        status: 'proposed',
        counterpartyName: null,
        counterpartyTaxCode: null,
        effectiveDate: null,
        expiryDate: null,
        renewalNoticeDays: null,
        autoRenew: false,
        contractValue: null,
        currency: 'VND',
        obligations: [],
        proposal: {
          counterpartyName: 'Cong ty TNHH Minh Chau',
          counterpartyTaxCode: '0309998887',
          effectiveDate: '2026-04-01',
          expiryDate: '2027-03-31',
          renewalNoticeDays: 30,
          autoRenew: false,
          contractValue: '80000000',
          currency: 'VND',
          obligations: [],
          citations: [],
          depositProposal: null,
        },
        promptVersion: 'v1',
        confirmedBy: null,
        confirmedAt: null,
        supersededAt: null,
        supersededByEnvelopeId: null,
        updatedAt: '2026-04-01T00:00:00.000Z',
      },
    } as unknown as SignObligationPendingProposalItem;

    const built = buildBulkReviewRowFromProposal(pendingItem, 0);
    expect(built.counterpartyName).toBe('Cong ty TNHH Minh Chau');
    expect(built.counterpartyTaxCode).toBe('0309998887');
    expect(built.proposedByAi).toBe(true);

    const htmlVi = renderWithLocale(
      'vi',
      <PendingObligationsBanner items={[pendingItem]} totalCount={3} canWriteSign />,
    );
    expect(htmlVi).toContain('Chờ duyệt trích xuất (3)');
    expect(htmlVi).toContain('Duyệt nhanh (3)');
    expect(htmlVi).toContain('sign-radar-pending-banner');

    const emptyHtml = renderWithLocale(
      'vi',
      <PendingObligationsBanner items={[]} totalCount={0} canWriteSign />,
    );
    expect(emptyHtml).toBe('');
  });
});
