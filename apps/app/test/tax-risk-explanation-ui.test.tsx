// SPDX-License-Identifier: AGPL-3.0-only
// UI tests for issue #8646 (RISK-3):
// - Month-End Hub Tab 2 Cross-Audit Pair 7 (finding + household not_applicable)
// - Per-finding explanation status badges (unexplained / explained (vN) / reopened)
// - Accessible Giải trình & Lịch sử drawer (Ly draft + AI-off fallback checklist, disposition,
//   textarea, attachment, reopened snapshot diff, v1 -> vN timeline)
// - CIT Estimate Card collapsed-by-default optional Pair 7 fields
// - Full vi/en i18n parity including aiMeter.features.finance_tax_risk_explanation_draft
import { QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory, createRootRoute, createRouter } from '@tanstack/react-router';
import { renderToString } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type {
  TaxRiskAuditOut,
  TaxRiskExplanationDraftOut,
  TaxRiskExplanationHistoryItemContract,
  TaxRiskFindingContract,
} from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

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
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve(null) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    client: node([]),
    queryClient: cache.current,
    apiFetch: () => undefined,
    getCurrentOrg: () => null,
    errorMessage: String,
    uploadFiles: vi.fn(),
  };
});

const { CrossAuditPanel, TaxRiskExplanationDrawerContent } = await import('../src/routes/month-end-hub.tsx');
const { CitYearInputForm, citYearInputRequest, parseCitCarryforwardRows } = await import('../src/routes/cit-estimate-card.tsx');

const ENTITY_ID = '0190a000-0000-7000-8000-000000000001';

const FINDING_UNEXPLAINED: TaxRiskFindingContract = {
  pair: 'cit_deductibility_provisional',
  code: 'cit_tt96_tk811_penalties',
  severity: 'high',
  hardBlocker: false,
  count: 2,
  amount: '12000000',
  findingKey: 'cit_deductibility_provisional:cit_tt96_tk811_penalties',
  explanationState: 'unexplained',
  latestDisposition: null,
  latestVersion: null,
  latestRecordedAt: null,
};

const FINDING_EXPLAINED: TaxRiskFindingContract = {
  pair: 'cit_deductibility_provisional',
  code: 'cit_tt96_welfare_cap',
  severity: 'medium',
  hardBlocker: false,
  count: 1,
  amount: '8500000',
  findingKey: 'cit_deductibility_provisional:cit_tt96_welfare_cap',
  explanationState: 'explained',
  latestDisposition: 'explained',
  latestVersion: 2,
  latestRecordedAt: '2026-10-21T09:00:00.000Z',
};

const FINDING_REOPENED: TaxRiskFindingContract = {
  pair: 'cit_deductibility_provisional',
  code: 'cit_decree132_interest_cap',
  severity: 'high',
  hardBlocker: false,
  count: 1,
  amount: '150000000',
  findingKey: 'cit_deductibility_provisional:cit_decree132_interest_cap',
  explanationState: 'reopened',
  latestDisposition: 'remediation_planned',
  latestVersion: 1,
  latestRecordedAt: '2026-10-18T10:30:00.000Z',
  previousSnapshot: {
    code: 'cit_decree132_interest_cap',
    count: 1,
    amount: '100000000',
    metrics: { hardBlocker: false, pair: 'cit_deductibility_provisional', severity: 'high' },
  },
  currentSnapshot: {
    code: 'cit_decree132_interest_cap',
    count: 1,
    amount: '150000000',
    metrics: { hardBlocker: false, pair: 'cit_deductibility_provisional', severity: 'high' },
  },
};

