// SPDX-License-Identifier: AGPL-3.0-only
// Wave 40E (Slice 121, #12137): Comprehensive regression & 375px mobile/a11y QA suite for Wave 38 & Wave 39 eSign:
// - Wave 38A: SignDeveloperQuickstartCard (tabs, 44px targets, aria-live, zero secret leakage, VI/EN)
// - Wave 38B: CeremonyChangeRequestModal & EnvelopeChangeRequestsCard (paired labels, 44px, 375px wrap, confidential AI hide)
// - Wave 38C: SignBulkBatchDetailPage Ops Console (7 status pills, aria-live polling, 44px actions, VI/EN)
// - Wave 38D: EnvelopeKycCard (Watermarked CCCD Audit PDF button, 44px inputs, paired labels, confidential AI notice)
// - Wave 39A: Guided Field Jump-Nav (100% AI-off ordering, progress, wrap-around jump, Alt+N shortcut guard)
// - Wave 39B: SignRenewalCalendar & formula-safe CSV / RFC 5545 .ics export (44px buttons, confidential exclusion, VI/EN)
// - Wave 39C: SignRecentTemplatesStrip & reusable template eligibility (aria-label, aria-current, 44px, confidential guard)
// - Wave 39D: SignQuickFollowUpCard & Zalo safe group copy (aria-live, zero token leakage, confidential privacy notice, VI/EN)
// - Wave 39E: SignCompletionHandoffKit QR & /-/sign/verify #sha256= strict fragment validation (role="img", 44px, XSS rejection)
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type {
  SignBulkGetResult,
  SignEnvelopeChangeRequestsListResult,
  SignKycListResultContract,
  SignObligationRenewalListItem,
} from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import {
  findNextIncompleteField,
  getRequiredFieldProgress,
  isAltNShortcut,
  orderSignFieldsByPosition,
  type PublicSignNavField,
} from '../src/features/sign/public-sign-field-nav.ts';
import {
  buildVerifyQrUrl,
  formatShortSha256,
  parseVerifySha256Fragment,
} from '../src/features/sign/verify-fragment.ts';
import { buildSafeGroupProgressMessage } from '../src/lib/sign-follow-up-copy.ts';
import {
  RENEWAL_EXPORT_UTF8_BOM,
  buildAppRenewalCalendarIcs,
  buildAppRenewalRegisterCsv,
} from '../src/lib/sign-renewal-export.ts';
import {
  isSaveAsReusableTemplateEligible,
  selectRecentTemplates,
  type TemplateFilterableItem,
} from '../src/lib/sign-template-filter.ts';

const MOCK_BATCH_ID = '01950000-0000-7000-8000-000000000901';
const MOCK_ENV_ID = '01950000-0000-7000-8000-000000000902';
const MOCK_USER_ID = '01950000-0000-7000-8000-000000000903';
const MOCK_ORG_ID = '01950000-0000-7000-8000-000000000904';
const MOCK_SHA256 = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

vi.mock('@tanstack/react-router', async () => {
  const { createElement } = await import('react');
  return {
    Link: ({ children, className, to }: { children?: ReactNode; className?: string; to?: string }) =>
      createElement('a', { href: to ?? '#mock-link', className }, children),
    useNavigate: () => vi.fn(),
    useParams: () => ({ slug: 'demo', batchId: MOCK_BATCH_ID }),
    useSearch: () => ({}),
  };
});

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement } = await import('react');
  const wrap =
    (tag: string) =>
    ({
      children,
      className,
      ...rest
    }: { children?: ReactNode | undefined; className?: string } & Record<string, unknown>) =>
      createElement(
        tag,
        {
          ...(className ? { className } : {}),
          ...(typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : {}),
        },
        children,
      );
  return {
    Dialog: ({ open = true, children }: { open?: boolean; children?: ReactNode }) =>
      open ? createElement('div', { 'data-slot': 'dialog' }, children) : null,
    DialogClose: wrap('button'),
    DialogContent: wrap('div'),
    DialogDescription: wrap('p'),
    DialogFooter: wrap('div'),
    DialogHeader: wrap('div'),
    DialogTitle: wrap('h2'),
    DialogTrigger: wrap('button'),
  };
});

