// SPDX-License-Identifier: AGPL-3.0-only
// Consolidated UI/component, 375px Zalo mobile layout, VI/EN i18n parity, zero-"Hoi <coworker>"
// invariant, and AI-on vs AI-off QA suite for eSign Waves 52-55 (Wave 55D, Slice 197, #13137).
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  QuoteDocument,
  SignDossierEnvelopeReadiness,
  SignDossierReadinessResult,
  SignObligationPendingProposalItem,
  SignPricingTableConfig,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  buildAccountingHandoverCsv,
  computeTaxAuditFilterCounts,
  filterEnvelopesByTaxAuditFilter,
} from '../src/lib/sign-accounting-handover.ts';
import {
  buildPreSignSummary,
  computePricingTableDepositBreakdown,
} from '../src/lib/sign-pre-sign-summary.ts';
import {
  countMobileFormDataFields,
  shouldDefaultToMobileFormMode,
} from '../src/features/sign/ceremony-mobile-form.ts';
import { validateVietnamMst } from '../src/features/sign/vietnam-mst.ts';
import {
  buildPostSealExpensePrefill,
} from '../src/features/sign/post-seal-expense.ts';
import type { PublicSellerContact, PublicSignViewState, SignEnvelopeSummary } from '../src/lib/sign-api.ts';

const testState = vi.hoisted(() => ({
  aiStatus: 'ready' as 'ready' | 'off',
  modules: ['sign', 'finance', 'crm', 'projects', 'hr'] as string[],
  readiness: null as SignDossierReadinessResult | null,
  apiQc: null as QueryClient | null,
}));

vi.mock('@tanstack/react-router', async () => {
  const { createElement } = await import('react');
  return {
    Link: ({
      children,
      className,
      to,
      ...rest
    }: { children?: ReactNode; className?: string; to?: string } & Record<string, unknown>) =>
      createElement(
        'a',
        {
          href: typeof to === 'string' ? to : '#',
          ...(className ? { className } : {}),
          ...(typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : {}),
        },
        children,
      ),
    useParams: () => ({ slug: 'acme' }),
    useNavigate: () => vi.fn(),
  };
});

vi.mock('@tanstack/react-query', async () => {
  const actual = await vi.importActual<typeof import('@tanstack/react-query')>(
    '@tanstack/react-query',
  );
  return {
    ...actual,
    useQuery: (options?: { queryKey?: readonly unknown[] }) => {
      const key0 = options?.queryKey?.[0];
      if (key0 === 'quote-document' && testState.apiQc) {
        const data = testState.apiQc.getQueryData(options!.queryKey!);
        return {
          data,
          isLoading: false,
          isFetching: false,
          isError: false,
          error: null,
          refetch: vi.fn(),
        };
      }
      return {
        data: testState.readiness,
        isLoading: false,
        isFetching: false,
        isError: false,
        error: null,
        refetch: vi.fn(),
      };
    },
    useMutation: () => ({
      isPending: false,
      isSuccess: false,
      isError: false,
      error: null,
      mutate: vi.fn(),
      reset: vi.fn(),
    }),
  };
});

vi.mock('@ludy/ui/components/dialog', () => ({
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? <div data-testid="mock-dialog">{children}</div> : null,
  DialogContent: ({ children, className, ...props }: { children?: ReactNode; className?: string }) => (
    <div className={className} {...props}>
      {children}
    </div>
  ),
  DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
  DialogDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
}));

