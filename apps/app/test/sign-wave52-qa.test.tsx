// SPDX-License-Identifier: AGPL-3.0-only
// Consolidated cross-feature regression, confidentiality guards, bilingual VI/EN i18n parity
// (<=140-char copy ratchet), 375px mobile >=44px touch-target / wrapping / XSS, and 100% AI-off
// QA suite for eSign Wave 52 Pillar 1 (Wave 52A-52D: #12960, #12961, #12962, #12963)
// (Wave 53F, Slice 188, #12998).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { enterpriseCheckDigit } from '@ludy/l10n-vn';
import {
  SIGN_OBLIGATION_BATCH_CONFIRM_MAX,
  type SignFolderSummary,
  type SignObligationPendingProposalItem,
} from '@ludy/kernel-contract';
import { act, createElement as h, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import {
  buildBatchConfirmPayload,
  buildBulkReviewRowFromArchiveItem,
  buildBulkReviewRowFromProposal,
  isValidIsoCalendarDate,
  isValidMstDigits,
  mergeReviewRowWithIncoming,
  normalizeTaxCodeDigits,
  parseDecimalMoneyInput,
  prescanPdfPagesDeterministic,
  validateBulkReviewRow,
  validateSelectedBulkReviewRows,
  type BulkReviewRow,
} from '../src/features/sign/bulk-archive-review.ts';
import {
  BULK_ARCHIVE_MAX_FILE_BYTES,
  BULK_ARCHIVE_MAX_FILES,
  isSparseScannedPdfPages,
  partitionBulkArchiveIncomingFiles,
  runBulkArchiveQueue,
  runBulkObligationExtraction,
  saveManualScanObligation,
  validateAndEnqueueDriveArchiveFiles,
  type BulkArchiveQueueItem,
} from '../src/lib/sign-bulk-archive.ts';
import {
  SIGN_PHOTO_MAX_FILES,
  SIGN_PHOTO_MAX_FILE_BYTES,
  SignPhotoBundleError,
  buildA4PdfFromJpegPages,
  bundlePhotosToA4PdfFile,
  computeA4FittedRect,
  detectPhotoMimeFromMagicBytes,
} from '../src/lib/sign-photo-pdf.ts';
import {
  selectScanThumbnailPageNumbers,
  selectScanVisionPageNumbers,
} from '../src/lib/sign-pdf.ts';
import {
  GOOGLE_PICKER_SCOPE,
  GOOGLE_PICKER_SIGN_ARCHIVE_MIME_TYPES,
  tokenIsDriveFileOnly,
} from '../src/lib/google-picker.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const aiState = vi.hoisted(() => ({
  status: 'ready' as 'ready' | 'off' | 'budgetStop',
}));

const pickerConfigState = vi.hoisted(() => ({
  googlePicker: null as { apiKey: string; appId: string; clientId: string } | null,
}));

const batchConfirmMock = vi.hoisted(() => vi.fn());

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open = true, children }: { open?: boolean; children?: ReactNode }) =>
    open ? h('div', { 'data-slot': 'dialog' }, children) : null,
  DialogClose: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
    h(
      'button',
      {
        type: 'button',
        'data-mock': 'dialog-close',
        className: typeof rest.className === 'string' ? rest.className : undefined,
      },
      children,
    ),
  DialogContent: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
    h(
      'div',
      {
        'data-slot': 'dialog-content',
        'data-testid': typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined,
        className: typeof rest.className === 'string' ? rest.className : undefined,
      },
      children,
    ),
  DialogDescription: ({ children, className }: { children?: ReactNode; className?: string }) =>
    h('p', { className }, children),
  DialogFooter: ({ children, className }: { children?: ReactNode; className?: string }) =>
    h('div', { className }, children),
  DialogHeader: ({ children, className }: { children?: ReactNode; className?: string }) =>
    h('div', { className }, children),
  DialogTitle: ({ children, className }: { children?: ReactNode; className?: string }) =>
    h('h2', { className }, children),
}));

vi.mock('@ludy/ui/components/sheet', () => ({
  Sheet: ({ open = false, children }: { open?: boolean; children?: ReactNode }) =>
    open ? h('div', { 'data-slot': 'sheet' }, children) : null,
  SheetContent: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) =>
    h(
      'div',
      {
        'data-slot': 'sheet-content',
        'data-testid': typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined,
        className: typeof rest.className === 'string' ? rest.className : undefined,
      },
      children,
    ),
  SheetHeader: ({ children, className }: { children?: ReactNode; className?: string }) =>
    h('header', { className }, children),
  SheetTitle: ({ children, className }: { children?: ReactNode; className?: string }) =>
    h('h2', { className }, children),
  SheetDescription: ({ children, className }: { children?: ReactNode; className?: string }) =>
    h('p', { className }, children),
}));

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

vi.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({
    status: aiState.status,
    resetAt: null,
    percent: null,
  }),
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({
    modules: ['kernel', 'sign'],
    googlePicker: pickerConfigState.googlePicker,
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
    getCurrentOrg: () => 'demo-org',
    orpc: makeOrpcProxy(),
  };
});

vi.mock('../src/lib/sign-api.ts', () => ({
  uploadSignPdf: vi.fn(),
  downloadSignPdfBytes: vi.fn(),
  importSignFromGoogleDrive: vi.fn(),
  signApi: {
    archiveExternalEnvelope: vi.fn(),
    getEnvelope: vi.fn(),
    getObligation: vi.fn(),
    upsertObligation: vi.fn(),
    extractObligations: vi.fn(),
    batchConfirmObligations: batchConfirmMock,
    listPendingObligationProposals: vi.fn(),
    suggestFolder: vi.fn(),
    setEnvelopeFolder: vi.fn(),
    createFolder: vi.fn(),
  },
}));

vi.mock('../src/lib/toast.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/toast.ts')>()),
  toast: vi.fn(() => 0),
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');

const { BulkArchiveReviewTable } = await import('../src/components/sign/bulk-archive-review-table.tsx');
const { PendingObligationsBanner } = await import('../src/components/sign/pending-obligations-banner.tsx');
const { BulkArchiveExternalDialog } = await import('../src/components/sign/bulk-archive-external-dialog.tsx');

await bootstrapDom.teardownScopedDom();

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const APP_SRC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
const XSS = '<script>alert(1)</script>';
const LONG_TITLE = `SuperLongUnbrokenContractTitle2026SuperLongUnbrokenContractTitle2026 ${XSS}`;
const LONG_FILE_NAME = `SuperLongUnbrokenScannedContract2026SuperLongUnbrokenScannedContract2026_${XSS}.pdf`;