vi.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:8080',
  apiUrl: (path: string) => path,
  apiFetch: vi.fn(),
  apiErrorFromResponse: vi.fn(),
  retryWhileBusy: vi.fn(),
  getCurrentOrg: () => 'demo',
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  return {
    orpc: {
      ai: {
        meter: {
          queryOptions: () => ({
            queryKey: ['ai', 'meter'],
            queryFn: async () => ({ aiOn: false, state: 'ok', resetAt: null, percent: null }),
          }),
        },
      },
      chart: {
        get: {
          queryOptions: () => ({
            queryKey: ['chart', 'get'],
            queryFn: async () => ({ agents: [] }),
          }),
        },
        templates: {
          queryOptions: () => ({
            queryKey: ['chart', 'templates'],
            queryFn: async () => [],
          }),
        },
      },
      sign: {
        bulk: {
          get: {
            queryOptions: ({ input }: { input: { bulkSendId: string } }) => ({
              queryKey: ['sign', 'bulk', 'get', input.bulkSendId],
              queryFn: async () => null,
            }),
            key: ({ input }: { input: { bulkSendId: string } }) => ['sign', 'bulk', 'get', input.bulkSendId],
          },
          list: {
            queryOptions: () => ({
              queryKey: ['sign', 'bulk', 'list'],
              queryFn: async () => ({ items: [] }),
            }),
            key: () => ['sign', 'bulk', 'list'],
          },
          key: () => ['sign', 'bulk'],
        },
      },
    },
    queryClient: new QC({ defaultOptions: { queries: { retry: false } } }),
    client: {},
    getCurrentOrg: () => 'demo',
    isStepUpRequired: () => false,
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
  };
});

import {
  SignDeveloperQuickstartCard,
  buildSignDeveloperQuickstartSnippets,
} from '../src/components/sign-developer-quickstart.tsx';
import { CeremonyChangeRequestModal } from '../src/components/sign/ceremony-change-request-modal.tsx';
import { EnvelopeChangeRequestsCard } from '../src/components/sign/envelope-change-requests-card.tsx';
import { EnvelopeKycCard } from '../src/components/sign/envelope-kyc-card.tsx';
import { SignCompletionHandoffKit } from '../src/components/sign/sign-completion-handoff-kit.tsx';
import { SignQuickFollowUpCard, type SignQuickFollowUpSigner } from '../src/components/sign/SignQuickFollowUpCard.tsx';
import { SignRecentTemplatesStrip } from '../src/components/sign/sign-recent-templates-strip.tsx';
import { SignRenewalCalendar } from '../src/components/sign/sign-renewal-calendar.tsx';
import { SignBulkBatchDetailPage } from '../src/routes/sign-bulk.tsx';

