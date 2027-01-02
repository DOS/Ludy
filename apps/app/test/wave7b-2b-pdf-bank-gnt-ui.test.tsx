// SPDX-License-Identifier: AGPL-3.0-only
// Component and unit tests for Wave 7B-2B (#10905):
// - Bank Statement PDF Upload (.xlsx, .csv, .pdf for VCB/TCB/ACB/MB) with detected bank badge & running-balance verification
// - 1-Click GNT Tax Receipt Auto-Prefill (XML/PDF) with VND decimal formatting, subcodes (1701/1001/1052/2862),
//   warning banner for unparsed fields, zero auto-submit, fail-closed RBAC, 360px mobile wrapping, >= 44px targets,
//   zero "Hoi Ly" / Ly chat buttons, and full vi/en i18n parity without em/en dashes.
import { QueryClientProvider } from '@tanstack/react-query';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  STAGED_STATEMENTS_LIMIT,
  type BankImportPreview,
  type BankStatementParsePdfResult,
  type FctPeriodReportContract,
  type FileStatus,
  type TaxFilingReceiptListOut,
  type TaxFilingReceiptParseOut,
} from '@ludy/kernel-contract';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const testState = vi.hoisted(() => ({
  queryClient: null as unknown as import('@tanstack/react-query').QueryClient,
  uploadCalls: [] as Array<{ filename: string; purpose: string; slug?: string | null | undefined }>,
  parsePdfCalls: [] as Array<Record<string, unknown>>,
  bankImportCalls: [] as Array<Record<string, unknown>>,
  gntParseCalls: [] as Array<Record<string, unknown>>,
  gntRecordCalls: [] as Array<Record<string, unknown>>,
  nextPdfResult: null as BankStatementParsePdfResult | null,
  nextPreviewData: null as BankImportPreview | null,
  nextFctReport: null as FctPeriodReportContract | null,
  nextGntResult: null as TaxFilingReceiptParseOut | null,
  // When set, the GNT parse waits for it, so a test can act while the parse is in flight.
  gntParseGate: null as Promise<void> | null,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  testState.queryClient = new QC({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts?: { input?: unknown }) => ({
            queryKey: opts?.input === undefined ? path : [...path, opts.input],
            queryFn: async () => {
              if (path.join('.') === 'bank.preview' && testState.nextPreviewData) {
                return testState.nextPreviewData;
              }
              if (path.join('.') === 'org.get') {
                return { slug: 'acme', role: 'owner' };
              }
              if (path.join('.') === 'financeTax.fctPeriod' && testState.nextFctReport) {
                return testState.nextFctReport;
              }
              return Promise.reject(new Error(`unmocked query: ${path.join('.')}`));
            },
          });
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            mutationFn: async (input: Record<string, unknown>) => {
              if (path.join('.') === 'bank.import') {
                testState.bankImportCalls.push(input);
                return {
                  importId: '0190a000-0000-7000-8000-0000000000aa',
                  counts: { new: 2, duplicate: 0, ambiguous: 0, conflict: 0, invalid: 0 },
                  breaks: [],
                };
              }
              return {};
            },
            ...opts,
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: {
      bank: {
        parsePdf: async (input: Record<string, unknown>) => {
          testState.parsePdfCalls.push(input);
          if (!testState.nextPdfResult) throw new Error('missing mock PDF result');
          return testState.nextPdfResult;
        },
      },
      financeMonthEnd: {
        taxFilingReceipts: {
          parse: async (input: Record<string, unknown>) => {
            testState.gntParseCalls.push(input);
            if (testState.gntParseGate) await testState.gntParseGate;
            if (!testState.nextGntResult) throw new Error('missing mock GNT result');
            return testState.nextGntResult;
          },
          record: async (input: Record<string, unknown>) => {
            testState.gntRecordCalls.push(input);
            return {
              receiptId: '0190a000-0000-7000-8000-0000000000bb',
              legalEntityId: '0190a000-0000-7000-8000-0000000000e1',
              period: String(input.period ?? '2026-09'),
              returnKind: input.returnKind ?? 'vat_01_gtgt',
              fileId: String(input.fileId ?? ''),
              fileSha256: String(input.fileSha256 ?? 'a'.repeat(64)),
              fileName: String(input.fileName ?? 'gnt.xml'),
              contentType: input.contentType ?? 'application/xml',
              receiptNumber: (input.receiptNumber as string | null) ?? null,
              submittedOn: String(input.submittedOn ?? '2026-10-20'),
              supersedesReceiptId: null,
              createdAt: '2026-10-20T01:00:00.000Z',
            };
          },
          download: async () => Promise.reject(new Error('not called')),
        },
      },
    },
    queryClient: testState.queryClient,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
    apiFetch: () => Promise.resolve(new Response()),
    getCurrentOrg: () => 'acme',
    uploadFiles: async (files: File[], purpose = 'document', slug?: string | null) => {
      for (const f of files) {
        testState.uploadCalls.push({ filename: f.name, purpose, slug });
      }
      return {
        files: files.map((_f, idx) => ({
          fileId: `0190a000-0000-7000-8000-00000000010${idx}`,
          duplicate: false,
        })),
      };
    },
  };
});

vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useParams: () => ({ slug: 'acme' }),
  useSearch: () => ({}),
  useNavigate: () => () => Promise.resolve(),
  useLocation: () => {
    const loc = (globalThis as { location?: { search?: string; hash?: string } }).location;
    return {
      searchStr: typeof loc?.search === 'string' ? loc.search : '',
      hash: typeof loc?.hash === 'string' ? loc.hash : '',
    };
  },
  Link: ({ to, children, ...rest }: { to: string; children: unknown; [k: string]: unknown }) => (
    <a href={to} {...(rest as Record<string, unknown>)}>
      {children as never}
    </a>
  ),
}));
vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ ready: true, legalEntityId: '0190a000-0000-7000-8000-0000000000e1' }),
}));
vi.mock('../src/routes/vouchers.tsx', () => ({ VoucherFormPanel: () => <div data-testid="voucher-form-stub" /> }));
vi.mock('../src/lib/toast.ts', () => ({ toast: () => undefined }));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { StatementImport, StatementImportPreview } = await import('../src/routes/bank.tsx');
const { StagedStatements } = await import('../src/components/staged-statements.tsx');
const { FctPage } = await import('../src/routes/fct.tsx');
const { TaxFilingReceiptsPanel } = await import('../src/routes/month-end-hub.tsx');
const {
  GntReceiptAutoPrefill,
  buildGntPrefillPatch,
  collectMissingGntFields,
  isValidTaxFilingPeriodClient,
  resetUnmodifiedGntField,
} = await import('../src/components/tax-receipt-gnt-prefill.tsx');
const {
  isPdfStatementFile,
  resolveStatementBalanceVerification,
} = await import('../src/lib/bank-statement.ts');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { en } = await import('../src/i18n/messages/en.ts');
const { vi: viMessages } = await import('../src/i18n/messages/vi.ts');