vi.mock('@ludy/ui/components/sheet', () => ({
  Sheet: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? <div data-testid="mock-sheet">{children}</div> : null,
  SheetContent: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
  SheetHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SheetTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
  SheetDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  SheetBody: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SheetFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock('../src/lib/api-base.ts', () => ({
  apiUrl: (p: string) => p,
  normalizeApiBase: (raw: string | undefined) => (raw ?? '').trim(),
  serverOrigin: () => 'http://localhost',
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const qc = new QC({ defaultOptions: { queries: { retry: false } } });
  testState.apiQc = qc;
  const node = (segments: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_target, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? segments : [...segments, options.input],
            queryFn: () => Promise.resolve(null),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => segments;
        return node([...segments, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: qc,
    client: {},
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    takeOrgLeftNotice: () => null,
  };
});

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => testState.modules,
  useModulesVersion: () => 1,
}));

vi.mock('../src/lib/ai-availability.ts', () => ({
  useAiAvailability: () => ({
    status: testState.aiStatus,
    reason: testState.aiStatus === 'off' ? 'disabled' : undefined,
  }),
}));

vi.mock('../src/components/ai-meter.tsx', () => ({
  AiMeter: () => null,
}));

vi.mock('../src/components/ai-action-button.tsx', () => ({
  AiActionButton: ({
    children,
    disabled,
    ...props
  }: {
    children?: ReactNode;
    disabled?: boolean;
    [k: string]: unknown;
  }) => (
    <button
      type="button"
      data-ai-action="true"
      data-ai-status={testState.aiStatus}
      disabled={Boolean(disabled) || testState.aiStatus === 'off'}
      {...props}
    >
      {children}
    </button>
  ),
}));

vi.mock('../src/lib/screen-title.ts', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useScreenTitle: () => undefined,
}));

const { PendingObligationsBanner } = await import(
  '../src/components/sign/pending-obligations-banner.tsx'
);
const { CeremonyMobileModeToggle } = await import(
  '../src/components/sign/ceremony-mobile-form-sheet.tsx'
);
const {
  EnvelopeSmartViewsBar,
  computeEnvelopeSmartViewCounts,
  parseEnvelopeSmartViewParam,
} = await import('../src/components/sign/envelope-smart-views.tsx');
const { PostSealExpenseCard } = await import(
  '../src/components/sign/post-seal-expense-card.tsx'
);
const {
  HrContractPostSealCard,
  canShowHrContractPostSealCard,
} = await import('../src/components/sign/hr-contract-post-seal-card.tsx');
const { AuditDossierDialog } = await import(
  '../src/components/sign/audit-dossier-dialog.tsx'
);
const { CeremonyPricingTableField } = await import(
  '../src/components/sign/ceremony-pricing-table-field.tsx'
);
const { SellerContactStrip } = await import(
  '../src/components/sign/seller-contact-strip.tsx'
);
const { SignPacketTabs } = await import(
  '../src/components/sign/sign-packet-tabs.tsx'
);
const { QuoteDocumentPage } = await import('../src/routes/quote-document.tsx');

const FORBIDDEN_COWORKER_CHAT_LABELS = [
  'Hỏi Vy',
  'Hỏi Ly',
  'Hỏi Uy',
  'Hỏi Dy',
  'Hỏi My',
  'Hỏi Ty',
  'Ask Vy',
  'Ask Ly',
  'Ask Uy',
  'Ask Dy',
  'Ask My',
  'Ask Ty',
] as const;

function assertNoCoworkerAskButtons(html: string): void {
  for (const label of FORBIDDEN_COWORKER_CHAT_LABELS) {
    expect(html).not.toContain(label);
  }
}

function renderLocale(node: ReactNode, locale: 'vi' | 'en' = 'vi', qc = new QueryClient()): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function collectLeafEntries(obj: Record<string, unknown>, prefix = ''): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      entries.push(...collectLeafEntries(value as Record<string, unknown>, next));
    } else if (typeof value === 'string') {
      entries.push([next, value]);
    }
  }
  return entries.sort((a, b) => a[0].localeCompare(b[0]));
}

