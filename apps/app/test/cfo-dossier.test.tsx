// SPDX-License-Identifier: AGPL-3.0-only
// Focused SSR and pure-helper tests for Wave 33-2 CFO Flash Report 5-line UI & Closing Dossier PDF
// download card (Refs #13539). Verifies AI-off/AI-on/busy/budget/failed badges, non-VND currency
// formatting, copy live region, PDF download success/error/unlocked/forbidden/load-error states,
// DESIGN.md 1.1 zero chat buttons, and EN/VI copy parity.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type {
  FinanceCfoFlashDraftOut,
  FinanceClosingDossierPreviewOut,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { ApiError } from '../src/lib/errors.ts';
import {
  buildCfoFlashCopyText,
  cfoHardBlockerCountFromLine5,
  closingDossierWarningCount,
  isClosingDossierForbiddenError,
  isClosingDossierPeriodOpenError,
  nextAnnouncementMessage,
  normalizeCfoRiskBand,
} from '../src/lib/cfo-dossier.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  cache.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return () => ({
            queryKey: path,
            queryFn: () => Promise.reject(new Error('not fetched')),
            retryOnMount: false,
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: cache.current,
    apiFetch: vi.fn(),
    errorMessage: String,
    uploadFiles: vi.fn(),
  };
});

const { CfoFlashReportCardContent } = await import('../src/components/finance/cfo-flash-report-card.tsx');
const {
  ClosingDossierPdfCardContent,
  ClosingDossierPollTimeoutError,
  runClosingDossierPdfPollOrRender,
} = await import('../src/components/finance/closing-dossier-pdf-card.tsx');

const SAMPLE_SHA = 'a'.repeat(64);
const ENTITY_ID = '00000000-0000-4000-8000-000000000002';

function makeDraft(overrides: Partial<FinanceCfoFlashDraftOut> = {}): FinanceCfoFlashDraftOut {
  return {
    period: '2026-11',
    legalEntityId: ENTITY_ID,
    currency: 'VND',
    status: 'draft',
    requiresHumanApproval: true,
    autoSent: false,
    lines: [
      '1. Doanh thu kỳ 2026-11: 120.000.000 VND.',
      '2. Lợi nhuận ước tính: 35.000.000 VND.',
      '3. Tiền mặt & ngân hàng: 80.000.000 VND.',
      '4. Công nợ: Phải thu 15.000.000 VND / Phải trả 10.000.000 VND (ròng 5.000.000 VND).',
      '5. Thuế phải nộp & đối chiếu: 4.500.000 VND; trạng thái cần rà soát (2 cảnh báo chặn).',
    ],
    text: [
      '1. Doanh thu kỳ 2026-11: 120.000.000 VND.',
      '2. Lợi nhuận ước tính: 35.000.000 VND.',
      '3. Tiền mặt & ngân hàng: 80.000.000 VND.',
      '4. Công nợ: Phải thu 15.000.000 VND / Phải trả 10.000.000 VND (ròng 5.000.000 VND).',
      '5. Thuế phải nộp & đối chiếu: 4.500.000 VND; trạng thái cần rà soát (2 cảnh báo chặn).',
    ].join('\n'),
    missingSources: [],
    normalizedAmounts: {
      revenue: '120000000',
      estimatedProfit: '35000000',
      cashBalance: '80000000',
      receivables: '15000000',
      payables: '10000000',
      netWorkingDebt: '5000000',
      taxPayable: '4500000',
    },
    aiNote: 'Các nguồn số liệu chính đã đầy đủ để chủ doanh nghiệp rà soát.',
    aiState: 'off',
    aiFallback: true,
    payloadSha256: SAMPLE_SHA,
    ...overrides,
  };
}

function makePreview(
  overrides: Partial<FinanceClosingDossierPreviewOut> = {},
): FinanceClosingDossierPreviewOut {
  return {
    period: '2026-11',
    periodFrom: '2026-11-01',
    periodTo: '2026-11-30',
    lockedThrough: '2026-11-30',
    orgSlug: 'acme-vn',
    legalEntityName: 'Công ty TNHH ACME',
    legalEntityTaxCode: '0312345678',
    crossAudit: {
      score: 92,
      riskBand: 'low_risk',
      hardBlockers: 0,
      highCount: 1,
      mediumCount: 2,
      lowCount: 3,
    },
    explanationCount: 4,
    receiptCount: 2,
    archiveHashCount: 3,
    payloadSha256: SAMPLE_SHA,
    ready: true,
    ...overrides,
  };
}