// Compute checksum-valid synthetic MSTs dynamically so no literal checksum-valid MST appears in source.
function makeValidMst(prefix9: string): string {
  return `${prefix9}${String(enterpriseCheckDigit(prefix9))}`;
}

const ORG_MST = makeValidMst('990000011');
const COUNTERPARTY_MST = makeValidMst('990000022');
const COUNTERPARTY_BRANCH_MST = `${COUNTERPARTY_MST}-001`;
const OTHER_MST = makeValidMst('990000033');

// Minimal valid synthetic JPEG header with SOF0 (100x80, 3 RGB components).
function makeSyntheticJpegBytes(width = 100, height = 80): Uint8Array {
  return new Uint8Array([
    0xff, 0xd8, // SOI
    0xff, 0xc0, // SOF0
    0x00, 0x11, // length = 17
    0x08, // precision
    (height >> 8) & 0xff,
    height & 0xff,
    (width >> 8) & 0xff,
    width & 0xff,
    0x03, // 3 components (RGB/YCbCr)
    0x01, 0x11, 0x00,
    0x02, 0x11, 0x00,
    0x03, 0x11, 0x00,
    0xff, 0xd9, // EOI
  ]);
}

function makeSyntheticPngBytes(): Uint8Array {
  return new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
}

function makeSyntheticWebpBytes(): Uint8Array {
  return new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]);
}

function renderLocaleStrict(element: ReactElement, locale: 'vi' | 'en' = 'vi'): string {
  const intlErrors: string[] = [];
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const html = renderToStaticMarkup(
    h(
      QueryClientProvider,
      { client: qc },
      h(IntlProvider, {
        locale,
        messages: catalog(locale),
        timeZone: 'Asia/Ho_Chi_Minh',
        onError: (err) => {
          intlErrors.push(err.message);
        },
        children: element,
      }),
    ),
  );
  expect(intlErrors, `Unexpected use-intl errors in locale=${locale}`).toEqual([]);
  return html;
}

function openingTag(html: string, testId: string): string {
  const tag = (html.match(/<[a-z][^>]*>/g) ?? []).find((candidate) =>
    candidate.includes(`data-testid="${testId}"`),
  );
  if (!tag) throw new Error(`Element not rendered: ${testId}`);
  return tag;
}

function readNestedValue(root: unknown, dotPath: string): unknown {
  let cursor: unknown = root;
  for (const segment of dotPath.split('.')) {
    if (!cursor || typeof cursor !== 'object' || !Object.hasOwn(cursor, segment)) {
      throw new Error(`Missing i18n path: ${dotPath} (stopped at ${segment})`);
    }
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  return cursor;
}

function readNestedRecord(root: unknown, dotPath: string): Record<string, unknown> {
  const val = readNestedValue(root, dotPath);
  if (!val || typeof val !== 'object') {
    throw new Error(`Expected object at i18n subtree path: ${dotPath}`);
  }
  return val as Record<string, unknown>;
}

function flattenLeaves(obj: Record<string, unknown>, prefix = ''): Record<string, string> {
  const out = Object.create(null) as Record<string, string>;
  for (const [key, val] of Object.entries(obj)) {
    const nextKey = prefix ? `${prefix}.${key}` : key;
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      Object.assign(out, flattenLeaves(val as Record<string, unknown>, nextKey));
    } else if (typeof val === 'string') {
      out[nextKey] = val;
    } else {
      throw new Error(`Unexpected non-string i18n leaf at ${nextKey}`);
    }
  }
  return out;
}

function extractIcuPlaceholders(message: string): string[] {
  const matches = [...message.matchAll(/\{\s*([a-zA-Z0-9_]+)\s*(?=[},])/g)].map((m) => m[1] ?? '');
  return [...new Set(matches)].sort();
}

function makeReviewRow(overrides: Partial<BulkReviewRow> = {}): BulkReviewRow {
  return {
    envelopeId: '11111111-1111-4111-8111-111111111111',
    title: 'Hợp đồng thuê văn phòng 2026',
    counterpartyName: 'Công ty TNHH An Khang',
    counterpartyTaxCode: COUNTERPARTY_MST,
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
        quoteExcerpt: `MST: ${COUNTERPARTY_MST} - Công ty TNHH An Khang`,
      },
    ],
    obligations: [
      {
        id: 'obl-1',
        title: 'Thanh toán đợt 1 trong 15 ngày',
        dueDate: '2026-01-15',
        status: 'pending',
        pageNumber: 2,
        quoteExcerpt: 'Thanh toán đợt 1 trong 15 ngày kể từ ngày ký.',
        proposedByAi: true,
      },
    ],
    confirmed: false,
    editedFields: [],
    ...overrides,
  };
}

function makePendingProposalItem(
  envelopeId = '22222222-2222-4222-8222-222222222222',
  title = 'Hợp đồng cung cấp dịch vụ 2026',
): SignObligationPendingProposalItem {
  return {
    envelope: {
      id: envelopeId,
      title,
      status: 'completed',
      routingMode: 'parallel',
      sourceKind: 'external_archived',
      sourceId: null,
      sourceFileId: 'file-1',
      inspectStatus: 'passed',
      sealStatus: null,
      certificateCode: null,
      pageCount: 3,
      version: 1,
      createdBy: 'user-1',
      folderId: null,
      folderName: null,
      expiresAt: null,
      sentAt: null,
      completedAt: '2026-12-20T04:00:00.000Z',
      voidedAt: null,
      expiredAt: null,
      createdAt: '2026-12-20T04:00:00.000Z',
      updatedAt: '2026-12-20T04:00:00.000Z',
      signerSummary: { total: 0, signed: 0, waitingForMe: false },
      recipients: [],
    },
    obligation: {
      envelopeId,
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
        counterpartyName: 'Công ty Cổ phần Minh Anh',
        counterpartyTaxCode: COUNTERPARTY_MST,
        effectiveDate: '2026-01-01',
        expiryDate: '2026-12-31',
        renewalNoticeDays: 30,
        autoRenew: true,
        contractValue: '250000000.50',
        currency: 'VND',
        obligations: [
          {
            id: 'prop-obl-1',
            title: 'Bàn giao nghiệm thu quý 4',
            dueDate: '2026-12-15',
            status: 'pending',
            pageNumber: 2,
            quoteExcerpt: 'Nghiệm thu hoàn thành trước 15/12/2026.',
            proposedByAi: true,
          },
        ],
        citations: [
          {
            field: 'counterpartyTaxCode',
            pageNumber: 1,
            quoteExcerpt: `Mã số thuế: ${COUNTERPARTY_MST}`,
          },
        ],
        depositProposal: null,
      },
      promptVersion: 'v1',
      confirmedBy: null,
      confirmedAt: null,
      supersededAt: null,
      supersededByEnvelopeId: null,
      updatedAt: '2026-12-20T04:05:00.000Z',
    },
  } as unknown as SignObligationPendingProposalItem;
}