const SAMPLE_HISTORY: TaxRiskExplanationHistoryItemContract[] = [
  {
    id: '0190a000-0000-7000-8000-000000000101',
    legalEntityId: ENTITY_ID,
    period: '2026-10',
    findingKey: 'cit_deductibility_provisional:cit_decree132_interest_cap',
    findingCode: 'cit_decree132_interest_cap',
    version: 1,
    supersedesId: null,
    disposition: 'explained',
    evidenceFingerprint: 'a'.repeat(64),
    evidenceSnapshot: {
      code: 'cit_decree132_interest_cap',
      count: 1,
      amount: '100000000',
      metrics: { hardBlocker: false, pair: 'cit_deductibility_provisional', severity: 'high' },
    },
    explanation: 'Đã lập bảng tính EBITDA quý 3 và theo dõi phần vượt trần chuyển kỳ.',
    attachmentFileId: '0190a000-0000-7000-8000-000000000201',
    recordedBy: '0190a000-0000-7000-8000-000000000301',
    recordedByName: 'Nguyễn Minh',
    createdAt: '2026-10-18T10:30:00.000Z',
  },
  {
    id: '0190a000-0000-7000-8000-000000000102',
    legalEntityId: ENTITY_ID,
    period: '2026-10',
    findingKey: 'cit_deductibility_provisional:cit_decree132_interest_cap',
    findingCode: 'cit_decree132_interest_cap',
    version: 2,
    supersedesId: '0190a000-0000-7000-8000-000000000101',
    disposition: 'remediation_planned',
    evidenceFingerprint: 'b'.repeat(64),
    evidenceSnapshot: {
      code: 'cit_decree132_interest_cap',
      count: 1,
      amount: '150000000',
      metrics: { hardBlocker: false, pair: 'cit_deductibility_provisional', severity: 'high' },
    },
    explanation: 'Cập nhật lại bảng tính sau khi ghi nhận thêm lãi vay tháng 10.',
    attachmentFileId: null,
    recordedBy: '0190a000-0000-7000-8000-000000000301',
    recordedByName: 'Nguyễn Minh',
    createdAt: '2026-10-22T14:15:00.000Z',
  },
];

