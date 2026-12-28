// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for eSign Wave 45A Slice 144 (#12609): 1-Click Renewal & Addendum Actions
// from the Renewal Calendar and Renewal Radar views.
// Verifies pre-fill of original parties, contract reference, and suggested new term dates,
// deterministic AI-off summary notes, 44px mobile touch targets, SignRenewalCalendar row wiring,
// AddendumComposer pre-fill parity, and VI/EN i18n parity.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { SignObligationRenewalListItem, SignRadarDepositItem } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  RenewalQuickActions,
  buildRenewalFollowupTarget,
  buildRenewalQuickActionContext,
  buildRenewalQuickSummaryNote,
  extractRenewalParentSigners,
} from '../src/components/sign/renewal-quick-actions.tsx';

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
    api: node([]),
    orpc: node([]),
    client: node([]),
    clientForOrg: () => node([]),
    orglessClient: node([]),
    getCurrentOrg: () => 'demo',
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
    queryClient: new QC(),
    serverOrigin: () => 'http://localhost',
  };
});

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, ...props }: { children?: ReactNode } & Record<string, unknown>) => (
    <a {...props}>{children}</a>
  ),
  useRouter: () => undefined,
}));

vi.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({ status: 'off' as const, isPending: false }),
}));

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) => (open ? <div>{children}</div> : null),
  DialogContent: ({ children, ...props }: { children: ReactNode } & Record<string, unknown>) => (
    <div {...props}>{children}</div>
  ),
  DialogDescription: ({ children }: { children: ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
}));

const { SignRenewalCalendar } = await import('../src/components/sign/sign-renewal-calendar.tsx');
const { AddendumComposer } = await import('../src/components/sign/addendum-composer.tsx');