function makeArchivedQueueItem(overrides: Partial<BulkArchiveQueueItem> = {}): BulkArchiveQueueItem {
  return {
    id: 'q-1',
    source: 'local',
    file: new File(['%PDF-1.4\n'], 'hop-dong-dich-vu.pdf', { type: 'application/pdf' }),
    driveFileId: null,
    importedFileId: null,
    fileName: 'hop-dong-dich-vu.pdf',
    sizeBytes: 2048,
    title: 'Hợp đồng dịch vụ 2026',
    signedDate: '2026-01-05',
    status: 'archived',
    errorMessage: null,
    envelopeId: '33333333-3333-4333-8333-333333333333',
    inspectStatus: 'passed',
    extractStatus: 'idle',
    extractCount: 0,
    extractedExpiryDate: null,
    extractNote: null,
    ...overrides,
  };
}

const domHarness = createScopedDomHarness();

beforeEach(() => {
  aiState.status = 'ready';
  pickerConfigState.googlePicker = null;
  batchConfirmMock.mockReset();
});

afterEach(async () => {
  await domHarness.teardownScopedDom();
});

function mount(element: ReactElement, locale: 'vi' | 'en' = 'vi') {
  const body = domHarness.installScopedDom();
  const container = new FakeDomNode(1, 'div');
  body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  domHarness.setMountedRoot(root);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const render = (next: ReactElement) => {
    act(() => {
      root.render(
        h(
          QueryClientProvider,
          { client: qc },
          h(IntlProvider, {
            locale,
            messages: catalog(locale),
            timeZone: 'Asia/Ho_Chi_Minh',
            children: next,
          }),
        ),
      );
    });
  };
  render(element);
  const find = (testId: string) => container.querySelector(`[data-testid="${testId}"]`);
  const click = async (testId: string) => {
    const node = find(testId);
    expect(node, `Missing ${testId}`).not.toBeNull();
    await act(async () => {
      node?.focus();
      node?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });
  };
  return { body, render, find, click };
}

describe('Wave 53F QA (1): Wave 52A (#12960) Structured MST Validation & Decimal batch_confirm Payload (#12998)', () => {
  it('validates 10/13-digit MST, enforces decimal.js money strings without dot-thousands ambiguity, and caps batch_confirm at 20', () => {
    expect(normalizeTaxCodeDigits(` ${COUNTERPARTY_BRANCH_MST} `)).toBe(`${COUNTERPARTY_MST}001`);
    expect(isValidMstDigits(COUNTERPARTY_MST)).toBe(true);
    expect(isValidMstDigits(COUNTERPARTY_BRANCH_MST)).toBe(true);
    expect(isValidMstDigits('123456789')).toBe(false);
    expect(isValidMstDigits('12345678901')).toBe(false);
    expect(isValidMstDigits('ABCDEFGHIJ')).toBe(false);

    // Plain decimal strings pass via decimal.js; dot-grouped thousands must be rejected so "50.000" never becomes 50.
    expect(parseDecimalMoneyInput('120000000')).toBe('120000000');
    expect(parseDecimalMoneyInput('12500.5500')).toBe('12500.55');
    expect(parseDecimalMoneyInput('0')).toBe('0');
    expect(parseDecimalMoneyInput('50.000')).toBeNull();
    expect(parseDecimalMoneyInput('120.000.000')).toBeNull();
    expect(parseDecimalMoneyInput('-100')).toBeNull();
    expect(parseDecimalMoneyInput('12.12345')).toBeNull();

    expect(isValidIsoCalendarDate('2026-02-28')).toBe(true);
    expect(isValidIsoCalendarDate('2026-02-29')).toBe(false);

    const invalidRow = makeReviewRow({
      envelopeId: 'env-bad',
      counterpartyTaxCode: '12345',
      contractValue: '50.000',
      effectiveDate: '2026-12-31',
      expiryDate: '2026-01-01',
      renewalNoticeDays: '400',
    });
    expect(validateBulkReviewRow(invalidRow)).toEqual({
      counterpartyTaxCode: 'invalid_mst',
      contractValue: 'invalid_value',
      expiryDate: 'expiry_before_effective',
      renewalNoticeDays: 'invalid_notice_days',
    });

    // Unselected or already-confirmed rows do not block validation or appear in batch_confirm payload.
    const unselectedInvalid = makeReviewRow({
      envelopeId: 'env-unselected',
      selected: false,
      counterpartyTaxCode: 'BAD',
    });
    const confirmedRow = makeReviewRow({
      envelopeId: 'env-confirmed',
      selected: true,
      confirmed: true,
    });
    const validRow = makeReviewRow({
      envelopeId: 'env-ok',
      counterpartyTaxCode: COUNTERPARTY_BRANCH_MST,
      contractValue: '250000000.2500',
      currency: 'usd',
      renewalNoticeDays: '45',
    });
    const validation = validateSelectedBulkReviewRows([unselectedInvalid, confirmedRow, validRow]);
    expect(validation.hasAnyError).toBe(false);
    expect(validation.selectedCount).toBe(1);

    const payload = buildBatchConfirmPayload([validRow, validRow, unselectedInvalid, confirmedRow]);
    expect(payload).toHaveLength(1);
    expect(payload[0]).toMatchObject({
      envelopeId: 'env-ok',
      counterpartyTaxCode: `${COUNTERPARTY_MST}001`,
      contractValue: '250000000.25',
      currency: 'USD',
      renewalNoticeDays: 45,
      autoRenew: true,
    });

    // Hard cap at SIGN_OBLIGATION_BATCH_CONFIRM_MAX (20) items.
    const manyRows = Array.from({ length: SIGN_OBLIGATION_BATCH_CONFIRM_MAX + 5 }, (_, idx) =>
      makeReviewRow({ envelopeId: `env-cap-${idx}` }),
    );
    expect(buildBatchConfirmPayload(manyRows)).toHaveLength(SIGN_OBLIGATION_BATCH_CONFIRM_MAX);
  });
});

