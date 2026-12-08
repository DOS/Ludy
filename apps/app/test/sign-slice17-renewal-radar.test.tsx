// SPDX-License-Identifier: AGPL-3.0-only
// Node SSR unit tests for eSign Slice 17 (#7489): Minimal Renewal, Obligation & VietQR Deposit Radar + Vy 3-line brief.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import type { SignObligationRenewalListItem, SignRadarDepositItem } from '../src/lib/sign-api.ts';

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({
      children,
      to,
      params,
      className,
      ...rest
    }: {
      children?: ReactNode;
      to: string;
      params?: Record<string, string>;
      className?: string;
    } & Record<string, unknown>) =>
      createElement(
        'a',
        {
          href: to.replace(/\$(\w+)/g, (_m, k: string) => params?.[k] ?? ''),
          ...(className ? { className } : {}),
          ...(typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : {}),
        },
        children,
      ),
    useParams: () => ({ slug: 'acme' }),
    useNavigate: () => vi.fn(),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? path : [...path, options.input],
            queryFn: () => Promise.reject(new Error('not fetched')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: new QC(),
    client: {},
    clientForOrg: () => ({}),
    orglessClient: {},
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

const { SignRenewalRadarSection, buildDepositReminderCopy } = await import('../src/routes/sign-envelopes.tsx');

function renderLocale(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  const client = new QueryClient();
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

const SAMPLE_RENEWAL: SignObligationRenewalListItem = {
  envelope: {
    id: '01900000-0000-7000-8000-000000000101',
    title: 'Hợp đồng thuê văn phòng Q1',
    status: 'completed',
    routingMode: 'parallel',
    sourceKind: 'standalone',
    sourceId: null,
    sourceFileId: '01900000-0000-7000-8000-000000000201',
    inspectStatus: 'passed',
    sealStatus: 'sealed',
    certificateCode: 'CS-ABCD-1234-EFGH',
    pageCount: 4,
    expiresAt: null,
    sentAt: '2026-01-01T00:00:00.000Z',
    completedAt: '2026-01-02T00:00:00.000Z',
    voidedAt: null,
    expiredAt: null,
    version: 1,
    createdBy: '01900000-0000-7000-8000-000000000301',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    signerSummary: { total: 1, signed: 1, waitingForMe: false },
  },
  obligation: {
    id: '01900000-0000-7000-8000-000000000401',
    orgId: '01900000-0000-7000-8000-000000000501',
    envelopeId: '01900000-0000-7000-8000-000000000101',
    status: 'confirmed',
    counterpartyName: 'Công ty TNHH Bình An',
    effectiveDate: '2026-01-01',
    expiryDate: '2026-12-20',
    renewalNoticeDays: 30,
    autoRenew: false,
    contractValue: '120000000',
    currency: 'VND',
    obligations: [],
    proposal: null,
    promptVersion: null,
    confirmedBy: '01900000-0000-7000-8000-000000000301',
    confirmedAt: '2026-01-03T00:00:00.000Z',
    createdBy: '01900000-0000-7000-8000-000000000301',
    createdAt: '2026-01-03T00:00:00.000Z',
    updatedAt: '2026-01-03T00:00:00.000Z',
  },
  renewalNoticeDate: '2026-11-20',
  daysUntilNotice: -5,
  daysUntilExpiry: 25,
  pendingObligationCount: 1,
  overdueObligationCount: 0,
  nextObligationDueDate: '2026-12-15',
};

const SAMPLE_DEPOSIT_PENDING: SignRadarDepositItem = {
  envelopeId: '01900000-0000-7000-8000-000000000102',
  title: 'Hợp đồng thiết kế nội thất',
  amount: '15000000',
  currency: 'VND',
  memoToken: 'CK-ABCD1234',
  dueDays: 5,
  dueDate: '2026-12-10',
  daysUntilDue: -2,
  completedAt: '2026-12-05T00:00:00.000Z',
  signerNoticeAt: null,
  financeBankAccount: '1121',
  signerName: 'Nguyễn Văn An',
};

const SAMPLE_DEPOSIT_NOTIFIED: SignRadarDepositItem = {
  ...SAMPLE_DEPOSIT_PENDING,
  envelopeId: '01900000-0000-7000-8000-000000000103',
  title: 'Hợp đồng bảo trì hệ thống',
  memoToken: 'CK-XYZ98765',
  signerNoticeAt: '2026-12-07T08:00:00.000Z',
};

const noopProps = {
  slug: 'acme',
  isLoading: false,
  isError: false,
  onFilterChange: () => undefined,
  vyBrief: null,
  vyBriefPending: false,
  onRequestVyBrief: () => undefined,
  selectedPeekId: null,
  onPeekRowClick: () => undefined,
  onOpenPeek: () => undefined,
  canCreateFollowupFor: () => true,
  onOpenFollowup: () => undefined,
  onDownloadSealed: () => undefined,
  pendingRowAction: null,
  renderEnvelopeTitleControl: (item: { title: string }) => <span className="max-md:min-h-11">{item.title}</span>,
  onCopyDepositReminder: () => undefined,
};

describe('SignRenewalRadarSection (Slice 17, #7489)', () => {
  it('keeps sign-renewals-list unmounted when 0 rows exist and renders the calm brief strip + filter pills', () => {
    const html = renderLocale(
      <SignRenewalRadarSection
        {...noopProps}
        renewalItems={[]}
        depositItems={[]}
        radarFilter="all"
      />,
    );
    expect(html).not.toContain('data-testid="sign-renewals-list"');
    expect(html).toContain('data-testid="sign-renewal-brief-card"');
    expect(html).toContain('data-testid="sign-renewal-brief-vy-btn"');
    expect(html).toContain('Mọi hợp đồng và khoản cọc đều ổn định.');
    expect(html).toContain('data-testid="sign-radar-filters"');
    expect(html).toContain('Tất cả');
    expect(html).toContain('Sắp hết hạn');
    expect(html).toContain('Nghĩa vụ');
    expect(html).toContain('Cọc VietQR');
    expect(html).toContain('max-md:min-h-11');
  });

  it('preserves slice7b1 renewal row selectors, notice badge, and followup button alongside VietQR deposit rows', () => {
    const html = renderLocale(
      <SignRenewalRadarSection
        {...noopProps}
        renewalItems={[SAMPLE_RENEWAL]}
        depositItems={[SAMPLE_DEPOSIT_PENDING, SAMPLE_DEPOSIT_NOTIFIED]}
        summary={{
          expiringCount: 1,
          obligationCount: 1,
          depositCount: 2,
          overdueDepositCount: 1,
          totalDepositAmount: '30000000',
        }}
        radarFilter="all"
      />,
    );
    expect(html).toContain('data-testid="sign-renewals-list"');
    expect(html).toContain(`data-peek-row="${SAMPLE_RENEWAL.envelope.id}"`);
    expect(html).toContain('Đang trong hạn báo trước');
    expect(html).toContain('data-testid="sign-renewal-followup-btn"');

    // Pending deposit shows copy-only Nhắc cọc button; signer-notified deposit shows Mở đối soát link.
    expect(html).toContain(`data-testid="sign-radar-deposit-row-${SAMPLE_DEPOSIT_PENDING.envelopeId}"`);
    expect(html).toContain(`data-testid="sign-deposit-remind-btn-${SAMPLE_DEPOSIT_PENDING.envelopeId}"`);
    expect(html).toContain('Nhắc cọc');
    expect(html).toContain(`data-testid="sign-deposit-reconcile-btn-${SAMPLE_DEPOSIT_NOTIFIED.envelopeId}"`);
    expect(html).toContain('Mở đối soát');
    expect(html).toContain('CK-ABCD1234');
  });

  it('filters strictly to VietQR deposits when deposits pill is selected', () => {
    const html = renderLocale(
      <SignRenewalRadarSection
        {...noopProps}
        renewalItems={[SAMPLE_RENEWAL]}
        depositItems={[SAMPLE_DEPOSIT_PENDING]}
        radarFilter="deposits"
      />,
    );
    expect(html).not.toContain(`data-peek-row="${SAMPLE_RENEWAL.envelope.id}"`);
    expect(html).toContain(`data-testid="sign-radar-deposit-row-${SAMPLE_DEPOSIT_PENDING.envelopeId}"`);
  });

  it('builds a copy-only human deposit reminder containing title, formatted amount, due date, and memo token', () => {
    const copy = buildDepositReminderCopy(
      SAMPLE_DEPOSIT_PENDING,
      (amount) => `${amount} VND`,
      (d) => d,
      (key, values) =>
        key === 'radar.remindTemplateWithDue'
          ? `Nhắc cọc "${values?.title}": ${values?.amount}, hạn ${values?.dueDate} (${values?.memo}).`
          : `Nhắc cọc "${values?.title}": ${values?.amount} (${values?.memo}).`,
    );
    expect(copy).toContain('Hợp đồng thiết kế nội thất');
    expect(copy).toContain('15000000 VND');
    expect(copy).toContain('2026-12-10');
    expect(copy).toContain('CK-ABCD1234');
  });
});
