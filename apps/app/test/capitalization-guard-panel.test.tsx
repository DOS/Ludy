// SPDX-License-Identifier: AGPL-3.0-only
// Unit & interactive DOM tests for the TT45 Capitalization Guard Panel + 1-Click Reclassification Flow (Issue #10817):
// covers High (>= 30M TSCĐ) & Medium (10M-30M CCDC/242) candidate rendering, bitemporal @ludy/l10n-vn legal citation
// inspection + finalFocus restoration, Ly autonomous classification vs AI-off deterministic parity, fail-closed RBAC,
// balanced decimal.js journal_voucher proposal submission, 1-click AssetFormPanel prefill handoff, and zero "Hỏi Ly" UI.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  JOURNAL_VOUCHER_COMMAND,
  JOURNAL_VOUCHER_KIND,
  LEGAL_REF_TT45_ART3,
  LEGAL_REF_TT96_ART4,
  type AiMeter,
  type CapitalizationGuardCandidate,
  type CapitalizationGuardReport,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const ORG_ENTITY_ID = '0195a000-0000-7000-8000-0000000000e1';
const ENTRY_HIGH_ID = '0195a000-0000-7000-8000-000000000101';
const ENTRY_MED_ID = '0195a000-0000-7000-8000-000000000102';
const PROPOSAL_ID = '0195a000-0000-7000-8000-000000000999';

const state = vi.hoisted(() => ({
  qc: null as unknown as QueryClient,
  queries: [] as Array<{ path: string; input: unknown }>,
  mutations: [] as Array<{ path: string; input: unknown }>,
  baseReport: null as CapitalizationGuardReport | null,
  aiReport: null as CapitalizationGuardReport | null,
  aiMeter: { aiOn: false, state: 'ok', resetAt: '2026-12-01T00:00:00Z' } as Pick<
    AiMeter,
    'aiOn' | 'state' | 'resetAt'
  >,
  sheets: new Map<string, { finalFocus: unknown }>(),
  requestError: null as unknown,
}));

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    hash,
    className,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, string>;
    hash?: string;
    className?: string;
    children: ReactNode;
  } & Record<string, unknown>) => {
    let href = to;
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        href = href.replace(`$${k}`, v);
      }
    }
    if (hash) href = `${href}#${hash}`;
    return (
      <a href={href} className={className} {...rest}>
        {children}
      </a>
    );
  },
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ ready: true, legalEntityId: ORG_ENTITY_ID }),
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.qc = new QC({
    defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } },
  });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (opts: { input?: Record<string, unknown> } = {}) => {
            const joined = path.join('.');
            const includeAi = opts.input?.includeAi === true;
            return {
              queryKey: joined === 'fixedAssets.capitalizationGuard'
                ? [...path, includeAi ? 'ai' : 'base']
                : path,
              queryFn: async () => {
                state.queries.push({ path: joined, input: opts.input ?? null });
                if (joined === 'ai.meter') return state.aiMeter;
                if (joined === 'fixedAssets.capitalizationGuard') {
                  return includeAi ? (state.aiReport ?? state.baseReport) : state.baseReport;
                }
                return null;
              },
              retryOnMount: false,
            };
          };
        }
        if (prop === 'mutationOptions') {
          return (opts: Record<string, unknown> = {}) => ({
            mutationFn: async (input: unknown) => {
              const joined = path.join('.');
              state.mutations.push({ path: joined, input });
              if (state.requestError) throw state.requestError;
              return { proposalId: PROPOSAL_ID };
            },
            ...opts,
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: state.qc,
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
  };
});