function renderWithProviders(node: ReactNode, qc: QueryClient, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function assertPairedLabels(html: string): void {
  const labelForMatches = new Set(Array.from(html.matchAll(/<label[^>]+for="([^"]+)"/g), (m) => m[1]!));
  for (const tagMatch of html.matchAll(/<(input|select|textarea)\b[^>]*>/g)) {
    const tag = tagMatch[0];
    if (tag.includes('type="hidden"')) continue;
    const idMatch = tag.match(/\bid="([^"]+)"/);
    expect(idMatch, `control missing id: ${tag}`).not.toBeNull();
    expect(labelForMatches.has(idMatch![1]!), `control missing paired <label for="${idMatch![1]}">`).toBe(true);
  }
}

function makeRenewalItem(
  n: number,
  overrides: {
    title?: string;
    counterpartyName?: string | null;
    sourceKind?: SignObligationRenewalListItem['envelope']['sourceKind'];
    expiryDate?: string | null;
    renewalNoticeDate?: string | null;
  } = {},
): SignObligationRenewalListItem {
  const id = `01950000-0000-7000-8000-${String(n).padStart(12, '0')}`;
  return {
    envelope: {
      id,
      title: overrides.title ?? `Hop dong dich vu ${String(n)}`,
      status: 'completed',
      routingMode: 'parallel',
      sourceKind: overrides.sourceKind ?? 'standalone',
      sourceId: null,
      sourceFileId: null,
      inspectStatus: 'passed',
      sealStatus: 'sealed',
      certificateCode: null,
      pageCount: 2,
      expiresAt: null,
      sentAt: '2026-01-01T00:00:00Z',
      completedAt: '2026-01-02T00:00:00Z',
      voidedAt: null,
      expiredAt: null,
      version: 1,
      createdBy: MOCK_USER_ID,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-02T00:00:00Z',
      signerSummary: {
        total: 1,
        signed: 1,
        waitingForMe: false,
      },
    },
    obligation: {
      id: `01950000-0000-7000-8000-${String(n + 1000).padStart(12, '0')}`,
      orgId: MOCK_ORG_ID,
      envelopeId: id,
      status: 'confirmed',
      counterpartyName: overrides.counterpartyName === undefined ? 'Cong ty TNHH Minh Phat' : overrides.counterpartyName,
      effectiveDate: '2026-01-01',
      expiryDate: overrides.expiryDate === undefined ? '2027-01-20' : overrides.expiryDate,
      renewalNoticeDays: 30,
      autoRenew: true,
      contractValue: '15000000',
      currency: 'VND',
      obligations: [],
      proposal: null,
      promptVersion: null,
      confirmedBy: MOCK_USER_ID,
      confirmedAt: '2026-01-02T00:00:00Z',
      supersededByEnvelopeId: null,
      createdBy: MOCK_USER_ID,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-02T00:00:00Z',
    },
    renewalNoticeDate: overrides.renewalNoticeDate === undefined ? '2026-12-21' : overrides.renewalNoticeDate,
    daysUntilNotice: 11,
    daysUntilExpiry: 41,
    pendingObligationCount: 1,
    overdueObligationCount: 0,
    nextObligationDueDate: '2026-12-25',
  };
}

const MULTI_SIGNERS: readonly SignQuickFollowUpSigner[] = [
  {
    id: 's-1',
    name: 'Nguyen Van An',
    roleLabel: 'Giam doc',
    signerRole: 'signer',
    routingOrder: 1,
    status: 'signed',
  },
  {
    id: 's-2',
    name: 'Tran Thi Binh',
    roleLabel: 'Ke toan',
    signerRole: 'signer',
    routingOrder: 2,
    status: 'pending',
  },
  {
    id: 's-3',
    name: 'Le Minh Chau',
    roleLabel: 'Doi tac',
    signerRole: 'signer',
    routingOrder: 3,
    status: 'waiting',
  },
];

describe('Wave 40E (Slice 121): Wave 38 & Wave 39 Regression & 375px Mobile Polish QA Suite (#12137)', () => {
  it('Wave 38A: SignDeveloperQuickstartCard renders VI/EN with 44px targets, ARIA semantics, 375px wrapping, and zero secrets', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    for (const locale of ['vi', 'en'] as const) {
      const html = renderWithProviders(
        <SignDeveloperQuickstartCard orgSlug="minh-phat" defaultOpen defaultTab="embed" />,
        qc,
        locale,
      );
      expect(html).toContain('data-testid="sign-developer-quickstart-card"');
      expect(html).toContain('aria-label=');
      expect(html).toContain('min-h-11');
      expect(html).toContain('flex-wrap');
      expect(html).toContain('overflow-x-auto');
      expect(html).toContain('min-w-0 space-y-4');
    }

    const snippets = buildSignDeveloperQuickstartSnippets({
      embedBaseUrl: 'https://sign.example.vn',
      apiBaseUrl: 'https://sign.example.vn',
      orgSlug: 'minh-phat',
    });
    for (const code of Object.values(snippets)) {
      expect(code).not.toMatch(/ludy_sk_/);
      expect(code).not.toMatch(/whsec_/);
    }
  });

  it('Wave 38B: Change-Request Modal and Card enforce paired labels, 44px targets, 375px break-words, and confidential AI exclusion', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    for (const locale of ['vi', 'en'] as const) {
      const modalHtml = renderWithProviders(
        <CeremonyChangeRequestModal open onOpenChange={() => {}} token="tok-synthetic" currentPage={2} pageCount={5} />,
        qc,
        locale,
      );
      expect(modalHtml).toContain('data-testid="ceremony-change-request-dialog"');
      expect(modalHtml).toContain('min-h-11');
      expect(modalHtml).toContain('flex-col-reverse');
      assertPairedLabels(modalHtml);
    }

    const listData: SignEnvelopeChangeRequestsListResult = {
      openCount: 1,
      items: [
        {
          id: '01950000-0000-7000-8000-000000000811',
          envelopeId: MOCK_ENV_ID,
          signerId: '01950000-0000-7000-8000-000000000812',
          signerName: 'Tran Thi Binh',
          signerRoleLabel: 'Ben B',
          pageNumber: 2,
          clauseExcerpt: 'Dieu 4.2 Thanh toan trong vong 15 ngay lam viec',
          comment: 'De nghi sua thoi han thanh toan thanh 30 ngay.',
          status: 'open',
          resolvedBy: null,
          resolvedAt: null,
          createdAt: '2026-12-22T09:00:00.000Z',
          updatedAt: '2026-12-22T09:00:00.000Z',
        },
      ],
    };
    qc.setQueryData(['sign', 'changeRequests', MOCK_ENV_ID], listData);

    const standardHtml = renderWithProviders(
      <EnvelopeChangeRequestsCard
        envelopeId={MOCK_ENV_ID}
        envelopeStatus="sent"
        sourceKind="standalone"
        canWrite
        onJumpToPage={() => {}}
        onOpenRevision={() => {}}
      />,
      qc,
      'vi',
    );
    expect(standardHtml).toContain('data-testid="envelope-change-requests-card"');
    expect(standardHtml).toContain('data-testid="change-requests-revise-btn"');
    expect(standardHtml).toContain('data-testid="change-requests-ai-summary-btn"');
    expect(standardHtml).toContain('data-testid="change-request-address-01950000-0000-7000-8000-000000000811"');
    expect(standardHtml).toContain('min-h-11');
    expect(standardHtml).toContain('break-words');
    expect(standardHtml).toContain('flex-wrap');
    expect(standardHtml).toContain('role="status"');
    expect(standardHtml).toContain('aria-live="polite"');

    for (const confidentialKind of ['hr_contract', 'meeting_minutes']) {
      const confHtml = renderWithProviders(
        <EnvelopeChangeRequestsCard
          envelopeId={MOCK_ENV_ID}
          envelopeStatus="sent"
          sourceKind={confidentialKind}
          canWrite
          onJumpToPage={() => {}}
          onOpenRevision={() => {}}
        />,
        qc,
        'en',
      );
      expect(confHtml).not.toContain('data-testid="change-requests-ai-summary-btn"');
    }
  });

  it('Wave 38C: Bulk Send Operations Console renders 7 status pills, aria-live polling, 44px controls, and VI/EN copy', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const bulkDetail: SignBulkGetResult = {
      templateTitle: 'Hop dong lao dong chuan',
      canManage: true,
      statusBreakdown: {
        queued: 1,
        sent: 1,
        viewed: 0,
        signed: 1,
        declined: 0,
        failed: 1,
        cancelled: 0,
      },
      batch: {
        id: MOCK_BATCH_ID,
        templateId: '01950000-0000-7000-8000-000000000905',
        title: 'Dot ky quy 4',
        subject: null,
        message: null,
        targetRoleKey: 'signer_1',
        deliveryMode: 'link',
        requireEmailOtp: false,
        allowDelegation: false,
        expiresAt: null,
        sourceKind: 'csv',
        status: 'partial_failure',
        recipientCount: 4,
        sentCount: 2,
        failedCount: 1,
        cancelledCount: 0,
        aiChecked: false,
        createdBy: MOCK_USER_ID,
        startedAt: '2026-12-22T08:00:00.000Z',
        finishedAt: '2026-12-22T08:05:00.000Z',
        cancelledAt: null,
        cancelledBy: null,
        version: 1,
        createdAt: '2026-12-22T08:00:00.000Z',
        updatedAt: '2026-12-22T08:05:00.000Z',
      },
      recipients: [
        {
          id: '01950000-0000-7000-8000-000000000911',
          rowIndex: 1,
          recipientName: 'Nguyen Van An',
          recipientEmail: 'an@example.vn',
          recipientPhone: null,
          crmPartyId: null,
          envelopeId: MOCK_ENV_ID,
          status: 'sent',
          opsStatus: 'sent',
          errorCode: null,
          attempts: 1,
          processedAt: '2026-12-22T08:01:00.000Z',
          sentAt: '2026-12-22T08:01:00.000Z',
          viewedAt: null,
          signedAt: null,
          envelopeStatus: 'sent',
          createdAt: '2026-12-22T08:00:00.000Z',
          updatedAt: '2026-12-22T08:01:00.000Z',
        },
        {
          id: '01950000-0000-7000-8000-000000000912',
          rowIndex: 2,
          recipientName: 'Tran Thi Binh',
          recipientEmail: 'binh@example.vn',
          recipientPhone: null,
          crmPartyId: null,
          envelopeId: null,
          status: 'failed',
          opsStatus: 'failed',
          errorCode: 'SIGN_BULK_DISPATCH_FAILED',
          attempts: 1,
          processedAt: '2026-12-22T08:02:00.000Z',
          sentAt: null,
          viewedAt: null,
          signedAt: null,
          envelopeStatus: null,
          createdAt: '2026-12-22T08:00:00.000Z',
          updatedAt: '2026-12-22T08:02:00.000Z',
        },
      ],
    };
    qc.setQueryData(['sign', 'bulk', 'get', MOCK_BATCH_ID], bulkDetail);

    for (const locale of ['vi', 'en'] as const) {
      const html = renderWithProviders(<SignBulkBatchDetailPage />, qc, locale);
      expect(html).toContain('data-testid="sign-bulk-detail-summary"');
      expect(html).toContain('data-testid="sign-bulk-retry-failed-btn"');
      expect(html).toContain('data-testid="sign-bulk-export-all-csv-btn"');
      expect(html).toContain('data-testid="sign-bulk-export-failed-csv-btn"');
      for (const opsStatus of ['queued', 'sent', 'viewed', 'signed', 'declined', 'failed', 'cancelled'] as const) {
        expect(html).toContain(`data-testid="sign-bulk-ops-pill-${opsStatus}"`);
      }
      expect(html).toContain('aria-pressed=');
      expect(html).toContain('data-testid="sign-bulk-vy-anomaly-btn"');
      expect(html).toContain('data-testid="sign-bulk-mint-link-1"');
      expect(html).toContain('min-h-11');
      expect(html).toContain('grid-cols-2');
    }

    const activeQc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    activeQc.setQueryData(['sign', 'bulk', 'get', MOCK_BATCH_ID], {
      ...bulkDetail,
      batch: { ...bulkDetail.batch, status: 'processing', finishedAt: null },
    });
    const activeHtml = renderWithProviders(<SignBulkBatchDetailPage />, activeQc, 'vi');
    expect(activeHtml).toContain('aria-live="polite"');
    expect(activeHtml).toContain('data-testid="sign-bulk-cancel-batch-btn"');
  });

  it('Wave 38D: EnvelopeKycCard renders Watermarked CCCD Audit PDF button, paired labels, 44px mobile inputs, and confidential AI notice', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const kycData: SignKycListResultContract = {
      envelopeId: MOCK_ENV_ID,
      canWrite: true,
      items: [
        {
          fieldId: '01950000-0000-7000-8000-000000000921',
          signerId: '01950000-0000-7000-8000-000000000922',
          signerName: 'Nguyen Van An',
          signerEmail: 'an@example.vn',
          signerRoleLabel: 'Ben B',
          fieldLabel: 'Anh CCCD mat truoc',
          fileId: '01950000-0000-7000-8000-000000000923',
          filename: 'cccd-front.jpg',
          contentType: 'image/jpeg',
          sizeBytes: 124_500,
          fileSha256: MOCK_SHA256,
          filledAt: '2026-12-22T09:00:00.000Z',
          obligationCounterpartyName: 'Cong ty TNHH Minh Phat',
          check: null,
        },
      ],
    };
    qc.setQueryData(['sign', 'kyc', MOCK_ENV_ID], kycData);

    const standardHtml = renderWithProviders(
      <EnvelopeKycCard
        envelopeId={MOCK_ENV_ID}
        hasUploadedAttachments
        sourceKind="standalone"
        onDownloadAttachment={() => {}}
        onDownloadWatermarkedKycPdf={() => {}}
      />,
      qc,
      'vi',
    );
    expect(standardHtml).toContain('data-testid="sign-kyc-card"');
    expect(standardHtml).toContain('data-testid="sign-kyc-download-watermarked-pdf"');
    expect(standardHtml).toContain('data-testid="sign-kyc-analyze-vy-01950000-0000-7000-8000-000000000921"');
    expect(standardHtml).toContain('max-md:min-h-11');
    expect(standardHtml).toContain('min-w-0 truncate');
    assertPairedLabels(standardHtml);

    for (const confidentialKind of ['hr_contract', 'meeting_minutes']) {
      const confHtml = renderWithProviders(
        <EnvelopeKycCard
          envelopeId={MOCK_ENV_ID}
          hasUploadedAttachments
          sourceKind={confidentialKind}
          onDownloadAttachment={() => {}}
          onDownloadWatermarkedKycPdf={() => {}}
        />,
        qc,
        'en',
      );
      expect(confHtml).toContain('data-testid="sign-kyc-confidential-ai-note"');
      expect(confHtml).not.toContain('data-testid="sign-kyc-analyze-vy-01950000-0000-7000-8000-000000000921"');
    }
  });

  it('Wave 39A: Guided Field Jump-Nav computes deterministic progress, wrap-around jumps, and Alt+N shortcut guard', () => {
    const fields: readonly PublicSignNavField[] = [
      { id: 'f-p2', fieldType: 'signature', required: true, pageNumber: 2, yNorm: 0.7, xNorm: 0.2 },
      { id: 'f-p1-b', fieldType: 'text', required: true, pageNumber: 1, yNorm: 0.5, xNorm: 0.1 },
      { id: 'f-p1-a', fieldType: 'text', required: true, pageNumber: 1, yNorm: 0.2, xNorm: 0.1 },
      { id: 'f-opt', fieldType: 'text', required: false, pageNumber: 1, yNorm: 0.1, xNorm: 0.1 },
      { id: 'f-hidden', fieldType: 'text', required: true, pageNumber: 1, yNorm: 0.3, xNorm: 0.1, visible: false },
    ];

    const ordered = orderSignFieldsByPosition(fields.filter((f) => f.required && f.visible !== false));
    expect(ordered.map((f) => f.id)).toEqual(['f-p1-a', 'f-p1-b', 'f-p2']);

    const progress = getRequiredFieldProgress(fields, {
      'f-p1-a': { valueText: 'Nguyen Van An' },
    });
    expect(progress.total).toBe(3);
    expect(progress.completed).toBe(1);
    expect(progress.remaining).toBe(2);
    expect(progress.isComplete).toBe(false);
    expect(progress.firstIncompleteField?.id).toBe('f-p1-b');

    expect(findNextIncompleteField(fields, { 'f-p1-a': { valueText: 'Nguyen Van An' } }, 'f-p1-b')?.id).toBe('f-p2');
    expect(findNextIncompleteField(fields, { 'f-p1-a': { valueText: 'Nguyen Van An' } }, 'f-p2')?.id).toBe('f-p1-b');

    expect(isAltNShortcut({ altKey: true, ctrlKey: false, metaKey: false, key: 'n', code: 'KeyN' })).toBe(true);
    expect(isAltNShortcut({ altKey: true, ctrlKey: true, metaKey: false, key: 'n', code: 'KeyN' })).toBe(false);
    expect(isAltNShortcut({ altKey: false, ctrlKey: false, metaKey: false, key: 'n', code: 'KeyN' })).toBe(false);
  });

  it('Wave 39B: SignRenewalCalendar renders 44px export buttons in VI/EN and produces formula-safe CSV + confidential-free ICS', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const renewals: readonly SignObligationRenewalListItem[] = [
      makeRenewalItem(1, {
        title: '=HYPERLINK("http://evil.example","Click")',
        counterpartyName: '+SUM(A1:A2)',
        sourceKind: 'standalone',
      }),
      makeRenewalItem(2, {
        title: 'Hop dong lao dong bao mat',
        sourceKind: 'hr_contract',
      }),
      makeRenewalItem(3, {
        title: 'Bien ban hop noi bo',
        sourceKind: 'meeting_minutes',
      }),
    ];

    for (const locale of ['vi', 'en'] as const) {
      const html = renderWithProviders(
        <SignRenewalCalendar slug="demo" renewals={renewals} todayYmd="2026-12-10" />,
        qc,
        locale,
      );
      expect(html).toContain('data-testid="sign-renewal-calendar"');
      expect(html).toContain('data-testid="sign-renewal-calendar-export-csv"');
      expect(html).toContain('data-testid="sign-renewal-calendar-export-ics"');
      expect(html).toContain('role="group"');
      expect(html).toContain('aria-pressed=');
      expect(html).toContain('min-h-11');
      expect(html).toContain('flex-wrap');
    }

    const csv = buildAppRenewalRegisterCsv(renewals, { locale: 'vi' });
    expect(csv.startsWith(RENEWAL_EXPORT_UTF8_BOM)).toBe(true);
    expect(csv).toContain("'=HYPERLINK");
    expect(csv).toContain("'+SUM(A1:A2)");
    expect(csv).not.toContain('Hop dong lao dong bao mat');
    expect(csv).not.toContain('Bien ban hop noi bo');

    const ics = buildAppRenewalCalendarIcs(renewals, { locale: 'en', todayYmd: '2026-12-10' });
    expect(ics).toContain('BEGIN:VCALENDAR');
    expect(ics).toContain('BEGIN:VEVENT');
    expect(ics).not.toContain('Hop dong lao dong bao mat');
    expect(ics).not.toContain('Bien ban hop noi bo');
  });

  it('Wave 39C: SignRecentTemplatesStrip renders accessible 44px buttons in VI/EN and blocks confidential/commercial template conversion', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const items: readonly (TemplateFilterableItem & { fieldCount: number })[] = [
      {
        id: 'tpl-1',
        title: 'Hop dong dich vu chuan',
        description: null,
        status: 'active',
        roleCount: 2,
        fieldCount: 5,
        directLink: null,
        createdAt: '2026-12-01T08:00:00Z',
        updatedAt: '2026-12-18T08:00:00Z',
      },
      {
        id: 'tpl-2',
        title: 'Mau da luu tru',
        description: null,
        status: 'archived',
        roleCount: 1,
        fieldCount: 2,
        directLink: null,
        createdAt: '2026-12-01T08:00:00Z',
        updatedAt: '2026-12-20T08:00:00Z',
      },
    ];
    const recent = selectRecentTemplates(items);
    expect(recent.map((i) => i.id)).toEqual(['tpl-1']);

    for (const locale of ['vi', 'en'] as const) {
      const html = renderWithProviders(
        <SignRecentTemplatesStrip items={recent} selectedId="tpl-1" onSelect={() => {}} />,
        qc,
        locale,
      );
      expect(html).toContain('data-testid="sign-tpl-recent-strip"');
      expect(html).toContain('aria-label=');
      expect(html).toContain('aria-current="true"');
      expect(html).toContain('min-h-11');
      expect(html).toContain('truncate');
    }

    expect(isSaveAsReusableTemplateEligible({ status: 'completed', sourceKind: 'standalone', canWrite: true })).toBe(true);
    expect(isSaveAsReusableTemplateEligible({ status: 'completed', sourceKind: 'hr_contract', canWrite: true })).toBe(false);
    expect(isSaveAsReusableTemplateEligible({ status: 'completed', sourceKind: 'meeting_minutes', canWrite: true })).toBe(false);
    expect(isSaveAsReusableTemplateEligible({ status: 'completed', sourceKind: 'crm_quote', canWrite: true })).toBe(false);
    expect(isSaveAsReusableTemplateEligible({ status: 'completed', sourceKind: 'standalone', canWrite: false })).toBe(false);
  });

  it('Wave 39D: SignQuickFollowUpCard enforces aria-live, 44px wrap targets, zero signing token leakage, and confidential privacy notices', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    for (const locale of ['vi', 'en'] as const) {
      const html = renderWithProviders(
        <SignQuickFollowUpCard
          orgSlug="demo"
          envelopeId={MOCK_ENV_ID}
          envelopeTitle="Hop dong cung cap dich vu"
          status="in_progress"
          routingMode="sequential"
          sourceKind="standalone"
          expiresAt="2026-12-30T10:00:00.000Z"
          signers={MULTI_SIGNERS}
          canManageLinks
        />,
        qc,
        locale,
      );
      expect(html).toContain('data-testid="sign-quick-followup-card"');
      expect(html).toContain('data-testid="sign-quick-followup-live"');
      expect(html).toContain('aria-live="polite"');
      expect(html).toContain('min-h-11');
      expect(html).toContain('whitespace-normal');
      expect(html).not.toContain('/-/sign#');
    }

    const safeGroup = buildSafeGroupProgressMessage({
      envelopeTitle: 'Hop dong https://app.ludy.vn/-/sign#secretToken123456',
      signers: MULTI_SIGNERS,
      routingMode: 'sequential',
      sourceKind: 'standalone',
      dueDateText: '30/12/2026',
      locale: 'vi',
    });
    expect(safeGroup.allowed).toBe(true);
    expect(safeGroup.text).not.toContain('/-/sign#');
    expect(safeGroup.text).not.toContain('secretToken123456');

    for (const confidentialKind of ['hr_contract', 'meeting_minutes']) {
      const confHtml = renderWithProviders(
        <SignQuickFollowUpCard
          orgSlug="demo"
          envelopeId={MOCK_ENV_ID}
          envelopeTitle="Hop dong bao mat"
          status="sent"
          routingMode="parallel"
          sourceKind={confidentialKind}
          signers={MULTI_SIGNERS}
          canManageLinks
        />,
        qc,
        'vi',
      );
      expect(confHtml).toContain('data-testid="sign-quick-followup-confidential-notice"');
      expect(confHtml).not.toContain('data-testid="sign-quick-followup-copy-group"');
    }
  });

  it('Wave 39E: SignCompletionHandoffKit QR & /-/sign/verify #sha256= reject malformed fragments and preserve 44px a11y', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    for (const locale of ['vi', 'en'] as const) {
      const html = renderWithProviders(
        <SignCompletionHandoffKit
          envelope={{
            id: MOCK_ENV_ID,
            title: 'Hop dong dich vu 2026',
            status: 'completed',
            sourceKind: 'standalone',
            sealStatus: 'sealed',
            sealedFileId: '01950000-0000-7000-8000-000000000999',
            certificateCode: 'LDY-2026-ABCDEF',
            sealedSha256: MOCK_SHA256,
            completedAt: '2026-12-22T10:00:00.000Z',
          }}
          signers={[
            {
              id: 's-1',
              name: 'Nguyen Van An',
              roleLabel: 'Ben A',
              signerRole: 'signer',
              routingOrder: 1,
              status: 'signed',
              signedAt: '2026-12-22T09:50:00.000Z',
              otpVerifiedAt: '2026-12-22T09:49:00.000Z',
            },
          ]}
          orgName="Cong ty Minh Phat"
          origin="https://app.ludy.vn"
          canUseAi={false}
        />,
        qc,
        locale,
      );
      expect(html).toContain('data-testid="sign-completion-handoff-kit"');
      expect(html).toContain('data-testid="sign-completion-kit-qr"');
      expect(html).toContain('role="img"');
      expect(html).toContain('aria-label=');
      expect(html).toContain('min-h-11');
      expect(html).toContain('break-all');
      expect(html).toContain('LDY-2026-ABCDEF');
    }

    const qrOnlyHtml = renderWithProviders(
      <SignCompletionHandoffKit
        envelope={{
          id: MOCK_ENV_ID,
          title: 'Hop dong dich vu 2026',
          status: 'completed',
          sourceKind: 'standalone',
          sealStatus: 'sealed',
          sealedFileId: '01950000-0000-7000-8000-000000000999',
          certificateCode: null,
          sealedSha256: MOCK_SHA256,
          completedAt: '2026-12-22T10:00:00.000Z',
        }}
        signers={[
          {
            id: 's-1',
            name: 'Nguyen Van An',
            roleLabel: 'Ben A',
            signerRole: 'signer',
            routingOrder: 1,
            status: 'signed',
            signedAt: '2026-12-22T09:50:00.000Z',
            otpVerifiedAt: null,
          },
        ]}
        orgName="Cong ty Minh Phat"
        origin="https://app.ludy.vn"
        canUseAi={false}
      />,
      qc,
      'vi',
    );
    expect(qrOnlyHtml).toContain('data-testid="sign-completion-kit-verify-qr-only"');
    expect(qrOnlyHtml).toContain(`#sha256=${MOCK_SHA256}`);

    // Strict #sha256= fragment validation invariants
    expect(parseVerifySha256Fragment(`#sha256=${MOCK_SHA256}`)).toBe(MOCK_SHA256);
    expect(parseVerifySha256Fragment(`#code=LDY-123&sha256=${MOCK_SHA256.toUpperCase()}`)).toBe(MOCK_SHA256);
    expect(parseVerifySha256Fragment('#sha256=short')).toBeNull();
    expect(parseVerifySha256Fragment(`#sha256=${'g'.repeat(64)}`)).toBeNull();
    expect(parseVerifySha256Fragment(`#sha256=${MOCK_SHA256}&sha256=${MOCK_SHA256}`)).toBeNull();
    expect(parseVerifySha256Fragment(`#sha256=${MOCK_SHA256}<script>alert(1)</script>`)).toBeNull();
    expect(parseVerifySha256Fragment(`#sha256=${MOCK_SHA256.slice(0, 32)}\n${MOCK_SHA256.slice(32)}`)).toBeNull();
    expect(parseVerifySha256Fragment('')).toBeNull();

    // Strict QR URL origin validation
    expect(buildVerifyQrUrl('https://app.ludy.vn', MOCK_SHA256)).toBe(
      `https://app.ludy.vn/-/sign/verify#sha256=${MOCK_SHA256}`,
    );
    expect(buildVerifyQrUrl('javascript:alert(1)', MOCK_SHA256)).toBeNull();
    expect(buildVerifyQrUrl('data:text/html,hi', MOCK_SHA256)).toBeNull();
    expect(buildVerifyQrUrl('https://app.ludy.vn', 'not-a-hash')).toBeNull();
    expect(formatShortSha256(MOCK_SHA256)).toBe('0123456789ab');
  });
});
