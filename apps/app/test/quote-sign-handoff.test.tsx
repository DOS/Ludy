// SPDX-License-Identifier: AGPL-3.0-only
// Component and flow tests for Engage quote -> Ludy eSign handoff (#3512, ADR-0050, ADR-0053):
// 'sign' off gating (zero sign.* calls), semantic status badge links, button rules, and PDF->upload->create->signer->navigate flow.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SIGN_BY_SOURCE_MAX, type Deal, type Quote, type SalesOrderSummary, type SignEnvelopeBySourceItem } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { setActiveLocale } from '../src/i18n/runtime.ts';

const state = vi.hoisted(() => ({
  client: null as unknown as import('@tanstack/react-query').QueryClient,
  modules: ['crm', 'sign'] as string[],
  calls: [] as Array<{ step: string; args: unknown }>,
  pdfBytes: new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]),
  uploadedFileId: '01900000-0000-7000-8000-000000000501',
  createdEnvelopeId: '01900000-0000-7000-8000-000000000601',
  createdSignerId: '01900000-0000-7000-8000-000000000701',
  quoteDetailBuyer: {
    name: 'Nguyen Van Buyer',
    taxCode: null,
    address: null,
    email: 'buyer@example.com',
  } as { name: string; taxCode: string | null; address: string | null; email: string | null } | null,
  signQueryAsked: [] as unknown[],
  signQueryExecuted: [] as unknown[],
  orgAppsQueryExecuted: 0,
  failCreateOnce: false,
  failCreateStaleOnce: false,
  failSignerOnce: false,
  currentOrg: 'acme' as string | null,
  switchOrgOnPdfFetch: null as string | null,
  pinnedOrgs: [] as Array<{ step: string; org: string | null | undefined }>,
}));

vi.mock('../src/lib/auth.ts', () => ({
  getConfig: () => ({ modules: state.modules }),
}));

vi.mock('@tanstack/react-router', () => ({
  useParams: () => ({ slug: 'acme' }),
  useNavigate: () => vi.fn(),
  Link: ({
    children,
    to,
    params,
    ...rest
  }: {
    children?: unknown;
    to: string;
    params?: Record<string, string>;
  }) => {
    const href = to.replace(/\$(\w+)/g, (_m, k: string) => params?.[k] ?? '');
    return (
      <a href={href} {...(rest as object)}>
        {children as never}
      </a>
    );
  },
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.client = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (args?: { input?: unknown }) => {
            const joined = path.join('.');
            if (joined === 'sign.envelope.by_source') {
              state.signQueryAsked.push(args?.input);
            }
            return {
              queryKey:
                joined === 'sign.envelope.by_source' && args?.input !== undefined ? [...path, args.input] : path,
              queryFn: () => {
                if (joined === 'sign.envelope.by_source') {
                  state.signQueryExecuted.push(args?.input);
                }
                if (joined === 'org.apps') {
                  state.orgAppsQueryExecuted += 1;
                }
                return Promise.reject(new Error(`unexpected query ${joined}`));
              },
            };
          };
        }
        if (prop === 'mutationOptions') return () => ({ mutationFn: () => Promise.resolve({}) });
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  const makeRpcClient = (pinnedOrg: string | null) => ({
    sign: {
      envelope: {
        create: async (input: unknown) => {
          state.calls.push({ step: 'create', args: input });
          state.pinnedOrgs.push({ step: 'create', org: pinnedOrg });
          if (state.failCreateStaleOnce) {
            state.failCreateStaleOnce = false;
            const err = Object.assign(new Error('stale quote version'), { code: 'STALE_VERSION', status: 409 });
            throw err;
          }
          if (state.failCreateOnce) {
            state.failCreateOnce = false;
            throw new Error('network lost');
          }
          return {
            envelopeId: state.createdEnvelopeId,
            status: 'draft',
            inspectStatus: 'pending',
            version: 1,
          };
        },
      },
      signer: {
        add: async (input: unknown) => {
          state.calls.push({ step: 'addSigner', args: input });
          state.pinnedOrgs.push({ step: 'addSigner', org: pinnedOrg });
          if (state.failSignerOnce) {
            state.failSignerOnce = false;
            throw new Error('signer network lost');
          }
          return {
            envelopeId: state.createdEnvelopeId,
            signerId: state.createdSignerId,
            routingOrder: 1,
            status: 'waiting',
            version: 2,
          };
        },
      },
    },
    crm: {
      quotes: {
        get: async (input: unknown) => {
          state.calls.push({ step: 'getQuote', args: input });
          state.pinnedOrgs.push({ step: 'getQuote', org: pinnedOrg });
          return { buyer: state.quoteDetailBuyer };
        },
      },
    },
  });
  return {
    orpc: node([]),
    client: makeRpcClient(null),
    clientForOrg: (slug: string) => makeRpcClient(slug),
    getCurrentOrg: () => state.currentOrg,
    queryClient: state.client,
    errorMessage: (e: unknown) => String(e),
    apiFetch: async (path: string, init?: { orgSlug?: string | null }) => {
      state.calls.push({ step: 'pdfFetch', args: path });
      state.pinnedOrgs.push({ step: 'pdfFetch', org: init?.orgSlug });
      if (state.switchOrgOnPdfFetch) {
        state.currentOrg = state.switchOrgOnPdfFetch;
        state.switchOrgOnPdfFetch = null;
      }
      return {
        blob: async () => new Blob([state.pdfBytes], { type: 'application/pdf' }),
      };
    },
  };
});

vi.mock('../src/lib/sign-api.ts', () => ({
  uploadSignPdf: async (file: File, orgSlug?: string | null) => {
    state.calls.push({
      step: 'uploadSignPdf',
      args: { name: file.name, type: file.type, size: file.size },
    });
    state.pinnedOrgs.push({ step: 'uploadSignPdf', org: orgSlug });
    return { fileId: state.uploadedFileId };
  },
}));

