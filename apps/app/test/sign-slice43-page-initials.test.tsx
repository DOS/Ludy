// SPDX-License-Identifier: AGPL-3.0-only
// Unit and SSR tests for eSign Slice 43 (#8001):
//   - Multi-party page-by-page initials: scope selector (preceding / all / middle)
//   - True bounding-box collision avoidance against signature, stamp, date, text fields
//   - planInitialsForAllSigners, clearPlacedInitials, countInitialedPages
//   - Prepare toolbar (SignEnvelopeDetailPage) and Ceremony UX (SignCeremonyReadyView)
//   - Bilingual VI/EN i18n parity
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viCatalog } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import type { SignEnvelopeDetail, SignSignerRecord } from '../src/lib/sign-api.ts';
import {
  INITIAL_PAGE_SCOPES,
  clearPlacedInitials,
  countInitialedPages,
  planInitialAllPrecedingPages,
  planInitialsForAllSigners,
  type NormalizedBox,
} from '../src/lib/sign-fields.ts';

const routerState = vi.hoisted(() => ({
  id: '01900000-0000-7000-8000-000000008001',
  slug: 'acme',
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to }: { children?: ReactNode; to: string }) => createElement('a', { href: to }, children),
    useParams: () => ({ id: routerState.id, slug: routerState.slug }),
    useNavigate: () => vi.fn(),
  };
});

vi.mock('../src/components/sign/pdf-canvas-viewer.tsx', async () => {
  const { createElement } = await import('react');
  return {
    PdfCanvasViewer: ({
      renderOverlay,
      pageNumber,
    }: {
      renderOverlay?: (page: number) => ReactNode;
      pageNumber: number;
    }) => createElement('div', { 'data-testid': 'mock-pdf-viewer' }, renderOverlay ? renderOverlay(pageNumber) : null),
  };
});

vi.mock('@ludy/ui/components/dialog', async () => {
  const { createElement } = await import('react');
  const wrap =
    (tag: string) =>
    ({ children, ...rest }: { children?: ReactNode | undefined } & Record<string, unknown>) =>
      createElement(
        tag,
        typeof rest['data-testid'] === 'string' ? { 'data-testid': rest['data-testid'] } : null,
        children,
      );
  return {
    Dialog: wrap('div'),
    DialogClose: wrap('button'),
    DialogContent: wrap('div'),
    DialogDescription: wrap('p'),
    DialogFooter: wrap('div'),
    DialogHeader: wrap('div'),
    DialogTitle: wrap('h2'),
  };
});

vi.mock('../src/lib/api-base.ts', () => ({
  apiBase: () => 'http://localhost',
  apiUrl: (path: string) => path,
  rpcUrl: () => 'http://localhost/api/rpc',
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? path : [...path, options.input],
            queryFn: () => Promise.reject(new Error('not fetched in static render')),
          });
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: new QC({ defaultOptions: { queries: { retry: false } } }),
    client: {},
    clientForOrg: vi.fn(),
    orglessClient: { me: { get: vi.fn() } },
    getCurrentOrg: () => routerState.slug,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

vi.mock('../src/lib/sign-api.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/sign-api.ts')>();
  return {
    ...actual,
    signApi: {
      ...actual.signApi,
      getEnvelope: vi.fn(),
      getAiAnalysis: vi.fn(),
      listEvents: vi.fn(),
      verifyEnvelope: vi.fn(),
      getCaSettings: vi.fn(),
      listCaRequests: vi.fn(),
      getKyc: vi.fn(),
      listSignerDirectory: vi.fn(),
      getReminderSettings: vi.fn(),
    },
    downloadSignPdfBytes: vi.fn(),
    loadCeremonyWorkspaceProfiles: vi.fn(),
  };
});

const { SignEnvelopeDetailPage } = await import('../src/routes/sign-envelope-detail.tsx');
const { SignCeremonyReadyView, summarizeCeremonyInitials } = await import('../src/routes/sign-ceremony.tsx');

const TINY_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

