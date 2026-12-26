// SPDX-License-Identifier: AGPL-3.0-only
// The Finance Approvals Inbox's search, proposal-kind filters, exact per-currency totals and audit CSV (#12347): the
// helpers, and the mounted page in both languages.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ADVANCE_REFUND_KIND,
  ADVANCE_REQUEST_KIND,
  EXPENSE_CLAIM_KIND,
  JOURNAL_VOUCHER_KIND,
  SUPPLIER_PAYMENT_KIND,
} from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';
import {
  INBOX_CSV_COLUMNS,
  INBOX_LIST_LIMIT,
  buildInboxCsv,
  countInboxKinds,
  inboxCsvFilename,
  inboxSearchTokens,
  matchesInboxKind,
  matchesInboxSearch,
  summarizeInbox,
  type InboxCsvItem,
  type InboxCsvLabels,
} from '../src/lib/inbox-csv.ts';
import { REVERSAL_KIND } from '../src/lib/reversal.ts';
import { VOUCHER_KIND } from '../src/lib/vouchers.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const state = vi.hoisted(() => ({
  slug: 'demo',
  legalEntityId: 'le1' as string | undefined,
  search: {} as { status?: string },
  modules: ['finance'] as string[],
}));

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    useNavigate: () => vi.fn(),
    useParams: () => ({ slug: state.slug }),
    useSearch: () => state.search,
    Link: ({ children, to, params, ...rest }: { children?: ReactNode; to: string; params?: Record<string, string>; [key: string]: unknown }) => {
      const dom: Record<string, unknown> = { href: to.replace(/\$(\w+)/g, (_m, name: string) => params?.[name] ?? '') };
      for (const [key, value] of Object.entries(rest)) if (key === 'className' || key.startsWith('data-')) dom[key] = value;
      return createElement('a', dom, children);
    },
  };
});

vi.mock('../src/lib/api.ts', () => {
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
    client: node([]),
    queryClient: { invalidateQueries: () => Promise.resolve() },
    errorMessage: (e: unknown) => String(e),
    isStepUpRequired: () => false,
    fetchFile: () => Promise.reject(new Error('not fetched')),
  };
});

vi.mock('../src/lib/media.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/lib/media.ts')>();
  // The wide table, with no split preview.
  return { ...real, useMediaQuery: (query: string) => query === real.SM_UP };
});
vi.mock('../src/lib/org-modules.ts', () => ({ installedModules: () => state.modules, useModulesVersion: () => 0 }));
vi.mock('../src/lib/auth.ts', () => ({ getConfig: () => ({ aiEnabled: false }) }));
vi.mock('../src/lib/stream-hook.ts', () => ({ SAFETY_POLL_MS: 0, pollEvery: () => false, useStreamLive: () => true }));
vi.mock('../src/lib/scroll-room.ts', () => ({ useScrollRoom: () => undefined }));
vi.mock('../src/lib/review-shortcuts.ts', () => ({ useReviewShortcuts: () => undefined }));
vi.mock('../src/components/entity-switcher.tsx', () => ({
  UploadEntityPicker: () => null,
  useChosenEntity: () => ({ ready: true, legalEntityId: state.legalEntityId, entities: [] }),
  useLegalEntity: () => ({ entities: [{ id: 'le1', name: 'Cty Demo', isDefault: true }], entityId: 'le1', settled: true }),
}));
vi.mock('../src/components/ai-meter.tsx', () => ({ AiMeter: () => null }));
vi.mock('../src/components/two-factor.tsx', () => ({ TwoFactorOffer: () => null, StepUpPrompt: () => null, StepUpDialog: () => null }));
vi.mock('../src/components/inbox-action-strip.tsx', () => ({ InboxActionStrip: () => null, InboxFileChip: () => null }));
vi.mock('../src/components/intake.tsx', () => ({ IntakePanel: () => null, useIntake: () => ({ uploading: false, start: () => undefined }) }));
vi.mock('../src/components/proposal-groups.tsx', () => ({ ProposalGroups: () => null }));
vi.mock('../src/components/proposal-detail.tsx', () => ({ ProposalDetail: () => null }));

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();
const { InboxPage } = await import('../src/routes/inbox.tsx');