describe('Wave 53F QA (2): Wave 52B (#12961) 1-Screen Review Table, Renewal Radar Banner & AI-Off Prescan (#12998)', () => {
  it('pre-scans PDF text deterministically with Bên B MST priority, VN/ISO dates, VND/USD amounts, and auto-renew negation', () => {
    const pages = [
      {
        page: 1,
        text: [
          `Bên A: Công ty TNHH Chủ Nhà, Mã số thuế: ${ORG_MST}`,
          `Bên B: Công ty Cổ phần Đối Tác Sao Việt MST: ${COUNTERPARTY_BRANCH_MST} Địa chỉ: TP.HCM`,
          'Có hiệu lực từ ngày 01 tháng 01 năm 2026 đến ngày 31/12/2026.',
          'Tổng giá trị hợp đồng: 120,5 triệu đồng.',
          'Thông báo trước 30 ngày. Hợp đồng không tự động gia hạn.',
        ].join('\n'),
      },
    ];
    const prescan = prescanPdfPagesDeterministic(pages);
    expect(prescan).toEqual({
      counterpartyName: 'Công ty Cổ phần Đối Tác Sao Việt',
      counterpartyTaxCode: `${COUNTERPARTY_MST}001`,
      contractValue: '120500000',
      currency: 'VND',
      effectiveDate: '2026-01-01',
      expiryDate: '2026-12-31',
      renewalNoticeDays: 30,
      autoRenew: false,
      matchedAny: true,
    });

    // Only Bên A MST present -> never misassign org's own MST to counterparty.
    const onlyBenA = prescanPdfPagesDeterministic([
      { page: 1, text: `Bên A: Công ty TNHH A, MST: ${ORG_MST}. Tổng giá trị: 5000 AUD.` },
    ]);
    expect(onlyBenA.counterpartyTaxCode).toBeNull();
    // Unsupported trailing currency (AUD) must stay null rather than silently defaulting to VND.
    expect(onlyBenA.contractValue).toBeNull();

    // Preserves dirty user-edited cells when merging incoming AI proposal rows.
    const existing = makeReviewRow({
      envelopeId: 'env-merge',
      counterpartyName: 'Tên người dùng đã sửa',
      editedFields: ['counterpartyName'],
      proposedByAi: false,
      deterministicPrefill: true,
      citations: [],
    });
    const incoming = buildBulkReviewRowFromArchiveItem({
      item: makeArchivedQueueItem({
        envelopeId: 'env-merge',
        extractStatus: 'extracted',
        extractedProposal: {
          counterpartyName: 'AI Tên Cũ',
          counterpartyTaxCode: OTHER_MST,
          expiryDate: '2027-06-30',
          currency: 'VND',
          obligations: [],
          citations: [{ field: 'expiryDate', pageNumber: 1, quoteExcerpt: 'Hết hạn 30/06/2027' }],
        },
      }),
      defaultSignedDate: '2026-01-05',
    })!;
    const merged = mergeReviewRowWithIncoming(existing, incoming);
    expect(merged.counterpartyName).toBe('Tên người dùng đã sửa');
    expect(merged.counterpartyTaxCode).toBe(OTHER_MST);
    expect(merged.expiryDate).toBe('2027-06-30');
    expect(merged.citations).toHaveLength(1);
  });

  it('renders BulkArchiveReviewTable in AI-off mode, blocks invalid confirms, and submits valid batch payload', async () => {
    const onConfirmSelected = vi.fn();
    const validRow = makeReviewRow({
      envelopeId: 'env-r1',
      proposedByAi: false,
      deterministicPrefill: true,
      citations: [],
      obligations: [],
    });
    const { find, click, render } = mount(
      h(BulkArchiveReviewTable, {
        rows: [validRow],
        onChangeRow: vi.fn(),
        onToggleAll: vi.fn(),
        onConfirmSelected,
        aiOffFallback: true,
      }),
    );

    expect(find('sign-bulk-review-ai-off-notice')).not.toBeNull();
    expect(find('sign-bulk-review-deterministic-badge-env-r1')).not.toBeNull();
    await click('sign-bulk-review-confirm-btn');
    expect(onConfirmSelected).toHaveBeenCalledTimes(1);
    expect(onConfirmSelected.mock.calls[0]?.[0]).toHaveLength(1);

    // Invalid MST shows inline error + summary alert and disables confirm button.
    render(
      h(BulkArchiveReviewTable, {
        rows: [makeReviewRow({ envelopeId: 'env-r1', counterpartyTaxCode: '999' })],
        onChangeRow: vi.fn(),
        onToggleAll: vi.fn(),
        onConfirmSelected,
      }),
    );
    expect(find('sign-bulk-review-validation-error')).not.toBeNull();
    expect(find('sign-bulk-review-mst-error-env-r1')).not.toBeNull();
    expect(find('sign-bulk-review-confirm-btn')?.getAttribute('disabled')).not.toBeNull();
  });

  it('opens PendingObligationsBanner drawer, hides when empty or read-only, and calls batchConfirmObligations', async () => {
    const proposal = makePendingProposalItem();
    batchConfirmMock.mockResolvedValue({ confirmedCount: 1, items: [] });

    const { find, click, render } = mount(
      h(PendingObligationsBanner, {
        items: [proposal],
        totalCount: 1,
        canWriteSign: true,
      }),
    );

    expect(find('sign-radar-pending-banner')).not.toBeNull();
    expect(find('sign-radar-pending-drawer')).toBeNull();

    await click('sign-radar-pending-open-btn');
    expect(find('sign-radar-pending-drawer')).not.toBeNull();
    expect(find(`sign-bulk-review-row-${proposal.envelope.id}`)).not.toBeNull();

    await click('sign-bulk-review-confirm-btn');
    expect(batchConfirmMock).toHaveBeenCalledTimes(1);
    expect(batchConfirmMock.mock.calls[0]?.[0]).toMatchObject({
      items: [
        {
          envelopeId: proposal.envelope.id,
          counterpartyTaxCode: COUNTERPARTY_MST,
          contractValue: '250000000.5',
          currency: 'VND',
        },
      ],
    });

    // Read-only member sees banner context without confirm drawer CTA.
    render(
      h(PendingObligationsBanner, {
        items: [proposal],
        totalCount: 1,
        canWriteSign: false,
      }),
    );
    expect(find('sign-radar-pending-banner')).not.toBeNull();
    expect(find('sign-radar-pending-open-btn')).toBeNull();

    // Empty pending list renders nothing.
    render(
      h(PendingObligationsBanner, {
        items: [],
        totalCount: 0,
        canWriteSign: true,
      }),
    );
    expect(find('sign-radar-pending-banner')).toBeNull();
  });
});