const SHA_HEX = 'a'.repeat(64);
const FILE_UUID = '0190a000-0000-7000-8000-000000000100';
const ENTITY_UUID = '0190a000-0000-7000-8000-0000000000e1';

function renderStatic(locale: 'vi' | 'en', node: ReactNode): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={testState.queryClient}>
      <I18nProvider>{node}</I18nProvider>
    </QueryClientProvider>,
  );
}

const valueSetter = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;

function setInputValue(node: FakeDomNode, nextValue: string): void {
  // React 19's isTextInputElement rejects <input> when node.type is ''; HTML DOM defaults untyped inputs to 'text'.
  if (node.tagName === 'INPUT' && node.type === '') node.type = 'text';
  valueSetter.call(node, nextValue);
  node.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
}

function setSelectValue(node: FakeDomNode, nextValue: string): void {
  // Update the matching <option>.selected instead of setting node._value so subsequent React controlled
  // resets (which toggle option.selected without clearing FakeDomNode._value) are reflected by node.value.
  const option = node.options.find((opt) => opt.value === nextValue);
  if (!option) throw new Error(`Option not found: ${nextValue}`);
  option.selected = true;
  node.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
}

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 15));
}

async function waitUntil(predicate: () => boolean, label: string, maxAttempts = 50): Promise<void> {
  for (let i = 0; i < maxAttempts; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await flushAsync();
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

const SAMPLE_PREVIEW = (over: Partial<BankImportPreview> = {}): BankImportPreview => ({
  bankAccount: '1121.VCB',
  order: 'oldest_first',
  rows: [
    {
      rowNo: 1,
      date: '2026-09-01',
      description: 'Thu tien khach hang A',
      amount: '2000000',
      balance: '12000000',
      reference: '5201.00001',
      status: 'new',
      clash: null,
      errors: [],
    },
    {
      rowNo: 2,
      date: '2026-09-02',
      description: 'Thanh toan phi dich vu',
      amount: '-500000',
      balance: '11500000',
      reference: '5201.00002',
      status: 'new',
      clash: null,
      errors: [],
    },
  ],
  counts: { new: 2, duplicate: 0, ambiguous: 0, conflict: 0, invalid: 0 },
  breaks: [],
  from: '2026-09-01',
  to: '2026-09-02',
  ok: true,
  ...over,
});

const SAMPLE_PDF_RESULT = (over: Partial<BankStatementParsePdfResult> = {}): BankStatementParsePdfResult => ({
  fileId: FILE_UUID,
  fileName: 'sao-ke-vcb-09-2026.pdf',
  bankCode: 'VCB',
  accountNumberMask: '********1234',
  openingBalance: '10000000',
  closingBalance: '11500000',
  balanceVerified: true,
  balanceMismatchCount: 0,
  rows: [
    {
      rowNo: 1,
      date: '01/09/2026',
      description: 'Thu tien khach hang A',
      moneyIn: '2000000',
      moneyOut: '',
      balance: '12000000',
      reference: '5201.00001',
    },
    {
      rowNo: 2,
      date: '02/09/2026',
      description: 'Thanh toan phi dich vu',
      moneyIn: '',
      moneyOut: '500000',
      balance: '11500000',
      reference: '5201.00002',
    },
  ],
  warnings: [],
  ...over,
});

const SAMPLE_GNT_RESULT = (
  parsedOver: Partial<TaxFilingReceiptParseOut['parsed']> = {},
): TaxFilingReceiptParseOut => ({
  legalEntityId: ENTITY_UUID,
  fileId: FILE_UUID,
  fileSha256: SHA_HEX,
  fileName: 'gnt-gtgt-09-2026.xml',
  contentType: 'application/xml',
  parsed: {
    recognized: true,
    sourceFormat: 'xml',
    receiptNumber: 'GNT-2026-000888',
    paymentDate: '2026-10-20',
    amount: '15250000',
    currency: 'VND',
    taxpayerTaxCode: '0100000001',
    taxpayerName: 'Cong ty TNHH Mau',
    treasuryName: 'KBNN Hoan Kiem',
    bankName: 'Vietcombank',
    subcode: '1701',
    taxType: 'vat',
    taxTypeLabel: 'Thuế GTGT hàng sản xuất, kinh doanh trong nước (VAT/GTGT)',
    suggestedReturnKind: 'vat_01_gtgt',
    taxPeriod: '2026-09',
    items: [
      {
        subcode: '1701',
        taxType: 'vat',
        taxTypeLabel: 'Thuế GTGT hàng sản xuất, kinh doanh trong nước (VAT/GTGT)',
        suggestedReturnKind: 'vat_01_gtgt',
        chapterCode: '754',
        taxPeriod: '2026-09',
        amount: '15250000',
        description: null,
      },
    ],
    confidence: 'high',
    warnings: [],
    ...parsedOver,
  },
});

const EMPTY_RECEIPTS_DATA: TaxFilingReceiptListOut = {
  legalEntityId: ENTITY_UUID,
  period: '2026-10',
  filingStatus: 'filed',
  receipts: [],
};

const EMPTY_FCT_REPORT: FctPeriodReportContract = {
  legalEntityId: ENTITY_UUID,
  period: { period: '2026-10', kind: 'month', from: '2026-10-01', to: '2026-10-31' },
  assessments: [],
  totals: {
    count: 0,
    draftCount: 0,
    postedCount: 0,
    voidedCount: 0,
    baseVnd: '0',
    citAmountVnd: '0',
    vatAmountVnd: '0',
    totalTaxVnd: '0',
  },
  filingLifecycle: 'not_filed',
  receipt: null,
  candidates: [],
};

describe('Wave 7B-2B pure helpers (#10905)', () => {
  it('detects PDF bank statement files and resolves verified vs mismatch balance status', () => {
    expect(isPdfStatementFile({ name: 'sao-ke-vcb.PDF', type: '' })).toBe(true);
    expect(isPdfStatementFile({ name: 'statement', type: 'application/pdf' })).toBe(true);
    expect(isPdfStatementFile({ name: 'sao-ke.xlsx', type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' })).toBe(false);
    expect(isPdfStatementFile({ name: 'sao-ke.csv', type: 'text/csv' })).toBe(false);

    expect(
      resolveStatementBalanceVerification({
        balanceRowCount: 2,
        breakCount: 0,
        pdfBalanceVerified: true,
        pdfBalanceMismatchCount: 0,
      }),
    ).toEqual({ status: 'verified', mismatchCount: 0 });

    expect(
      resolveStatementBalanceVerification({
        balanceRowCount: 2,
        breakCount: 0,
        pdfBalanceVerified: false,
        pdfBalanceMismatchCount: 2,
      }),
    ).toEqual({ status: 'mismatch', mismatchCount: 2 });

    // Single-row or no-transition PDFs (balanceVerified: false, balanceMismatchCount: 0) stay neutral, never fabricating a mismatch.
    expect(
      resolveStatementBalanceVerification({
        balanceRowCount: 0,
        breakCount: 0,
        pdfBalanceVerified: false,
        pdfBalanceMismatchCount: 0,
      }),
    ).toEqual({ status: 'unknown', mismatchCount: 0 });

    // Non-PDF Excel/CSV needs at least 2 balance rows to verify a running-balance transition.
    expect(resolveStatementBalanceVerification({ balanceRowCount: 1, breakCount: 0 })).toEqual({
      status: 'unknown',
      mismatchCount: 0,
    });
    expect(resolveStatementBalanceVerification({ balanceRowCount: 2, breakCount: 0 })).toEqual({
      status: 'verified',
      mismatchCount: 0,
    });
  });

  it('extracts GNT prefill patches and reports missing fields accurately across subcodes', () => {
    expect(isValidTaxFilingPeriodClient('2026-09')).toBe(true);
    expect(isValidTaxFilingPeriodClient('2026-Q3')).toBe(true);
    expect(isValidTaxFilingPeriodClient('2026')).toBe(true);
    expect(isValidTaxFilingPeriodClient('2026-13')).toBe(false);

    const vatResult = SAMPLE_GNT_RESULT();
    expect(collectMissingGntFields(vatResult.parsed)).toEqual([]);
    expect(buildGntPrefillPatch(vatResult)).toEqual({
      receiptNumber: 'GNT-2026-000888',
      submittedOn: '2026-10-20',
      returnKind: 'vat_01_gtgt',
      period: '2026-09',
    });

    const partialResult = SAMPLE_GNT_RESULT({
      recognized: false,
      receiptNumber: null,
      paymentDate: null,
      amount: null,
      subcode: null,
      taxType: null,
      suggestedReturnKind: null,
      taxPeriod: null,
    });
    expect(collectMissingGntFields(partialResult.parsed)).toEqual([
      'receiptNumber',
      'paymentDate',
      'amount',
      'subcode',
      'taxPeriod',
    ]);
    expect(buildGntPrefillPatch(partialResult)).toEqual({});

    expect(resetUnmodifiedGntField('GNT-A', 'GNT-A', '')).toBe('');
    expect(resetUnmodifiedGntField('USER-EDIT', 'GNT-A', '')).toBe('USER-EDIT');
    expect(resetUnmodifiedGntField('USER-EDIT', undefined, '')).toBe('USER-EDIT');
  });
});

describe('Wave 7B-2B Bank Statement PDF Upload UI (#10905)', () => {
  beforeEach(() => {
    testState.queryClient.clear();
    testState.uploadCalls = [];
    testState.parsePdfCalls = [];
    testState.bankImportCalls = [];
    testState.nextPdfResult = null;
    testState.nextPreviewData = null;
  });

  it('accepts .xlsx, .csv, and .pdf (VCB/TCB/ACB/MB) with >= 44px touch target in vi and en', () => {
    const viHtml = renderStatic('vi', <StatementImport bankAccount="1121" slug="acme" onImported={() => undefined} />);
    expect(viHtml).toContain('accept=".xlsx,.csv,.pdf,text/csv,application/pdf"');
    expect(viHtml).toContain('VCB, TCB, ACB, MB');
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).not.toContain('Hỏi Ly');
    expect(viHtml).not.toContain('Hoi Ly');

    const enHtml = renderStatic('en', <StatementImport bankAccount="1121" slug="acme" onImported={() => undefined} />);
    expect(enHtml).toContain('accept=".xlsx,.csv,.pdf,text/csv,application/pdf"');
    expect(enHtml).toContain('VCB, TCB, ACB, MB');
  });

  it('renders detected bank badge and balance-verified vs balance-mismatch badges in StatementImportPreview', () => {
    const verifiedHtml = renderStatic(
      'vi',
      <StatementImportPreview
        data={SAMPLE_PREVIEW()}
        importing={false}
        onImport={() => undefined}
        pdfMeta={SAMPLE_PDF_RESULT({ bankCode: 'VCB', balanceVerified: true, balanceMismatchCount: 0 })}
      />,
    );
    expect(verifiedHtml).toContain('data-testid="bank-detected-badge"');
    expect(verifiedHtml).toContain('Vietcombank (VCB)');
    expect(verifiedHtml).toContain('data-testid="bank-balance-verification-badge"');
    expect(verifiedHtml).toContain('Khớp số dư');
    expect(verifiedHtml).toContain('********1234');
    expect(verifiedHtml).not.toContain('data-testid="bank-balance-mismatch-alert"');
    expect(verifiedHtml).not.toContain(FILE_UUID);

    const mismatchHtml = renderStatic(
      'vi',
      <StatementImportPreview
        data={SAMPLE_PREVIEW()}
        importing={false}
        onImport={() => undefined}
        pdfMeta={SAMPLE_PDF_RESULT({
          bankCode: 'MB',
          balanceVerified: false,
          balanceMismatchCount: 2,
          warnings: ['Dòng 5 có số dư không khớp'],
        })}
      />,
    );
    expect(mismatchHtml).toContain('MB Bank (MB)');
    expect(mismatchHtml).toContain('Lệch số dư, vui lòng kiểm tra lại');
    expect(mismatchHtml).toContain('data-testid="bank-balance-mismatch-alert"');
    expect(mismatchHtml).toContain('role="alert"');
    expect(mismatchHtml).toContain('data-testid="bank-pdf-warnings"');

    const enMismatchHtml = renderStatic(
      'en',
      <StatementImportPreview
        data={SAMPLE_PREVIEW()}
        importing={false}
        onImport={() => undefined}
        pdfMeta={SAMPLE_PDF_RESULT({ bankCode: 'ACB', balanceVerified: false, balanceMismatchCount: 1 })}
      />,
    );
    expect(enMismatchHtml).toContain('ACB');
    expect(enMismatchHtml).toContain('Balance mismatch, please double-check');
  });

  it('displays detected bank badge and balance verification badges on StagedStatements cards before human confirmation', () => {
    const stagedPdf: FileStatus = {
      id: FILE_UUID,
      filename: 'sao-ke-tcb.pdf',
      contentType: 'application/pdf',
      status: 'staged',
      error: null,
      proposalId: null,
      proposalStatus: null,
      voided: false,
      version: 1,
      canReextract: true,
      createdAt: '2026-10-20T01:00:00.000Z',
      statement: {
        state: 'staged',
        bankAccount: '1121.TCB',
        accountMask: '*******9876',
        filename: 'sao-ke-tcb.pdf',
        lines: 2,
        newLines: 2,
        duplicateLines: 0,
        conflictLines: 0,
        feed: null,
        skippedRows: [],
        skippedRowCount: 0,
        bankCode: 'TCB',
        balanceVerified: false,
        balanceMismatchCount: 1,
        from: '2026-09-01',
        to: '2026-09-02',
        totalIn: '2000000',
        totalOut: '500000',
        decidedBy: null,
        origin: { channel: 'upload', by: 'An', from: null },
        entity: { id: ENTITY_UUID, name: 'Công ty Mẫu' },
      },
    };
    testState.queryClient.setQueryData(['files', 'staged', { limit: STAGED_STATEMENTS_LIMIT }], [stagedPdf]);
    const html = renderStatic('vi', <StagedStatements canDecide={true} refetchMs={false} />);
    expect(html).toContain('data-testid="staged-bank-badge"');
    expect(html).toContain('Techcombank (TCB)');
    expect(html).toContain('data-testid="staged-balance-verification-badge"');
    expect(html).toContain('Lệch số dư, vui lòng kiểm tra lại');
    expect(html).toContain('data-testid="staged-balance-mismatch"');
  });
});

describe('Wave 7B-2B interactive PDF Bank Upload + 1-Click GNT Auto-Prefill (mounted DOM)', () => {
  const dom = createScopedDomHarness();
  let root: ReturnType<typeof createRoot> | null = null;
  let container: FakeDomNode;

  beforeEach(() => {
    container = dom.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
    testState.queryClient.clear();
    testState.uploadCalls = [];
    testState.parsePdfCalls = [];
    testState.bankImportCalls = [];
    testState.gntParseCalls = [];
    testState.gntRecordCalls = [];
    testState.nextPdfResult = null;
    testState.nextPreviewData = null;
    testState.nextFctReport = null;
    testState.nextGntResult = null;
    testState.gntParseGate = null;
    setActiveLocale('vi');
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    await dom.teardownScopedDom();
  });

  it('uploads a PDF bank statement, displays detected bank + Khớp số dư badge, and NEVER auto-imports before human click', async () => {
    testState.nextPdfResult = SAMPLE_PDF_RESULT({ bankCode: 'VCB', balanceVerified: true });
    testState.nextPreviewData = SAMPLE_PREVIEW();

    root = createRoot(container as unknown as Element);
    await act(async () => {
      root?.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <StatementImport bankAccount="1121.VCB" slug="acme" onImported={() => undefined} />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    const input = container.querySelector('[data-testid="bank-statement-file-input"]');
    expect(input).not.toBeNull();
    const pdfFile = new File(['%PDF-1.7 sample'], 'sao-ke-vcb.pdf', { type: 'application/pdf' });
    (input as unknown as { files: File[] }).files = [pdfFile];

    await act(async () => {
      input?.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });

    await waitUntil(
      () => container.querySelector('[data-testid="bank-detected-badge"]') !== null,
      'PDF detected bank badge to render',
    );

    expect(testState.uploadCalls).toEqual([{ filename: 'sao-ke-vcb.pdf', purpose: 'document', slug: 'acme' }]);
    expect(testState.parsePdfCalls).toEqual([{ fileId: FILE_UUID, legalEntityId: ENTITY_UUID }]);
    expect(container.querySelector('[data-testid="bank-detected-badge"]')?.textContent).toContain('Vietcombank (VCB)');
    expect(container.querySelector('[data-testid="bank-balance-verification-badge"]')?.textContent).toContain('Khớp số dư');
    // Must NEVER auto-import without explicit human confirmation.
    expect(testState.bankImportCalls).toHaveLength(0);
  });

  it('prefills the tax receipt form from GNT XML/PDF with VND amount, subcode 1052/2862, warnings, and NEVER auto-submits', async () => {
    testState.nextGntResult = SAMPLE_GNT_RESULT({
      sourceFormat: 'pdf_text',
      receiptNumber: 'GNT-CIT-2026-99',
      paymentDate: '2026-10-21',
      amount: '25000000',
      subcode: '1052',
      taxType: 'cit',
      suggestedReturnKind: 'cit_03_tndn',
      taxPeriod: '2026-Q3',
      items: [
        {
          subcode: '1052',
          taxType: 'cit',
          taxTypeLabel: 'Thuế TNDN',
          suggestedReturnKind: 'cit_03_tndn',
          chapterCode: '754',
          taxPeriod: '2026-Q3',
          amount: '23000000',
          description: null,
        },
        {
          subcode: '2862',
          taxType: 'business_license',
          taxTypeLabel: 'Lệ phí môn bài bậc 1',
          suggestedReturnKind: null,
          chapterCode: '754',
          taxPeriod: '2026',
          amount: '2000000',
          description: null,
        },
      ],
      confidence: 'medium',
      warnings: ['Có nhiều tiểu mục trên cùng một Giấy nộp tiền'],
    });

    root = createRoot(container as unknown as Element);
    await act(async () => {
      root?.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <TaxFilingReceiptsPanel
              receiptsData={EMPTY_RECEIPTS_DATA}
              month="2026-10"
              legalEntityId={ENTITY_UUID}
              slug="acme"
              canFile={true}
              today={new Date(2026, 9, 22)}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    const gntButton = container.querySelector('[data-testid="gnt-prefill-button"]');
    expect(gntButton?.textContent).toContain('Tải Giấy nộp tiền (XML/PDF) tự điền');

    const gntInput = container.querySelector('[data-testid="gnt-prefill-file-input"]');
    expect(gntInput).not.toBeNull();
    const gntFile = new File(['%PDF-1.7 gnt'], 'gnt-cit-q3.pdf', { type: 'application/pdf' });
    (gntInput as unknown as { files: File[] }).files = [gntFile];

    await act(async () => {
      gntInput?.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });

    await waitUntil(
      () => container.querySelector('[data-testid="gnt-prefill-summary"]') !== null,
      'GNT prefill summary to render',
    );

    expect(testState.uploadCalls).toEqual([{ filename: 'gnt-cit-q3.pdf', purpose: 'document', slug: 'acme' }]);
    expect(testState.gntParseCalls).toEqual([{ fileId: FILE_UUID, legalEntityId: ENTITY_UUID }]);
    // Prefilled human-reviewable inputs:
    expect(container.querySelector('[data-testid="receipt-number-input"]')?.value).toBe('GNT-CIT-2026-99');
    expect(container.querySelector('[data-testid="receipt-period-input"]')?.value).toBe('2026-Q3');
    expect(container.querySelector('[data-testid="receipt-return-kind"]')?.value).toBe('cit_03_tndn');
    expect(container.querySelector('[data-testid="gnt-prefill-amount"]')?.textContent).toContain('25.000.000');
    expect(container.querySelector('[data-testid="gnt-prefill-subcode"]')?.textContent).toContain('1052');
    expect(container.querySelector('[data-testid="gnt-prefill-subcode"]')?.textContent).toContain('Thuế TNDN');
    expect(container.querySelector('[data-testid="gnt-prefill-items"]')?.textContent).toContain('2862');
    expect(container.querySelector('[data-testid="gnt-prefill-items"]')?.textContent).toContain('Lệ phí môn bài');
    expect(container.querySelector('[data-testid="gnt-prefill-warnings"]')?.textContent).toContain(
      'Có nhiều tiểu mục trên cùng một Giấy nộp tiền',
    );
    // CRITICAL: Never auto-submits!
    expect(testState.gntRecordCalls).toHaveLength(0);
    // Zero internal UUIDs exposed in the summary text.
    expect(container.querySelector('[data-testid="gnt-prefill-summary"]')?.textContent).not.toContain(FILE_UUID);
    expect(container.querySelector('[data-testid="gnt-prefill-summary"]')?.textContent).not.toContain(ENTITY_UUID);

    // 360px wrapping badge/button classes present on GNT controls.
    expect(gntButton?.getAttribute('class') ?? '').toContain('h-auto');
    expect(gntButton?.getAttribute('class') ?? '').toContain('py-2');
    expect(container.querySelector('[data-testid="gnt-prefill-source-badge"]')?.getAttribute('class') ?? '').toContain('h-auto');
    expect(container.querySelector('[data-testid="gnt-prefill-source-badge"]')?.getAttribute('class') ?? '').toContain('leading-snug');

    // Switching month MUST reset gntParsed, receiptNumber, submittedOn, and receiptPeriod (#11045).
    await act(async () => {
      root?.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <TaxFilingReceiptsPanel
              receiptsData={EMPTY_RECEIPTS_DATA}
              month="2026-11"
              legalEntityId={ENTITY_UUID}
              slug="acme"
              canFile={true}
              today={new Date(2026, 9, 22)}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    expect(container.querySelector('[data-testid="gnt-prefill-summary"]')).toBeNull();
    expect(container.querySelector('[data-testid="receipt-number-input"]')?.value).toBe('');
    expect(container.querySelector('[data-testid="receipt-period-input"]')?.value).toBe('2026-11');

    // Prefill again, then switch legalEntityId -> MUST also reset all GNT fields (#11045).
    const gntInput2 = container.querySelector('[data-testid="gnt-prefill-file-input"]');
    (gntInput2 as unknown as { files: File[] }).files = [gntFile];
    await act(async () => {
      gntInput2?.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });
    await waitUntil(
      () => container.querySelector('[data-testid="gnt-prefill-summary"]') !== null,
      'GNT prefill summary to re-render before entity switch',
    );
    expect(container.querySelector('[data-testid="receipt-number-input"]')?.value).toBe('GNT-CIT-2026-99');

    await act(async () => {
      root?.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <TaxFilingReceiptsPanel
              receiptsData={EMPTY_RECEIPTS_DATA}
              month="2026-11"
              legalEntityId="0190a000-0000-7000-8000-0000000000e2"
              slug="acme"
              canFile={true}
              today={new Date(2026, 9, 22)}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });
    expect(container.querySelector('[data-testid="gnt-prefill-summary"]')).toBeNull();
    expect(container.querySelector('[data-testid="receipt-number-input"]')?.value).toBe('');
  });

  it('drops an in-flight GNT parse when the user picks a newer file by hand (#10993)', async () => {
    let releaseParse: () => void = () => undefined;
    testState.gntParseGate = new Promise<void>((resolve) => {
      releaseParse = resolve;
    });
    testState.nextGntResult = SAMPLE_GNT_RESULT({ receiptNumber: 'GNT-STALE-A', taxPeriod: '2026-Q3' });

    root = createRoot(container as unknown as Element);
    await act(async () => {
      root?.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <TaxFilingReceiptsPanel
              receiptsData={EMPTY_RECEIPTS_DATA}
              month="2026-10"
              legalEntityId={ENTITY_UUID}
              slug="acme"
              canFile={true}
              today={new Date(2026, 9, 22)}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    // File A goes to the auto-prefill control and its parse stays in flight.
    const gntInput = container.querySelector('[data-testid="gnt-prefill-file-input"]');
    (gntInput as unknown as { files: File[] }).files = [
      new File(['%PDF-1.7 a'], 'gnt-a.pdf', { type: 'application/pdf' }),
    ];
    await act(async () => {
      gntInput?.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });
    await waitUntil(() => testState.gntParseCalls.length === 1, 'GNT parse of file A to start');
    expect(container.querySelector('[data-testid="gnt-prefill-loading"]')).not.toBeNull();

    // File B is picked by hand: the parse of A is canceled at once.
    const manualInput = container.querySelector('[data-testid="receipt-file-input"]');
    (manualInput as unknown as { files: File[] }).files = [
      new File(['<gnt>b</gnt>'], 'manual-b.xml', { type: 'application/xml' }),
    ];
    await act(async () => {
      manualInput?.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="gnt-prefill-loading"]')).toBeNull();

    // The slower parse of A now completes and must change nothing.
    await act(async () => {
      releaseParse();
      await flushAsync();
    });
    expect(container.querySelector('[data-testid="gnt-prefill-summary"]')).toBeNull();
    expect(container.querySelector('[data-testid="receipt-number-input"]')?.value).toBe('');
    expect(container.querySelector('[data-testid="receipt-period-input"]')?.value).toBe('2026-10');

    // Submitting records file B, not file A.
    await waitUntil(
      () => container.querySelector('[data-testid="receipt-sha256-preview"]') !== null,
      'the hash of file B',
    );
    await act(async () => {
      container
        .querySelector('[data-testid="receipt-upload-form"]')
        ?.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await waitUntil(() => testState.gntRecordCalls.length === 1, 'the receipt to be recorded');
    expect(testState.gntRecordCalls[0]).toMatchObject({
      fileName: 'manual-b.xml',
      contentType: 'application/xml',
      period: '2026-10',
      receiptNumber: null,
    });
  });

  it('resets unmodified GNT-prefilled fields to defaults when picking file B by hand in month-end hub (#11972)', async () => {
    testState.nextGntResult = SAMPLE_GNT_RESULT({
      receiptNumber: 'GNT-CIT-A',
      paymentDate: '2026-10-15',
      suggestedReturnKind: 'cit_03_tndn',
      taxPeriod: '2026-Q3',
    });

    root = createRoot(container as unknown as Element);
    await act(async () => {
      root?.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <TaxFilingReceiptsPanel
              receiptsData={EMPTY_RECEIPTS_DATA}
              month="2026-10"
              legalEntityId={ENTITY_UUID}
              slug="acme"
              canFile={true}
              today={new Date('2026-10-22T12:00:00Z')}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    const gntInput = container.querySelector('[data-testid="gnt-prefill-file-input"]');
    (gntInput as unknown as { files: File[] }).files = [
      new File(['%PDF-1.7 a'], 'gnt-a.pdf', { type: 'application/pdf' }),
    ];
    await act(async () => {
      gntInput?.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });
    await waitUntil(
      () => container.querySelector('[data-testid="gnt-prefill-summary"]') !== null,
      'GNT prefill of file A to complete',
    );
    expect(container.querySelector('[data-testid="receipt-number-input"]')?.value).toBe('GNT-CIT-A');
    expect(container.querySelector('[data-testid="receipt-submitted-on"]')?.value).toBe('15/10/2026');
    expect(container.querySelector('[data-testid="receipt-return-kind"]')?.value).toBe('cit_03_tndn');
    expect(container.querySelector('[data-testid="receipt-period-input"]')?.value).toBe('2026-Q3');

    const manualInput = container.querySelector('[data-testid="receipt-file-input"]');
    (manualInput as unknown as { files: File[] }).files = [
      new File(['<gnt>b</gnt>'], 'manual-b.xml', { type: 'application/xml' }),
    ];
    await act(async () => {
      manualInput?.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });

    expect(container.querySelector('[data-testid="gnt-prefill-summary"]')).toBeNull();
    expect(container.querySelector('[data-testid="receipt-number-input"]')?.value).toBe('');
    expect(container.querySelector('[data-testid="receipt-submitted-on"]')?.value).toBe('22/10/2026');
    expect(container.querySelector('[data-testid="receipt-return-kind"]')?.value).toBe('vat_01_gtgt');
    expect(container.querySelector('[data-testid="receipt-period-input"]')?.value).toBe('2026-10');

    await waitUntil(
      () => container.querySelector('[data-testid="receipt-sha256-preview"]') !== null,
      'the hash of manual file B',
    );
    await act(async () => {
      container
        .querySelector('[data-testid="receipt-upload-form"]')
        ?.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await waitUntil(() => testState.gntRecordCalls.length === 1, 'manual file B to be recorded');
    expect(testState.gntRecordCalls[0]).toMatchObject({
      fileName: 'manual-b.xml',
      receiptNumber: null,
      submittedOn: '2026-10-22',
      returnKind: 'vat_01_gtgt',
      period: '2026-10',
    });
  });

  it('preserves user-edited fields while resetting untouched GNT-prefilled fields on manual pick in month-end hub (#11972)', async () => {
    testState.nextGntResult = SAMPLE_GNT_RESULT({
      receiptNumber: 'GNT-CIT-A',
      paymentDate: '2026-10-15',
      suggestedReturnKind: 'cit_03_tndn',
      taxPeriod: '2026-Q3',
    });

    root = createRoot(container as unknown as Element);
    await act(async () => {
      root?.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <TaxFilingReceiptsPanel
              receiptsData={EMPTY_RECEIPTS_DATA}
              month="2026-10"
              legalEntityId={ENTITY_UUID}
              slug="acme"
              canFile={true}
              today={new Date('2026-10-22T12:00:00Z')}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    // Pass 1: edit receiptNumber & submittedOn, leave returnKind & receiptPeriod untouched.
    const gntInput = container.querySelector('[data-testid="gnt-prefill-file-input"]');
    (gntInput as unknown as { files: File[] }).files = [
      new File(['%PDF-1.7 a1'], 'gnt-a1.pdf', { type: 'application/pdf' }),
    ];
    await act(async () => {
      gntInput?.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });
    await waitUntil(
      () => container.querySelector('[data-testid="gnt-prefill-summary"]') !== null,
      'first GNT prefill to complete',
    );

    await act(async () => {
      setInputValue(container.querySelector('[data-testid="receipt-number-input"]')!, 'USER-EDIT-77');
      setInputValue(container.querySelector('[data-testid="receipt-submitted-on"]')!, '25/10/2026');
    });

    const manualInput = container.querySelector('[data-testid="receipt-file-input"]');
    (manualInput as unknown as { files: File[] }).files = [
      new File(['<gnt>b1</gnt>'], 'manual-b1.xml', { type: 'application/xml' }),
    ];
    await act(async () => {
      manualInput?.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });

    expect(container.querySelector('[data-testid="gnt-prefill-summary"]')).toBeNull();
    expect(container.querySelector('[data-testid="receipt-number-input"]')?.value).toBe('USER-EDIT-77');
    expect(container.querySelector('[data-testid="receipt-submitted-on"]')?.value).toBe('25/10/2026');
    expect(container.querySelector('[data-testid="receipt-return-kind"]')?.value).toBe('vat_01_gtgt');
    expect(container.querySelector('[data-testid="receipt-period-input"]')?.value).toBe('2026-10');

    // Pass 2: prefill again, edit returnKind & receiptPeriod, leave receiptNumber & submittedOn untouched.
    const gntInput2 = container.querySelector('[data-testid="gnt-prefill-file-input"]');
    (gntInput2 as unknown as { files: File[] }).files = [
      new File(['%PDF-1.7 a2'], 'gnt-a2.pdf', { type: 'application/pdf' }),
    ];
    await act(async () => {
      gntInput2?.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });
    await waitUntil(
      () => container.querySelector('[data-testid="gnt-prefill-summary"]') !== null,
      'second GNT prefill to complete',
    );

    await act(async () => {
      setSelectValue(container.querySelector('[data-testid="receipt-return-kind"]')!, 'pit_05_kk');
      setInputValue(container.querySelector('[data-testid="receipt-period-input"]')!, '2026-09');
    });

    const manualInput2 = container.querySelector('[data-testid="receipt-file-input"]');
    (manualInput2 as unknown as { files: File[] }).files = [
      new File(['<gnt>b2</gnt>'], 'manual-b2.xml', { type: 'application/xml' }),
    ];
    await act(async () => {
      manualInput2?.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });

    expect(container.querySelector('[data-testid="gnt-prefill-summary"]')).toBeNull();
    expect(container.querySelector('[data-testid="receipt-number-input"]')?.value).toBe('');
    expect(container.querySelector('[data-testid="receipt-submitted-on"]')?.value).toBe('22/10/2026');
    expect(container.querySelector('[data-testid="receipt-return-kind"]')?.value).toBe('pit_05_kk');
    expect(container.querySelector('[data-testid="receipt-period-input"]')?.value).toBe('2026-09');

    await waitUntil(
      () => container.querySelector('[data-testid="receipt-sha256-preview"]') !== null,
      'the hash of manual file b2',
    );
    await act(async () => {
      container
        .querySelector('[data-testid="receipt-upload-form"]')
        ?.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await waitUntil(() => testState.gntRecordCalls.length === 1, 'manual file b2 to be recorded');
    expect(testState.gntRecordCalls[0]).toMatchObject({
      fileName: 'manual-b2.xml',
      receiptNumber: null,
      submittedOn: '2026-10-22',
      returnKind: 'pit_05_kk',
      period: '2026-09',
    });
  });

  it('clears stale GNT values on clear-prefill, consecutive partial GNT prefill, and post-submit in month-end hub (#11972)', async () => {
    testState.nextGntResult = SAMPLE_GNT_RESULT({
      receiptNumber: 'GNT-CIT-A',
      paymentDate: '2026-10-15',
      suggestedReturnKind: 'cit_03_tndn',
      taxPeriod: '2026-Q3',
    });

    root = createRoot(container as unknown as Element);
    await act(async () => {
      root?.render(
        <QueryClientProvider client={testState.queryClient}>
          <I18nProvider>
            <TaxFilingReceiptsPanel
              receiptsData={EMPTY_RECEIPTS_DATA}
              month="2026-10"
              legalEntityId={ENTITY_UUID}
              slug="acme"
              canFile={true}
              today={new Date('2026-10-22T12:00:00Z')}
            />
          </I18nProvider>
        </QueryClientProvider>,
      );
    });

    // 1. Prefill A -> edit period only -> Clear prefill keeps edited period and resets unmodified fields.
    const gntInput = container.querySelector('[data-testid="gnt-prefill-file-input"]');
    (gntInput as unknown as { files: File[] }).files = [
      new File(['%PDF-1.7 a'], 'gnt-a.pdf', { type: 'application/pdf' }),
    ];
    await act(async () => {
      gntInput?.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });
    await waitUntil(
      () => container.querySelector('[data-testid="gnt-prefill-summary"]') !== null,
      'GNT prefill A to complete before clear',
    );
    await act(async () => {
      setInputValue(container.querySelector('[data-testid="receipt-period-input"]')!, '2026-08');
    });
    await act(async () => {
      container
        .querySelector('[data-testid="gnt-prefill-clear"]')
        ?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
    expect(container.querySelector('[data-testid="gnt-prefill-summary"]')).toBeNull();
    expect(container.querySelector('[data-testid="receipt-number-input"]')?.value).toBe('');
    expect(container.querySelector('[data-testid="receipt-submitted-on"]')?.value).toBe('22/10/2026');
    expect(container.querySelector('[data-testid="receipt-return-kind"]')?.value).toBe('vat_01_gtgt');
    expect(container.querySelector('[data-testid="receipt-period-input"]')?.value).toBe('2026-08');

    // 2. Prefill A -> consecutive partial prefill B (missing returnKind/period/receiptNumber) clears A's leftovers.
    (gntInput as unknown as { files: File[] }).files = [
      new File(['%PDF-1.7 a2'], 'gnt-a2.pdf', { type: 'application/pdf' }),
    ];
    await act(async () => {
      gntInput?.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });
    await waitUntil(
      () => container.querySelector('[data-testid="gnt-prefill-summary"]') !== null,
      'GNT prefill A2 to complete',
    );
    testState.nextGntResult = SAMPLE_GNT_RESULT({
      receiptNumber: null,
      paymentDate: '2026-10-18',
      suggestedReturnKind: null,
      taxPeriod: null,
    });
    (gntInput as unknown as { files: File[] }).files = [
      new File(['%PDF-1.7 b-partial'], 'gnt-b-partial.pdf', { type: 'application/pdf' }),
    ];
    await act(async () => {
      gntInput?.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });
    await waitUntil(
      () => container.querySelector('[data-testid="receipt-submitted-on"]')?.value === '18/10/2026',
      'partial GNT prefill B to apply paymentDate',
    );
    expect(container.querySelector('[data-testid="receipt-number-input"]')?.value).toBe('');
    expect(container.querySelector('[data-testid="receipt-return-kind"]')?.value).toBe('vat_01_gtgt');
    expect(container.querySelector('[data-testid="receipt-period-input"]')?.value).toBe('2026-10');

    // 3. Submitting resets submittedOn and returnKind back to defaults so the next manual pick starts clean.
    await act(async () => {
      setSelectValue(container.querySelector('[data-testid="receipt-return-kind"]')!, 'cit_03_tndn');
    });
    expect(container.querySelector('[data-testid="receipt-return-kind"]')?.value).toBe('cit_03_tndn');
    await act(async () => {
      container
        .querySelector('[data-testid="receipt-upload-form"]')
        ?.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
    });
    await waitUntil(() => testState.gntRecordCalls.length === 1, 'partial GNT receipt B to be recorded');
    await waitUntil(
      () => container.querySelector('[data-testid="receipt-submitted-on"]')?.value === '22/10/2026',
      'hub submittedOn to reset after record',
    );
    expect(container.querySelector('[data-testid="receipt-return-kind"]')?.value).toBe('vat_01_gtgt');
    expect(container.querySelector('[data-testid="receipt-period-input"]')?.value).toBe('2026-10');
  });

  it('resets unmodified GNT fields and preserves user edits on manual pick in the mounted FCT receipt form (#11972)', async () => {
    testState.nextFctReport = EMPTY_FCT_REPORT;

    const hadLocation = 'location' in globalThis;
    const prevLocation = (globalThis as Record<string, unknown>).location;
    (globalThis as Record<string, unknown>).location = {
      href: 'http://localhost/acme/accounting/fct?tab=filing',
      pathname: '/acme/accounting/fct',
      search: '?tab=filing',
      hash: '',
    };

    try {
      root = createRoot(container as unknown as Element);
      await act(async () => {
        root?.render(
          <QueryClientProvider client={testState.queryClient}>
            <I18nProvider>
              <FctPage />
            </I18nProvider>
          </QueryClientProvider>,
        );
      });

      await waitUntil(
        () => container.querySelector('[data-testid="fct-receipt-upload-form"]') !== null,
        'FCT filing receipt form to render',
      );
      const defaultSubmittedOnText = container.querySelector('[data-testid="fct-receipt-submitted-on"]')?.value ?? '';
      expect(defaultSubmittedOnText).not.toBe('');
      expect(defaultSubmittedOnText).not.toBe('15/03/2025');

      // Case 1: unmodified prefilled fields (including >120-char receiptNumber truncated on apply) return to defaults on manual pick.
      const overlongReceiptNumber = `GNT-FCT-${'9'.repeat(130)}`;
      testState.nextGntResult = SAMPLE_GNT_RESULT({
        receiptNumber: overlongReceiptNumber,
        paymentDate: '2025-03-15',
        suggestedReturnKind: 'fct_01_ntnn',
        taxPeriod: '2026-10',
      });
      const gntInput = container.querySelector('[data-testid="fct-gnt-prefill-file-input"]');
      (gntInput as unknown as { files: File[] }).files = [
        new File(['%PDF-1.7 fct-a'], 'fct-gnt-a.pdf', { type: 'application/pdf' }),
      ];
      await act(async () => {
        gntInput?.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
      });
      await waitUntil(
        () => container.querySelector('[data-testid="fct-gnt-prefill-summary"]') !== null,
        'FCT GNT prefill of file A to complete',
      );
      expect(container.querySelector('[data-testid="fct-receipt-number"]')?.value).toBe(
        overlongReceiptNumber.slice(0, 120),
      );
      expect(container.querySelector('[data-testid="fct-receipt-submitted-on"]')?.value).toBe('15/03/2025');

      const manualInput = container.querySelector('[data-testid="fct-receipt-file-input"]');
      (manualInput as unknown as { files: File[] }).files = [
        new File(['<gnt>fct-b</gnt>'], 'fct-manual-b.xml', { type: 'application/xml' }),
      ];
      await act(async () => {
        manualInput?.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
      });
      expect(container.querySelector('[data-testid="fct-gnt-prefill-summary"]')).toBeNull();
      expect(container.querySelector('[data-testid="fct-receipt-number"]')?.value).toBe('');
      expect(container.querySelector('[data-testid="fct-receipt-submitted-on"]')?.value).toBe(defaultSubmittedOnText);

      // Case 2: user-edited fields stay intact on manual pick and are what gets recorded.
      const gntInput2 = container.querySelector('[data-testid="fct-gnt-prefill-file-input"]');
      (gntInput2 as unknown as { files: File[] }).files = [
        new File(['%PDF-1.7 fct-a2'], 'fct-gnt-a2.pdf', { type: 'application/pdf' }),
      ];
      await act(async () => {
        gntInput2?.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
      });
      await waitUntil(
        () => container.querySelector('[data-testid="fct-gnt-prefill-summary"]') !== null,
        'second FCT GNT prefill to complete',
      );

      await act(async () => {
        setInputValue(container.querySelector('[data-testid="fct-receipt-number"]')!, 'USER-FCT-99');
        setInputValue(container.querySelector('[data-testid="fct-receipt-submitted-on"]')!, '18/03/2025');
      });

      const manualInput2 = container.querySelector('[data-testid="fct-receipt-file-input"]');
      (manualInput2 as unknown as { files: File[] }).files = [
        new File(['<gnt>fct-c</gnt>'], 'fct-manual-c.xml', { type: 'application/xml' }),
      ];
      await act(async () => {
        manualInput2?.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
      });
      expect(container.querySelector('[data-testid="fct-gnt-prefill-summary"]')).toBeNull();
      expect(container.querySelector('[data-testid="fct-receipt-number"]')?.value).toBe('USER-FCT-99');
      expect(container.querySelector('[data-testid="fct-receipt-submitted-on"]')?.value).toBe('18/03/2025');

      await waitUntil(
        () => container.querySelector('[data-testid="fct-receipt-submit"]')?.disabled === false,
        'FCT submit button to enable after hashing manual file C',
      );
      await act(async () => {
        container
          .querySelector('[data-testid="fct-receipt-upload-form"]')
          ?.dispatchEvent({ type: 'submit', bubbles: true, cancelable: true });
      });
      await waitUntil(() => testState.gntRecordCalls.length === 1, 'FCT manual file C to be recorded');
      expect(testState.gntRecordCalls[0]).toMatchObject({
        fileName: 'fct-manual-c.xml',
        returnKind: 'fct_01_ntnn',
        receiptNumber: 'USER-FCT-99',
        submittedOn: '2025-03-18',
      });
      // After recording succeeds, submittedOn also returns to today's default for the next receipt.
      await waitUntil(
        () => container.querySelector('[data-testid="fct-receipt-submitted-on"]')?.value === defaultSubmittedOnText,
        'FCT submittedOn to reset to default after submit',
      );
      expect(container.querySelector('[data-testid="fct-receipt-number"]')?.value).toBe('');
    } finally {
      if (hadLocation) (globalThis as Record<string, unknown>).location = prevLocation;
      else delete (globalThis as Record<string, unknown>).location;
    }
  });

  it('drops an in-flight GNT parse when the control unmounts, as on an FCT tab switch (#10993)', async () => {
    let releaseParse: () => void = () => undefined;
    testState.gntParseGate = new Promise<void>((resolve) => {
      releaseParse = resolve;
    });
    testState.nextGntResult = SAMPLE_GNT_RESULT();
    const onPrefilled = vi.fn();
    const render = (shown: boolean) =>
      act(async () => {
        root?.render(
          <I18nProvider>
            {shown ? (
              <GntReceiptAutoPrefill
                canFile={true}
                slug="acme"
                legalEntityId={ENTITY_UUID}
                parsedResult={null}
                onPrefilled={onPrefilled}
                onClear={() => undefined}
              />
            ) : null}
          </I18nProvider>,
        );
      });

    root = createRoot(container as unknown as Element);
    await render(true);
    const gntInput = container.querySelector('[data-testid="gnt-prefill-file-input"]');
    (gntInput as unknown as { files: File[] }).files = [
      new File(['%PDF-1.7 a'], 'gnt-a.pdf', { type: 'application/pdf' }),
    ];
    await act(async () => {
      gntInput?.dispatchEvent({ type: 'change', bubbles: true, cancelable: true });
    });
    await waitUntil(() => testState.gntParseCalls.length === 1, 'GNT parse to start');

    await render(false);
    await act(async () => {
      releaseParse();
      await flushAsync();
    });
    expect(onPrefilled).not.toHaveBeenCalled();
  });

  it('gives the FCT receipt form the same manual-pick cancellation (#10993)', () => {
    const fctSrc = readFileSync(join(import.meta.dirname, '..', 'src', 'routes', 'fct.tsx'), 'utf8');
    const handler = fctSrc.slice(fctSrc.indexOf('const handleReceiptFileChange'));
    expect(handler.slice(0, handler.indexOf('await '))).toContain('setManualPickCount((n) => n + 1)');
    expect(fctSrc).toContain('resetKey={`${period}:${manualPickCount}`}');
  });

  it('enforces fail-closed RBAC by hiding GNT auto-prefill controls when canFile is false', () => {
    const html = renderStatic(
      'vi',
      <GntReceiptAutoPrefill
        canFile={false}
        slug="acme"
        legalEntityId={ENTITY_UUID}
        parsedResult={null}
        onPrefilled={() => undefined}
        onClear={() => undefined}
      />,
    );
    expect(html).toBe('');

    const viewerPanelHtml = renderStatic(
      'vi',
      <TaxFilingReceiptsPanel
        receiptsData={EMPTY_RECEIPTS_DATA}
        month="2026-10"
        legalEntityId={ENTITY_UUID}
        slug="acme"
        canFile={false}
        today={new Date(2026, 9, 22)}
      />,
    );
    expect(viewerPanelHtml).not.toContain('data-testid="gnt-prefill-button"');
    expect(viewerPanelHtml).not.toContain('data-testid="receipt-upload-form"');
    expect(viewerPanelHtml).toContain('data-testid="receipt-no-permission"');
  });

  it('maintains bilingual vi/en i18n parity, zero em/en dashes, and zero Hoi Ly chat buttons across Wave 7B-2B files', () => {
    expect(Object.keys(viMessages.financeMonthEndHub.receipts.gnt).sort()).toEqual(
      Object.keys(en.financeMonthEndHub.receipts.gnt).sort(),
    );
    expect(Object.keys(viMessages.bank.pdfBankNames).sort()).toEqual(
      Object.keys(en.bank.pdfBankNames).sort(),
    );
    expect(viMessages.commands.finance.bank.statement_parse_pdf).toBeTruthy();
    expect(en.commands.finance.bank.statement_parse_pdf).toBeTruthy();

    const gntComponentSrc = readFileSync(
      join(import.meta.dirname, '..', 'src', 'components', 'tax-receipt-gnt-prefill.tsx'),
      'utf8',
    );
    expect(gntComponentSrc).not.toMatch(/Hỏi Ly|Hoi Ly|Ask Ly/i);
    expect(gntComponentSrc).not.toMatch(/[\u2013\u2014]/);
  });
});