type Row = InboxCsvItem & Record<string, unknown>;
const row = (id: string, overrides: Partial<InboxCsvItem> = {}): Row => ({
  id,
  kind: 'finance.purchase',
  status: 'pending',
  title: `Hóa đơn C26TAA số ${id}`,
  direction: 'purchase',
  revision: 1,
  sellerName: 'Công ty Điện lực Đà Nẵng',
  buyerName: null,
  legalEntityId: 'le1',
  total: '1100000',
  currency: null,
  issueDate: '2026-12-01',
  failedChecks: 0,
  warnChecks: 0,
  anomalyChecks: 0,
  unclassifiedLines: 0,
  learnedRuleIds: [],
  otherRuleLines: 0,
  signatureStatus: 'verified',
  duplicateOf: null,
  createdAt: '2026-12-02T03:00:00.000Z',
  requestedByAgent: null,
  requestedByMcp: null,
  extracted: true,
  expiredAfterDays: null,
  supersededBy: null,
  voided: false,
  confidenceTier: 'high',
  ...overrides,
});

const labelsOf = (messages: typeof en | typeof viMessages): InboxCsvLabels => ({
  headers: messages.inbox.csv.headers,
  kinds: messages.inbox.csv.kinds,
  confidence: messages.inbox.confidence.tiers,
  status: (item) => item.status,
  signatures: { verified: messages.inbox.csv.signatureVerified, unverified: messages.inbox.signatureUnverified, not_applicable: messages.inbox.csv.signatureNotApplicable },
  yes: messages.inbox.csv.yes,
  no: messages.inbox.csv.no,
});
const csvOf = (items: readonly InboxCsvItem[]) => buildInboxCsv({ items, bookCurrency: 'VND', entityOf: () => 'Cty Demo', labels: labelsOf(en) });

describe('inbox search and kind filters', () => {
  it('finds every word in the parties or the title, marks and case ignored', () => {
    const item = row('0042', { buyerName: 'Nguyễn Hải Yến' });
    for (const query of ['', '   ', 'dien luc', 'ĐIỆN  đà', '0042 dien', 'hai yen c26taa']) {
      expect(matchesInboxSearch(item, inboxSearchTokens(query)), query).toBe(true);
    }
    for (const query of ['dien nuoc', '0043', 'hoa don 9999']) {
      expect(matchesInboxSearch(item, inboxSearchTokens(query)), query).toBe(false);
    }
  });

  it('finds an advance and a supplier payment by the party the list names, and exports it', () => {
    const titled = { direction: null, sellerName: null, title: 'Chi 500000 VND cho nhà cung cấp' } as const;
    const payment = row('p', { ...titled, kind: SUPPLIER_PAYMENT_KIND, partyName: 'Công ty Hồng Hà' });
    const advance = row('q', { ...titled, kind: ADVANCE_REQUEST_KIND, partyName: 'Phạm Quốc Đạt' });
    expect([payment, advance].filter((item) => matchesInboxSearch(item, inboxSearchTokens('hong ha')))).toEqual([payment]);
    expect([payment, advance].filter((item) => matchesInboxSearch(item, inboxSearchTokens('quoc dat')))).toEqual([advance]);
    const parties = csvOf([payment, advance, row('r', { ...titled, kind: REVERSAL_KIND })]).split('\r\n').slice(1).map((line) => line.split(',')[0]);
    expect(parties).toEqual(['Công ty Hồng Hà', 'Phạm Quốc Đạt', '']);
  });

  it('puts each kind in one filter, and a kind no filter names in all only', () => {
    const kinds = [
      'finance.purchase', VOUCHER_KIND, SUPPLIER_PAYMENT_KIND, JOURNAL_VOUCHER_KIND, ADVANCE_REQUEST_KIND, ADVANCE_REFUND_KIND, EXPENSE_CLAIM_KIND, REVERSAL_KIND, 'kernel.conversation_reply',
    ].map((kind) => ({ kind }));
    expect(countInboxKinds(kinds)).toEqual({ all: 9, purchases: 1, vouchers: 2, journal: 1, advances: 3, reversals: 1 });
    expect(kinds.filter((item) => matchesInboxKind(item, 'vouchers')).map((item) => item.kind)).toEqual([VOUCHER_KIND, SUPPLIER_PAYMENT_KIND]);
    expect(kinds.filter((item) => matchesInboxKind(item, 'all'))).toHaveLength(9);
  });
});

describe('inbox totals', () => {
  it('adds amounts exactly, each currency on its own, the book currency first', () => {
    const { visible } = summarizeInbox(
      [
        row('1', { total: '0.1', currency: 'USD' }),
        row('2', { total: '0.2', currency: 'USD' }),
        row('3', { total: '9007199254740993' }),
        row('4', { total: '1', currency: 'VND' }),
      ],
      'VND',
    );
    expect(visible.totals).toEqual([
      { currency: 'VND', total: '9007199254740994' },
      { currency: 'USD', total: '0.3' },
    ]);
  });

  it('leaves out and counts what has no amount and what was voided', () => {
    const { visible } = summarizeInbox([row('1'), row('2', { kind: REVERSAL_KIND, total: null }), row('3', { voided: true, status: 'executed' })], 'VND');
    expect(visible).toEqual({ count: 3, totals: [{ currency: 'VND', total: '1100000' }], withoutAmount: 1, voided: 1 });
  });

  it('calls ready only what a bulk approval would take', () => {
    const { ready, unverifiedSignatures } = summarizeInbox(
      [
        row('1'),
        row('2', { duplicateOf: 'x' }),
        row('3', { failedChecks: 1 }),
        row('4', { confidenceTier: 'medium', signatureStatus: 'unverified' }),
        row('5', { kind: EXPENSE_CLAIM_KIND }),
      ],
      'VND',
    );
    expect(ready).toMatchObject({ count: 1, totals: [{ currency: 'VND', total: '1100000' }] });
    expect(unverifiedSignatures).toBe(1);
  });
});