describe('Wave 53F QA (3): Wave 52C (#12962) Red-Stamp Scan Vision <=3 PNGs, Photo-to-PDF & Confidential Guards (#12998)', () => {
  it('selects <=3 Vision pages & <=2 thumbnails, detects sparse scans, and bundles multi-photo JPG/PNG/WebP into valid A4 PDF', async () => {
    expect(selectScanVisionPageNumbers(0)).toEqual([]);
    expect(selectScanVisionPageNumbers(1)).toEqual([1]);
    expect(selectScanVisionPageNumbers(3)).toEqual([1, 2, 3]);
    expect(selectScanVisionPageNumbers(12)).toEqual([1, 11, 12]);
    expect(selectScanThumbnailPageNumbers(1)).toEqual([1]);
    expect(selectScanThumbnailPageNumbers(12)).toEqual([1, 12]);

    expect(isSparseScannedPdfPages([])).toBe(true);
    expect(isSparseScannedPdfPages([{ page: 1, text: 'Page 1' }])).toBe(true);
    expect(
      isSparseScannedPdfPages([
        { page: 1, text: 'Hợp đồng cung cấp dịch vụ tư vấn triển khai phần mềm quản trị doanh nghiệp 2026 đầy đủ chữ.' },
      ]),
    ).toBe(false);

    const jpgBytes = makeSyntheticJpegBytes(1200, 1600);
    const pngBytes = makeSyntheticPngBytes();
    const webpBytes = makeSyntheticWebpBytes();
    expect(detectPhotoMimeFromMagicBytes(jpgBytes)).toBe('image/jpeg');
    expect(detectPhotoMimeFromMagicBytes(pngBytes)).toBe('image/png');
    expect(detectPhotoMimeFromMagicBytes(webpBytes)).toBe('image/webp');
    expect(detectPhotoMimeFromMagicBytes(new Uint8Array([0x25, 0x50, 0x44, 0x46]))).toBeNull();

    const rect = computeA4FittedRect(1200, 1600);
    expect(rect.drawWidthPt).toBeGreaterThan(0);
    expect(rect.drawHeightPt).toBeLessThanOrEqual(841.89 - 48 + 0.01);

    const pdfFile = new File(['%PDF-1.4\n'], 'doc.pdf', { type: 'application/pdf' });
    const photo1 = new File([jpgBytes as BlobPart], 'page1.jpg', { type: 'image/jpeg' });
    const photo2 = new File([pngBytes as BlobPart], 'page2.png', { type: 'image/png' });
    const partitioned = partitionBulkArchiveIncomingFiles([pdfFile, photo1, photo2]);
    expect(partitioned.pdfAndOtherFiles).toHaveLength(1);
    expect(partitioned.photoFiles).toHaveLength(2);

    const bundled = await bundlePhotosToA4PdfFile([photo1, photo2], {
      encodePhotoToJpeg: async () => ({ jpegBytes: jpgBytes, widthPx: 1200, heightPx: 1600 }),
    });
    expect(bundled.pageCount).toBe(2);
    expect(bundled.sourcePhotoCount).toBe(2);
    expect(bundled.file.type).toBe('application/pdf');
    expect(bundled.file.name).toBe('page1-2p.pdf');
    const bundledText = new TextDecoder('latin1').decode(new Uint8Array(await bundled.file.arrayBuffer()));
    expect(bundledText.startsWith('%PDF-1.4')).toBe(true);
    expect(bundledText).toContain('/Count 2');

    // Rejects forged photo magic bytes, >10 MB photos, and >20 photo batches.
    const forgedPhoto = new File([new Uint8Array([0x00, 0x01, 0x02, 0x03])], 'fake.jpg', { type: 'image/jpeg' });
    await expect(bundlePhotosToA4PdfFile([forgedPhoto])).rejects.toMatchObject({
      name: 'SignPhotoBundleError',
      code: 'INVALID_MAGIC_BYTES',
    });

    const hugePhoto = new File([jpgBytes as BlobPart], 'huge.jpg', { type: 'image/jpeg' });
    Object.defineProperty(hugePhoto, 'size', { value: SIGN_PHOTO_MAX_FILE_BYTES + 1 });
    await expect(bundlePhotosToA4PdfFile([hugePhoto])).rejects.toMatchObject({ code: 'FILE_TOO_LARGE' });

    const tooMany = Array.from({ length: SIGN_PHOTO_MAX_FILES + 1 }, (_, i) =>
      new File([jpgBytes as BlobPart], `p${i}.jpg`, { type: 'image/jpeg' }),
    );
    await expect(bundlePhotosToA4PdfFile(tooMany)).rejects.toMatchObject({ code: 'TOO_MANY_PHOTOS' });
    expect(() => buildA4PdfFromJpegPages([])).toThrow(SignPhotoBundleError);
  });

  it('caps Vision pages at <=3 when AI is on, uses thumbnail-only manual entry when AI is off, and guards pending proposals', async () => {
    const scanItem = makeArchivedQueueItem({ id: 'scan-1', envelopeId: 'env-scan-1' });

    // AI-on path: sends at most 3 visionPages even if rasterizer returns 5.
    const updatesOn: Array<Partial<BulkArchiveQueueItem>> = [];
    const extractMockOn = vi.fn().mockResolvedValue({
      ai: 'used',
      status: 'proposed',
      obligation: {
        expiryDate: '2027-01-31',
        counterpartyName: 'Công ty Dấu Đỏ',
        obligations: [],
      },
    });
    const resOn = await runBulkObligationExtraction({
      items: [scanItem],
      aiAvailable: true,
      getEnvelope: async () => ({ inspectStatus: 'passed' }),
      extractPdfText: async () => [{ page: 1, text: '' }],
      rasterizeScanPages: async () => ({
        pageCount: 5,
        visionPages: [1, 2, 3, 4, 5].map((page) => ({
          page,
          mediaType: 'image/png' as const,
          dataBase64: 'iVBORw0KGgo=',
          widthPx: 800,
          heightPx: 1100,
        })),
        thumbnails: [{ page: 1, dataUrl: 'data:image/jpeg;base64,/9j/' }],
      }),
      extractObligations: extractMockOn,
      formatError: String,
      onUpdate: (_id, patch) => updatesOn.push(patch),
    });
    expect(resOn.extractedFiles).toBe(1);
    expect(extractMockOn).toHaveBeenCalledTimes(1);
    expect(extractMockOn.mock.calls[0]?.[2]).toHaveLength(3);
    expect(updatesOn.some((u) => u.visionFallbackUsed === true && u.extractStatus === 'extracted')).toBe(true);

    // AI-off path: zero extractObligations calls, thumbnailOnly: true, scan_manual status.
    const updatesOff: Array<Partial<BulkArchiveQueueItem>> = [];
    const extractMockOff = vi.fn();
    const rasterizeOff = vi.fn().mockResolvedValue({
      pageCount: 2,
      visionPages: [],
      thumbnails: [
        { page: 1, dataUrl: 'data:image/jpeg;base64,/9j/' },
        { page: 2, dataUrl: 'data:image/jpeg;base64,/9j/' },
      ],
    });
    const resOff = await runBulkObligationExtraction({
      items: [scanItem],
      aiAvailable: false,
      getEnvelope: async () => ({ inspectStatus: 'passed' }),
      extractPdfText: async () => [{ page: 1, text: '' }],
      rasterizeScanPages: rasterizeOff,
      extractObligations: extractMockOff,
      formatError: String,
      onUpdate: (_id, patch) => updatesOff.push(patch),
    });
    expect(resOff.scanManualFiles).toBe(1);
    expect(extractMockOff).not.toHaveBeenCalled();
    expect(rasterizeOff).toHaveBeenCalledWith(scanItem.file, { thumbnailOnly: true });
    expect(
      updatesOff.some(
        (u) => u.extractStatus === 'scan_manual' && u.visionFallbackUsed === false && (u.scanThumbnails?.length ?? 0) === 2,
      ),
    ).toBe(true);

    // Manual scan save refuses to overwrite/auto-confirm when an unreviewed AI proposal exists.
    const upsertSpy = vi.fn();
    const blocked = await saveManualScanObligation({
      envelopeId: 'env-scan-1',
      counterpartyName: 'Công ty X',
      expiryDate: '2027-03-01',
      getObligation: async () => ({
        obligation: {
          status: 'proposed',
          counterpartyName: null,
          effectiveDate: null,
          expiryDate: null,
          renewalNoticeDays: null,
          autoRenew: false,
          contractValue: null,
          currency: 'VND',
          obligations: [],
          proposal: { counterpartyName: 'Vy Proposal' },
        },
      }),
      upsertObligation: upsertSpy,
    });
    expect(blocked.outcome).toBe('has_pending_proposal');
    expect(upsertSpy).not.toHaveBeenCalled();
  });

  it('enforces server-side confidentiality guards refusing Vision egress for hr_contract and meeting_minutes', () => {
    const kernelSignAi = fs.readFileSync(path.join(REPO_ROOT, 'apps/kernel/src/sign-ai.ts'), 'utf8');
    const agentSignAi = fs.readFileSync(path.join(REPO_ROOT, 'packages/agent/src/sign-ai.ts'), 'utf8');

    expect(kernelSignAi).toContain("source.sourceKind === 'hr_contract' || source.sourceKind === 'meeting_minutes'");
    expect(agentSignAi).toContain('export const SIGN_OBLIGATION_VISION_MAX_PAGES = 3;');
    expect(agentSignAi).toContain("request.sourceKind === 'hr_contract' || request.sourceKind === 'meeting_minutes'");
  });
});