vi.mock('@ludy/ui/components/sheet', () => ({
  Sheet: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <div data-testid="sheet-root">{children}</div> : null,
  SheetContent: ({
    children,
    finalFocus,
    closeLabel: _closeLabel,
    'data-peek-sheet': peekId,
    ...rest
  }: {
    children: ReactNode;
    finalFocus?: unknown;
    closeLabel?: string;
    'data-peek-sheet'?: string;
  } & Record<string, unknown>) => {
    const key = peekId ?? (typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined);
    if (key) state.sheets.set(key, { finalFocus });
    return (
      <div data-peek-sheet={peekId} {...rest}>
        {children}
      </div>
    );
  },
  SheetHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SheetBody: ({ children, ...rest }: { children: ReactNode } & Record<string, unknown>) => (
    <div data-slot="sheet-body" {...rest}>
      {children}
    </div>
  ),
  SheetFooter: ({ children, ...rest }: { children: ReactNode } & Record<string, unknown>) => (
    <div data-slot="sheet-footer" {...rest}>
      {children}
    </div>
  ),
  SheetTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  SheetDescription: ({ id, children }: { id?: string; children: ReactNode }) => <p id={id}>{children}</p>,
}));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const {
  CapitalizationGuardPanel,
  buildAssetPrefillFromCandidate,
  buildReclassificationIdempotencyKey,
  candidatePendingProposalId,
  computeCandidateFingerprint,
  filterCandidatesBySeverity,
  formatCandidateDocumentRef,
  isAuthorizedForReclassification,
  isBalancedReclassificationDraft,
} = await import('../src/components/finance/capitalization-guard-panel.tsx');

function sampleCandidate(
  overrides: Partial<CapitalizationGuardCandidate> = {},
): CapitalizationGuardCandidate {
  return {
    candidateKey: `${ENTRY_HIGH_ID}:1`,
    entryId: ENTRY_HIGH_ID,
    lineNo: 1,
    entryDate: '2026-10-15',
    sourceType: 'finance.purchase_document',
    sourceId: '0195a000-0000-7000-8000-000000000201',
    invoiceNumber: '0000456',
    invoiceSeries: '1C26TAA',
    partyId: null,
    partyName: 'Công ty Thiết Bị Minh Khang',
    accountCode: '6422',
    accountPrefix: '642',
    description: 'Máy chủ Dell PowerEdge R760',
    sanitizedDescription: 'May chu Dell PowerEdge R760',
    netAmount: '45000000',
    amountBand: '30m_to_100m',
    kind: 'tscd_candidate',
    severity: 'high',
    legalRefId: LEGAL_REF_TT45_ART3,
    matchedKeywords: ['it_hardware'],
    classification: {
      verdict: 'tscd_211_213',
      usefulLifeMonths: 36,
      confidence: 'medium',
      reason: 'Gợi ý ghi nhận TSCĐ (211/213, dự kiến 36 tháng) theo TT 45/2013/TT-BTC.',
      source: 'deterministic',
    },
    reclassificationProposal: {
      command: JOURNAL_VOUCHER_COMMAND,
      kind: JOURNAL_VOUCHER_KIND,
      requiresHumanApproval: true,
      reclassificationTag: `[cap-reclass:${ENTRY_HIGH_ID}:1]`,
      suggestedAssetAccount: '2111',
      originalExpenseAccount: '6422',
      amount: '45000000',
      roundedToWholeVnd: false,
      input: {
        date: '2026-10-15',
        description: `Kết chuyển TSCĐ sang TK 2111 (TT 45/2013) - HĐ 0000456 [cap-reclass:${ENTRY_HIGH_ID}:1]`,
        legalEntityId: ORG_ENTITY_ID,
        lines: [
          {
            account: '2111',
            partyId: null,
            debit: '45000000',
            credit: '0',
            memo: `Ghi tăng TK 2111 từ TK 6422 [cap-reclass:${ENTRY_HIGH_ID}:1]`,
          },
          {
            account: '6422',
            partyId: null,
            debit: '0',
            credit: '45000000',
            memo: `Giảm chi phí hạch toán thẳng TK 6422 [cap-reclass:${ENTRY_HIGH_ID}:1]`,
          },
        ],
      },
    },
    ...overrides,
  };
}