describe('inbox CSV', () => {
  it('starts with a BOM, ends lines with CRLF and keeps amounts as decimal strings', () => {
    const csv = csvOf([row('a', { total: '1234567.50', currency: 'USD' }), row('b', { direction: 'sale', buyerName: 'Khách "A", B' })]);
    expect(csv.startsWith('\uFEFFParty,Description,')).toBe(true);
    const lines = csv.slice(1).split('\r\n');
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain(',1234567.5,USD,');
    expect(lines[2]).toContain('"Khách ""A"", B"');
    expect(lines[2]).toContain('Sales invoice');
    expect(lines[2]).toContain(',1100000,VND,');
    expect(csv.replaceAll('\r\n', '')).not.toMatch(/[\r\n]/);
  });

  it('neutralizes a formula in a name, a title or a requester, raw or behind blanks', () => {
    for (const bad of ['=1+1', '+1', '-1', '@SUM(A1)', '\t=1', '\r=1', '  =1', '\u200B=1']) {
      const csv = csvOf([row('a', { sellerName: bad, title: bad, requestedByAgent: { name: bad } })]);
      const quoted = /[\t\r]/.test(bad) ? `"'${bad}"` : `'${bad}`;
      expect(csv.split(quoted), JSON.stringify(bad)).toHaveLength(4);
    }
  });

  it('never calls a PDF or photo invoice, which has no signature, unverified', () => {
    const at = INBOX_CSV_COLUMNS.indexOf('signature');
    const cell = (signatureStatus: InboxCsvItem['signatureStatus']) => csvOf([row('a', { signatureStatus })]).split('\r\n')[1]!.split(',')[at];
    expect(cell('not_applicable')).toBe(en.inbox.csv.signatureNotApplicable);
    expect(cell('unverified')).toBe(en.inbox.signatureUnverified);
    expect(cell('verified')).toBe(en.inbox.csv.signatureVerified);
    expect(cell(null)).toBe('');
  });

  it('states no currency for a proposal with no amount', () => {
    const cells = csvOf([row('a', { kind: REVERSAL_KIND, title: 'Reversal', total: null })]).split('\r\n')[1]!.split(',');
    expect(cells[INBOX_CSV_COLUMNS.indexOf('total')]).toBe('');
    expect(cells[INBOX_CSV_COLUMNS.indexOf('currency')]).toBe('');
  });

  it('names the file from the org, the tab, the kind and the day, with no unsafe character', () => {
    expect(inboxCsvFilename({ orgSlug: 'demo', tab: 'pending', kind: 'all', todayIso: '2026-12-24' })).toBe('demo-approvals-pending-2026-12-24.csv');
    expect(inboxCsvFilename({ orgSlug: '../x', tab: 'executed', kind: 'vouchers', todayIso: '2026-12-24' })).toBe('x-approvals-executed-vouchers-2026-12-24.csv');
  });
});

const PENDING = ['inbox', 'list', { status: 'pending' }];
const ROWS = [
  row('0001'),
  row('0002', { sellerName: 'Văn phòng phẩm Hồng Hà', total: '120.50', currency: 'USD', confidenceTier: 'low', failedChecks: 1 }),
  row('0003', { kind: VOUCHER_KIND, title: 'Phiếu chi PC-0003', direction: null, sellerName: null, total: '500000', confidenceTier: 'medium', signatureStatus: null }),
];

function newClient(items: readonly Row[], orgSlug = 'demo'): QueryClient {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } } });
  qc.setQueryData(['org', 'get'], { slug: orgSlug, role: 'owner', permissions: [], inboundAddress: null });
  qc.setQueryData(['files', 'recent'], []);
  qc.setQueryData(PENDING, items);
  return qc;
}
const page = (qc: QueryClient, locale: 'vi' | 'en' = 'en') => (
  <QueryClientProvider client={qc}>
    <IntlProvider locale={locale} messages={catalog(locale)} timeZone="UTC">
      <InboxPage />
    </IntlProvider>
  </QueryClientProvider>
);
const tagOf = (html: string, testId: string): string => html.match(new RegExp(`<[a-z]+[^>]*data-testid="${testId}"[^>]*>`))?.[0] ?? '';