function renderWithIntl(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

const SAMPLE_RENEWAL: SignObligationRenewalListItem = {
  envelope: {
    id: '01950000-0000-7000-8000-000000000144',
    title: 'Hợp đồng thuê văn phòng Q1',
    status: 'completed',
    routingMode: 'sequential',
    sourceKind: 'standalone',
    sourceId: null,
    sourceFileId: '01950000-0000-7000-8000-000000000145',
    inspectStatus: 'passed',
    sealStatus: 'sealed',
    certificateCode: 'SIGN-2026-Q1-144',
    pageCount: 6,
    expiresAt: null,
    sentAt: '2026-01-01T02:00:00Z',
    completedAt: '2026-01-02T03:00:00Z',
    voidedAt: null,
    expiredAt: null,
    version: 1,
    createdBy: '01950000-0000-7000-8000-000000000101',
    createdAt: '2026-01-01T01:00:00Z',
    updatedAt: '2026-01-02T03:00:00Z',
    signerSummary: { total: 2, signed: 2, waitingForMe: false },
    recipients: [
      {
        displayName: 'Nguyễn Minh An',
        initials: 'MA',
        status: 'signed',
        signerRole: 'signer',
      },
      {
        displayName: 'Công ty TNHH Minh Khang',
        initials: 'MK',
        status: 'signed',
        signerRole: 'signer',
      },
    ],
  },
  obligation: {
    id: '01950000-0000-7000-8000-000000000244',
    orgId: '01950000-0000-7000-8000-000000000501',
    envelopeId: '01950000-0000-7000-8000-000000000144',
    status: 'confirmed',
    counterpartyName: 'Công ty TNHH Minh Khang',
    effectiveDate: '2026-01-01',
    expiryDate: '2026-12-31',
    renewalNoticeDays: 30,
    autoRenew: false,
    contractValue: '180000000',
    currency: 'VND',
    obligations: [],
    proposal: null,
    promptVersion: null,
    confirmedBy: '01950000-0000-7000-8000-000000000101',
    confirmedAt: '2026-01-02T04:00:00Z',
    createdBy: '01950000-0000-7000-8000-000000000101',
    createdAt: '2026-01-02T04:00:00Z',
    updatedAt: '2026-01-02T04:00:00Z',
  },
  renewalNoticeDate: '2026-12-01',
  daysUntilNotice: 5,
  daysUntilExpiry: 35,
  pendingObligationCount: 0,
  overdueObligationCount: 0,
  nextObligationDueDate: null,
};

const SAMPLE_DEPOSIT: SignRadarDepositItem = {
  envelopeId: '01950000-0000-7000-8000-000000000999',
  title: 'Hợp đồng thiết kế nội thất',
  amount: '15000000',
  currency: 'VND',
  memoToken: 'CK-99990000',
  dueDays: 7,
  dueDate: '2026-12-10',
  daysUntilDue: 14,
  completedAt: '2026-11-20T03:00:00Z',
  signerNoticeAt: null,
  financeBankAccount: null,
  signerName: 'Studio An',
};

describe('Renewal quick action context & summary helpers (#12609)', () => {
  it('pre-fills original parties, contract reference, decimal amount, and suggested new term dates (+1d / +12m)', () => {
    const ctx = buildRenewalQuickActionContext(SAMPLE_RENEWAL, { todayIso: '2026-11-26' });
    expect(ctx.parentEnvelopeId).toBe(SAMPLE_RENEWAL.envelope.id);
    expect(ctx.parentTitle).toBe('Hợp đồng thuê văn phòng Q1');
    expect(ctx.certificateCode).toBe('SIGN-2026-Q1-144');
    expect(ctx.completedAt).toBe('2026-01-02T03:00:00Z');
    expect(ctx.parentEffectiveDate).toBe('2026-01-01');
    expect(ctx.parentExpiryDate).toBe('2026-12-31');
    expect(ctx.suggestedEffectiveDate).toBe('2027-01-01');
    expect(ctx.suggestedNewExpiryDate).toBe('2028-01-01');
    expect(ctx.contractValue).toBe('180000000');
    expect(ctx.currency).toBe('VND');
    expect(ctx.parentSigners).toEqual([
      { name: 'Nguyễn Minh An', signerRole: 'signer' },
      { name: 'Công ty TNHH Minh Khang', signerRole: 'signer' },
    ]);
    expect(ctx.superseded).toBe(false);
  });

  it('falls back to counterpartyName when envelope recipients are absent and supports 6m/24m durations', () => {
    const entryWithoutRecipients: SignObligationRenewalListItem = {
      ...SAMPLE_RENEWAL,
      envelope: { ...SAMPLE_RENEWAL.envelope, recipients: undefined },
      obligation: { ...SAMPLE_RENEWAL.obligation, expiryDate: null, currency: 'USD', contractValue: '2400.50' },
    };
    expect(extractRenewalParentSigners(entryWithoutRecipients)).toEqual([
      { name: 'Công ty TNHH Minh Khang' },
    ]);
    const ctx = buildRenewalQuickActionContext(entryWithoutRecipients, {
      todayIso: '2026-11-26',
      durationMonths: 6,
    });
    expect(ctx.suggestedEffectiveDate).toBe('2026-11-26');
    expect(ctx.suggestedNewExpiryDate).toBe('2027-05-26');
    expect(ctx.currency).toBe('USD');
    expect(ctx.contractValue).toBe('2400.50');
  });

  it('never relabels unsupported currencies (e.g. EUR) as VND when pre-filling addendum or renewal followup targets', () => {
    const eurEntry: SignObligationRenewalListItem = {
      ...SAMPLE_RENEWAL,
      obligation: {
        ...SAMPLE_RENEWAL.obligation,
        currency: 'EUR',
        contractValue: '10000',
      },
    };
    const ctx = buildRenewalQuickActionContext(eurEntry, { todayIso: '2026-11-26' });
    expect(ctx.contractValue).toBeNull();
    expect(ctx.currency).toBe('VND');

    const followup = buildRenewalFollowupTarget(eurEntry);
    expect(followup.defaultContractValue).toBeNull();
    expect(followup.defaultCurrency).toBe('VND');

    const note = buildRenewalQuickSummaryNote(ctx, 'addendum', 'vi');
    expect(note).not.toContain('10.000');
    expect(note).not.toContain('VND');
  });

  it('builds deterministic AI-off summary notes with immutable parent reference only (never stale on date/value edits)', () => {
    const ctx = buildRenewalQuickActionContext(SAMPLE_RENEWAL, { todayIso: '2026-11-26' });
    const viNote = buildRenewalQuickSummaryNote(ctx, 'addendum', 'vi');
    const enNote = buildRenewalQuickSummaryNote(ctx, 'renew', 'en');

    expect(viNote).toContain('Hợp đồng thuê văn phòng Q1');
    expect(viNote).toContain('SIGN-2026-Q1-144');
    expect(viNote).toContain('Nguyễn Minh An');
    expect(viNote).not.toContain('2028-01-01');
    expect(viNote).not.toContain('180.000.000');
    expect(viNote).not.toContain('\u2014');

    expect(enNote).toContain('Renewal of contract "Hợp đồng thuê văn phòng Q1"');
    expect(enNote).toContain('Original certificate: SIGN-2026-Q1-144');
    expect(enNote).toContain('Original parties: Nguyễn Minh An, Công ty TNHH Minh Khang');
    expect(enNote).not.toContain('\u2014');
  });
});

describe('RenewalQuickActions UI & SignRenewalCalendar wiring (#12609)', () => {
  it('renders 44px (min-h-11) Renew and Create Addendum quick actions in VI and EN', () => {
    const viHtml = renderWithIntl(
      <RenewalQuickActions
        entry={SAMPLE_RENEWAL}
        onRenew={() => undefined}
        onAddendum={() => undefined}
      />,
      'vi',
    );
    expect(viHtml).toContain(`data-testid="sign-renewal-quick-actions-${SAMPLE_RENEWAL.envelope.id}"`);
    expect(viHtml).toContain(`data-testid="sign-renewal-quick-renew-${SAMPLE_RENEWAL.envelope.id}"`);
    expect(viHtml).toContain(`data-testid="sign-renewal-quick-addendum-${SAMPLE_RENEWAL.envelope.id}"`);
    expect(viHtml).toContain('Gia hạn');
    expect(viHtml).toContain('Tạo phụ lục');
    expect(viHtml).toContain('min-h-11');
    expect(viHtml).not.toContain('\u2014');

    const enHtml = renderWithIntl(
      <RenewalQuickActions
        entry={SAMPLE_RENEWAL}
        onRenew={() => undefined}
        onAddendum={() => undefined}
      />,
      'en',
    );
    expect(enHtml).toContain('Renew');
    expect(enHtml).toContain('Create Addendum');
  });

  it('mounts RenewalQuickActions on renewal rows inside SignRenewalCalendar with AI off, and omits them for deposits or unauthorized roles', () => {
    const htmlWithActions = renderWithIntl(
      <SignRenewalCalendar
        slug="demo"
        todayYmd="2026-11-26"
        renewals={[SAMPLE_RENEWAL]}
        deposits={[SAMPLE_DEPOSIT]}
        canCreateFollowupFor={() => true}
        onRenew={() => undefined}
        onAddendum={() => undefined}
      />,
      'vi',
    );
    expect(htmlWithActions).toContain(`data-testid="sign-renewal-quick-renew-${SAMPLE_RENEWAL.envelope.id}"`);
    expect(htmlWithActions).toContain(`data-testid="sign-renewal-quick-addendum-${SAMPLE_RENEWAL.envelope.id}"`);
    expect(htmlWithActions).not.toContain(`data-testid="sign-renewal-quick-renew-${SAMPLE_DEPOSIT.envelopeId}"`);
    expect(htmlWithActions).not.toContain('data-testid="sign-renewal-calendar-vy"');

    const htmlDenied = renderWithIntl(
      <SignRenewalCalendar
        slug="demo"
        todayYmd="2026-11-26"
        renewals={[SAMPLE_RENEWAL]}
        canCreateFollowupFor={() => false}
        onRenew={() => undefined}
        onAddendum={() => undefined}
      />,
      'vi',
    );
    expect(htmlDenied).not.toContain(`data-testid="sign-renewal-quick-renew-${SAMPLE_RENEWAL.envelope.id}"`);
    expect(htmlDenied).not.toContain(`data-testid="sign-renewal-quick-addendum-${SAMPLE_RENEWAL.envelope.id}"`);
  });

  it('pre-fills AddendumComposer cleanly from RenewalQuickActionContext with AI off', () => {
    const ctx = buildRenewalQuickActionContext(SAMPLE_RENEWAL, { todayIso: '2026-11-26' });
    const note = buildRenewalQuickSummaryNote(ctx, 'addendum', 'vi');
    const html = renderWithIntl(
      <AddendumComposer
        open
        onOpenChange={() => undefined}
        parentEnvelopeId={ctx.parentEnvelopeId}
        parentTitle={ctx.parentTitle}
        completedAt={ctx.completedAt}
        certificateCode={ctx.certificateCode}
        parentSigners={ctx.parentSigners}
        defaultPreset="term_extension"
        defaultEffectiveDate={ctx.suggestedEffectiveDate}
        defaultNewExpiryDate={ctx.suggestedNewExpiryDate}
        defaultContractValue={ctx.contractValue}
        defaultCurrency={ctx.currency}
        defaultCoverMessage={note}
        onCreated={() => undefined}
      />,
      'vi',
    );
    expect(html).toContain('data-testid="sign-addendum-composer-dialog"');
    expect(html).toContain('SIGN-2026-Q1-144');
    expect(html).toContain('Nguyễn Minh An');
    expect(html).toContain('2027-01-01');
    expect(html).toContain('2028-01-01');
    expect(html).toContain('180000000');

    const loadingHtml = renderWithIntl(
      <AddendumComposer
        open
        onOpenChange={() => undefined}
        parentEnvelopeId={ctx.parentEnvelopeId}
        parentTitle={ctx.parentTitle}
        parentSigners={ctx.parentSigners}
        parentReferenceLoading
        parentReferenceError="Network error"
        onRetryParentReference={() => undefined}
        onCreated={() => undefined}
      />,
      'vi',
    );
    expect(loadingHtml).toContain('data-testid="addendum-parent-ref-error"');
    expect(loadingHtml).toContain('data-testid="addendum-parent-ref-retry-btn"');
    expect(loadingHtml).toContain('disabled=""');
  });

  it('maintains VI/EN i18n parity, <= 140 chars copy-ratchet, and zero em dashes for sign.renewalQuickActions', () => {
    const viKeys = Object.keys(viCatalog.sign.renewalQuickActions).sort();
    const enKeys = Object.keys(en.sign.renewalQuickActions).sort();
    expect(viKeys).toEqual(enKeys);
    for (const key of viKeys) {
      const viVal = viCatalog.sign.renewalQuickActions[key as keyof typeof viCatalog.sign.renewalQuickActions];
      const enVal = en.sign.renewalQuickActions[key as keyof typeof en.sign.renewalQuickActions];
      expect(viVal.length).toBeGreaterThan(0);
      expect(enVal.length).toBeGreaterThan(0);
      expect(viVal.length).toBeLessThanOrEqual(140);
      expect(enVal.length).toBeLessThanOrEqual(140);
      expect(viVal).not.toContain('\u2014');
      expect(enVal).not.toContain('\u2014');
    }
  });
});
