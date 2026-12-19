// SPDX-License-Identifier: AGPL-3.0-only
// Unit & UI tests for issue #8734 (BRIEF-3; Refs #8572):
// - Pure-browser Offline SHA-256 WORM Verifier (ludy-period-archive-v1 & crove-year-archive-v1)
// - 1-Page Owner Tax Confirmation Brief card (VAT/CIT/PIT/FCT/Total, householdExempt, status badges,
//   R2/R3 StepUpPrompt, TAX_BRIEF_STALE notice, Ly CoworkerAttribution AI + fallback, Period WORM controls)
// - Carry-Forward Open Items panel (deep-links + Resolve/Dismiss RBAC)
// - Full vi/en i18n parity including aiMeter.features.finance_owner_tax_brief
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, createMemoryHistory, createRootRoute, createRouter } from '@tanstack/react-router';
import { renderToString } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type {
  CarryForwardListOut,
  OwnerTaxBriefNoteOut,
  OwnerTaxBriefOut,
  PeriodArchive,
} from '@ludy/kernel-contract';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { parseWormManifest, verifyLocalFilesAgainstManifest } from '../src/lib/worm-verifier.ts';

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

const { OwnerTaxBriefCardContent } = await import('../src/components/owner-tax-brief-card.tsx');
const { CarryForwardPanelContent } = await import('../src/components/carry-forward-panel.tsx');
const { WormVerifierPanel } = await import('../src/components/worm-verifier-panel.tsx');

const ENTITY_ID = '0190a000-0000-7000-8000-000000000001';

const SAMPLE_BRIEF: OwnerTaxBriefOut = {
  period: '2026-03',
  legalEntityId: ENTITY_ID,
  entityKind: 'company',
  regime: 'tt133',
  vat: {
    outputVat: '15000000',
    inputVat: '5000000',
    carriedIn: '0',
    deductible: '5000000',
    ledger3331Balance: '10000000',
    ledger133Balance: '0',
    payable: '10000000',
  },
  cit: {
    householdExempt: false,
    quarter: '2026-Q1',
    ratePercent: '20',
    estimatedQuarter: '8000000',
    ledger3334Balance: '8000000',
    payable: '8000000',
  },
  pit: {
    ledger3335Balance: '2500000',
    payable: '2500000',
  },
  fct: {
    ledger33382Balance: '500000',
    payable: '500000',
  },
  totalTaxPayable: '21000000',
  risk: {
    score: 90,
    riskBand: 'low_risk',
    hardBlockers: 0,
    highCount: 0,
    mediumCount: 0,
    lowCount: 0,
    requiredRiskLevel: 'R2',
  },
  ledgerFingerprint: 'a'.repeat(64),
  briefSha256: 'b'.repeat(64),
  confirmationStatus: 'unconfirmed',
  invalidatedReason: null,
  latestConfirmation: null,
};

const SAMPLE_ARCHIVE: PeriodArchive = {
  period: '2026-03',
  legalEntityId: ENTITY_ID,
  manifestKey: `archive/org-1/period/2026-03/${'c'.repeat(64)}`,
  manifestSha256: 'c'.repeat(64),
  manifestGeneration: '1',
  briefSha256: 'b'.repeat(64),
  ledgerFingerprint: 'a'.repeat(64),
  parts: 3,
  taxFilingReceipts: 1,
  documents: 4,
  builtAt: '2026-04-02T08:00:00Z',
};

const SAMPLE_CARRY_FORWARD: CarryForwardListOut = {
  legalEntityId: ENTITY_ID,
  toMonth: '2026-04',
  counts: { open: 2, resolved: 1, dismissed: 0 },
  items: [
    {
      id: '0190a000-0000-7000-8000-000000000101',
      legalEntityId: ENTITY_ID,
      fromMonth: '2026-03',
      toMonth: '2026-04',
      itemKind: 'missing_invoice',
      sourceRef: 'purchase:2026-03:1C26TAA:0000123',
      summaryCode: 'missing_portal_purchase',
      metadata: { direction: 'purchase', period: '2026-03', total: '5500000' },
      status: 'open',
      createdAt: '2026-04-01T00:00:00Z',
      resolvedAt: null,
      resolvedBy: null,
      resolvedByName: null,
    },
    {
      id: '0190a000-0000-7000-8000-000000000102',
      legalEntityId: ENTITY_ID,
      fromMonth: '2026-03',
      toMonth: '2026-04',
      itemKind: 'unlinked_bank_line',
      sourceRef: 'bank_line:2026-03-28:abc',
      summaryCode: 'unbooked_bank_line',
      metadata: { valueDate: '2026-03-28', amount: '1200000' },
      status: 'open',
      createdAt: '2026-04-01T00:00:00Z',
      resolvedAt: null,
      resolvedBy: null,
      resolvedByName: null,
    },
  ],
  truncated: false,
  nextCursor: null,
};