describe('Wave 53F QA (4): Wave 52D (#12963) Google Drive Multi-File Import, Hidden Self-Host Button & AI-Off Folder Dropdown (#12998)', () => {
  it('enqueues 2-20 Drive files with dedupe/size/cap guards, enforces drive.file scope, and imports sequentially', async () => {
    expect(GOOGLE_PICKER_SIGN_ARCHIVE_MIME_TYPES).toBe(
      'application/pdf,application/vnd.google-apps.document',
    );
    expect(tokenIsDriveFileOnly(GOOGLE_PICKER_SCOPE)).toBe(true);
    expect(tokenIsDriveFileOnly(`${GOOGLE_PICKER_SCOPE} https://www.googleapis.com/auth/drive.readonly`)).toBe(false);

    const candidates = [
      { fileId: 'drv-1', name: 'HD-1.pdf', sizeBytes: 1024 },
      { fileId: 'drv-1', name: 'HD-1-dup.pdf', sizeBytes: 1024 },
      { fileId: 'drv-big', name: 'HD-big.pdf', sizeBytes: BULK_ARCHIVE_MAX_FILE_BYTES + 1 },
      ...Array.from({ length: BULK_ARCHIVE_MAX_FILES }, (_, i) => ({
        fileId: `drv-extra-${i}`,
        name: `HD-extra-${i}.pdf`,
        sizeBytes: 512,
      })),
    ];
    const { nextItems, rejected } = validateAndEnqueueDriveArchiveFiles([], candidates, '2026-01-10');
    expect(nextItems).toHaveLength(BULK_ARCHIVE_MAX_FILES);
    expect(rejected.some((r) => r.reason === 'duplicate_drive')).toBe(true);
    expect(rejected.some((r) => r.reason === 'too_large')).toBe(true);
    expect(rejected.some((r) => r.reason === 'batch_limit')).toBe(true);

    // Sequential mixed local + Drive queue run isolates per-file errors cleanly.
    const driveItems = nextItems.slice(0, 2);
    const importSpy = vi.fn().mockImplementation(async (id: string) => {
      if (id === 'drv-extra-0') throw new Error('Drive read failed');
      return { fileId: `stored-${id}`, filename: `${id}.pdf`, pageCount: 2 };
    });
    const archiveSpy = vi.fn().mockResolvedValue({ envelopeId: 'env-drv-1', inspectStatus: 'passed' });
    const runResult = await runBulkArchiveQueue({
      items: driveItems,
      defaults: { signedDate: '2026-01-10', folderId: 'fld-1', notes: '' },
      uploadPdf: vi.fn(),
      importFromDrive: importSpy,
      archiveExternal: archiveSpy,
      formatError: (err) => (err instanceof Error ? err.message : String(err)),
      onUpdate: vi.fn(),
    });
    expect(runResult).toEqual({ archivedCount: 1, failedCount: 1 });
    expect(importSpy).toHaveBeenCalledTimes(2);
    expect(archiveSpy).toHaveBeenCalledTimes(1);
  });

  it('hides Google Drive multi-pick button when unconfigured ($0 self-host) and renders folder dropdown in AI-off mode', () => {
    const folders: SignFolderSummary[] = [
      {
        id: 'fld-lease',
        name: 'Hợp đồng thuê văn phòng',
        color: null,
        envelopeCount: 2,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ];
    const archivedItem = makeArchivedQueueItem({
      title: 'Hợp đồng thuê văn phòng Q4',
      fileName: 'hop-dong-thue-van-phong.pdf',
      isImageOnlyScan: true,
    });

    // Unconfigured Drive + AI off: Drive button hidden, folder dropdown + deterministic folder chip + manual scan preview rendered.
    pickerConfigState.googlePicker = null;
    aiState.status = 'off';
    const hiddenHtml = renderLocaleStrict(
      h(BulkArchiveExternalDialog, {
        orgSlug: 'acme',
        folders,
        initialItems: [archivedItem],
        onClose: vi.fn(),
      }),
      'vi',
    );
    expect(hiddenHtml).not.toContain('sign-google-drive-multi-pick-btn');
    expect(hiddenHtml).toContain('sign-bulk-archive-folder-select');
    expect(hiddenHtml).toContain('sign-bulk-archive-scan-preview-btn');
    expect(hiddenHtml).toContain('sign-bulk-archive-open-review-table-btn');
    expect(hiddenHtml).toContain('sign-bulk-archive-scan-manual-panel');

    // Configured Drive: multi-pick button rendered cleanly.
    pickerConfigState.googlePicker = { apiKey: 'k', appId: 'a', clientId: 'c' };
    const visibleHtml = renderLocaleStrict(
      h(BulkArchiveExternalDialog, {
        orgSlug: 'acme',
        folders,
        initialItems: [archivedItem],
        onClose: vi.fn(),
      }),
      'vi',
    );
    expect(visibleHtml).toContain('sign-google-drive-multi-pick-btn');
  });
});

describe('Wave 53F QA (5): Bilingual VI/EN i18n parity, <=140-char copy ratchet & zero dashes across Wave 52A-52D (#12998)', () => {
  it('enforces VI/EN leaf key parity, identical ICU placeholders, <=140-char length, and zero em/en dashes', () => {
    const viCatalog = catalog('vi');
    const enCatalog = catalog('en');
    let totalVerifiedKeys = 0;

    const assertPair = (label: string, viVal: string, enVal: string) => {
      for (const [locale, value] of [
        ['VI', viVal],
        ['EN', enVal],
      ] as const) {
        expect(value.trim().length, `Empty value at ${locale} ${label}`).toBeGreaterThan(0);
        expect(value.length, `Copy ratchet (>140 chars) exceeded at ${locale} ${label}: ${value}`).toBeLessThanOrEqual(
          140,
        );
        expect(value, `Em/en dash found in ${locale} ${label}`).not.toMatch(/[\u2013\u2014]/);
      }
      expect(extractIcuPlaceholders(viVal), `ICU placeholder mismatch at ${label}`).toEqual(
        extractIcuPlaceholders(enVal),
      );
      totalVerifiedKeys += 1;
    };

    // Wave 52B & 52C full subtrees
    for (const subtreePath of ['sign.bulkArchiveScan', 'sign.bulkArchiveReview']) {
      const viLeaves = flattenLeaves(readNestedRecord(viCatalog, subtreePath));
      const enLeaves = flattenLeaves(readNestedRecord(enCatalog, subtreePath));
      const viKeys = Object.keys(viLeaves).sort();
      expect(viKeys, `Key parity mismatch in ${subtreePath}`).toEqual(Object.keys(enLeaves).sort());
      for (const key of viKeys) {
        assertPair(`${subtreePath}.${key}`, viLeaves[key] ?? '', enLeaves[key] ?? '');
      }
    }

    // Wave 52A & 52D targeted keys
    for (const keyPath of [
      'sign.obligations.counterpartyTaxCodeLabel',
      'sign.obligations.counterpartyTaxCodePlaceholder',
      'sign.obligations.citationField.counterpartyTaxCode',
      'kernelErrors.codes.SIGN_OBLIGATION_ALREADY_CONFIRMED',
      'kernelErrors.codes.SIGN_OBLIGATION_DUPLICATE_ENVELOPE',
      'kernelErrors.codes.SIGN_OBLIGATION_INVALID_TAX_CODE',
      'kernelErrors.codes.SIGN_OBLIGATION_NOT_CONFIRMABLE',
      'sign.driveMultiPickButton',
      'sign.driveMultiPickButtonAria',
      'sign.driveMultiPicking',
    ]) {
      const viVal = readNestedValue(viCatalog, keyPath);
      const enVal = readNestedValue(enCatalog, keyPath);
      expect(typeof viVal, `Expected string at VI ${keyPath}`).toBe('string');
      expect(typeof enVal, `Expected string at EN ${keyPath}`).toBe('string');
      assertPair(keyPath, viVal as string, enVal as string);
    }

    // 17 (bulkArchiveScan) + 46 (bulkArchiveReview) + 10 (52A + 52D) = 73 keys minimum.
    expect(totalVerifiedKeys).toBeGreaterThanOrEqual(73);
  });
});

describe('Wave 53F QA (6): 375px mobile >=44px touch targets, min-w-0, whitespace-normal, wrapping & XSS in VI and EN (#12998)', () => {
  const sampleFolders: SignFolderSummary[] = [
    {
      id: 'fld-1',
      name: 'Hợp đồng dịch vụ',
      color: null,
      envelopeCount: 3,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  ];

  const surfaces: readonly {
    name: string;
    setup?: () => void;
    element: () => ReactElement;
    minControls: number;
    minW0: readonly string[];
    wrappedButtons: readonly string[];
    markers: readonly string[];
  }[] = [
    {
      name: 'BulkArchiveReviewTable (hostile title + citations + obligations + AI-off notice)',
      element: () =>
        h(BulkArchiveReviewTable, {
          rows: [
            makeReviewRow({
              envelopeId: 'env-hostile-1',
              title: LONG_TITLE,
              counterpartyName: LONG_TITLE,
              counterpartyTaxCode: '123', // triggers inline validation error too
            }),
          ],
          onChangeRow: vi.fn(),
          onToggleAll: vi.fn(),
          onConfirmSelected: vi.fn(),
          aiOffFallback: true,
          onOpenEnvelope: vi.fn(),
        }),
      minControls: 8,
      minW0: ['sign-bulk-review-table-container'],
      wrappedButtons: [
        'sign-bulk-review-confirm-btn',
        'sign-bulk-review-open-envelope-env-hostile-1',
        'sign-bulk-review-citation-btn-env-hostile-1',
        'sign-bulk-review-obligations-btn-env-hostile-1',
      ],
      markers: [
        'sign-bulk-review-table-container',
        'sign-bulk-review-ai-off-notice',
        'sign-bulk-review-validation-error',
        'sign-bulk-review-mst-error-env-hostile-1',
      ],
    },
    {
      name: 'PendingObligationsBanner (banner CTA + hostile count context)',
      element: () =>
        h(PendingObligationsBanner, {
          items: [makePendingProposalItem('env-p1', LONG_TITLE)],
          totalCount: 12,
          canWriteSign: true,
        }),
      minControls: 1,
      minW0: ['sign-radar-pending-banner'],
      wrappedButtons: ['sign-radar-pending-open-btn'],
      markers: ['sign-radar-pending-banner', 'sign-radar-pending-open-btn'],
    },
    {
      name: 'BulkArchiveExternalDialog (Drive configured + AI-off + hostile scan item + manual panel)',
      setup: () => {
        pickerConfigState.googlePicker = { apiKey: 'k', appId: 'a', clientId: 'c' };
        aiState.status = 'off';
      },
      element: () =>
        h(BulkArchiveExternalDialog, {
          orgSlug: 'acme',
          folders: sampleFolders,
          initialItems: [
            makeArchivedQueueItem({
              id: 'scan-hostile',
              envelopeId: 'env-scan-hostile',
              fileName: LONG_FILE_NAME,
              title: LONG_TITLE,
              isImageOnlyScan: true,
              extractStatus: 'scan_manual',
              scanThumbnails: [{ page: 1, dataUrl: 'data:image/jpeg;base64,/9j/' }],
              manualCounterparty: LONG_TITLE,
            }),
          ],
          onClose: vi.fn(),
          onOpenRenewalRadar: vi.fn(),
        }),
      minControls: 10,
      minW0: ['sign-bulk-archive-dropzone', 'sign-bulk-archive-summary-banner', 'sign-bulk-archive-scan-manual-panel'],
      wrappedButtons: [
        'sign-bulk-archive-choose-files-btn',
        'sign-google-drive-multi-pick-btn',
        'sign-bulk-archive-vy-extract-btn',
        'sign-bulk-archive-vy-folder-btn',
        'sign-bulk-archive-scan-preview-btn',
        'sign-bulk-archive-open-review-table-btn',
        'sign-bulk-archive-open-radar-btn',
        'sign-bulk-archive-manual-save-btn',
      ],
      markers: [
        'sign-bulk-archive-dialog',
        'sign-google-drive-multi-pick-btn',
        'sign-bulk-archive-summary-banner',
        'sign-bulk-archive-scan-manual-panel',
      ],
    },
  ];

  it.each(surfaces)('$name', ({ name, setup, element, minControls, minW0, wrappedButtons, markers }) => {
    for (const locale of ['vi', 'en'] as const) {
      setup?.();
      const html = renderLocaleStrict(element(), locale);
      const label = `${name} (${locale})`;
      expect(html, `${label} leaked unescaped markup`).not.toContain('<script');
      for (const marker of markers) {
        expect(html, `${label} missing marker ${marker}`).toContain(marker);
      }
      for (const testId of minW0) {
        expect(openingTag(html, testId), `${label} ${testId} must be shrinkable (min-w-0)`).toContain('min-w-0');
      }
      for (const testId of wrappedButtons) {
        const tag = openingTag(html, testId);
        expect(tag, `${label} ${testId} must allow wrapping height (h-auto)`).toContain('h-auto');
        expect(tag, `${label} ${testId} must wrap text (whitespace-normal)`).toContain('whitespace-normal');
        expect(tag, `${label} ${testId} must break long strings ([overflow-wrap:anywhere])`).toContain(
          '[overflow-wrap:anywhere]',
        );
      }

      // Every visible Wave 52 control (data-testid="sign-*") must have a >=44px mobile touch target (min-h-11).
      const signControls = (html.match(/<(?:button|a|input|select)\b[^>]*>/g) ?? []).filter(
        (tag) =>
          /data-testid="sign-/.test(tag) &&
          !/\baria-hidden="true"/.test(tag) &&
          !/\btype="(?:file|checkbox|hidden)"/.test(tag) &&
          !/data-testid="sign-bulk-archive-submit-btn"/.test(tag),
      );
      expect(signControls.length, `${label} Wave 52 control count`).toBeGreaterThanOrEqual(minControls);
      for (const tag of signControls) {
        expect(/(?:[\s"]|max-(?:sm|md):)min-h-11(?=[\s"])/.test(tag), `${label} control lacks a 44px touch target: ${tag}`).toBe(true);
      }
    }
  });

  it('keeps BulkArchiveReviewTable title link bounded (max-w-full) and inline errors wrappable (whitespace-normal) inside TableCell', () => {
    const html = renderLocaleStrict(surfaces[0]!.element(), 'vi');
    expect(openingTag(html, 'sign-bulk-review-open-envelope-env-hostile-1')).toContain('max-w-full');
    expect(openingTag(html, 'sign-bulk-review-mst-error-env-hostile-1')).toContain('whitespace-normal');
  });
});

describe('Wave 53F QA (7): 100% AI-off deterministic parity in pure Wave 52 helpers (#12998)', () => {
  it('contains zero LLM or network dependencies in pure Wave 52 helpers and returns deterministic outputs', () => {
    const pureHelperFiles = [
      'features/sign/bulk-archive-review.ts',
      'lib/sign-photo-pdf.ts',
    ];
    const forbiddenPatterns: readonly RegExp[] = [
      /\buseAiAvailability\b/,
      /\bai\.meter\b/,
      /\bfetch\s*\(/,
      /\bapiFetch\b/,
      /\borpc\b/,
      /packages\/agent/,
      /openai/i,
    ];
    for (const relPath of pureHelperFiles) {
      const source = fs.readFileSync(path.join(APP_SRC_DIR, relPath), 'utf8');
      const codeOnly = source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
      for (const pattern of forbiddenPatterns) {
        expect(pattern.test(codeOnly), `Unexpected AI/network dependency (${pattern}) in ${relPath}`).toBe(false);
      }
    }

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('Network call forbidden in AI-off deterministic Wave 52 helpers');
    });
    try {
      const run = () => {
        const prescan = prescanPdfPagesDeterministic([
          {
            page: 1,
            text: `Bên B: Công ty TNHH Kiểm Thử MST: ${COUNTERPARTY_MST}. Tổng giá trị: 50 triệu đồng. Hết hạn 31/12/2026.`,
          },
        ]);
        const row = buildBulkReviewRowFromProposal(makePendingProposalItem(), 0);
        const payload = buildBatchConfirmPayload([row]);
        const pages = selectScanVisionPageNumbers(8);
        return { prescan, payload, pages };
      };
      expect(run()).toEqual(run());
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