function renderWithIntl(locale: 'vi' | 'en', node: React.ReactNode): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function collectLeafKeys(obj: unknown, prefix = ''): string[] {
  if (!obj || typeof obj !== 'object') return [prefix];
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const next = prefix ? `${prefix}.${k}` : k;
    out.push(...collectLeafKeys(v, next));
  }
  return out.sort();
}

describe('CFO Flash Report & Closing Dossier PDF UI', () => {
  it('renders 5-line CFO Flash Report with distinct AI fallback badges, copy button, and zero chat triggers', () => {
    const htmlOff = renderWithIntl(
      'vi',
      <CfoFlashReportCardContent
        draft={makeDraft({ aiState: 'off', aiFallback: true })}
        period="2026-11"
        periods={['2026-11', '2026-10']}
        onPeriodChange={() => {}}
        copyStatus="copied"
        copyAnnouncement="Đã sao chép"
      />,
    );

    expect(htmlOff).toContain('Báo cáo nhanh CFO 5 dòng');
    expect(htmlOff).toContain('Ghi chú hệ thống (AI tắt)');
    expect(htmlOff).toContain('cfo-flash-copy-btn');
    expect(htmlOff).toContain('role="status"');
    expect(htmlOff).toContain('Đã sao chép');
    expect(htmlOff).toContain('min-h-11');
    expect(htmlOff).not.toMatch(/Hỏi Ly|Nhờ Ly|Ask Ly/i);

    const htmlBusy = renderWithIntl(
      'vi',
      <CfoFlashReportCardContent
        draft={makeDraft({ aiState: 'busy', aiFallback: true })}
        period="2026-11"
        periods={['2026-11']}
        onPeriodChange={() => {}}
      />,
    );
    expect(htmlBusy).toContain('AI đang bận');

    const htmlBudget = renderWithIntl(
      'vi',
      <CfoFlashReportCardContent
        draft={makeDraft({ aiState: 'budget', aiFallback: true })}
        period="2026-11"
        periods={['2026-11']}
        onPeriodChange={() => {}}
      />,
    );
    expect(htmlBudget).toContain('Hết ngân sách AI');

    const htmlFailed = renderWithIntl(
      'vi',
      <CfoFlashReportCardContent
        draft={makeDraft({ aiState: 'failed', aiFallback: true })}
        period="2026-11"
        periods={['2026-11']}
        onPeriodChange={() => {}}
      />,
    );
    expect(htmlFailed).toContain('AI tạm lỗi');
  });

  it('renders AI-on badge and formats non-VND currency with decimal precision in English', () => {
    const usdDraft = makeDraft({
      currency: 'USD',
      aiState: 'used',
      aiFallback: false,
      aiNote: 'Gợi ý rà soát công nợ phải thu trước khi duyệt gửi báo cáo.',
      normalizedAmounts: {
        revenue: '12345.67',
        estimatedProfit: '4321.50',
        cashBalance: '9876.54',
        receivables: null,
        payables: null,
        netWorkingDebt: null,
        taxPayable: null,
      },
    });
    const html = renderWithIntl(
      'en',
      <CfoFlashReportCardContent
        draft={usdDraft}
        period="2026-11"
        periods={['2026-11']}
        onPeriodChange={() => {}}
      />,
    );

    expect(html).toContain('AI note');
    expect(html).toContain('12,345.67');
    expect(html).toContain('No data yet');
    expect(html).not.toContain('Chưa có dữ liệu');
    expect(html).not.toContain('VND');
  });

  it('renders Closing Dossier PDF readiness, 1-click download button, success, error, and picker-kept load-error states', () => {
    const readyHtml = renderWithIntl(
      'vi',
      <ClosingDossierPdfCardContent
        period="2026-11"
        preview={makePreview()}
        state="ready"
        downloaded={{
          filename: 'bao-cao-khoa-ky-2026-11.pdf',
          sha256: SAMPLE_SHA,
          pageCount: 3,
          bytes: 20480,
        }}
      />,
    );

    expect(readyHtml).toContain('Tải hồ sơ khóa sổ PDF');
    expect(readyHtml).toContain('bao-cao-khoa-ky-2026-11.pdf');
    expect(readyHtml).toContain(SAMPLE_SHA);
    expect(readyHtml).toContain('closing-dossier-hard-blockers');
    expect(readyHtml).toContain('closing-dossier-warnings');
    expect(readyHtml).toContain('closing-dossier-explanations');
    expect(readyHtml).not.toMatch(/Hỏi Ly|Nhờ Ly|Ask Ly/i);

    // Always-mounted role="status" even before first download
    const idleHtml = renderWithIntl(
      'vi',
      <ClosingDossierPdfCardContent
        period="2026-10"
        preview={makePreview({ period: '2026-10' })}
        state="ready"
        downloaded={null}
      />,
    );
    expect(idleHtml).toContain('role="status"');
    expect(idleHtml).not.toContain('bao-cao-khoa-ky-2026-11.pdf');

    const errHtml = renderWithIntl(
      'vi',
      <ClosingDossierPdfCardContent
        period="2026-11"
        preview={makePreview()}
        state="ready"
        downloadError="Dịch vụ PDF tạm bận"
      />,
    );
    expect(errHtml).toContain('role="alert"');
    expect(errHtml).toContain('Dịch vụ PDF tạm bận');

    const loadErrHtml = renderWithIntl(
      'vi',
      <ClosingDossierPdfCardContent
        period="2026-11"
        periods={['2026-11', '2026-10']}
        onPeriodChange={() => {}}
        state="error"
        loadError={new Error('network error')}
      />,
    );
    expect(loadErrHtml).toContain('closing-dossier-period-select');

    const unlockedHtml = renderWithIntl(
      'vi',
      <ClosingDossierPdfCardContent period="2026-11" state="unlocked" />,
    );
    expect(unlockedHtml).toContain('chưa được khóa sổ');
    expect(unlockedHtml).toContain('disabled=""');

    const forbiddenHtml = renderWithIntl(
      'vi',
      <ClosingDossierPdfCardContent period="2026-11" state="forbidden" />,
    );
    expect(forbiddenHtml).toContain('Chỉ chủ sở hữu');
  });

  it('checks pure helpers and EN/VI copy parity', () => {
    expect(closingDossierWarningCount(makePreview().crossAudit)).toBe(6);
    expect(isClosingDossierPeriodOpenError({ data: { code: 'ARCHIVE_PERIOD_OPEN' } })).toBe(true);
    expect(isClosingDossierForbiddenError({ code: 'FORBIDDEN' })).toBe(true);
    expect(cfoHardBlockerCountFromLine5('5. ... (3 cảnh báo chặn).')).toBe(3);
    expect(cfoHardBlockerCountFromLine5('5. ... (4 CẢNH BÁO CHẶN).')).toBe(4);
    expect(normalizeCfoRiskBand('5. Trạng thái: RỦI RO CAO.')).toBe('high_risk');
    expect(normalizeCfoRiskBand('5. Trạng thái: Cần Rà Soát.')).toBe('needs_review');
    expect(normalizeCfoRiskBand('5. Trạng thái: Rủi Ro Thấp.')).toBe('low_risk');
    expect(normalizeCfoRiskBand('5. Không xác định.')).toBe('unknown');
    expect(buildCfoFlashCopyText(makeDraft())).toContain('1. Doanh thu kỳ 2026-11');
    expect(nextAnnouncementMessage('Đã sao chép', 'Đã sao chép')).toBe('Đã sao chép\u00a0');

    const viCatalog = catalog('vi');
    const enCatalog = catalog('en');
    expect(collectLeafKeys(enCatalog.financeCfoFlash)).toEqual(
      collectLeafKeys(viCatalog.financeCfoFlash),
    );
    expect(collectLeafKeys(enCatalog.financeClosingDossier)).toEqual(
      collectLeafKeys(viCatalog.financeClosingDossier),
    );
  });

  it('cancels stale PDF download runs across rapid 2026-11 -> 2026-10 -> 2026-11 switches via runIdRef', async () => {
    const scopeNov = 'acme\ne1\n2026-11';
    const scopeOct = 'acme\ne1\n2026-10';
    let currentScope = scopeNov;
    let currentRunId = 1;
    const activeJobRef: {
      current: { scopeKey: string; jobId: string; payloadSha256: string | null } | null;
    } = { current: null };

    let resolveInitial!: (value: { status: 'pending'; jobId: string; period: string }) => void;
    const renderPdf = vi.fn(
      () =>
        new Promise<{ status: 'pending'; jobId: string; period: string }>((resolve) => {
          resolveInitial = resolve;
        }),
    );
    const poll = vi.fn(async () => ({ status: 'pending' as const, jobId: 'job-stale', period: '2026-11' }));

    const run1RunId = currentRunId;
    const run1Promise = runClosingDossierPdfPollOrRender(
      {
        capturedScope: scopeNov,
        expectedPayloadSha256: SAMPLE_SHA,
        activeJobRef,
        isStale: () => currentRunId !== run1RunId || currentScope !== scopeNov,
      },
      { renderPdf, poll, sleep: async () => {}, pollMaxAttempts: 2 },
    );

    // Rapid switch: 2026-11 -> 2026-10 -> 2026-11
    currentScope = scopeOct;
    currentRunId += 1;
    activeJobRef.current = null;

    currentScope = scopeNov;
    currentRunId += 1;
    activeJobRef.current = null;

    // Even though currentScope is back to scopeNov, run1's monotonic runId is stale.
    resolveInitial({ status: 'pending', jobId: 'job-stale', period: '2026-11' });
    await expect(run1Promise).resolves.toBeNull();
    expect(poll).not.toHaveBeenCalled();
    expect(activeJobRef.current).toBeNull();
  });

  it('preserves activeJobId on poll timeout so retry resumes polling instead of enqueuing a duplicate', async () => {
    const scope = 'acme\ne1\n2026-11';
    const activeJobRef: {
      current: { scopeKey: string; jobId: string; payloadSha256: string | null } | null;
    } = { current: null };
    const readyPayload = {
      status: 'ready' as const,
      filename: 'bao-cao-khoa-ky-2026-11.pdf',
      contentType: 'application/pdf' as const,
      pdfBase64: Buffer.from('%PDF-1.7\nok').toString('base64'),
      sha256: SAMPLE_SHA,
      pageCount: 1,
      bytes: 11,
      payloadSha256: SAMPLE_SHA,
    };

    const renderPdf = vi.fn(async () => ({ status: 'pending' as const, jobId: 'job-1', period: '2026-11' }));
    let pollCalls = 0;
    const poll = vi.fn(async () => {
      pollCalls += 1;
      if (pollCalls <= 2) {
        return { status: 'pending' as const, jobId: 'job-1', period: '2026-11' };
      }
      return readyPayload;
    });

    await expect(
      runClosingDossierPdfPollOrRender(
        { capturedScope: scope, expectedPayloadSha256: SAMPLE_SHA, activeJobRef, isStale: () => false },
        { renderPdf, poll, sleep: async () => {}, pollMaxAttempts: 2 },
      ),
    ).rejects.toBeInstanceOf(ClosingDossierPollTimeoutError);

    expect(renderPdf).toHaveBeenCalledTimes(1);
    expect(activeJobRef.current).toEqual({
      scopeKey: scope,
      jobId: 'job-1',
      payloadSha256: SAMPLE_SHA,
    });

    // Retry resumes polling job-1 immediately without calling renderPdf again.
    const resumed = await runClosingDossierPdfPollOrRender(
      { capturedScope: scope, expectedPayloadSha256: SAMPLE_SHA, activeJobRef, isStale: () => false },
      { renderPdf, poll, sleep: async () => {}, pollMaxAttempts: 2 },
    );

    expect(renderPdf).toHaveBeenCalledTimes(1);
    expect(poll).toHaveBeenLastCalledWith('job-1');
    expect(resumed).toEqual(readyPayload);
    expect(activeJobRef.current).toBeNull();
  });

  it('drops stale activeJobId when payloadSha256 changes after unlock/relock and re-renders fresh', async () => {
    const scope = 'acme\ne1\n2026-11';
    const updatedSha = 'b'.repeat(64);
    const activeJobRef: {
      current: { scopeKey: string; jobId: string; payloadSha256: string | null } | null;
    } = {
      current: { scopeKey: scope, jobId: 'job-old', payloadSha256: SAMPLE_SHA },
    };
    const freshPayload = {
      status: 'ready' as const,
      filename: 'bao-cao-khoa-ky-2026-11.pdf',
      contentType: 'application/pdf' as const,
      pdfBase64: Buffer.from('%PDF-1.7\nfresh').toString('base64'),
      sha256: updatedSha,
      pageCount: 1,
      bytes: 14,
      payloadSha256: updatedSha,
    };

    const renderPdf = vi.fn(async () => freshPayload);
    const poll = vi.fn();

    const out = await runClosingDossierPdfPollOrRender(
      { capturedScope: scope, expectedPayloadSha256: updatedSha, activeJobRef, isStale: () => false },
      { renderPdf, poll, sleep: async () => {}, pollMaxAttempts: 2 },
    );

    expect(poll).not.toHaveBeenCalled();
    expect(renderPdf).toHaveBeenCalledTimes(1);
    expect(out).toEqual(freshPayload);
    expect(activeJobRef.current).toBeNull();
  });

  it('re-renders fresh once when a resumed job returns a ready result with outdated payloadSha256', async () => {
    const scope = 'acme\ne1\n2026-11';
    const updatedSha = 'c'.repeat(64);
    const activeJobRef: {
      current: { scopeKey: string; jobId: string; payloadSha256: string | null } | null;
    } = {
      current: { scopeKey: scope, jobId: 'job-outdated', payloadSha256: updatedSha },
    };
    const outdatedPayload = {
      status: 'ready' as const,
      filename: 'bao-cao-khoa-ky-2026-11.pdf',
      contentType: 'application/pdf' as const,
      pdfBase64: Buffer.from('%PDF-1.7\nold').toString('base64'),
      sha256: SAMPLE_SHA,
      pageCount: 1,
      bytes: 12,
      payloadSha256: SAMPLE_SHA,
    };
    const freshPayload = {
      ...outdatedPayload,
      sha256: updatedSha,
      payloadSha256: updatedSha,
    };

    const poll = vi.fn(async () => outdatedPayload);
    const renderPdf = vi.fn(async () => freshPayload);

    const out = await runClosingDossierPdfPollOrRender(
      { capturedScope: scope, expectedPayloadSha256: updatedSha, activeJobRef, isStale: () => false },
      { renderPdf, poll, sleep: async () => {}, pollMaxAttempts: 2 },
    );

    expect(poll).toHaveBeenCalledWith('job-outdated');
    expect(renderPdf).toHaveBeenCalledTimes(1);
    expect(out).toEqual(freshPayload);
    expect(activeJobRef.current).toBeNull();
  });

  it('keeps activeJobId on transient poll errors and clears it on terminal CLOSING_DOSSIER failures', async () => {
    const scope = 'acme\ne1\n2026-11';
    const activeJobRef: {
      current: { scopeKey: string; jobId: string; payloadSha256: string | null } | null;
    } = { current: null };
    const renderPdf = vi.fn(async () => ({ status: 'pending' as const, jobId: 'job-live', period: '2026-11' }));
    const transientPoll = vi.fn(async () => {
      throw new ApiError('OVERLOADED', 503, null);
    });

    await expect(
      runClosingDossierPdfPollOrRender(
        { capturedScope: scope, expectedPayloadSha256: SAMPLE_SHA, activeJobRef, isStale: () => false },
        { renderPdf, poll: transientPoll, sleep: async () => {}, pollMaxAttempts: 2 },
      ),
    ).rejects.toMatchObject({ code: 'OVERLOADED' });
    expect(activeJobRef.current).toEqual({
      scopeKey: scope,
      jobId: 'job-live',
      payloadSha256: SAMPLE_SHA,
    });

    const networkPoll = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    await expect(
      runClosingDossierPdfPollOrRender(
        { capturedScope: scope, expectedPayloadSha256: SAMPLE_SHA, activeJobRef, isStale: () => false },
        { renderPdf, poll: networkPoll, sleep: async () => {}, pollMaxAttempts: 2 },
      ),
    ).rejects.toThrow('Failed to fetch');
    expect(renderPdf).toHaveBeenCalledTimes(1);
    expect(activeJobRef.current).toEqual({
      scopeKey: scope,
      jobId: 'job-live',
      payloadSha256: SAMPLE_SHA,
    });

    const terminalPoll = vi.fn(async () => {
      throw new ApiError('CLOSING_DOSSIER_PDF_BUSY', 503, null);
    });
    await expect(
      runClosingDossierPdfPollOrRender(
        { capturedScope: scope, expectedPayloadSha256: SAMPLE_SHA, activeJobRef, isStale: () => false },
        { renderPdf, poll: terminalPoll, sleep: async () => {}, pollMaxAttempts: 2 },
      ),
    ).rejects.toMatchObject({ code: 'CLOSING_DOSSIER_PDF_BUSY' });
    expect(activeJobRef.current).toBeNull();
  });
});