describe('InboxPage filters and figures', () => {
  beforeEach(() => {
    Object.assign(state, { slug: 'demo', legalEntityId: 'le1', search: {}, modules: ['finance'] });
  });

  it('names the export button by its visible words first, in both languages, at 44px', () => {
    for (const [locale, messages] of [['en', en], ['vi', viMessages]] as const) {
      const button = tagOf(renderToStaticMarkup(page(newClient(ROWS), locale)), 'inbox-export-csv');
      expect(button).toContain(`aria-label="${messages.inbox.csv.export} (`);
      expect(button).toContain('min-h-11');
      expect(button).not.toMatch(/\sdisabled=""/);
    }
  });

  it('keeps the export off and the figures away while the org of the address is not the loaded one', () => {
    for (const html of [renderToStaticMarkup(page(newClient(ROWS, 'other'))), renderToStaticMarkup(page(newClient([])))]) {
      expect(tagOf(html, 'inbox-export-csv')).toMatch(/\sdisabled=""/);
      expect(html).not.toContain('data-testid="inbox-summary"');
    }
  });

  it('says when the list is cut at its limit', () => {
    const many = Array.from({ length: INBOX_LIST_LIMIT }, (_, i) => row(String(i)));
    expect(renderToStaticMarkup(page(newClient(many)))).toContain('data-testid="inbox-summary-truncated"');
    expect(renderToStaticMarkup(page(newClient(ROWS)))).not.toContain('data-testid="inbox-summary-truncated"');
  });

  it('shows none of it with Finance off, and never offers a coworker chat', () => {
    expect(renderToStaticMarkup(page(newClient(ROWS)))).not.toMatch(/Ask Ly|Hỏi Ly/);
    state.modules = ['social'];
    const html = renderToStaticMarkup(page(newClient(ROWS)));
    for (const id of ['inbox-search', 'inbox-kind-filters', 'inbox-export-csv', 'inbox-summary']) expect(html).not.toContain(`data-testid="${id}"`);
  });
});

describe('InboxPage mounted', () => {
  const harness = createScopedDomHarness();
  const setValue = Object.getOwnPropertyDescriptor(FakeDomNode.prototype, 'value')!.set!;
  const find = (node: FakeDomNode, id: string): FakeDomNode | null => {
    if (node.getAttribute?.('data-testid') === id) return node;
    for (const child of node.childNodes as FakeDomNode[]) {
      const hit = find(child, id);
      if (hit) return hit;
    }
    return null;
  };

  beforeEach(() => {
    Object.assign(state, { slug: 'demo', legalEntityId: 'le1', search: {}, modules: ['finance'] });
    harness.installScopedDom();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await harness.teardownScopedDom();
  });

  it('narrows by kind and search, keeps the counts and totals in step, and resets on an entity switch', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    harness.setMountedRoot(root);
    const qc = newClient(ROWS);
    const render = () => act(async () => root.render(page(qc)));
    await render();
    const dom = container as unknown as FakeDomNode;
    const text = (id: string) => find(dom, id)?.textContent ?? '';
    const click = (id: string) => act(async () => void find(dom, id)!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true }));

    expect(text('inbox-summary-count')).toBe('3 of 3 proposals');
    expect(text('inbox-kind-purchases')).toBe('Invoices (2)');
    // 1,100,000 + 500,000 in dong; the dollars stay on their own.
    expect(text('inbox-summary-total')).toMatch(/1[.,]600[.,]000.*120[.,]50/);

    await click('inbox-kind-vouchers');
    expect(find(dom, 'inbox-kind-vouchers')!.getAttribute('aria-pressed')).toBe('true');
    expect(text('inbox-summary-count')).toBe('1 of 3 proposals');
    expect(text('filter-confidence-high')).toContain('(0)');

    await click('inbox-kind-all');
    await act(async () => {
      const input = find(dom, 'inbox-search')!;
      setValue.call(input, 'hong ha');
      input.dispatchEvent({ type: 'input', bubbles: true, cancelable: true });
    });
    expect(text('inbox-summary-count')).toBe('1 of 3 proposals');
    expect(text('inbox-kind-purchases')).toBe('Invoices (1)');
    expect(text('inbox-kind-vouchers')).toBe('Receipts and payments (0)');
    expect(text('inbox-summary-total')).not.toMatch(/1[.,]600[.,]000/);

    state.legalEntityId = 'le2';
    await render();
    expect(text('inbox-summary-count')).toBe('3 of 3 proposals');
  });
});