async function renderWithRouter(node: React.ReactNode, locale: 'vi' | 'en' = 'vi'): Promise<string> {
  const rootRoute = createRootRoute({ component: () => <>{node}</> });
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

async function sha256Text(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

describe('Offline SHA-256 WORM Verifier (#8734)', () => {
  it('verifies ludy-period-archive-v1 manifest + local files offline via Web Crypto SHA-256', async () => {
    const briefContent = '{"period":"2026-03","totalTaxPayable":"21000000"}';
    const receiptContent = '<receipt>ok</receipt>';
    const briefHash = await sha256Text(briefContent);
    const receiptHash = await sha256Text(receiptContent);
    const missingDocHash = 'd'.repeat(64);

    const manifestJson = JSON.stringify({
      format: 'ludy-period-archive-v1',
      orgSlug: 'acme',
      period: '2026-03',
      briefSha256: briefHash,
      ledgerFingerprint: 'a'.repeat(64),
      parts: [{ name: 'owner-tax-brief-2026-03.json', kind: 'tax_brief', sha256: briefHash, bytes: briefContent.length }],
      taxFilingReceipts: [{ filename: 'bien-nhan-01gtgt.xml', sha256: receiptHash }],
      documents: [{ filename: 'hd-001.pdf', sha256: missingDocHash }],
    });

    const parsed = parseWormManifest(manifestJson);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const okFile = new File([briefContent], 'owner-tax-brief-2026-03.json', { type: 'application/json' });
    const tamperedFile = new File(['<receipt>TAMPERED</receipt>'], 'bien-nhan-01gtgt.xml', { type: 'application/xml' });
    const extraFile = new File(['hello'], 'unrelated.txt', { type: 'text/plain' });

    const report = await verifyLocalFilesAgainstManifest(parsed.manifest, [okFile, tamperedFile, extraFile]);
    expect(report.matchedCount).toBe(1);
    expect(report.tamperedCount).toBe(1);
    expect(report.missingCount).toBe(1);
    expect(report.extraCount).toBe(1);
    expect(report.completeAndValid).toBe(false);
  });

  it('parses crove-year-archive-v1 manifest and confirms complete match', async () => {
    const partContent = 'workbook-bytes';
    const partHash = await sha256Text(partContent);
    const parsed = parseWormManifest(
      JSON.stringify({
        format: 'crove-year-archive-v1',
        orgSlug: 'acme',
        year: 2025,
        parts: [{ name: 'so-nhat-ky-2025.xlsx', sha256: partHash }],
        documents: [],
      }),
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const report = await verifyLocalFilesAgainstManifest(parsed.manifest, [
      new File([partContent], 'so-nhat-ky-2025.xlsx'),
    ]);
    expect(report.completeAndValid).toBe(true);
    expect(report.matchedCount).toBe(1);
  });

  it('rejects invalid JSON and unsupported manifest formats', () => {
    expect(parseWormManifest('{bad json')).toEqual({ ok: false, error: 'invalid_json' });
    expect(parseWormManifest(JSON.stringify({ format: 'unknown-v9', parts: [], documents: [] }))).toEqual({
      ok: false,
      error: 'unsupported_format',
    });
  });

  it('renders WormVerifierPanel drop-zone cleanly in Vietnamese and English', async () => {
    const htmlVi = await renderWithRouter(<WormVerifierPanel />, 'vi');
    expect(htmlVi).toContain('data-testid="worm-offline-verifier"');
    expect(htmlVi).toContain(viMessages.wormVerifier.title);
    expect(htmlVi).toContain(viMessages.wormVerifier.offlineBadge);

    const htmlEn = await renderWithRouter(<WormVerifierPanel />, 'en');
    expect(htmlEn).toContain(enMessages.wormVerifier.title);
  });
});

describe('OwnerTaxBriefCardContent & CarryForwardPanelContent (#8734)', () => {
  const noop = () => undefined;

  it('renders deterministic VAT/CIT/PIT/FCT/Total table, Ly fallback note, and Confirm + WORM controls', async () => {
    const note: OwnerTaxBriefNoteOut = {
      ai: 'off',
      note: 'Vui lòng rà soát bảng thuế phải nộp bên trên trước khi xác nhận kỳ này.',
      fallback: true,
    };
    const html = await renderWithRouter(
      <OwnerTaxBriefCardContent
        brief={SAMPLE_BRIEF}
        noteData={note}
        periodArchive={SAMPLE_ARCHIVE}
        isOwner={true}
        confirmPending={false}
        confirmError={null}
        staleNotice={false}
        showStepUp={false}
        onConfirm={noop}
        onStepUpVerified={noop}
        onStepUpCancel={noop}
        archiveBuildPending={false}
        archiveBuildError={null}
        archiveDownloadPending={false}
        archiveDownloadError={null}
        archiveVerifyPending={false}
        archiveVerifyError={null}
        archiveVerifyResult={{
          period: '2026-03',
          legalEntityId: ENTITY_ID,
          ok: true,
          checked: 8,
          problems: [],
        }}
        onBuildArchive={noop}
        onDownloadArchive={noop}
        onVerifyArchive={noop}
      />,
      'vi',
    );

    expect(html).toContain('data-testid="owner-tax-brief-card"');
    expect(html).toContain('Chưa xác nhận');
    expect(html).toContain('21.000.000');
    expect(html).toContain('data-testid="owner-tax-brief-ly-note"');
    expect(html).toContain('data-ai-mode="fallback"');
    expect(html).toContain('data-testid="period-archive-download-btn"');
    expect(html).toContain('data-testid="period-archive-verify-btn"');
    expect(html).toContain('data-testid="period-archive-verify-result"');
    expect(html).not.toContain('Hỏi Ly');
    expect(html).not.toContain('Trao đổi với Ly');
  });

  it('renders invalidated status, household CIT exempt badge, and stale notice', async () => {
    const householdBrief: OwnerTaxBriefOut = {
      ...SAMPLE_BRIEF,
      entityKind: 'household',
      cit: {
        ...SAMPLE_BRIEF.cit,
        householdExempt: true,
        payable: '0',
      },
      confirmationStatus: 'invalidated',
      invalidatedReason: 'new_entries_posted',
      risk: {
        ...SAMPLE_BRIEF.risk,
        hardBlockers: 1,
        requiredRiskLevel: 'R3',
      },
    };
    const html = await renderWithRouter(
      <OwnerTaxBriefCardContent
        brief={householdBrief}
        isOwner={true}
        confirmPending={false}
        confirmError={null}
        staleNotice={true}
        showStepUp={false}
        onConfirm={noop}
        onStepUpVerified={noop}
        onStepUpCancel={noop}
        archiveBuildPending={false}
        archiveBuildError={null}
        archiveDownloadPending={false}
        archiveDownloadError={null}
        archiveVerifyPending={false}
        archiveVerifyError={null}
        archiveVerifyResult={null}
        onBuildArchive={noop}
        onDownloadArchive={noop}
        onVerifyArchive={noop}
      />,
      'vi',
    );

    expect(html).toContain('Cần xác nhận lại do có bút toán mới');
    expect(html).toContain('data-testid="tax-brief-cit-household-exempt"');
    expect(html).toContain('data-testid="owner-tax-brief-stale-notice"');
    expect(html).toContain(viMessages.financeMonthEndHub.ownerTaxBrief.riskLevelR3);
  });

  it('renders Carry-Forward open items with deep-links and Resolve/Dismiss actions gated by canResolve', async () => {
    const ownerHtml = await renderWithRouter(
      <CarryForwardPanelContent
        data={SAMPLE_CARRY_FORWARD}
        slug="acme"
        canResolve={true}
        resolvingId={null}
        resolveError={null}
        onResolve={noop}
      />,
      'vi',
    );
    expect(ownerHtml).toContain('data-testid="month-end-carry-forward-panel"');
    expect(ownerHtml).toContain('data-testid="carry-forward-link-0190a000-0000-7000-8000-000000000101"');
    expect(ownerHtml).toContain('data-testid="carry-forward-resolve-0190a000-0000-7000-8000-000000000101"');
    expect(ownerHtml).toContain('data-testid="carry-forward-dismiss-0190a000-0000-7000-8000-000000000101"');

    const viewerHtml = await renderWithRouter(
      <CarryForwardPanelContent
        data={SAMPLE_CARRY_FORWARD}
        slug="acme"
        canResolve={false}
        resolvingId={null}
        resolveError={null}
        onResolve={noop}
      />,
      'vi',
    );
    expect(viewerHtml).not.toContain('carry-forward-resolve-');
  });

  it('registers finance_owner_tax_brief and full vi/en i18n parity', () => {
    expect(viMessages.aiMeter.features.finance_owner_tax_brief).toBeTruthy();
    expect(enMessages.aiMeter.features.finance_owner_tax_brief).toBeTruthy();
    expect(Object.keys(viMessages.wormVerifier).sort()).toEqual(Object.keys(enMessages.wormVerifier).sort());
    expect(Object.keys(viMessages.financeMonthEndHub.ownerTaxBrief).sort()).toEqual(
      Object.keys(enMessages.financeMonthEndHub.ownerTaxBrief).sort(),
    );
    expect(Object.keys(viMessages.financeMonthEndHub.carryForward).sort()).toEqual(
      Object.keys(enMessages.financeMonthEndHub.carryForward).sort(),
    );
  });
});