function sampleMediumCandidate(
  overrides: Partial<CapitalizationGuardCandidate> = {},
): CapitalizationGuardCandidate {
  return sampleCandidate({
    candidateKey: `${ENTRY_MED_ID}:2`,
    entryId: ENTRY_MED_ID,
    lineNo: 2,
    entryDate: '2026-10-18',
    invoiceNumber: '0000789',
    invoiceSeries: null,
    partyName: 'Công ty Nội Thất Văn Phòng',
    accountCode: '6421',
    accountPrefix: '642',
    description: 'Bàn ghế phòng họp văn phòng',
    sanitizedDescription: 'Ban ghe phong hop van phong',
    netAmount: '18000000',
    amountBand: '15m_to_30m',
    kind: 'prepaid_candidate',
    severity: 'medium',
    legalRefId: LEGAL_REF_TT96_ART4,
    matchedKeywords: ['office_furniture_appliance'],
    classification: {
      verdict: 'prepaid_242',
      usefulLifeMonths: 24,
      confidence: 'medium',
      reason: 'Gợi ý phân bổ CCDC/chi phí trả trước qua 242 (dự kiến 24 tháng) theo TT 96/2015/TT-BTC.',
      source: 'deterministic',
    },
    reclassificationProposal: {
      command: JOURNAL_VOUCHER_COMMAND,
      kind: JOURNAL_VOUCHER_KIND,
      requiresHumanApproval: true,
      reclassificationTag: `[cap-reclass:${ENTRY_MED_ID}:2]`,
      suggestedAssetAccount: '242',
      originalExpenseAccount: '6421',
      amount: '18000000',
      roundedToWholeVnd: false,
      input: {
        date: '2026-10-18',
        description: `Kết chuyển CCDC/chi phí trả trước sang TK 242 (TT 96/2015) - HĐ 0000789 [cap-reclass:${ENTRY_MED_ID}:2]`,
        legalEntityId: ORG_ENTITY_ID,
        lines: [
          {
            account: '242',
            partyId: null,
            debit: '18000000',
            credit: '0',
            memo: `Ghi tăng TK 242 từ TK 6421 [cap-reclass:${ENTRY_MED_ID}:2]`,
          },
          {
            account: '6421',
            partyId: null,
            debit: '0',
            credit: '18000000',
            memo: `Giảm chi phí hạch toán thẳng TK 6421 [cap-reclass:${ENTRY_MED_ID}:2]`,
          },
        ],
      },
    },
    ...overrides,
  });
}

function sampleReport(
  overrides: Partial<CapitalizationGuardReport> = {},
): CapitalizationGuardReport {
  const candidates = overrides.candidates ?? [sampleCandidate(), sampleMediumCandidate()];
  const tscdCount = candidates.filter((c) => c.kind === 'tscd_candidate').length;
  const prepaidCount = candidates.filter((c) => c.kind === 'prepaid_candidate').length;
  return {
    legalEntityId: ORG_ENTITY_ID,
    regime: 'tt133',
    chartVersion: 'tt133-v1',
    fromDate: '2026-01-01',
    toDate: '2026-10-31',
    thresholds: {
      tscdMinVnd: '30000000',
      prepaidMinVnd: '10000000',
      prepaidMaxVnd: '29999999',
    },
    summary: {
      totalCandidates: candidates.length,
      tscdCount,
      prepaidCount,
      totalAtRiskVnd: candidates.length === 0 ? '0' : '63000000',
      tscdExposureVnd: tscdCount === 0 ? '0' : '45000000',
      prepaidExposureVnd: prepaidCount === 0 ? '0' : '18000000',
      truncated: false,
    },
    ai: 'off',
    fallback: true,
    candidates,
    ...overrides,
  };
}