afterEach(() => {
  testState.aiStatus = 'ready';
  testState.modules = ['sign', 'finance', 'crm', 'projects', 'hr'];
  testState.readiness = null;
  testState.apiQc?.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('eSign Waves 52-55 bilingual VI/EN i18n parity & copy hygiene (#13137)', () => {
  it('maintains key parity, zero em/en dashes, and zero coworker ask buttons across Waves 52-55 namespaces', () => {
    const namespaces: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ['sign.bulkArchiveReview', viMessages.sign.bulkArchiveReview, en.sign.bulkArchiveReview],
      ['sign.postSealBridge', viMessages.sign.postSealBridge, en.sign.postSealBridge],
      ['sign.hrPostSeal', viMessages.sign.hrPostSeal, en.sign.hrPostSeal],
      ['sign.dossier.taxMatrix', viMessages.sign.dossier.taxMatrix, en.sign.dossier.taxMatrix],
      ['sign.pricingTable', viMessages.sign.pricingTable, en.sign.pricingTable],
      ['sign.packet', viMessages.sign.packet, en.sign.packet],
      ['sign.ceremony.sellerContact', viMessages.sign.ceremony.sellerContact, en.sign.ceremony.sellerContact],
      ['quoteDocument.signBridge', viMessages.quoteDocument.signBridge, en.quoteDocument.signBridge],
    ];

    for (const [name, viNs, enNs] of namespaces) {
      const viEntries = collectLeafEntries(viNs);
      const enEntries = collectLeafEntries(enNs);
      expect(viEntries.map((e) => e[0]), `key parity for ${name}`).toEqual(
        enEntries.map((e) => e[0]),
      );
      for (const [key, text] of [...viEntries, ...enEntries]) {
        expect(text.trim().length, `non-empty ${name}.${key}`).toBeGreaterThan(0);
        expect(text, `no em/en dash in ${name}.${key}`).not.toMatch(/[\u2014\u2013]/);
        for (const forbidden of FORBIDDEN_COWORKER_CHAT_LABELS) {
          expect(text, `no coworker chat label in ${name}.${key}`).not.toContain(forbidden);
        }
      }
    }
    expect(viMessages.today.items.sign.postSealPendingCount).toBeTruthy();
    expect(en.today.items.sign.postSealPendingCount).toBeTruthy();
  });
});

describe('eSign Waves 52-55 375px Zalo mobile QA & AI-on/AI-off UI matrix (#13137)', () => {
  it('Wave 52: renders PendingObligationsBanner cleanly with >=44px touch targets and zero coworker ask buttons', () => {
    const items: SignObligationPendingProposalItem[] = [
      {
        envelope: {
          id: '01900000-0000-7000-8000-000000000521',
          title: 'Hợp đồng khung dịch vụ triển khai toàn quốc năm 2026',
          status: 'completed',
          routingMode: 'sequential',
          sourceKind: 'external_archived',
          sourceId: null,
          sourceFileId: null,
          inspectStatus: 'passed',
          sealStatus: null,
          certificateCode: 'CS-W52-01',
          pageCount: 2,
          expiresAt: null,
          sentAt: null,
          completedAt: '2026-04-02T02:00:00.000Z',
          voidedAt: null,
          expiredAt: null,
          version: 1,
          createdBy: '01900000-0000-7000-8000-000000000520',
          createdAt: '2026-04-01T02:00:00.000Z',
          updatedAt: '2026-04-02T02:00:00.000Z',
          signerSummary: { total: 0, signed: 0, waitingForMe: false },
        },
        obligation: {
          id: '01900000-0000-7000-8000-000000000522',
          orgId: '01900000-0000-7000-8000-000000000500',
          envelopeId: '01900000-0000-7000-8000-000000000521',
          status: 'proposed',
          counterpartyName: 'Công ty TNHH Hoa Sen',
          counterpartyTaxCode: '0312345678001',
          effectiveDate: '2026-04-01',
          expiryDate: '2027-03-31',
          renewalNoticeDays: 30,
          autoRenew: false,
          contractValue: '24000000',
          currency: 'VND',
          obligations: [],
          proposal: {
            counterpartyName: 'Công ty TNHH Hoa Sen',
            counterpartyTaxCode: '0312345678001',
            effectiveDate: '2026-04-01',
            expiryDate: '2027-03-31',
            renewalNoticeDays: 30,
            autoRenew: false,
            contractValue: '24000000',
            currency: 'VND',
            citations: [],
            obligations: [],
            proposedByAi: true,
          },
          promptVersion: 'v1',
          supersededByEnvelopeId: null,
          supersededByTitle: null,
          createdBy: null,
          confirmedBy: null,
          confirmedAt: null,
          createdAt: '2026-04-02T02:00:00.000Z',
          updatedAt: '2026-04-02T02:00:00.000Z',
        },
      },
    ];

    const html = renderLocale(
      <PendingObligationsBanner items={items} totalCount={1} canWriteSign={true} />,
      'vi',
    );
    expect(html).toContain('min-h-11');
    expect(html).toContain('min-w-0');
    assertNoCoworkerAskButtons(html);
  });

  it('Wave 53: enforces mobile form-first auto-derivation, touch targets, and PDPL 12-digit CCCD shield', () => {
    const mobileFields = [
      {
        id: 'f-text-1',
        documentId: null,
        fieldType: 'text' as const,
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.1,
        wNorm: 0.3,
        hNorm: 0.05,
        label: 'Tên công ty đối tác',
        required: true,
      },
      {
        id: 'f-text-2',
        documentId: null,
        fieldType: 'text' as const,
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.2,
        wNorm: 0.3,
        hNorm: 0.05,
        label: 'Mã số thuế',
        required: true,
      },
      {
        id: 'f-text-3',
        documentId: null,
        fieldType: 'text' as const,
        pageNumber: 1,
        xNorm: 0.1,
        yNorm: 0.3,
        wNorm: 0.3,
        hNorm: 0.05,
        label: 'Số tài khoản',
        required: true,
      },
      {
        id: 'f-sig-1',
        documentId: null,
        fieldType: 'signature' as const,
        pageNumber: 2,
        xNorm: 0.1,
        yNorm: 0.7,
        wNorm: 0.2,
        hNorm: 0.08,
        label: 'Chữ ký',
        required: true,
      },
    ];
    expect(countMobileFormDataFields(mobileFields)).toBe(3);
    expect(shouldDefaultToMobileFormMode({ viewportWidth: 375, fields: mobileFields })).toBe(true);
    expect(shouldDefaultToMobileFormMode({ viewportWidth: 1440, fields: mobileFields })).toBe(false);

    const cccdCheck = validateVietnamMst('079095001234');
    expect(cccdCheck.valid).toBe(false);

    const toggleHtml = renderLocale(
      <CeremonyMobileModeToggle mode="form" onModeChange={() => undefined} />,
      'vi',
    );
    expect(toggleHtml).toContain('min-h-11');
    assertNoCoworkerAskButtons(toggleHtml);
  });

  it('Wave 54: renders pending_post_seal Smart View, Circular 111 AP card (AI-on & AI-off), and zero-AI HR sync card', () => {
    expect(parseEnvelopeSmartViewParam('pending_post_seal')).toBe('pending_post_seal');
    expect(parseEnvelopeSmartViewParam('invalid_view')).toBe('all');

    const pendingId = '01900000-0000-7000-8000-000000000541';
    const summaryEnvelopes: SignEnvelopeSummary[] = [
      {
        id: pendingId,
        title: 'Hợp đồng dịch vụ Q2',
        status: 'completed',
        routingMode: 'sequential',
        sourceKind: 'standalone',
        sourceId: null,
        sourceFileId: null,
        inspectStatus: 'passed',
        pageCount: 2,
        voidedAt: null,
        expiredAt: null,
        version: 1,
        createdBy: '01900000-0000-7000-8000-000000000540',
        createdAt: '2026-04-01T00:00:00.000Z',
        updatedAt: '2026-04-02T00:00:00.000Z',
        sentAt: '2026-04-01T01:00:00.000Z',
        completedAt: '2026-04-02T00:00:00.000Z',
        expiresAt: null,
        sealStatus: 'sealed',
        certificateCode: 'CS-W54',
        signerSummary: { total: 1, signed: 1, waitingForMe: false },
        recipients: [],
      },
      {
        id: '01900000-0000-7000-8000-000000000542',
        title: 'Hợp đồng lao động mật',
        status: 'completed',
        routingMode: 'sequential',
        sourceKind: 'hr_contract',
        sourceId: 'hr-1',
        sourceFileId: null,
        inspectStatus: 'passed',
        pageCount: 2,
        voidedAt: null,
        expiredAt: null,
        version: 1,
        createdBy: '01900000-0000-7000-8000-000000000540',
        createdAt: '2026-04-01T00:00:00.000Z',
        updatedAt: '2026-04-02T00:00:00.000Z',
        sentAt: '2026-04-01T01:00:00.000Z',
        completedAt: '2026-04-02T00:00:00.000Z',
        expiresAt: null,
        sealStatus: 'sealed',
        certificateCode: 'CS-HR',
        signerSummary: { total: 1, signed: 1, waitingForMe: false },
        recipients: [],
      },
    ];
    const counts = computeEnvelopeSmartViewCounts(summaryEnvelopes, {
      nowMs: null,
      pendingPostSealEnvelopeIds: new Set([pendingId]),
    });
    expect(counts.pending_post_seal).toBe(1);

    const barHtml = renderLocale(
      <EnvelopeSmartViewsBar
        activeView="pending_post_seal"
        counts={counts}
        onSelectView={() => undefined}
      />,
      'vi',
    );
    expect(barHtml).toContain('min-h-11');
    expect(barHtml).toContain('Chờ bàn giao sau ký');
    assertNoCoworkerAskButtons(barHtml);

    // Freelancer 10% PIT Circular 111 check (AI-off deterministic math)
    const prefill = buildPostSealExpensePrefill({
      envelope: {
        id: pendingId,
        title: 'Hợp đồng cộng tác viên thiết kế đồ họa',
        createdAt: '2026-04-01T00:00:00.000Z',
        completedAt: '2026-04-02T00:00:00.000Z',
      },
      obligation: null,
      kycItems: [],
      vendorName: 'Nguyễn Văn Thiết Kế',
      vendorTaxCode: null,
      contractAmount: '5000000',
      contractCurrency: 'VND',
      depositDueDays: 7,
      locale: 'vi',
    });
    expect(prefill.pitPreview.applicable).toBe(true);
    expect(prefill.pitPreview.pitWithholdingVnd).toBe('500000');
    expect(prefill.pitPreview.netTransferVnd).toBe('4500000');

    // AI-off PostSealExpenseCard
    testState.aiStatus = 'off';
    const expAiOffHtml = renderLocale(
      <PostSealExpenseCard
        slug="acme"
        envelope={{
          id: pendingId,
          title: 'Hợp đồng cộng tác viên thiết kế đồ họa',
          createdAt: '2026-04-01T00:00:00.000Z',
          completedAt: '2026-04-02T00:00:00.000Z',
        }}
        obligation={null}
        kycItems={[]}
        vendorName="Nguyễn Văn Thiết Kế"
        vendorTaxCode={null}
        contractAmount="5000000"
        contractCurrency="VND"
        depositDueDays={7}
        persistedExpenseBillRefId={null}
        canEdit={true}
        disabled={false}
        aiDraft={null}
        vyPending={false}
        onRequestVyDraft={() => undefined}
      />,
      'vi',
    );
    expect(expAiOffHtml).toContain('post-seal-expense-pit-withholding');
    expect(expAiOffHtml).toContain(viMessages.sign.postSealBridge.pricingAiOffDeterministicNote);
    expect(expAiOffHtml).not.toContain('post-seal-expense-vy-surface');
    expect(expAiOffHtml).toContain('data-ai-status="off"');
    expect(expAiOffHtml).toContain('min-h-11');
    expect(expAiOffHtml).toContain('[overflow-wrap:anywhere]');
    assertNoCoworkerAskButtons(expAiOffHtml);

    // AI-on PostSealExpenseCard with Vy ProposalSurface
    testState.aiStatus = 'ready';
    const expAiOnHtml = renderLocale(
      <PostSealExpenseCard
        slug="acme"
        envelope={{
          id: pendingId,
          title: 'Hợp đồng cộng tác viên thiết kế đồ họa',
          createdAt: '2026-04-01T00:00:00.000Z',
          completedAt: '2026-04-02T00:00:00.000Z',
        }}
        obligation={null}
        kycItems={[]}
        vendorName="Nguyễn Văn Thiết Kế"
        vendorTaxCode={null}
        contractAmount="5000000"
        contractCurrency="VND"
        depositDueDays={7}
        persistedExpenseBillRefId={null}
        canEdit={true}
        disabled={false}
        aiDraft={{
          ai: 'used',
          invoiceDescription: 'Thiết kế đồ họa tháng 4',
          summaryNote: 'Hợp đồng cộng tác viên thiết kế đồ họa',
          paymentMemo: 'Chi phí thuê thiết kế đồ họa tháng 4, tạm khấu trừ TNCN 10%',
          contractDirection: 'expense',
          directionRationale: 'Freelancer contract',
          proposedByAi: true,
        }}
        vyPending={false}
        onRequestVyDraft={() => undefined}
      />,
      'vi',
    );
    expect(expAiOnHtml).toContain('post-seal-expense-vy-surface');
    assertNoCoworkerAskButtons(expAiOnHtml);

    // Wave 54D: HR post-seal card gating & strict zero-AI guarantee
    expect(
      canShowHrContractPostSealCard({
        status: 'completed',
        sealStatus: 'sealed',
        sourceKind: 'hr_contract',
        role: 'member',
        modules: ['sign', 'hr'],
      }),
    ).toBe(false);
    expect(
      canShowHrContractPostSealCard({
        status: 'completed',
        sealStatus: 'sealed',
        sourceKind: 'hr_contract',
        role: 'owner',
        modules: ['sign', 'hr'],
      }),
    ).toBe(true);
    const hrHtml = renderLocale(
      <HrContractPostSealCard
        slug="acme"
        envelope={{
          id: '01900000-0000-7000-8000-000000000549',
          title: 'Hợp đồng lao động xác định thời hạn',
          status: 'completed',
          sealStatus: 'sealed',
          sourceKind: 'hr_contract',
          sourceId: 'emp-1',
        }}
        role="owner"
      />,
      'vi',
    );
    expect(hrHtml).toContain('data-testid="hr-contract-post-seal-card"');
    expect(hrHtml).toContain('data-testid="hr-contract-post-seal-zero-ai-badge"');
    expect(hrHtml).not.toContain('data-ai-action="true"');
    assertNoCoworkerAskButtons(hrHtml);
  });

  it('Wave 55A: renders 4/4 tax audit matrix chips, filter counts, Vy button, and formula-safe CSV', () => {
    const complete: SignDossierEnvelopeReadiness = {
      envelopeId: '11111111-1111-4111-8111-111111111111',
      title: 'Hợp đồng dịch vụ Q2',
      status: 'completed',
      sealStatus: 'sealed',
      certificateCode: 'CS-55A-1',
      sourceKind: 'crm_order',
      counterpartyName: 'Công ty TNHH Minh Anh',
      taxCode: '0312345678',
      contractValue: '15400000',
      formulaTotal: '15400000',
      currency: 'VND',
      sentAt: '2026-04-01T00:00:00.000Z',
      completedAt: '2026-04-02T00:00:00.000Z',
      effectiveDate: '2026-04-02',
      expiryDate: '2027-04-02',
      depositMemo: null,
      depositAmount: '4620000',
      depositCurrency: 'VND',
      hasDepositProof: true,
      kycStatus: 'matched',
      hasChildFollowup: true,
      readinessStatus: 'ready',
      missingItems: [],
      issues: [],
      taxAuditMatrix: {
        applicable: true,
        completeCount: 4,
        totalCount: 4,
        isComplete: true,
        contract: { status: 'present', source: 'sealed_envelope' },
        acceptance: { status: 'present', source: 'child_acceptance' },
        invoice: { status: 'present', source: 'attachment_invoice' },
        bankProof: { status: 'present', source: 'deposit_proof' },
        missingPieces: [],
      },
    };
    const hrItem: SignDossierEnvelopeReadiness = {
      ...complete,
      envelopeId: '22222222-2222-4222-8222-222222222222',
      title: 'Hợp đồng lao động mật',
      sourceKind: 'hr_contract',
      taxAuditMatrix: {
        applicable: false,
        completeCount: 0,
        totalCount: 0,
        isComplete: false,
        contract: { status: 'not_applicable', source: 'none' },
        acceptance: { status: 'not_applicable', source: 'none' },
        invoice: { status: 'not_applicable', source: 'none' },
        bankProof: { status: 'not_applicable', source: 'none' },
        missingPieces: [],
      },
    };
    expect(computeTaxAuditFilterCounts([complete, hrItem]).incomplete_4).toBe(0);
    expect(filterEnvelopesByTaxAuditFilter([complete, hrItem], 'incomplete_4')).toHaveLength(0);

    const csv = buildAccountingHandoverCsv(
      { items: [{ ...complete, title: '=HYPERLINK("https://evil.example")' }] },
      'Q2/2026',
      'vi',
    );
    expect(csv).toContain("'=HYPERLINK");
    expect(csv).toContain('4 trên 4');

    testState.readiness = {
      totalMatched: 2,
      readyCount: 2,
      incompleteCount: 0,
      attentionCount: 0,
      truncated: false,
      items: [complete, hrItem],
    };

    const html = renderLocale(
      <AuditDossierDialog open={true} onOpenChange={() => undefined} canUseVy={true} />,
      'vi',
    );
    expect(html).toContain('4/4');
    expect(html).toContain('min-h-11');
    expect(html).toContain('[overflow-wrap:anywhere]');
    expect(html).toContain('Vy');
    assertNoCoworkerAskButtons(html);
  });

  it('Wave 55B: renders live ROUND_HALF_UP deposit breakdown on CeremonyPricingTableField and PreSignSummary', () => {
    const config: SignPricingTableConfig = {
      currency: 'VND',
      vatRate: '10',
      packages: [
        { id: 'pro', name: 'Pro Package', description: 'Full package', unitPrice: '10000000', defaultSelected: true },
      ],
      addons: [
        { id: 'seo', name: 'SEO Addon', unitPrice: '2000000', allowQuantity: true, minQty: 0, maxQty: 5 },
      ],
    };
    expect(computePricingTableDepositBreakdown('3333333', 30)).toEqual({
      depositAmount: '1000000',
      remainingBalance: '2333333',
      depositPercent: 30,
    });
    expect(computePricingTableDepositBreakdown('1000005', 50)).toEqual({
      depositAmount: '500003',
      remainingBalance: '500002',
      depositPercent: 50,
    });
    expect(computePricingTableDepositBreakdown('15400000', 30)).toEqual({
      depositAmount: '4620000',
      remainingBalance: '10780000',
      depositPercent: 30,
    });

    const selectionJson = JSON.stringify({ packageId: 'pro', addons: { seo: 2 } });
    const html = renderLocale(
      <CeremonyPricingTableField
        fieldId="pt-55b"
        label="Gói dịch vụ"
        config={config}
        valueText={selectionJson}
        depositPercent={30}
        onChangeValueText={() => undefined}
      />,
      'vi',
    );
    expect(html).toContain('data-testid="ceremony-pricing-deposit-breakdown-pt-55b"');
    // CeremonyPricingTableField formats amounts via formatSignNumericValue (comma thousands separator)
    expect(html).toContain('4,620,000 VND');
    expect(html).toContain('10,780,000 VND');
    expect(html).toContain('tabular-nums');
    expect(html).toContain('min-h-11');
    expect(html).toContain('[overflow-wrap:anywhere]');
    assertNoCoworkerAskButtons(html);

    const viewState: Extract<PublicSignViewState, { state: 'ready' }> = {
      state: 'ready',
      orgName: 'Công ty TNHH Hoa Mai',
      title: 'Hợp đồng dịch vụ 2026',
      message: null,
      signerName: 'Trần Thị B',
      roleLabel: 'Bên B',
      signerRole: 'signer',
      expiresAt: '2026-12-30T00:00:00Z',
      pageCount: 2,
      sharedSummary: null,
      depositPreview: {
        amountMode: 'formula',
        formulaFieldKey: 'service_pkg',
        depositPercent: 30,
      },
      fields: [
        {
          id: 'pt-55b',
          fieldKey: 'service_pkg',
          fieldType: 'pricing_table',
          pageNumber: 1,
          xNorm: 0.1,
          yNorm: 0.2,
          wNorm: 0.8,
          hNorm: 0.3,
          label: 'Gói dịch vụ',
          required: true,
          options: config,
        },
      ],
    };
    const summaryWithLive = buildPreSignSummary({
      viewState,
      locale: 'vi',
      incompleteRequiredCount: 0,
      computedPricingTotals: {
        'pt-55b': { grandTotal: '15400000', currency: 'VND' },
      },
    });
    expect(summaryWithLive.line2.text).toContain('4.620.000 VND');
    expect(summaryWithLive.line2.text).toContain('10.780.000 VND');
  });

  it('Wave 55C: renders SellerContactStrip, IntroDeck tab badge, and accepted quote bridge with zero bearer tokens', () => {
    const contactWithSecret = {
      name: 'Lê Hoàng',
      role: 'Phụ trách kinh doanh',
      phone: '0987654321',
      email: 'hoang@hoamai.test',
      internalSecret: 'DO_NOT_LEAK',
    } as unknown as PublicSellerContact;
    const contactHtml = renderLocale(
      <SellerContactStrip contact={contactWithSecret} />,
      'vi',
    );
    expect(contactHtml).toContain('min-h-11');
    expect(contactHtml).toContain('href="tel:0987654321"');
    expect(contactHtml).toContain('href="https://zalo.me/0987654321"');
    expect(contactHtml).toContain('href="mailto:hoang@hoamai.test"');
    expect(contactHtml).not.toContain('DO_NOT_LEAK');
    assertNoCoworkerAskButtons(contactHtml);

    const tabsHtml = renderLocale(
      <SignPacketTabs
        items={[
          {
            key: 'doc-1',
            documentId: 'doc-1',
            docIndex: 1,
            title: 'Hợp đồng giới thiệu khách hàng',
            pageCount: 3,
            packetRole: 'contract',
            isReadOnly: false,
            remainingRequiredCount: 1,
            totalRequiredCount: 1,
          },
          {
            key: 'doc-2',
            documentId: 'doc-2',
            docIndex: 2,
            title: 'Hồ sơ năng lực',
            pageCount: 2,
            packetRole: 'intro_deck',
            isReadOnly: true,
          },
        ]}
        activeKey="doc-1"
        onSelect={() => undefined}
      />,
      'vi',
    );
    expect(tabsHtml).not.toContain('data-testid="sign-packet-tab-intro-badge-1"');
    expect(tabsHtml).toContain('data-testid="sign-packet-tab-intro-badge-2"');
    expect(tabsHtml).toContain('sr-only');
    expect(tabsHtml).toContain('min-h-11');
    assertNoCoworkerAskButtons(tabsHtml);

    const quoteToken = 'q'.repeat(43);
    vi.stubGlobal('window', {
      location: { hash: `#${quoteToken}`, origin: 'https://app.ludy.vn' },
      localStorage: { getItem: () => null, setItem: () => undefined },
    });
    const unsafeSignerToken = 's'.repeat(43);
    const quoteDoc: QuoteDocument = {
      number: 'BG-2026-55C',
      revision: 1,
      status: 'accepted',
      expired: false,
      validUntil: '2026-12-31',
      sentAt: '2026-04-01T03:00:00.000Z',
      notes: null,
      terms: null,
      subtotal: '10000000',
      vatAmount: '1000000',
      total: '11000000',
      seller: {
        name: 'Công ty TNHH Hoa Mai',
        taxCode: '0312345678',
        address: '12 Lê Lợi, Quận 1',
        phone: '0912345678',
        email: 'sales@hoamai.test',
        bankNote: null,
      },
      hasLogo: false,
      buyer: {
        name: 'Công ty TNHH Khách Hàng',
        taxCode: '0109876543',
        address: '5 Trần Phú, Hà Nội',
      },
      lines: [
        {
          lineNo: 1,
          kind: 'item',
          description: 'Gói triển khai',
          unit: 'gói',
          quantity: '1',
          unitPrice: '10000000',
          discountPercent: '0',
          vatRate: '10%',
          amount: '10000000',
          vatAmount: '1000000',
        },
      ],
      acceptedByName: 'Nguyễn Văn A',
      acceptedAt: '2026-04-02T03:00:00.000Z',
      signBridge: {
        envelopeTitle: 'Hợp đồng dịch vụ 2026',
        status: 'sent',
        directSignPath: `/-/sign#${unsafeSignerToken}`,
      },
    };
    testState.apiQc!.setQueryData(['quote-document', quoteToken], quoteDoc);
    const quoteHtml = renderLocale(<QuoteDocumentPage />, 'vi', testState.apiQc!);
    expect(quoteHtml).toContain('data-testid="quote-to-sign-bridge"');
    expect(quoteHtml).not.toContain('data-testid="quote-to-sign-bridge-btn"');
    expect(quoteHtml).toContain('liên kết ký riêng');
    expect(quoteHtml).not.toContain(unsafeSignerToken);
    assertNoCoworkerAskButtons(quoteHtml);
  });
});