const { DealQuotes, QuoteEditor, QuoteSuggestions } = await import('../src/components/deal-quotes.tsx');
const {
  QuoteSignHandoff,
  QuoteSignedBanner,
  canStartQuoteSignHandoff,
  createQuoteSignHandoffAttempt,
  defaultSignedAcceptDate,
  isCompletedSignQuoteBannerVisible,
  isDraftSignEnvelopeStale,
  performQuoteSignHandoff,
  resolveUnfinishedEnvelopeId,
  signEnvelopePollMs,
} = await import('../src/components/quote-sign-handoff.tsx');

const DEAL_ID = '00000000-0000-4000-8000-000000000010';
const PARTY_ID = '00000000-0000-4000-8000-000000000011';
const DEAL = {
  id: DEAL_ID,
  title: 'Hop dong dich vu nam',
  partyId: PARTY_ID,
} as unknown as Deal;

const quoteSummary = (n: number, over: Record<string, unknown> = {}) => ({
  id: `00000000-0000-4000-8000-${String(100 + n).padStart(12, '0')}`,
  dealId: '00000000-0000-4000-8000-000000000010',
  dealTitle: 'Hop dong dich vu nam',
  partyId: '00000000-0000-4000-8000-000000000011',
  partyName: 'Cong ty ABC',
  number: `BG-2026-000${n}`,
  revision: 1,
  revisesId: null,
  status: 'sent' as const,
  expired: false,
  validUntil: '2026-12-31',
  subtotal: '3000000',
  vatAmount: '300000',
  total: '3300000',
  lineCount: 1,
  sentAt: '2026-11-15T02:00:00.000Z',
  sentVia: 'link' as const,
  firstViewedAt: null,
  version: 1,
  createdBy: 'u',
  createdAt: '2026-11-15T02:00:00.000Z',
  updatedAt: '2026-11-15T02:00:00.000Z',
  ...over,
});

const envItem = (quoteId: string, over: Partial<SignEnvelopeBySourceItem> = {}): SignEnvelopeBySourceItem => ({
  sourceId: quoteId,
  envelopeId: '01900000-0000-7000-8000-000000000901',
  title: 'Bao gia BG-2026-0001 - Cong ty ABC',
  status: 'sent',
  sealStatus: null,
  certificateCode: null,
  completedAt: null,
  signerCount: 1,
  signedCount: 0,
  createdAt: '2026-11-16T01:00:00.000Z',
  updatedAt: '2026-11-16T01:00:00.000Z',
  ...over,
});