function renderPanelSsr(opts: {
  report: CapitalizationGuardReport;
  locale?: 'vi' | 'en';
  canReclassify?: boolean;
  aiMeter?: Pick<AiMeter, 'aiOn' | 'state' | 'resetAt'>;
}): string {
  state.qc.clear();
  state.sheets.clear();
  state.qc.setQueryData(['fixedAssets', 'capitalizationGuard', 'base'], opts.report, {
    updatedAt: 1000,
  });
  if (opts.aiMeter) {
    state.qc.setQueryData(['ai', 'meter'], opts.aiMeter, { updatedAt: 1000 });
  }
  const locale = opts.locale ?? 'vi';
  return renderToStaticMarkup(
    <QueryClientProvider client={state.qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        <CapitalizationGuardPanel slug="demo" canReclassify={opts.canReclassify ?? true} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

beforeEach(() => {
  state.qc?.clear();
  state.queries.length = 0;
  state.mutations.length = 0;
  state.sheets.clear();
  state.baseReport = null;
  state.aiReport = null;
  state.requestError = null;
  state.aiMeter = { aiOn: false, state: 'ok', resetAt: '2026-12-01T00:00:00Z' };
});

describe('capitalization-guard-panel pure helpers (#10817)', () => {
  it('verifies balanced debit/credit journal voucher drafts with decimal.js precision', () => {
    const valid = sampleCandidate().reclassificationProposal;
    expect(isBalancedReclassificationDraft(valid)).toBe(true);

    // Rejects unbalanced draft.
    const unbalanced = {
      ...valid,
      input: {
        ...valid.input,
        lines: [
          valid.input.lines[0]!,
          { ...valid.input.lines[1]!, credit: '44999999' },
        ],
      },
    };
    expect(isBalancedReclassificationDraft(unbalanced)).toBe(false);

    // Rejects line with both debit and credit populated.
    const bothSides = {
      ...valid,
      input: {
        ...valid.input,
        lines: [
          { ...valid.input.lines[0]!, credit: '100' },
          valid.input.lines[1]!,
        ],
      },
    };
    expect(isBalancedReclassificationDraft(bothSides)).toBe(false);

    // Rejects zero amount.
    expect(isBalancedReclassificationDraft({ ...valid, amount: '0' })).toBe(false);
  });

  it('enforces fail-closed RBAC until org role is loaded and denies viewers', () => {
    expect(isAuthorizedForReclassification('owner', false)).toBe(false);
    expect(isAuthorizedForReclassification(undefined, false)).toBe(false);
    expect(isAuthorizedForReclassification('viewer', true)).toBe(false);
    expect(isAuthorizedForReclassification(null, true)).toBe(false);
    expect(isAuthorizedForReclassification('owner', true)).toBe(true);
    expect(isAuthorizedForReclassification('admin', true)).toBe(true);
    expect(isAuthorizedForReclassification('member', true)).toBe(true);
  });

  it('builds AssetFormPanel prefill accurately for tangible 2111, intangible 2113/213, and prepaid 242', () => {
    const tangible = buildAssetPrefillFromCandidate(sampleCandidate(), PROPOSAL_ID);
    expect(tangible).toMatchObject({
      kind: 'fixed_asset',
      name: 'Máy chủ Dell PowerEdge R760',
      cost: '45000000',
      assetAccount: '2111',
      accumulatedAccount: '2141',
      expenseAccount: '6422',
      startMonth: '2026-10',
      months: '36',
      proposalId: PROPOSAL_ID,
    });

    const intangible = buildAssetPrefillFromCandidate(
      sampleCandidate({
        reclassificationProposal: {
          ...sampleCandidate().reclassificationProposal,
          suggestedAssetAccount: '213',
        },
      }),
    );
    expect(intangible.kind).toBe('fixed_asset');
    expect(intangible.accumulatedAccount).toBe('2143');

    const prepaid = buildAssetPrefillFromCandidate(sampleMediumCandidate());
    expect(prepaid).toMatchObject({
      kind: 'prepaid_cost',
      cost: '18000000',
      assetAccount: '242',
      accumulatedAccount: '',
      expenseAccount: '6421',
      startMonth: '2026-10',
      months: '24',
    });
  });

  it('builds deterministic RFC-4122 UUID idempotency keys scoped to (legalEntityId, candidateKey, reclassificationDate)', () => {
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    const key1 = buildReclassificationIdempotencyKey(ORG_ENTITY_ID, `${ENTRY_HIGH_ID}:1`, '2026-10-15');
    const key2 = buildReclassificationIdempotencyKey(ORG_ENTITY_ID, `${ENTRY_HIGH_ID}:1`, '2026-10-15');
    const diffDate = buildReclassificationIdempotencyKey(ORG_ENTITY_ID, `${ENTRY_HIGH_ID}:1`, '2026-10-16');
    const diffCandidate = buildReclassificationIdempotencyKey(ORG_ENTITY_ID, `${ENTRY_MED_ID}:2`, '2026-10-15');
    const diffEntity = buildReclassificationIdempotencyKey('0195a000-0000-7000-8000-0000000000e2', `${ENTRY_HIGH_ID}:1`, '2026-10-15');

    expect(key1).toMatch(UUID_RE);
    expect(key1).toBe(key2);
    expect(key1).not.toBe(diffDate);
    expect(key1).not.toBe(diffCandidate);
    expect(key1).not.toBe(diffEntity);
  });

  it('reads optional backend pendingProposalId defensively without leaking empty values', () => {
    expect(candidatePendingProposalId(sampleCandidate())).toBeNull();
    expect(
      candidatePendingProposalId({
        ...sampleCandidate(),
        pendingProposalId: PROPOSAL_ID,
      } as CapitalizationGuardCandidate),
    ).toBe(PROPOSAL_ID);
    expect(
      candidatePendingProposalId({
        ...sampleCandidate(),
        pendingProposalId: '   ',
      } as CapitalizationGuardCandidate),
    ).toBeNull();
  });

  it('formats document references without UUID prefixes and computes deterministic report fingerprints', () => {
    expect(formatCandidateDocumentRef(sampleCandidate())).toBe('1C26TAA-0000456');
    expect(formatCandidateDocumentRef(sampleMediumCandidate())).toBe('0000789');
    expect(
      formatCandidateDocumentRef(
        sampleCandidate({ invoiceNumber: null, invoiceSeries: null }),
        'Bút toán dòng #1',
      ),
    ).toBe('Bút toán dòng #1');
    expect(
      formatCandidateDocumentRef(sampleCandidate({ invoiceNumber: null, invoiceSeries: null })),
    ).not.toContain(ENTRY_HIGH_ID.slice(0, 8));

    const r1 = sampleReport();
    const r2 = sampleReport();
    const r3 = sampleReport({ fromDate: '2026-02-01' });
    expect(computeCandidateFingerprint(r1)).toBe(computeCandidateFingerprint(r2));
    expect(computeCandidateFingerprint(r1)).not.toBe(computeCandidateFingerprint(r3));

    expect(filterCandidatesBySeverity(r1.candidates, 'all')).toHaveLength(2);
    expect(filterCandidatesBySeverity(r1.candidates, 'high')).toHaveLength(1);
    expect(filterCandidatesBySeverity(r1.candidates, 'medium')).toHaveLength(1);
  });
});

describe('CapitalizationGuardPanel SSR & i18n compliance (#10817)', () => {
  it('renders High and Medium candidates with VND formatting, legal citation buttons, and AI-off deterministic tags', () => {
    const html = renderPanelSsr({ report: sampleReport(), locale: 'vi', canReclassify: true });
    expect(html).toContain('data-testid="capitalization-guard-panel"');
    expect(html).toContain('data-testid="cap-guard-high-count"');
    expect(html).toContain('data-testid="cap-guard-medium-count"');
    expect(html).toContain('data-testid="cap-guard-deterministic-badge"');
    expect(html).toContain('Máy chủ Dell PowerEdge R760');
    expect(html).toContain('Bàn ghế phòng họp văn phòng');
    expect(html).toMatch(/45[.,\s]000[.,\s]000/);
    expect(html).toMatch(/18[.,\s]000[.,\s]000/);
    expect(html).toContain('TT 45/2013/TT-BTC Điều 3');
    expect(html).toContain('TT 96/2015/TT-BTC Điều 4');
    expect(html).toContain('TSCĐ 211/213');
    expect(html).toContain('Trả trước 242');
    expect(html).toContain('Gợi ý 36 tháng (TT45)');
    expect(html).toContain('Gợi ý 24 tháng (TT45)');
    expect(html).toContain('1C26TAA-0000456');
    expect(html).toContain('Tạo đề xuất chuyển loại');
    // Touch target >= 44px and mobile 360px wrapping classes present (h-auto py-2 prevents 2-3 line clipping).
    expect(html).toContain('min-h-11');
    expect(html).toContain('max-w-full');
    expect(html).toContain('h-auto');
    expect(html).toContain('py-2');
    // Uses shared LegalCitationBadge instead of a custom legal button.
    expect(html).toContain('data-legal-ref-id="vn/tt/45-2013-btc/art-3"');
    expect(html).not.toContain(ENTRY_HIGH_ID.slice(0, 8) + '#L');
  });

  it('honors backend pendingProposalId to prevent duplicate reclassification submission and renders human-readable line label when invoiceNumber is missing', () => {
    const html = renderPanelSsr({
      report: sampleReport({
        candidates: [
          {
            ...sampleCandidate({ invoiceNumber: null, invoiceSeries: null }),
            pendingProposalId: PROPOSAL_ID,
          } as CapitalizationGuardCandidate,
        ],
      }),
      locale: 'vi',
      canReclassify: true,
    });
    expect(html).toContain('Bút toán dòng #1');
    expect(html).not.toContain(`${ENTRY_HIGH_ID.slice(0, 8)}#L1`);
    expect(html).toContain(`data-testid="cap-guard-proposed-badge-${ENTRY_HIGH_ID}:1"`);
    expect(html).toContain(`/demo/inbox/${PROPOSAL_ID}`);
    expect(html).not.toContain(`data-testid="cap-guard-reclass-btn-${ENTRY_HIGH_ID}:1"`);
  });

  it('renders Ly autonomous classification badges when AI is on and never adds "Hỏi Ly" or assistant copy', () => {
    const aiReport = sampleReport({
      ai: 'used',
      fallback: false,
      candidates: [
        sampleCandidate({
          classification: {
            verdict: 'tscd_211_213',
            usefulLifeMonths: 48,
            confidence: 'high',
            reason: 'Máy chủ đủ tiêu chuẩn TSCĐ hữu hình theo Thông tư 45.',
            source: 'ai',
          },
        }),
        sampleMediumCandidate({
          classification: {
            verdict: 'valid_period_service',
            usefulLifeMonths: null,
            confidence: 'high',
            reason: 'Chi phí dịch vụ tổ chức sự kiện phát sinh trong kỳ.',
            source: 'ai',
          },
        }),
      ],
    });
    const viHtml = renderPanelSsr({
      report: aiReport,
      locale: 'vi',
      aiMeter: { aiOn: true, state: 'ok', resetAt: '2026-12-01T00:00:00Z' },
    });
    expect(viHtml).toContain('Phân loại tự động bởi Ly');
    expect(viHtml).toContain('Ly: TSCĐ 211/213');
    expect(viHtml).toContain('Ly: Chi phí dịch vụ hợp lệ');
    expect(viHtml).toContain('Gợi ý 48 tháng (TT45)');
    expect(viHtml.toLowerCase()).not.toContain('hỏi ly');
    expect(viHtml.toLowerCase()).not.toContain('hoi ly');
    expect(viHtml.toLowerCase()).not.toContain('trợ lý');

    const enHtml = renderPanelSsr({
      report: aiReport,
      locale: 'en',
      aiMeter: { aiOn: true, state: 'ok', resetAt: '2026-12-01T00:00:00Z' },
    });
    expect(enHtml).toContain('Ly autonomous classification');
    expect(enHtml).toContain('Ly: Fixed asset 211/213');
    expect(enHtml).toContain('Ly: Valid period service');
    expect(enHtml.toLowerCase()).not.toContain('ask ly');
    expect(enHtml.toLowerCase()).not.toContain('assistant');
  });

  it('renders clean zero-state when no capitalization risks exist', () => {
    const html = renderPanelSsr({
      report: sampleReport({ candidates: [] }),
      locale: 'vi',
      canReclassify: true,
    });
    expect(html).toContain('data-testid="capitalization-guard-empty"');
    expect(html).toContain('Không phát hiện chi phí cần vốn hóa tài sản');
    expect(html).not.toContain('data-testid="cap-guard-candidate-list"');
  });

  it('enforces fail-closed RBAC by hiding reclassification submit trigger when canReclassify is false', () => {
    const html = renderPanelSsr({
      report: sampleReport(),
      locale: 'vi',
      canReclassify: false,
    });
    expect(html).toContain('data-testid="cap-guard-readonly-notice"');
    expect(html).not.toContain(`data-testid="cap-guard-reclass-btn-${ENTRY_HIGH_ID}:1"`);
    expect(html).not.toContain('Tạo đề xuất chuyển loại');
  });

  it('keeps EN and VI i18n keys aligned and free of forbidden terminology', () => {
    const collectKeys = (obj: Record<string, unknown>, prefix = ''): string[] => {
      const keys: string[] = [];
      for (const [k, v] of Object.entries(obj)) {
        const next = prefix ? `${prefix}.${k}` : k;
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          keys.push(...collectKeys(v as Record<string, unknown>, next));
        } else {
          keys.push(next);
        }
      }
      return keys.sort();
    };
    const enPanelKeys = collectKeys(
      en.fixedAssets.capitalizationGuard as unknown as Record<string, unknown>,
    );
    const viPanelKeys = collectKeys(
      viMessages.fixedAssets.capitalizationGuard as unknown as Record<string, unknown>,
    );
    expect(viPanelKeys).toEqual(enPanelKeys);

    const enHubKeys = collectKeys(
      en.financeMonthEndHub.capitalizationGuard as unknown as Record<string, unknown>,
    );
    const viHubKeys = collectKeys(
      viMessages.financeMonthEndHub.capitalizationGuard as unknown as Record<string, unknown>,
    );
    expect(viHubKeys).toEqual(enHubKeys);

    const combinedVi =
      JSON.stringify(viMessages.fixedAssets.capitalizationGuard) +
      JSON.stringify(viMessages.financeMonthEndHub.capitalizationGuard);
    expect(combinedVi.toLowerCase()).not.toContain('hỏi ly');
    expect(combinedVi.toLowerCase()).not.toContain('trợ lý');
    expect(combinedVi).not.toContain('Hộp duyệt');
    expect(combinedVi).not.toContain('Hộp thư');
    expect(combinedVi).not.toContain('—');
  });
});

describe('CapitalizationGuardPanel interactive DOM flows (#10817)', () => {
  let harness: ReturnType<typeof createScopedDomHarness>;

  beforeEach(() => {
    harness = createScopedDomHarness();
    harness.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
  });

  afterEach(async () => {
    await harness.teardownScopedDom();
  });

  it('opens legal citation PeekSheet with finalFocus restore, submits balanced voucher proposal, and hands off to AssetFormPanel', async () => {
    const base = sampleReport();
    state.baseReport = base;
    state.aiMeter = { aiOn: false, state: 'ok', resetAt: '2026-12-01T00:00:00Z' };
    const handoffSpy = vi.fn();

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <CapitalizationGuardPanel
              slug="demo"
              canReclassify
              onOpenAssetPrefill={handoffSpy}
            />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Zero auto-posts on page load, and AI-off skips includeAi: true query.
    expect(state.mutations).toHaveLength(0);
    expect(
      state.queries.filter(
        (q) =>
          q.path === 'fixedAssets.capitalizationGuard' &&
          (q.input as { includeAi?: boolean } | null)?.includeAi === true,
      ),
    ).toHaveLength(0);

    // 1. Open shared LegalCitationBadge -> shared LegalArticleDrawer displays TT45/2013 Art. 3, conditional aria-controls, and wires finalFocus.
    const legalBtn = container.querySelector(
      `[data-testid="cap-guard-legal-btn-${ENTRY_HIGH_ID}:1"]`,
    )!;
    expect(legalBtn.getAttribute('aria-expanded')).toBe('false');
    expect(legalBtn.getAttribute('aria-controls')).toBeNull();
    await act(async () => {
      clickNode(legalBtn);
      await Promise.resolve();
    });
    expect(legalBtn.getAttribute('aria-expanded')).toBe('true');
    expect(legalBtn.getAttribute('aria-controls')).toBeTruthy();
    const legalSheet = container.querySelector('[data-testid="cap-guard-legal-sheet"]');
    expect(legalSheet).not.toBeNull();
    expect(legalSheet?.textContent).toContain('TT 45/2013/TT-BTC Điều 3');
    const legalFinalFocus = state.sheets.get('cap-guard-legal-sheet')?.finalFocus as
      | (() => unknown)
      | undefined;
    expect(typeof legalFinalFocus).toBe('function');
    expect(legalFinalFocus?.()).toBe(legalBtn);

    // 2. Open 1-click reclassification proposal sheet -> still zero auto-posts before human submit.
    const reclassBtn = container.querySelector(
      `[data-testid="cap-guard-reclass-btn-${ENTRY_HIGH_ID}:1"]`,
    )!;
    await act(async () => {
      clickNode(reclassBtn);
      await Promise.resolve();
    });
    expect(state.mutations).toHaveLength(0);
    const reclassSheet = container.querySelector('[data-testid="cap-guard-reclass-sheet"]');
    expect(reclassSheet).not.toBeNull();
    expect(reclassSheet?.textContent).toContain('2111');
    expect(reclassSheet?.textContent).toContain('6422');

    // 3. Click human submit -> calls finance.journal_voucher.record with balanced debit/credit draft.
    const submitBtn = container.querySelector('[data-testid="cap-guard-submit-proposal-btn"]')!;
    await act(async () => {
      clickNode(submitBtn);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(state.mutations).toHaveLength(1);
    expect(state.mutations[0]?.path).toBe('inbox.request');
    const payload = state.mutations[0]?.input as {
      command: string;
      idempotencyKey: string;
      input: { lines: Array<{ account: string; debit: string; credit: string }> };
    };
    expect(payload.command).toBe(JOURNAL_VOUCHER_COMMAND);
    expect(payload.idempotencyKey).toBe(
      buildReclassificationIdempotencyKey(ORG_ENTITY_ID, `${ENTRY_HIGH_ID}:1`, '2026-10-15'),
    );
    expect(payload.input.lines).toHaveLength(2);
    expect(payload.input.lines[0]?.debit).toBe('45000000');
    expect(payload.input.lines[1]?.credit).toBe('45000000');

    // 4. Proposal created -> 1-click handoff passes prefilled AssetFormPanel data.
    const createdAlert = container.querySelector('[data-testid="cap-guard-proposal-created"]');
    expect(createdAlert).not.toBeNull();
    const handoffBtn = container.querySelector('[data-testid="cap-guard-handoff-asset-btn"]')!;
    await act(async () => {
      clickNode(handoffBtn);
      await Promise.resolve();
    });
    expect(handoffSpy).toHaveBeenCalledTimes(1);
    expect(handoffSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'fixed_asset',
        name: 'Máy chủ Dell PowerEdge R760',
        cost: '45000000',
        assetAccount: '2111',
        accumulatedAccount: '2141',
        expenseAccount: '6422',
        months: '36',
        proposalId: PROPOSAL_ID,
      }),
    );

    await act(async () => {
      root.unmount();
    });
  });

  it('skips AI enrichment query when 0 candidates exist even if AI meter is ready', async () => {
    state.baseReport = sampleReport({ candidates: [] });
    state.aiMeter = { aiOn: true, state: 'ok', resetAt: '2026-12-01T00:00:00Z' };

    const container = document.createElement('div') as unknown as FakeDomNode;
    document.body.appendChild(container as unknown as Node);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <QueryClientProvider client={state.qc}>
          <IntlProvider locale="vi" messages={catalog('vi')} timeZone="Asia/Ho_Chi_Minh">
            <CapitalizationGuardPanel slug="demo" canReclassify />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const aiCalls = state.queries.filter(
      (q) =>
        q.path === 'fixedAssets.capitalizationGuard' &&
        (q.input as { includeAi?: boolean } | null)?.includeAi === true,
    );
    expect(aiCalls).toHaveLength(0);
    expect(container.querySelector('[data-testid="capitalization-guard-empty"]')).not.toBeNull();

    await act(async () => {
      root.unmount();
    });
  });
});