async function renderInRouter(locale: 'vi' | 'en', element: React.ReactElement): Promise<string> {
  const rootRoute = createRootRoute({ component: () => element });
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ['/acme/accounting/month-end'] }),
  });
  await router.load();
  return renderToString(
    <QueryClientProvider client={cache.current}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        <RouterProvider router={router} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('RISK-3 Month-End Hub Pair 7 & explanation badges', () => {
  it('renders Pair 7 findings with Vietnamese & English explanation status badges and drawer trigger buttons', async () => {
    const audit: TaxRiskAuditOut = {
      month: '2026-10',
      legalEntityId: ENTITY_ID,
      regime: 'tt133',
      score: 55,
      riskBand: 'high_risk',
      counts: { high: 2, medium: 1, low: 0, hardBlockers: 0 },
      pairs: [
        {
          key: 'cit_deductibility_provisional',
          status: 'finding',
          highestSeverity: 'high',
          findings: [FINDING_UNEXPLAINED, FINDING_EXPLAINED, FINDING_REOPENED],
        },
      ],
      findings: [FINDING_UNEXPLAINED, FINDING_EXPLAINED, FINDING_REOPENED],
      explainedCount: 1,
      reopenedCount: 1,
    };

    const viHtml = await renderInRouter(
      'vi',
      <CrossAuditPanel
        audit={audit}
        month="2026-10"
        slug="acme"
        legalEntityId={ENTITY_ID}
        initialExpanded={{ cit_deductibility_provisional: true }}
      />,
    );
    expect(viHtml).toContain('data-testid="cross-audit-pair-cit_deductibility_provisional"');
    expect(viHtml).toContain('7. Chi phí được trừ thuế TNDN và thuế tạm nộp 80%');
    expect(viHtml).toContain('Chưa giải trình');
    expect(viHtml).toContain('Đã giải trình (v2)');
    expect(viHtml).toContain('Tự mở lại do số liệu đổi');
    expect(viHtml).toContain('Giải trình &amp; Lịch sử');
    expect(viHtml).toContain('Chi phí lãi vay thuần vượt trần 30% EBITDA theo NĐ 132/2020');

    const enHtml = await renderInRouter(
      'en',
      <CrossAuditPanel
        audit={audit}
        month="2026-10"
        slug="acme"
        legalEntityId={ENTITY_ID}
        initialExpanded={{ cit_deductibility_provisional: true }}
      />,
    );
    expect(enHtml).toContain('7. CIT Deductibility &amp; 80% Provisional CIT');
    expect(enHtml).toContain('Unexplained');
    expect(enHtml).toContain('Explained (v2)');
    expect(enHtml).toContain('Reopened (figures changed)');
    expect(enHtml).toContain('Explain &amp; History');
  });

  it('preserves Pair 7 not_applicable badge for household entities', async () => {
    const householdAudit: TaxRiskAuditOut = {
      month: '2026-10',
      legalEntityId: ENTITY_ID,
      regime: 'tt133',
      score: 100,
      riskBand: 'low_risk',
      counts: { high: 0, medium: 0, low: 0, hardBlockers: 0 },
      pairs: [
        {
          key: 'cit_deductibility_provisional',
          status: 'not_applicable',
          highestSeverity: null,
          findings: [],
        },
      ],
      findings: [],
    };

    const viHtml = await renderInRouter(
      'vi',
      <CrossAuditPanel audit={householdAudit} month="2026-10" slug="acme" legalEntityId={ENTITY_ID} />,
    );
    expect(viHtml).toContain('data-testid="pair-status-cit_deductibility_provisional"');
    expect(viHtml).toContain('Không phát sinh');

    const enHtml = await renderInRouter(
      'en',
      <CrossAuditPanel audit={householdAudit} month="2026-10" slug="acme" legalEntityId={ENTITY_ID} />,
    );
    expect(enHtml).toContain('Not applicable');
  });
});

describe('RISK-3 Giải trình & Lịch sử drawer content', () => {
  const noop = () => undefined;

  it('renders reopened snapshot diff, Ly fallback checklist, disposition/textarea/attachment form, and v1->v2 timeline', () => {
    const fallbackDraft: TaxRiskExplanationDraftOut = {
      ai: 'off',
      fallback: true,
      draft: 'Gợi ý giải trình: Doanh nghiệp có phát sinh giao dịch liên kết nên cần đối chiếu bảng tính EBITDA.',
      checklist: [
        'Bảng tính EBITDA và giới hạn chi phí lãi vay thuần được trừ',
        'Hợp đồng vay và bảng kê chi phí lãi vay trong kỳ',
      ],
    };

    const html = renderToString(
      <QueryClientProvider client={cache.current}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <TaxRiskExplanationDrawerContent
            finding={FINDING_REOPENED}
            month="2026-10"
            legalEntityId={ENTITY_ID}
            canWrite={true}
            orgLoaded={true}
            historyItems={SAMPLE_HISTORY}
            historyLoading={false}
            draftResult={fallbackDraft}
            draftPending={false}
            draftError={null}
            disposition="remediation_planned"
            explanation={fallbackDraft.draft}
            attachmentName="bang-tinh-ebitda.pdf"
            attachmentUploading={false}
            attachmentError={null}
            savePending={false}
            saveError={null}
            savedVersion={2}
            onRequestDraft={noop}
            onDispositionChange={noop}
            onExplanationChange={noop}
            onAttachmentSelect={noop}
            onAttachmentClear={noop}
            onSubmit={noop}
          />
        </IntlProvider>
      </QueryClientProvider>,
    );

    expect(html).toContain('data-testid="explanation-reopened-banner"');
    expect(html).toContain('data-testid="explanation-snapshot-diff"');
    expect(html).toMatch(/100[.,]000[.,]000/);
    expect(html).toMatch(/150[.,]000[.,]000/);
    expect(html).toContain('Gợi ý giải trình &amp; hồ sơ (Ly)');
    expect(html).toContain('data-testid="explanation-ly-surface"');
    expect(html).toContain('data-ai-mode="fallback"');
    expect(html).toContain('data-testid="explanation-ly-checklist"');
    expect(html).toContain('Bảng tính EBITDA và giới hạn chi phí lãi vay thuần được trừ');
    expect(html).toContain('data-testid="explanation-disposition-select"');
    expect(html).toContain('data-testid="explanation-textarea"');
    expect(html).toContain('data-testid="explanation-attachment-input"');
    expect(html).toContain('bang-tinh-ebitda.pdf');
    expect(html).toContain('data-testid="explanation-history-timeline"');
    expect(html).toContain('data-testid="explanation-history-v1"');
    expect(html).toContain('data-testid="explanation-history-v2"');
    expect(html).toContain('Nguyễn Minh');
    expect(html).toContain('Có tệp đính kèm');
    expect(html).toContain('Đã lưu giải trình phiên bản v2.');
  });

  it('fails closed for viewer and loading org roles while keeping explanation history readable (#11233)', () => {
    const baseProps = {
      finding: FINDING_REOPENED,
      month: '2026-10',
      legalEntityId: ENTITY_ID,
      historyItems: SAMPLE_HISTORY,
      historyLoading: false,
      draftResult: null,
      draftPending: false,
      draftError: null,
      disposition: 'explained' as const,
      explanation: '',
      attachmentName: null,
      attachmentUploading: false,
      attachmentError: null,
      savePending: false,
      saveError: null,
      savedVersion: null,
      onRequestDraft: noop,
      onDispositionChange: noop,
      onExplanationChange: noop,
      onAttachmentSelect: noop,
      onAttachmentClear: noop,
      onSubmit: noop,
    };

    // 1. Default (org still loading -> fail-closed: no write form, no AI draft, no upload, no premature notice)
    const loadingHtml = renderToString(
      <QueryClientProvider client={cache.current}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <TaxRiskExplanationDrawerContent {...baseProps} />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(loadingHtml).not.toContain('data-testid="explanation-ly-draft-btn"');
    expect(loadingHtml).not.toContain('data-testid="explanation-record-form"');
    expect(loadingHtml).not.toContain('data-testid="explanation-attachment-input"');
    expect(loadingHtml).not.toContain('data-testid="explanation-readonly-notice"');
    expect(loadingHtml).toContain('data-testid="explanation-history-timeline"');
    expect(loadingHtml).toContain('data-testid="explanation-history-v1"');

    // 2. Loaded viewer role -> fail-closed + localized read-only notice (vi & en) + readable history
    const viewerViHtml = renderToString(
      <QueryClientProvider client={cache.current}>
        <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
          <TaxRiskExplanationDrawerContent {...baseProps} canWrite={false} orgLoaded={true} />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(viewerViHtml).not.toContain('data-testid="explanation-ly-draft-btn"');
    expect(viewerViHtml).not.toContain('data-testid="explanation-record-form"');
    expect(viewerViHtml).not.toContain('data-testid="explanation-attachment-input"');
    expect(viewerViHtml).toContain('data-testid="explanation-readonly-notice"');
    expect(viewerViHtml).toContain('Tài khoản chỉ xem có thể theo dõi lịch sử giải trình');
    expect(viewerViHtml).toContain('data-testid="explanation-history-timeline"');

    const viewerEnHtml = renderToString(
      <QueryClientProvider client={cache.current}>
        <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
          <TaxRiskExplanationDrawerContent {...baseProps} canWrite={false} orgLoaded={true} />
        </IntlProvider>
      </QueryClientProvider>,
    );
    expect(viewerEnHtml).not.toContain('data-testid="explanation-record-form"');
    expect(viewerEnHtml).toContain('data-testid="explanation-readonly-notice"');
    expect(viewerEnHtml).toContain('Viewer accounts can inspect explanation history');
    expect(viMessages.financeMonthEndHub.crossAudit.explanation.readOnlyHint.trim()).not.toBe('');
    expect(enMessages.financeMonthEndHub.crossAudit.explanation.readOnlyHint.trim()).not.toBe('');
  });
});

describe('RISK-3 CIT Estimate Card collapsed-by-default optional fields & i18n parity', () => {
  const noop = () => undefined;

  it('renders Pair 7 optional fields collapsed by default for thisYear (vi/en) and omits them for priorYear', () => {
    const collapsedViHtml = renderToString(
      <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
        <CitYearInputForm
          kind="thisYear"
          year={2026}
          foundedOn=""
          amount=""
          related={false}
          amountValid
          dateValid
          pending={false}
          saved={false}
          error={null}
          onFoundedOn={noop}
          onAmount={noop}
          onRelated={noop}
          onSubmit={noop}
        />
      </IntlProvider>,
    );
    expect(collapsedViHtml).toContain('data-testid="cit-inputs-advanced"');
    expect(collapsedViHtml).toContain('aria-expanded="false"');
    expect(collapsedViHtml).not.toContain('data-testid="cit-input-registered-charter-capital"');

    const viHtml = renderToString(
      <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
        <CitYearInputForm
          kind="thisYear"
          year={2026}
          foundedOn=""
          amount=""
          related={false}
          defaultAdvancedOpen
          amountValid
          dateValid
          pending={false}
          saved={false}
          error={null}
          onFoundedOn={noop}
          onAmount={noop}
          onRelated={noop}
          onSubmit={noop}
        />
      </IntlProvider>,
    );
    expect(viHtml).toContain('aria-expanded="true"');
    expect(viHtml).toContain('Vốn điều lệ đăng ký (đồng)');
    expect(viHtml).toContain('Có giao dịch liên kết (NĐ 132)');
    expect(viHtml).toContain('Lãi vay không được trừ chuyển kỳ trước (5 năm)');

    const enHtml = renderToString(
      <IntlProvider locale="en" messages={catalog('en')} timeZone="Asia/Ho_Chi_Minh">
        <CitYearInputForm
          kind="thisYear"
          year={2026}
          foundedOn=""
          amount=""
          related={false}
          defaultAdvancedOpen
          amountValid
          dateValid
          pending={false}
          saved={false}
          error={null}
          onFoundedOn={noop}
          onAmount={noop}
          onRelated={noop}
          onSubmit={noop}
        />
      </IntlProvider>,
    );
    expect(enHtml).toContain('Registered charter capital (VND)');
    expect(enHtml).toContain('Has related-party transactions (Decree 132)');
    expect(enHtml).toContain('Prior disallowed interest carry-forward (5-year FIFO)');

    const priorHtml = renderToString(
      <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
        <CitYearInputForm
          kind="priorYear"
          year={2025}
          foundedOn=""
          amount=""
          related={false}
          amountValid
          dateValid
          pending={false}
          saved={false}
          error={null}
          onFoundedOn={noop}
          onAmount={noop}
          onRelated={noop}
          onSubmit={noop}
        />
      </IntlProvider>,
    );
    expect(priorHtml).not.toContain('data-testid="cit-inputs-advanced"');
  });

  it('validates 5-year carry-forward rows and includes optional Pair 7 fields in citYearInputRequest', () => {
    expect(
      parseCitCarryforwardRows(
        [
          { originYear: '2023', remainingAmount: '120.000.000' },
          { originYear: '', remainingAmount: '' },
        ],
        2026,
      ),
    ).toEqual([{ originYear: 2023, remainingAmount: '120000000' }]);
    expect(parseCitCarryforwardRows([{ originYear: '2026', remainingAmount: '1000000' }], 2026)).toBeNull();
    expect(parseCitCarryforwardRows([{ originYear: '2024', remainingAmount: '-500' }], 2026)).toBeNull();

    const view = {
      foundedOn: null,
      filedRevenue: null,
      expectedRevenue: null,
      relatedCompany: false,
      hasRelatedPartyTransactions: false,
      priorDisallowedInterestCarryforward: [],
      registeredCharterCapital: null,
    };
    expect(
      citYearInputRequest('thisYear', 2026, 'le-1', view, {
        foundedOn: '',
        whole: '',
        related: false,
        registeredCharterCapitalWhole: '2000000000',
        hasRelatedPartyTransactions: true,
        priorDisallowedInterestCarryforward: [{ originYear: 2024, remainingAmount: '45000000' }],
      }),
    ).toEqual({
      year: 2026,
      legalEntityId: 'le-1',
      foundedOn: null,
      expectedRevenue: null,
      filedRevenue: null,
      relatedCompany: false,
      registeredCharterCapital: '2000000000',
      hasRelatedPartyTransactions: true,
      priorDisallowedInterestCarryforward: [{ originYear: 2024, remainingAmount: '45000000' }],
    });
  });

  it('registers finance_tax_risk_explanation_draft in both vi and en AI meter feature catalogs', () => {
    expect(viMessages.aiMeter.features.finance_tax_risk_explanation_draft).toBeTruthy();
    expect(enMessages.aiMeter.features.finance_tax_risk_explanation_draft).toBeTruthy();
  });
});