function boxesOverlap(a: NormalizedBox, b: NormalizedBox): boolean {
  return (
    a.xNorm < b.xNorm + b.wNorm &&
    a.xNorm + a.wNorm > b.xNorm &&
    a.yNorm < b.yNorm + b.hNorm &&
    a.yNorm + a.hNorm > b.yNorm
  );
}

function renderLocale(locale: 'vi' | 'en', node: ReactNode, qc?: QueryClient): string {
  const client = qc ?? new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
      <QueryClientProvider client={client}>{node}</QueryClientProvider>
    </IntlProvider>,
  );
}

function makeSigner(overrides: Partial<SignSignerRecord> & { id: string; name: string }): SignSignerRecord {
  return {
    routingOrder: 1,
    signerRole: 'signer',
    roleLabel: 'Ben ky',
    email: `${overrides.id}@example.com`,
    phone: null,
    deliveryMode: 'link',
    requireEmailOtp: false,
    status: 'pending',
    tokenLastRemindedAt: null,
    viewedAt: null,
    signedAt: null,
    declinedAt: null,
    declineReason: null,
    otpVerifiedAt: null,
    signatureKind: null,
    consentAcceptedAt: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeDraftDetail(signers: SignSignerRecord[], pageCount = 4): SignEnvelopeDetail {
  const ownerId = '01900000-0000-7000-8000-000000000001';
  return {
    envelope: {
      id: routerState.id,
      title: 'Hop dong dich vu nhieu trang',
      subject: null,
      message: null,
      status: 'draft',
      routingMode: 'parallel',
      allowDelegation: false,
      sourceKind: 'standalone',
      sourceId: null,
      isDirectLink: false,
      parentEnvelopeId: null,
      relationshipKind: null,
      sourceFileId: '01900000-0000-7000-8000-000000000099',
      sourceSha256: 'a'.repeat(64),
      inspectStatus: 'passed',
      inspectError: null,
      pageCount,
      pageDimensions: Array.from({ length: pageCount }, (_, i) => ({
        page: i + 1,
        widthPt: 595,
        heightPt: 842,
        rotation: 0,
      })),
      detectedTags: [],
      shareSummaryWithSigners: false,
      sharedSummary: null,
      sealedFileId: null,
      sealedSha256: null,
      sealStatus: null,
      certificateFileId: null,
      certificateSha256: null,
      certificateCode: null,
      autoRemindBeforeExpiry: true,
      autoRemindCadenceEnabled: false,
      reminderFirstDays: null,
      reminderRepeatDays: null,
      reminderMaxCount: null,
      reminderCustomNote: null,
      expiresAt: null,
      sentAt: null,
      completedAt: null,
      declinedAt: null,
      declineAcknowledgedAt: null,
      voidedAt: null,
      voidedBy: null,
      voidReason: null,
      expiredAt: null,
      version: 1,
      createdBy: ownerId,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
    signers,
    fields: [],
    documents: [],
    deposit: null,
  };
}

describe('eSign Slice 43: multi-party page-by-page initials (#8001)', () => {
  it('supports preceding (1..N-1), all (1..N), and middle (2..N-1) page scopes', () => {
    expect(INITIAL_PAGE_SCOPES).toEqual(['preceding', 'all', 'middle']);

    const preceding = planInitialAllPrecedingPages({
      signerId: 's1',
      pageCount: 5,
      existingFields: [],
      scope: 'preceding',
    });
    expect(preceding.targetPages).toBe(4);
    expect(preceding.added.map((f) => f.pageNumber)).toEqual([1, 2, 3, 4]);

    const all = planInitialAllPrecedingPages({
      signerId: 's1',
      pageCount: 5,
      existingFields: [],
      scope: 'all',
    });
    expect(all.targetPages).toBe(5);
    expect(all.added.map((f) => f.pageNumber)).toEqual([1, 2, 3, 4, 5]);

    const allSinglePage = planInitialAllPrecedingPages({
      signerId: 's1',
      pageCount: 1,
      existingFields: [],
      scope: 'all',
    });
    expect(allSinglePage.targetPages).toBe(1);
    expect(allSinglePage.added.map((f) => f.pageNumber)).toEqual([1]);

    const middle = planInitialAllPrecedingPages({
      signerId: 's1',
      pageCount: 5,
      existingFields: [],
      scope: 'middle',
    });
    expect(middle.targetPages).toBe(3);
    expect(middle.added.map((f) => f.pageNumber)).toEqual([2, 3, 4]);

    const middleTooShort = planInitialAllPrecedingPages({
      signerId: 's1',
      pageCount: 2,
      existingFields: [],
      scope: 'middle',
    });
    expect(middleTooShort).toEqual({ targetPages: 0, added: [], skippedPages: [] });
  });

  it('avoids bounding-box collisions against signature, stamp, date, and text fields', () => {
    const obstacles = [
      {
        signerId: 's1',
        fieldType: 'signature',
        pageNumber: 1,
        xNorm: 0.72,
        yNorm: 0.88,
        wNorm: 0.24,
        hNorm: 0.08,
      },
      {
        signerId: 's1',
        fieldType: 'stamp',
        pageNumber: 2,
        xNorm: 0.04,
        yNorm: 0.85,
        wNorm: 0.18,
        hNorm: 0.11,
      },
      {
        signerId: 's1',
        fieldType: 'date',
        pageNumber: 3,
        xNorm: 0.05,
        yNorm: 0.89,
        wNorm: 0.9,
        hNorm: 0.08,
      },
      {
        signerId: 's1',
        fieldType: 'text',
        pageNumber: 3,
        xNorm: 0.72,
        yNorm: 0.81,
        wNorm: 0.24,
        hNorm: 0.052,
      },
    ];

    const rightPlan = planInitialAllPrecedingPages({
      signerId: 's1',
      pageCount: 4,
      existingFields: obstacles,
      position: 'bottom-right',
    });
    expect(rightPlan.added).toHaveLength(3);

    // Page 1: shifts inward past signature box at bottom-right.
    const p1 = rightPlan.added[0]!;
    expect(boxesOverlap(p1, obstacles[0]!)).toBe(false);
    expect(p1.yNorm).toBe(0.9);
    expect(p1.xNorm).toBeLessThan(0.72);

    // Page 3: full bottom band blocked by wide date + right column blocked by text -> shifts cleanly upward/inward.
    const p3 = rightPlan.added[2]!;
    expect(boxesOverlap(p3, obstacles[2]!)).toBe(false);
    expect(boxesOverlap(p3, obstacles[3]!)).toBe(false);
    expect(p3.yNorm).toBeLessThan(0.89);

    // Page 2 with bottom-left: shifts right past stamp box at bottom-left.
    const leftPlan = planInitialAllPrecedingPages({
      signerId: 's1',
      pageCount: 3,
      existingFields: [obstacles[1]!],
      position: 'bottom-left',
    });
    const p2Left = leftPlan.added.find((f) => f.pageNumber === 2)!;
    expect(boxesOverlap(p2Left, obstacles[1]!)).toBe(false);
    expect(p2Left.xNorm).toBeGreaterThanOrEqual(0.22);
  });

  it('places non-overlapping initials across all active signers and excludes cc/approver', () => {
    const signers = [
      { id: 'party-a', signerRole: 'signer' },
      { id: 'party-b', signerRole: 'signer' },
      { id: 'party-c', signerRole: 'signer' },
      { id: 'boss-approver', signerRole: 'approver' },
      { id: 'legal-cc', signerRole: 'cc' },
    ];
    const stampOnPage1 = {
      signerId: 'party-a',
      fieldType: 'stamp',
      pageNumber: 1,
      xNorm: 0.78,
      yNorm: 0.86,
      wNorm: 0.18,
      hNorm: 0.11,
    };

    const plan = planInitialsForAllSigners({
      signers,
      pageCount: 4,
      existingFields: [stampOnPage1],
      position: 'bottom-right',
      scope: 'preceding',
    });
    expect(plan.signerCount).toBe(3);
    expect(plan.targetPages).toBe(3);
    expect(plan.added).toHaveLength(9);
    expect(plan.added.every((f) => f.signerId !== 'boss-approver' && f.signerId !== 'legal-cc')).toBe(true);

    // Verify zero pairwise overlap on every page and zero overlap with the pre-existing stamp.
    for (let page = 1; page <= 3; page += 1) {
      const pageBoxes = plan.added.filter((f) => f.pageNumber === page);
      expect(pageBoxes).toHaveLength(3);
      for (let i = 0; i < pageBoxes.length; i += 1) {
        if (page === 1) {
          expect(boxesOverlap(pageBoxes[i]!, stampOnPage1)).toBe(false);
        }
        for (let j = i + 1; j < pageBoxes.length; j += 1) {
          expect(boxesOverlap(pageBoxes[i]!, pageBoxes[j]!)).toBe(false);
        }
      }
    }

    // Running again is idempotent.
    const secondRun = planInitialsForAllSigners({
      signers,
      pageCount: 4,
      existingFields: [stampOnPage1, ...plan.added],
      position: 'bottom-right',
      scope: 'preceding',
    });
    expect(secondRun.added).toHaveLength(0);
    expect(secondRun.skippedCount).toBe(9);
  });

  it('clears placed initials cleanly and counts covered pages per scope', () => {
    const mixedFields = [
      { localId: 'f1', documentId: 'doc-1', signerId: 's1', fieldType: 'initials', pageNumber: 1 },
      { localId: 'f2', documentId: 'doc-1', signerId: 's1', fieldType: 'initials', pageNumber: 2 },
      { localId: 'f3', documentId: 'doc-1', signerId: 's2', fieldType: 'initials', pageNumber: 2 },
      { localId: 'f4', documentId: 'doc-1', signerId: 's1', fieldType: 'signature', pageNumber: 4 },
      { localId: 'f5', documentId: 'doc-2', signerId: 's1', fieldType: 'initials', pageNumber: 1 },
    ];

    expect(
      countInitialedPages({
        fields: mixedFields.filter((f) => f.documentId === 'doc-1'),
        pageCount: 4,
        scope: 'preceding',
        signerId: 's1',
      }),
    ).toEqual({ coveredPages: 2, targetPages: 3, initialsFieldCount: 2 });

    expect(
      countInitialedPages({
        fields: mixedFields.filter((f) => f.documentId === 'doc-1'),
        pageCount: 4,
        scope: 'middle',
        signerId: 's1',
      }),
    ).toEqual({ coveredPages: 1, targetPages: 2, initialsFieldCount: 2 });

    const clearSingleSigner = clearPlacedInitials(mixedFields, {
      documentId: 'doc-1',
      signerId: 's1',
    });
    expect(clearSingleSigner.removedCount).toBe(2);
    expect(clearSingleSigner.remaining.map((f) => f.localId)).toEqual(['f3', 'f4', 'f5']);

    const clearDoc = clearPlacedInitials(mixedFields, { documentId: 'doc-1' });
    expect(clearDoc.removedCount).toBe(3);
    expect(clearDoc.remaining.map((f) => f.localId)).toEqual(['f4', 'f5']);
  });

  it('renders Prepare toolbar controls (scope selector, all-signers button, coverage badge, clear button)', () => {
    const ownerId = '01900000-0000-7000-8000-000000000001';
    const twoSignersDetail = makeDraftDetail([
      makeSigner({ id: 'signer-1', name: 'Ben A', routingOrder: 1 }),
      makeSigner({ id: 'signer-2', name: 'Ben B', routingOrder: 2 }),
    ]);

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(['me', 'get'], {
      userId: ownerId,
      orgs: [{ orgId: 'org-1', slug: routerState.slug, role: 'owner' }],
    });
    qc.setQueryData(['org', 'get'], { orgId: 'org-1', slug: routerState.slug, role: 'owner', members: [] });
    qc.setQueryData(['sign', 'envelope', routerState.id], twoSignersDetail);

    const html = renderLocale('vi', <SignEnvelopeDetailPage />, qc);
    expect(html).toContain('data-testid="palette-initial-all-row"');
    expect(html).toContain('data-testid="palette-initial-all-position"');
    expect(html).toContain('data-testid="palette-initial-all-scope"');
    expect(html).toContain('data-testid="palette-initial-all-pages"');
    expect(html).toContain('data-testid="palette-initial-all-signers"');
    expect(html).toContain('Mọi bên');
    expect(html).toContain('data-testid="palette-initial-coverage-badge"');
    expect(html).toContain('Ký nháy: 0/3 trang');
    expect(html).toContain('data-testid="palette-initial-clear"');
    expect(html).toContain('Xóa ô ký nháy');
    const clearBtnMatch = html.match(/<button[^>]*data-testid="palette-initial-clear"[^>]*>/);
    expect(clearBtnMatch?.[0]).toMatch(/\sdisabled(?:=""|(?=\s|>))/);

    // Single active signer (+ CC): hides the "Mọi bên" button.
    const oneSignerQc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    oneSignerQc.setQueryData(['me', 'get'], {
      userId: ownerId,
      orgs: [{ orgId: 'org-1', slug: routerState.slug, role: 'owner' }],
    });
    oneSignerQc.setQueryData(['org', 'get'], { orgId: 'org-1', slug: routerState.slug, role: 'owner', members: [] });
    oneSignerQc.setQueryData(
      ['sign', 'envelope', routerState.id],
      makeDraftDetail([
        makeSigner({ id: 'signer-1', name: 'Ben A', routingOrder: 1 }),
        makeSigner({ id: 'cc-1', name: 'Phap che', signerRole: 'cc', routingOrder: 2 }),
      ]),
    );
    const singleHtml = renderLocale('vi', <SignEnvelopeDetailPage />, oneSignerQc);
    expect(singleHtml).toContain('data-testid="palette-initial-all-row"');
    expect(singleHtml).not.toContain('data-testid="palette-initial-all-signers"');
  });

  it('renders ceremony initials counter and 1-tap apply-remaining button based on signed state', () => {
    const initFields = [1, 2, 3].map((page) => ({
      id: `01900000-0000-7000-8000-00000000090${page}`,
      fieldType: 'initials' as const,
      pageNumber: page,
      xNorm: 0.81,
      yNorm: 0.9,
      wNorm: 0.14,
      hNorm: 0.065,
      label: null,
      required: true,
      fontSizePt: null,
    }));

    const signedDataUrl = `data:image/png;base64,${TINY_PNG}`;

    expect(summarizeCeremonyInitials(initFields, {})).toEqual({
      totalFields: 3,
      totalPages: 3,
      donePages: 0,
      remainingPages: 3,
      unfilledFieldIds: initFields.map((f) => f.id),
      sourceAnswer: null,
    });

    const partialAnswers = {
      [initFields[0]!.id]: { signaturePngDataUrl: signedDataUrl, signatureKind: 'drawn' as const },
    };
    expect(summarizeCeremonyInitials(initFields, partialAnswers)).toMatchObject({
      totalFields: 3,
      totalPages: 3,
      donePages: 1,
      remainingPages: 2,
      unfilledFieldIds: [initFields[1]!.id, initFields[2]!.id],
    });

    const renderCeremony = (
      fields: typeof initFields,
      answers: Record<string, { signaturePngDataUrl?: string; signatureKind?: 'drawn' | 'typed' }>,
    ) =>
      renderLocale(
        'vi',
        <SignCeremonyReadyView
          viewState={{
            state: 'ready',
            orgName: 'Cong ty TNHH ABC',
            title: 'Hop dong 4 trang',
            message: null,
            signerName: 'Nguyen Van A',
            roleLabel: 'Giam doc',
            signerRole: 'signer',
            expiresAt: '2026-12-31T00:00:00.000Z',
            pageCount: 4,
            fields,
          }}
          answers={answers}
          pdfBytes={new Uint8Array([0x25, 0x50, 0x44, 0x46])}
          loadingPdf={false}
          pdfError={null}
          viewerRenderError={null}
          pageNumber={1}
          scale={1}
          consentChecked={false}
          canSubmit={false}
          submitting={false}
          submitError={null}
          declineOpen={false}
          declineReason=""
          declining={false}
          declineError={null}
          padFieldId={null}
          onPageChange={() => {}}
          onScaleChange={() => {}}
          onRenderStatusChange={() => {}}
          onJumpToNext={() => {}}
          onOpenPad={() => {}}
          onUpdateAnswer={() => {}}
          onConsentChange={() => {}}
          onSubmit={() => {}}
          onDeclineOpenChange={() => {}}
          onDeclineReasonChange={() => {}}
          onDeclineSubmit={() => {}}
        />,
      );

    // Single initials field: bar stays hidden.
    const singleInitHtml = renderCeremony([initFields[0]!], {});
    expect(singleInitHtml).not.toContain('data-testid="ceremony-initials-bar"');

    // 3 initials fields, 0 signed: shows counter 0/3, hides apply-remaining button.
    const zeroSignedHtml = renderCeremony(initFields, {});
    expect(zeroSignedHtml).toContain('data-testid="ceremony-initials-bar"');
    expect(zeroSignedHtml).toContain('Ký nháy: 0/3 trang');
    expect(zeroSignedHtml).not.toContain('data-testid="ceremony-apply-remaining-initials-btn"');

    // 1 of 3 signed: shows counter 1/3 AND 1-tap apply-remaining button for 2 remaining pages.
    const partialHtml = renderCeremony(initFields, partialAnswers);
    expect(partialHtml).toContain('Ký nháy: 1/3 trang');
    expect(partialHtml).toContain('data-testid="ceremony-apply-remaining-initials-btn"');
    expect(partialHtml).toContain('Áp dụng ký nháy cho 2 trang còn lại');

    // All 3 signed: shows counter 3/3, hides apply-remaining button.
    const allSignedAnswers = Object.fromEntries(
      initFields.map((f) => [f.id, { signaturePngDataUrl: signedDataUrl, signatureKind: 'drawn' as const }]),
    );
    const doneHtml = renderCeremony(initFields, allSignedAnswers);
    expect(doneHtml).toContain('Ký nháy: 3/3 trang');
    expect(doneHtml).not.toContain('data-testid="ceremony-apply-remaining-initials-btn"');
  });

  it('maintains VI/EN i18n parity for all Slice 43 keys without em dashes', () => {
    const fieldKeys = [
      'initialAllScopeLabel',
      'initialScopePreceding',
      'initialScopeAll',
      'initialScopeMiddle',
      'initialAllSigners',
      'initialCoverageBadge',
      'initialClearButton',
      'initialAllSignersAddedToast',
      'initialAllNoTargetPagesToast',
      'initialClearedToast',
    ] as const;

    for (const key of fieldKeys) {
      const viVal = viCatalog.sign.fields[key];
      const enVal = en.sign.fields[key];
      expect(typeof viVal).toBe('string');
      expect(typeof enVal).toBe('string');
      expect(viVal.length).toBeGreaterThan(0);
      expect(enVal.length).toBeGreaterThan(0);
      expect(viVal).not.toContain('\u2014');
      expect(enVal).not.toContain('\u2014');
    }

    const ceremonyKeys = [
      'initialsCounter',
      'applyRemainingInitialsButton',
      'applyRemainingInitialsToast',
    ] as const;

    for (const key of ceremonyKeys) {
      const viVal = viCatalog.sign.ceremony[key];
      const enVal = en.sign.ceremony[key];
      expect(typeof viVal).toBe('string');
      expect(typeof enVal).toBe('string');
      expect(viVal.length).toBeGreaterThan(0);
      expect(enVal.length).toBeGreaterThan(0);
      expect(viVal).not.toContain('\u2014');
      expect(enVal).not.toContain('\u2014');
    }
  });
});