function renderDealQuotes(opts: {
  modules?: string[];
  signAppEffective?: boolean | null;
  quotes?: ReturnType<typeof quoteSummary>[];
  envelopes?: SignEnvelopeBySourceItem[] | null;
  canEdit?: boolean;
  locale?: 'vi' | 'en';
} = {}): string {
  setActiveLocale(opts.locale ?? 'vi');
  state.modules = opts.modules ?? ['crm', 'sign'];
  state.signQueryAsked.length = 0;
  state.signQueryExecuted.length = 0;
  state.orgAppsQueryExecuted = 0;
  const qc = state.client;
  qc.clear();
  const quotes = opts.quotes ?? [quoteSummary(1)];
  qc.setQueryData(['crm', 'quotes', 'byDeal'], quotes);
  if (opts.signAppEffective !== null) {
    const effective = opts.signAppEffective ?? true;
    qc.setQueryData(['org', 'apps'], {
      apps: [{ id: 'sign', deployment: true, entitled: effective, enabled: effective, effective }],
      version: 1,
      canChange: true,
    });
  }
  if (opts.envelopes !== null) {
    for (let i = 0; i < quotes.length; i += SIGN_BY_SOURCE_MAX) {
      const chunk = quotes.slice(i, i + SIGN_BY_SOURCE_MAX).map((q) => q.id);
      const chunkSet = new Set(chunk);
      qc.setQueryData(['sign', 'envelope', 'by_source', { sourceKind: 'crm_quote', sourceIds: chunk }], {
        items: (opts.envelopes ?? []).filter((e) => chunkSet.has(e.sourceId)),
      });
    }
  }
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <I18nProvider>
        <DealQuotes deal={DEAL} canEdit={opts.canEdit ?? true} />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

describe('Engage quote -> eSign handoff (#3512)', () => {
  beforeEach(() => {
    state.client.clear();
    state.calls.length = 0;
    state.signQueryAsked.length = 0;
    state.signQueryExecuted.length = 0;
    state.orgAppsQueryExecuted = 0;
    state.failCreateOnce = false;
    state.failSignerOnce = false;
    state.currentOrg = 'acme';
    state.switchOrgOnPdfFetch = null;
    state.pinnedOrgs.length = 0;
    state.modules = ['crm', 'sign'];
    state.quoteDetailBuyer = {
      name: 'Nguyen Van Buyer',
      taxCode: null,
      address: null,
      email: 'buyer@example.com',
    };
  });

  it('makes zero sign.* queries and renders no eSign controls when sign is off at deployment or org level', () => {
    const deploymentOffHtml = renderDealQuotes({ modules: ['crm'], signAppEffective: null });
    expect(state.orgAppsQueryExecuted).toBe(0);
    expect(state.signQueryExecuted).toEqual([]);
    expect(deploymentOffHtml).not.toContain('quote-send-esign');
    expect(deploymentOffHtml).not.toContain('quote-sign-status');
    expect(deploymentOffHtml).not.toContain('Gửi ký điện tử');

    const orgDisabledHtml = renderDealQuotes({
      modules: ['crm', 'sign'],
      signAppEffective: false,
      envelopes: [envItem(quoteSummary(1).id, { status: 'completed' })],
    });
    expect(state.signQueryExecuted).toEqual([]);
    expect(orgDisabledHtml).not.toContain('quote-send-esign');
    expect(orgDisabledHtml).not.toContain('quote-sign-status');
    expect(orgDisabledHtml).not.toContain('Đã ký kết');

    const standaloneOffHtml = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <I18nProvider>
          <QuoteSignHandoff quote={quoteSummary(1)} canEdit={true} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(standaloneOffHtml).toBe('');
    expect(state.signQueryExecuted).toEqual([]);
  });

  it('renders semantic status badge links and correct button visibility for linked envelopes', () => {
    const qDraftEnv = quoteSummary(1, { status: 'sent' });
    const qActiveEnv = quoteSummary(2, { status: 'sent' });
    const qCompletedEnv = quoteSummary(3, { status: 'accepted' });
    const qDeclinedEnv = quoteSummary(4, { status: 'sent' });
    const qExpiredEnv = quoteSummary(5, { status: 'draft', number: null });
    const qFresh = quoteSummary(6, { status: 'draft', number: null });

    const html = renderDealQuotes({
      quotes: [qDraftEnv, qActiveEnv, qCompletedEnv, qDeclinedEnv, qExpiredEnv, qFresh],
      envelopes: [
        envItem(qDraftEnv.id, { envelopeId: 'env-draft', status: 'draft' }),
        envItem(qActiveEnv.id, { envelopeId: 'env-active', status: 'in_progress' }),
        envItem(qCompletedEnv.id, { envelopeId: 'env-done', status: 'completed', sealStatus: 'sealed' }),
        envItem(qDeclinedEnv.id, { envelopeId: 'env-dec', status: 'declined' }),
        envItem(qExpiredEnv.id, { envelopeId: 'env-exp', status: 'expired' }),
      ],
    });

    expect(state.signQueryAsked).toEqual([
      {
        sourceKind: 'crm_quote',
        sourceIds: [qDraftEnv.id, qActiveEnv.id, qCompletedEnv.id, qDeclinedEnv.id, qExpiredEnv.id, qFresh.id],
      },
    ]);

    expect(html).toContain('Nháp ký');
    expect(html).toContain('Đang chờ ký');
    expect(html).toContain('Đã ký kết');
    expect(html).toContain('Bị từ chối');
    expect(html).toContain('Hết hạn');
    expect(html).toContain('href="/acme/sign/envelopes/env-draft"');
    expect(html).toContain('href="/acme/sign/envelopes/env-active"');
    expect(html).toContain('href="/acme/sign/envelopes/env-done"');
    expect(html).toContain('href="/acme/sign/envelopes/env-dec"');
    expect(html).toContain('href="/acme/sign/envelopes/env-exp"');
    // No raw hex colors on badges.
    expect(html).not.toMatch(/#[0-9a-fA-F]{3,8}/);

    // Only declined, expired, and fresh (no envelope) show "Gửi ký điện tử" (3 buttons).
    expect(html.split('data-testid="quote-send-esign"').length - 1).toBe(3);
    expect(html).toContain('Gửi ký điện tử');

    // English locale check.
    const enHtml = renderDealQuotes({
      locale: 'en',
      quotes: [qCompletedEnv, qFresh],
      envelopes: [envItem(qCompletedEnv.id, { envelopeId: 'env-done', status: 'completed' })],
    });
    expect(enHtml).toContain('Signed');
    expect(enHtml).toContain('Send for eSign');

    // Viewer sees status badges, never the create button.
    const viewerHtml = renderDealQuotes({
      canEdit: false,
      quotes: [qCompletedEnv, qFresh],
      envelopes: [envItem(qCompletedEnv.id, { envelopeId: 'env-done', status: 'completed' })],
    });
    expect(viewerHtml).toContain('Đã ký kết');
    expect(viewerHtml).not.toContain('quote-send-esign');
  });

  it('caps batched by_source queries to 50 quotes and applies handoff eligibility rules cleanly', () => {
    const many = Array.from({ length: SIGN_BY_SOURCE_MAX + 2 }, (_, idx) => quoteSummary(idx + 1));
    renderDealQuotes({ quotes: many, envelopes: [] });
    expect((state.signQueryAsked[0] as { sourceIds: string[] }).sourceIds).toHaveLength(SIGN_BY_SOURCE_MAX);

    expect(canStartQuoteSignHandoff({ status: 'draft', expired: false }, null)).toBe(true);
    expect(canStartQuoteSignHandoff({ status: 'sent', expired: false }, null)).toBe(true);
    expect(canStartQuoteSignHandoff({ status: 'accepted', expired: false }, null)).toBe(true);
    expect(canStartQuoteSignHandoff({ status: 'sent', expired: true }, null)).toBe(false);
    expect(canStartQuoteSignHandoff({ status: 'declined', expired: false }, null)).toBe(false);
    expect(canStartQuoteSignHandoff({ status: 'superseded', expired: false }, null)).toBe(false);
    expect(canStartQuoteSignHandoff({ status: 'sent', expired: false }, envItem('q1', { status: 'draft' }))).toBe(false);
    expect(canStartQuoteSignHandoff({ status: 'sent', expired: false }, envItem('q1', { status: 'sent' }))).toBe(false);
    expect(canStartQuoteSignHandoff({ status: 'sent', expired: false }, envItem('q1', { status: 'in_progress' }))).toBe(false);
    expect(canStartQuoteSignHandoff({ status: 'sent', expired: false }, envItem('q1', { status: 'completed' }))).toBe(false);
    expect(canStartQuoteSignHandoff({ status: 'sent', expired: false }, envItem('q1', { status: 'voided' }))).toBe(true);
    expect(canStartQuoteSignHandoff({ status: 'sent', expired: false }, envItem('q1', { status: 'declined' }))).toBe(true);
    expect(canStartQuoteSignHandoff({ status: 'sent', expired: false }, envItem('q1', { status: 'expired' }))).toBe(true);
  });

  it('executes PDF fetch -> uploadSignPdf -> create -> add signer -> navigate in order', async () => {
    const navigated: unknown[] = [];
    const createdIds: string[] = [];
    const invalidateSpy = vi.spyOn(state.client, 'invalidateQueries');
    const qWithEmail = quoteSummary(1, {
      buyerName: 'Cong ty TNHH Khach Hang',
      buyerEmail: 'khach@example.com',
    });

    const envelopeId = await performQuoteSignHandoff({
      quote: qWithEmail,
      slug: 'acme',
      envelopeTitle: 'Bao gia BG-2026-0001 - Cong ty ABC',
      signerRoleLabel: 'Khach hang',
      navigate: (opts) => navigated.push(opts),
      onCreated: (id) => createdIds.push(id),
    });

    expect(envelopeId).toBe(state.createdEnvelopeId);
    expect(createdIds).toEqual([state.createdEnvelopeId]);
    expect(state.calls.map((c) => c.step)).toEqual(['pdfFetch', 'uploadSignPdf', 'create', 'addSigner']);
    expect(state.calls[0]!.args).toBe(`/api/crm/quotes/${qWithEmail.id}/pdf`);
    expect(state.calls[1]!.args).toMatchObject({
      name: 'BG-2026-0001.pdf',
      type: 'application/pdf',
      size: state.pdfBytes.byteLength,
    });
    expect(state.calls[2]!.args).toMatchObject({
      title: 'Bao gia BG-2026-0001 - Cong ty ABC',
      sourceKind: 'crm_quote',
      sourceId: qWithEmail.id,
      sourceFileId: state.uploadedFileId,
      expectedQuoteVersion: 1,
    });
    expect(state.calls[3]!.args).toMatchObject({
      envelopeId: state.createdEnvelopeId,
      routingOrder: 1,
      signerRole: 'signer',
      roleLabel: 'Khach hang',
      name: 'Cong ty TNHH Khach Hang',
      email: 'khach@example.com',
      deliveryMode: 'email',
      requireEmailOtp: false,
    });
    expect(invalidateSpy).toHaveBeenCalled();
    expect(navigated).toEqual([
      {
        to: '/$slug/sign/envelopes/$id',
        params: { slug: 'acme', id: state.createdEnvelopeId },
      },
    ]);
  });

  it('falls back to link delivery with partyName on drafts and resolves buyer email from crm.quotes.get on sent quotes', async () => {
    const navigated: unknown[] = [];
    const draftQuote = quoteSummary(2, { status: 'draft', number: null, partyName: 'Khach Draft' });
    await performQuoteSignHandoff({
      quote: draftQuote,
      slug: 'acme',
      envelopeTitle: 'Bao gia nhap - Khach Draft',
      signerRoleLabel: 'Khach hang',
      navigate: (opts) => navigated.push(opts),
    });
    expect(state.calls.map((c) => c.step)).toEqual(['pdfFetch', 'uploadSignPdf', 'create', 'addSigner']);
    expect(state.calls[3]!.args).toMatchObject({
      name: 'Khach Draft',
      deliveryMode: 'link',
    });
    expect(state.calls[3]!.args).not.toHaveProperty('email');

    state.calls.length = 0;
    const sentQuote = quoteSummary(3, { status: 'sent', partyName: 'Cong ty XYZ' });
    await performQuoteSignHandoff({
      quote: sentQuote,
      slug: 'acme',
      envelopeTitle: 'Bao gia BG-2026-0003 - Cong ty XYZ',
      signerRoleLabel: 'Khach hang',
      navigate: (opts) => navigated.push(opts),
    });
    expect(state.calls.map((c) => c.step)).toEqual(['pdfFetch', 'uploadSignPdf', 'create', 'getQuote', 'addSigner']);
    expect(state.calls[4]!.args).toMatchObject({
      name: 'Nguyen Van Buyer',
      email: 'buyer@example.com',
      deliveryMode: 'email',
    });
  });

  it('reuses sourceFileId, idempotencyKey, and created envelopeId across retries and polls only while live', async () => {
    const q = quoteSummary(4, { buyerName: 'Buyer Retry', buyerEmail: 'buyer@example.com' });
    const attempt = createQuoteSignHandoffAttempt();
    const navigated: unknown[] = [];

    state.failCreateOnce = true;
    await expect(
      performQuoteSignHandoff({
        quote: q,
        slug: 'acme',
        envelopeTitle: 'Retry Envelope',
        signerRoleLabel: 'Khach hang',
        navigate: (opts) => navigated.push(opts),
        attempt,
      }),
    ).rejects.toThrow('network lost');

    state.failSignerOnce = true;
    await expect(
      performQuoteSignHandoff({
        quote: q,
        slug: 'acme',
        envelopeTitle: 'Retry Envelope',
        signerRoleLabel: 'Khach hang',
        navigate: (opts) => navigated.push(opts),
        attempt,
      }),
    ).rejects.toThrow('signer network lost');

    const finalId = await performQuoteSignHandoff({
      quote: q,
      slug: 'acme',
      envelopeTitle: 'Retry Envelope',
      signerRoleLabel: 'Khach hang',
      navigate: (opts) => navigated.push(opts),
      attempt,
    });

    expect(finalId).toBe(state.createdEnvelopeId);
    expect(state.calls.map((c) => c.step)).toEqual([
      'pdfFetch',
      'uploadSignPdf',
      'create',
      'create',
      'addSigner',
      'addSigner',
    ]);
    const create1 = state.calls[2]!.args as { idempotencyKey: string; sourceFileId: string };
    const create2 = state.calls[3]!.args as { idempotencyKey: string; sourceFileId: string };
    expect(create2.idempotencyKey).toBe(create1.idempotencyKey);
    expect(create2.sourceFileId).toBe(create1.sourceFileId);
    const signer1 = state.calls[4]!.args as { idempotencyKey: string };
    const signer2 = state.calls[5]!.args as { idempotencyKey: string };
    expect(signer2.idempotencyKey).toBe(signer1.idempotencyKey);

    expect(signEnvelopePollMs(undefined)).toBe(false);
    expect(signEnvelopePollMs([])).toBe(false);
    expect(signEnvelopePollMs([envItem('q1', { status: 'completed', sealStatus: 'sealed' })])).toBe(false);
    expect(signEnvelopePollMs([envItem('q1', { status: 'voided' }), envItem('q2', { status: 'declined' })])).toBe(false);
    expect(signEnvelopePollMs([envItem('q1', { status: 'sent' })])).toBe(15_000);
    expect(signEnvelopePollMs([envItem('q1', { status: 'completed', sealStatus: 'pending' })])).toBe(5_000);
  });

  it('flags edited drafts and quotes sent after draft eSign as stale, allows unfinished retry on draft envelopes, and chunks >50 quotes', () => {
    const editedDraft = quoteSummary(1, {
      status: 'draft',
      number: null,
      sentAt: null,
      updatedAt: '2026-11-16T02:00:00.000Z',
    });
    const sentAfterDraftEnvelope = quoteSummary(2, {
      status: 'sent',
      sentAt: '2026-11-16T03:00:00.000Z',
      updatedAt: '2026-11-16T03:00:00.000Z',
    });
    const acceptedUpdated = quoteSummary(3, {
      status: 'accepted',
      sentAt: '2026-11-15T12:00:00.000Z',
      updatedAt: '2026-11-16T02:00:00.000Z',
    });
    const staleDraftEnv = envItem(editedDraft.id, {
      envelopeId: 'env-stale-draft',
      status: 'completed',
      sealStatus: 'sealed',
      createdAt: '2026-11-16T01:00:00.000Z',
    });
    const staleSentEnv = envItem(sentAfterDraftEnvelope.id, {
      envelopeId: 'env-stale-sent',
      status: 'completed',
      sealStatus: 'sealed',
      createdAt: '2026-11-16T01:00:00.000Z',
    });
    const validCompletedEnv = envItem(acceptedUpdated.id, {
      envelopeId: 'env-valid',
      status: 'completed',
      sealStatus: 'sealed',
      createdAt: '2026-11-16T01:00:00.000Z',
    });

    expect(isDraftSignEnvelopeStale(editedDraft, staleDraftEnv)).toBe(true);
    expect(isDraftSignEnvelopeStale(sentAfterDraftEnvelope, staleSentEnv)).toBe(true);
    expect(isDraftSignEnvelopeStale(acceptedUpdated, validCompletedEnv)).toBe(false);
    expect(canStartQuoteSignHandoff(editedDraft, staleDraftEnv)).toBe(true);
    expect(canStartQuoteSignHandoff(sentAfterDraftEnvelope, staleSentEnv)).toBe(true);
    expect(canStartQuoteSignHandoff(acceptedUpdated, validCompletedEnv)).toBe(false);

    const staleHtml = renderDealQuotes({
      quotes: [editedDraft, sentAfterDraftEnvelope, acceptedUpdated],
      envelopes: [staleDraftEnv, staleSentEnv, validCompletedEnv],
    });
    expect(staleHtml.split('data-status="stale"').length - 1).toBe(2);
    expect(staleHtml).toContain('Báo giá đã sửa sau khi tạo ký');
    // Edited draft + sent-after-draft-eSign both allow creating a fresh envelope; valid accepted quote does not.
    expect(staleHtml.split('data-testid="quote-send-esign"').length - 1).toBe(2);

    // Unfinished mid-handoff recovery: both when signer.add failed after envelope.create returned
    // an envelopeId AND when envelope.create's HTTP response was lost after server commit (pendingCreate).
    const qRetry = quoteSummary(4, { status: 'sent', sentAt: '2026-11-15T12:00:00.000Z' });
    const draftAfterCreate = envItem(qRetry.id, {
      envelopeId: 'env-unfinished-draft',
      status: 'draft',
      signerCount: 0,
      createdAt: '2026-11-16T01:00:00.000Z',
    });
    const pendingCreateResolvedId = resolveUnfinishedEnvelopeId(
      {
        key: `${qRetry.id}:${qRetry.updatedAt}`,
        envelopeId: null,
        pendingCreate: true,
        priorEnvelopeId: null,
      },
      `${qRetry.id}:${qRetry.updatedAt}`,
      draftAfterCreate,
    );
    expect(pendingCreateResolvedId).toBe(draftAfterCreate.envelopeId);
    expect(canStartQuoteSignHandoff(qRetry, draftAfterCreate, pendingCreateResolvedId)).toBe(true);
    expect(canStartQuoteSignHandoff(qRetry, draftAfterCreate, null)).toBe(false);
    setActiveLocale('vi');
    const retryHtml = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <I18nProvider>
          <QuoteSignHandoff
            quote={qRetry}
            envelope={draftAfterCreate}
            unfinishedEnvelopeId={draftAfterCreate.envelopeId}
            canEdit={true}
            signEnabled={true}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(retryHtml).toContain('Nháp ký');
    expect(retryHtml).toContain('data-testid="quote-send-esign"');

    // > 50 quotes: chunks into [50, 5] and keeps eSign controls active on quote #55.
    const manyQuotes = Array.from({ length: 55 }, (_, i) => quoteSummary(i + 1));
    const lastQuote = manyQuotes[54]!;
    const manyHtml = renderDealQuotes({
      quotes: manyQuotes,
      envelopes: [envItem(lastQuote.id, { envelopeId: 'env-55', status: 'declined' })],
    });
    expect(state.signQueryAsked).toHaveLength(2);
    expect((state.signQueryAsked[0] as { sourceIds: string[] }).sourceIds).toHaveLength(50);
    expect((state.signQueryAsked[1] as { sourceIds: string[] }).sourceIds).toHaveLength(5);
    expect(manyHtml).toContain('href="/acme/sign/envelopes/env-55"');
    expect(manyHtml.split('data-testid="quote-send-esign"').length - 1).toBe(55);
  });

  it('pins the starting org across all requests and aborts before upload/create if active org switches mid-flight', async () => {
    const navigated: unknown[] = [];
    const createdIds: string[] = [];
    const invalidateSpy = vi.spyOn(state.client, 'invalidateQueries');
    const q = quoteSummary(5, { buyerName: 'Org A Buyer', buyerEmail: 'buyer@example.com' });

    // Normal flow pins slug across pdfFetch, uploadSignPdf, create, and addSigner.
    state.currentOrg = 'org-a';
    await performQuoteSignHandoff({
      quote: q,
      slug: 'org-a',
      envelopeTitle: 'Quote A',
      signerRoleLabel: 'Khach hang',
      navigate: (opts) => navigated.push(opts),
      onCreated: (id) => createdIds.push(id),
    });
    expect(state.pinnedOrgs).toEqual([
      { step: 'pdfFetch', org: 'org-a' },
      { step: 'uploadSignPdf', org: 'org-a' },
      { step: 'create', org: 'org-a' },
      { step: 'addSigner', org: 'org-a' },
    ]);

    // Switching active org from org-a to org-b mid-flight aborts before upload/create/navigate/invalidation.
    state.calls.length = 0;
    state.pinnedOrgs.length = 0;
    navigated.length = 0;
    createdIds.length = 0;
    invalidateSpy.mockClear();
    state.currentOrg = 'org-a';
    state.switchOrgOnPdfFetch = 'org-b';

    await expect(
      performQuoteSignHandoff({
        quote: q,
        slug: 'org-a',
        envelopeTitle: 'Quote A',
        signerRoleLabel: 'Khach hang',
        navigate: (opts) => navigated.push(opts),
        onCreated: (id) => createdIds.push(id),
      }),
    ).rejects.toThrow('Organization changed');

    expect(state.calls.map((c) => c.step)).toEqual(['pdfFetch']);
    expect(state.pinnedOrgs).toEqual([{ step: 'pdfFetch', org: 'org-a' }]);
    expect(navigated).toEqual([]);
    expect(createdIds).toEqual([]);
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  it('drops cached PDF upload and refreshes quote cache on 409 STALE_VERSION, and detects PDF SHA-256 mismatch when no seller logo is set (#9292)', async () => {
    const q = quoteSummary(6, {
      version: 2,
      buyerName: 'Buyer Race',
      buyerEmail: 'race@example.com',
      sentPdfSha256: 'a'.repeat(64),
      hasSellerLogo: false,
    });
    const attempt = createQuoteSignHandoffAttempt();
    const invalidateSpy = vi.spyOn(state.client, 'invalidateQueries');
    state.calls.length = 0;
    state.failCreateStaleOnce = true;

    await expect(
      performQuoteSignHandoff({
        quote: q,
        slug: 'acme',
        envelopeTitle: 'Race Envelope',
        signerRoleLabel: 'Khach hang',
        navigate: () => undefined,
        attempt,
      }),
    ).rejects.toMatchObject({ code: 'STALE_VERSION', status: 409 });

    expect(attempt.sourceFileId).toBeUndefined();
    expect(attempt.pendingCreate).toBe(false);
    expect(invalidateSpy).toHaveBeenCalled();

    // Retry re-fetches /pdf and re-uploads rather than reusing the pre-edit sourceFileId.
    await performQuoteSignHandoff({
      quote: { ...q, version: 3 },
      slug: 'acme',
      envelopeTitle: 'Race Envelope',
      signerRoleLabel: 'Khach hang',
      navigate: () => undefined,
      attempt,
    });
    expect(state.calls.map((c) => c.step)).toEqual([
      'pdfFetch',
      'uploadSignPdf',
      'create',
      'pdfFetch',
      'uploadSignPdf',
      'create',
      'addSigner',
    ]);
    expect(state.calls[5]!.args).toMatchObject({ expectedQuoteVersion: 3 });

    // Stale detection by sourceSha256 vs sentPdfSha256 when hasSellerLogo === false.
    const matchingEnv = envItem(q.id, {
      status: 'completed',
      sealStatus: 'sealed',
      createdAt: '2026-11-16T01:00:00.000Z',
      sourceSha256: 'a'.repeat(64),
    });
    const mismatchedEnv = envItem(q.id, {
      status: 'completed',
      sealStatus: 'sealed',
      createdAt: '2026-11-16T01:00:00.000Z',
      sourceSha256: 'b'.repeat(64),
    });
    expect(isDraftSignEnvelopeStale(q, matchingEnv)).toBe(false);
    expect(isCompletedSignQuoteBannerVisible(q, matchingEnv, true)).toBe(true);
    expect(isDraftSignEnvelopeStale(q, mismatchedEnv)).toBe(true);
    expect(isCompletedSignQuoteBannerVisible(q, mismatchedEnv, true)).toBe(false);

    // With-logo quotes defer exact with-logo PDF digest verification to server RPC attestation.
    const withLogo = quoteSummary(7, {
      sentPdfSha256: 'a'.repeat(64),
      hasSellerLogo: true,
    });
    expect(isDraftSignEnvelopeStale(withLogo, mismatchedEnv)).toBe(false);
    expect(isCompletedSignQuoteBannerVisible(withLogo, mismatchedEnv, true)).toBe(true);

    // Accepted quotes carry an acceptance watermark PDF whose SHA-256 differs from sentPdfSha256; do not flag them stale.
    const acceptedQuote = quoteSummary(8, {
      status: 'accepted',
      sentPdfSha256: 'a'.repeat(64),
      hasSellerLogo: false,
    });
    expect(isDraftSignEnvelopeStale(acceptedQuote, mismatchedEnv)).toBe(false);
    expect(isCompletedSignQuoteBannerVisible(acceptedQuote, mismatchedEnv, true)).toBe(true);
  });
});

describe('Wave 1B-1 signed quote banner, viewer gating, order eSign badge, and ProposalSurface (#9222)', () => {
  beforeEach(() => {
    state.client.clear();
    state.calls.length = 0;
    state.signQueryAsked.length = 0;
    state.signQueryExecuted.length = 0;
    state.modules = ['crm', 'sign', 'finance'];
  });

  const orderSummary = (quoteId: string, over: Partial<SalesOrderSummary> = {}): SalesOrderSummary => ({
    id: '01900000-0000-7000-8000-000000000801',
    number: 'DH-2026-0001',
    quoteId,
    quoteNumber: 'BG-2026-0001',
    dealId: DEAL_ID,
    dealTitle: 'Hop dong dich vu nam',
    partyId: PARTY_ID,
    buyerName: 'Cong ty ABC',
    orderDate: '2026-12-16',
    status: 'confirmed',
    subtotal: '3000000',
    vatAmount: '300000',
    total: '3300000',
    lineCount: 1,
    version: 1,
    confirmedAt: '2026-12-16T02:00:00.000Z',
    cancelledAt: null,
    acceptedVia: 'esign',
    acceptedEnvelopeId: '01900000-0000-7000-8000-000000000901',
    ...over,
  });

  it('defaults acceptedOn from envelope completion date in Vietnam time and clamps to [sentAt, today]', () => {
    const sentQuote = quoteSummary(1, { sentAt: '2026-12-15T01:00:00.000Z' });
    // 2026-12-15T18:30:00Z is 2026-12-16 01:30 in Vietnam (UTC+7).
    expect(
      defaultSignedAcceptDate(
        sentQuote,
        envItem(sentQuote.id, { completedAt: '2026-12-15T18:30:00.000Z' }),
        '2026-12-20',
      ),
    ).toBe('2026-12-16');
    // Clamps future instant to today and instant earlier than sentAt to sentAt Vietnam day.
    expect(
      defaultSignedAcceptDate(
        sentQuote,
        envItem(sentQuote.id, { completedAt: '2026-12-25T10:00:00.000Z' }),
        '2026-12-20',
      ),
    ).toBe('2026-12-20');
    expect(
      defaultSignedAcceptDate(
        sentQuote,
        envItem(sentQuote.id, { completedAt: '2026-12-10T10:00:00.000Z' }),
        '2026-12-20',
      ),
    ).toBe('2026-12-15');
  });

  it('shows "Khách đã ký báo giá", certificate code, and accept button in DealQuotes and QuoteEditor, and hides mutations for viewers', () => {
    const q = quoteSummary(1, { status: 'sent', sentAt: '2026-11-15T02:00:00.000Z' });
    const completedEnv = envItem(q.id, {
      envelopeId: '01900000-0000-7000-8000-000000000901',
      status: 'completed',
      sealStatus: 'sealed',
      certificateCode: 'SIGN-CERT-9222',
      completedAt: '2026-11-16T18:00:00.000Z',
      createdAt: '2026-11-16T01:00:00.000Z',
    });

    const editorHtml = renderDealQuotes({
      modules: ['crm', 'sign', 'finance'],
      quotes: [q],
      envelopes: [completedEnv],
      canEdit: true,
    });
    expect(editorHtml).toContain('data-testid="quote-signed-banner"');
    expect(editorHtml).toContain('Khách đã ký báo giá');
    expect(editorHtml).toContain('SIGN-CERT-9222');
    expect(editorHtml).toContain('data-testid="quote-signed-accept"');
    expect(editorHtml).toContain('Ghi nhận khách chấp nhận');
    expect(editorHtml).toContain('href="/acme/sign/envelopes/01900000-0000-7000-8000-000000000901"');

    // QuoteEditor (the Quote screen) renders the same signed banner and 1-click accept button.
    setActiveLocale('vi');
    const fullQuote: Quote = {
      ...(q as unknown as Quote),
      notes: null,
      terms: null,
      buyer: { name: 'Công ty ABC', taxCode: null, address: null, email: 'abc@example.com' },
      lines: [],
      links: [],
    };
    const quoteScreenHtml = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <I18nProvider>
          <QuoteEditor
            quote={fullQuote}
            canEdit={true}
            sent={null}
            signEnabled={true}
            signEnvelope={completedEnv}
            confirmedOrder={null}
            onSent={() => undefined}
            onClose={() => undefined}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(quoteScreenHtml).toContain('data-testid="quote-signed-banner"');
    expect(quoteScreenHtml).toContain('Khách đã ký báo giá');
    expect(quoteScreenHtml).toContain('SIGN-CERT-9222');
    expect(quoteScreenHtml).toContain('data-testid="quote-signed-accept"');

    // Viewer sees the banner + certificate code, without accept or invoice buttons.
    const viewerHtml = renderDealQuotes({
      modules: ['crm', 'sign', 'finance'],
      quotes: [q],
      envelopes: [completedEnv],
      canEdit: false,
    });
    expect(viewerHtml).toContain('data-testid="quote-signed-banner"');
    expect(viewerHtml).toContain('SIGN-CERT-9222');
    expect(viewerHtml).not.toContain('data-testid="quote-signed-accept"');
    expect(viewerHtml).not.toContain('data-testid="quote-signed-invoice"');

    // Non-completed, declined, superseded, or stale envelopes never show the signed banner.
    expect(isCompletedSignQuoteBannerVisible(q, envItem(q.id, { status: 'in_progress' }), true)).toBe(false);
    expect(isCompletedSignQuoteBannerVisible(quoteSummary(2, { status: 'declined' }), completedEnv, true)).toBe(false);
    expect(isCompletedSignQuoteBannerVisible(quoteSummary(2, { status: 'superseded' }), completedEnv, true)).toBe(false);
    expect(
      isCompletedSignQuoteBannerVisible(
        quoteSummary(2, { status: 'sent', sentAt: '2026-11-17T01:00:00.000Z' }),
        completedEnv,
        true,
      ),
    ).toBe(false);
    expect(isCompletedSignQuoteBannerVisible(q, completedEnv, false)).toBe(false);
  });

  it('offers "Lập hóa đơn" on the signed banner after accept when finance is active, hides it when finance is off, and renders eSign acceptance on the order row', () => {
    const q = quoteSummary(1, { status: 'accepted', sentAt: '2026-11-15T02:00:00.000Z' });
    const completedEnv = envItem(q.id, {
      envelopeId: '01900000-0000-7000-8000-000000000901',
      status: 'completed',
      sealStatus: 'sealed',
      certificateCode: 'SIGN-CERT-ORDER',
      completedAt: '2026-11-16T08:00:00.000Z',
    });
    const order = orderSummary(q.id, { acceptedVia: 'esign', acceptedEnvelopeId: completedEnv.envelopeId });

    setActiveLocale('vi');
    state.modules = ['crm', 'sign', 'finance'];
    state.client.clear();
    state.client.setQueryData(['crm', 'quotes', 'byDeal'], [q]);
    state.client.setQueryData(['crm', 'salesOrders', 'byDeal'], [order]);
    state.client.setQueryData(['org', 'apps'], {
      apps: [
        { id: 'sign', deployment: true, entitled: true, enabled: true, effective: true },
        { id: 'finance', deployment: true, entitled: true, enabled: true, effective: true },
      ],
      version: 1,
      canChange: true,
    });
    state.client.setQueryData(['sign', 'envelope', 'by_source', { sourceKind: 'crm_quote', sourceIds: [q.id] }], {
      items: [completedEnv],
    });
    const htmlWithFinance = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <I18nProvider>
          <DealQuotes deal={DEAL} canEdit={true} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(htmlWithFinance).toContain('data-testid="quote-signed-banner"');
    expect(htmlWithFinance).toContain('data-testid="quote-signed-invoice"');
    expect(htmlWithFinance).toContain('Lập hóa đơn');
    expect(htmlWithFinance).toContain('data-testid="order-accepted-esign"');
    expect(htmlWithFinance).toContain('Chấp nhận qua eSign');
    expect(htmlWithFinance).toContain('SIGN-CERT-ORDER');
    expect(htmlWithFinance).toContain('href="/acme/sign/envelopes/01900000-0000-7000-8000-000000000901"');

    // Finance off: zero invoice button on banner, accept/order badge remain visible.
    state.modules = ['crm', 'sign'];
    const htmlWithoutFinance = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <I18nProvider>
          <QuoteSignedBanner
            quote={q}
            canEdit={true}
            signEnabled={true}
            envelope={completedEnv}
            confirmedOrder={{ id: order.id, number: order.number }}
          />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(htmlWithoutFinance).toContain('Đã tạo đơn hàng DH-2026-0001.');
    expect(htmlWithoutFinance).not.toContain('data-testid="quote-signed-invoice"');

    // Wraps QuoteSuggestions in ProposalSurface (dashed proposal surface tokens).
    const suggestHtml = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <I18nProvider>
          <QuoteSuggestions dealId={DEAL_ID} room={10} vat="10%" onApply={() => undefined} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(suggestHtml).toContain('data-testid="quote-suggest"');
    expect(suggestHtml).toContain('border-dashed');
    expect(suggestHtml).toContain('border-proposal/60');

    // Coalesced orderLines in DealQuotes surfaces open and discounted line hints on QuoteSignedBanner before & after reload.
    state.modules = ['crm', 'sign', 'finance'];
    state.client.clear();
    state.client.setQueryData(['crm', 'quotes', 'byDeal'], [q]);
    state.client.setQueryData(['crm', 'salesOrders', 'byDeal'], [order]);
    state.client.setQueryData(['crm', 'salesOrders', 'handoff'], {
      orderId: order.id,
      lines: [
        { lineNo: 1, kind: 'item', stockItemId: null, description: 'Dịch vụ A', unit: 'gói', quantity: '1', unitPrice: '1000000', discountPercent: '0', discountAmount: '0', amount: '1000000', vatRate: '10%', vatAmount: '100000' },
        { lineNo: 2, kind: 'item', stockItemId: null, description: 'Dịch vụ B', unit: 'gói', quantity: '1', unitPrice: '1000000', discountPercent: '10', discountAmount: '100000', amount: '900000', vatRate: '10%', vatAmount: '90000' },
      ],
    });
    state.client.setQueryData(['einvoice', 'drafts', 'orderLines'], {
      orders: [{ orderId: order.id, lines: [{ lineNo: 1, state: 'draft' }] }],
    });
    state.client.setQueryData(['org', 'apps'], {
      apps: [
        { id: 'sign', deployment: true, entitled: true, enabled: true, effective: true },
        { id: 'finance', deployment: true, entitled: true, enabled: true, effective: true },
      ],
      version: 1,
      canChange: true,
    });
    state.client.setQueryData(['sign', 'envelope', 'by_source', { sourceKind: 'crm_quote', sourceIds: [q.id] }], {
      items: [completedEnv],
    });
    const discountedDoneHtml = renderToStaticMarkup(
      <QueryClientProvider client={state.client}>
        <I18nProvider>
          <DealQuotes deal={DEAL} canEdit={true} />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(discountedDoneHtml).toContain('data-testid="quote-signed-invoice-already"');
    expect(discountedDoneHtml).toContain('data-testid="quote-signed-invoice-discounted"');
    expect(discountedDoneHtml).toContain('Dòng 2 có chiết khấu nên chưa vào hóa đơn.');
  });
});
