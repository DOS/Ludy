// SPDX-License-Identifier: AGPL-3.0-only
// BooksHealthCard unit & DOM tests (#9672, #12640): verify graduated 0-100 display,
// Global pack parity, continuous-close drift signals, expandable blocker drill-down,
// fail-closed orgMatchesSlug guard, [slug, legalEntityId] state reset, WCAG 2.5.3 Label-in-Name,
// >=44px touch targets, polite aria-live updates, and 1:1 EN/VI i18n parity.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FinanceBooksHealthResult } from '@ludy/kernel-contract';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

const cache = vi.hoisted(() => ({ current: null as unknown as QueryClient }));
const entityState = vi.hoisted(() => ({
  ready: true,
  legalEntityId: '00000000-0000-4000-8000-0000000000e1',
}));
const capturedLinks = vi.hoisted(
  () =>
    [] as Array<{
      to: string;
      params?: Record<string, unknown> | undefined;
      search?: Record<string, unknown> | undefined;
      className?: string | undefined;
      ariaLabel?: string | undefined;
      testId?: string | undefined;
    }>,
);

vi.mock('@tanstack/react-router', () => ({
  Link: ({
    to,
    params,
    search,
    className,
    children,
    ...rest
  }: {
    to: string;
    params?: Record<string, unknown>;
    search?: Record<string, unknown>;
    className?: string;
    children: ReactNode;
  } & Record<string, unknown>) => {
    capturedLinks.push({
      to,
      params,
      search,
      className,
      ariaLabel: typeof rest['aria-label'] === 'string' ? rest['aria-label'] : undefined,
      testId: typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined,
    });
    return (
      <a href={to} className={className} {...rest}>
        {children}
      </a>
    );
  },
}));

vi.mock('../src/components/entity-switcher.tsx', () => ({
  useChosenEntity: () => ({ ...entityState }),
}));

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
            staleTime: Infinity,
            retry: false,
            retryOnMount: false,
          });
        }
        return node([...path, prop]);
      },
    });
  return { orpc: node([]) };
});

const bootstrapDom = createScopedDomHarness();
bootstrapDom.installScopedDom();
(globalThis.document as unknown as Record<string, unknown>).oninput = null;
(globalThis.document as unknown as Record<string, unknown>).onchange = null;
const { createRoot } = await import('react-dom/client');
await bootstrapDom.teardownScopedDom();

const { BooksHealthCard } = await import('../src/components/books-health-card.tsx');
const { I18nProvider } = await import('../src/i18n/provider.tsx');
const { setActiveLocale } = await import('../src/i18n/runtime.ts');
const { en } = await import('../src/i18n/messages/en.ts');
const { vi: viMessages } = await import('../src/i18n/messages/vi.ts');

interface RenderCardOpts {
  slug?: string;
  locale?: 'vi' | 'en';
  isGlobalPack?: boolean;
  org?: { slug: string; localizationPack?: 'vn' | 'global'; baseCurrency?: string } | null;
}

function renderCard(data: FinanceBooksHealthResult, opts: RenderCardOpts = {}): string {
  const slug = opts.slug ?? 'demo';
  const locale = opts.locale ?? 'vi';
  capturedLinks.length = 0;
  cache.current.clear();
  if (opts.org !== null) {
    cache.current.setQueryData(
      ['org', 'get'],
      opts.org ?? {
        slug,
        localizationPack: opts.isGlobalPack ? 'global' : 'vn',
        baseCurrency: opts.isGlobalPack ? 'USD' : 'VND',
      },
    );
  }
  cache.current.setQueryData(['financeBooksHealth', 'summary'], data);
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <QueryClientProvider client={cache.current}>
      <I18nProvider>
        <BooksHealthCard slug={slug} isGlobalPack={opts.isGlobalPack} />
      </I18nProvider>
    </QueryClientProvider>,
  );
}

function collectKeyPaths(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...collectKeyPaths(v as Record<string, unknown>, path));
    } else {
      keys.push(path);
    }
  }
  return keys.sort();
}

function extractPlaceholders(template: string): string[] {
  return [...template.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]!).sort();
}

function getValueAtPath(obj: Record<string, unknown>, path: string): string {
  let cur: unknown = obj;
  for (const part of path.split('.')) {
    cur = (cur as Record<string, unknown>)[part];
  }
  return String(cur);
}

describe('BooksHealthCard (#9672, #12640)', () => {
  beforeEach(() => {
    capturedLinks.length = 0;
    entityState.ready = true;
    entityState.legalEntityId = '00000000-0000-4000-8000-0000000000e1';
  });

  it('forwards period and month drill-down params and uses WCAG AA dark/light pill classes', () => {
    renderCard({
      month: '2026-12',
      legalEntityId: '00000000-0000-4000-8000-0000000000e1',
      purchasePeriod: '2026-Q4',
      localizationPack: 'vn',
      bookCurrency: 'VND',
      score: 48,
      band: 'critical',
      items: [
        { key: 'missing_purchase_invoices', count: 7, amountVnd: null, severity: 'critical', weightDeducted: 14, maxWeight: 20, recoverablePoints: 14 },
        { key: 'unmatched_bank_lines', count: 2, amountVnd: null, severity: 'warning', weightDeducted: 4, maxWeight: 18, recoverablePoints: 4 },
        { key: 'tax_risk_blockers', count: 1, amountVnd: null, severity: 'warning', weightDeducted: 4, maxWeight: 16, recoverablePoints: 4 },
        { key: 'month_close_readiness', count: 0, amountVnd: null, severity: 'ok', weightDeducted: 0, maxWeight: 14, recoverablePoints: 0 },
        { key: 'bank_balance_breaks', count: 1, amountVnd: null, severity: 'warning', weightDeducted: 3, maxWeight: 10, recoverablePoints: 3 },
        { key: 'negative_cash_days', count: 2, amountVnd: null, severity: 'warning', weightDeducted: 3, maxWeight: 8, recoverablePoints: 3 },
        { key: 'overdue_doc_requests', count: 0, amountVnd: null, severity: 'ok', weightDeducted: 0, maxWeight: 7, recoverablePoints: 0 },
        { key: 'pending_proposals', count: 0, amountVnd: null, severity: 'ok', weightDeducted: 0, maxWeight: 7, recoverablePoints: 0 },
      ],
      priorityHint: { kind: 'deterministic', text: '', topKey: 'missing_purchase_invoices', hintCode: 'missing_purchase_invoices' },
      receivedPendingReview: 0,
      overdueCount: 0,
    });

    const portalLink = capturedLinks.find((l) => l.to === '/$slug/portal-invoices');
    expect(portalLink?.search).toEqual({ period: '2026-Q4' });
    expect(portalLink?.className).toContain('hover:bg-destructive/15');
    expect(portalLink?.className).toContain('dark:text-foreground');
    expect(portalLink?.className).toContain('min-h-11');
    expect(portalLink?.className).toContain('focus-visible:ring-2');

    const bankLink = capturedLinks.find((l) => l.testId === 'books-health-pill-unmatched_bank_lines');
    expect(bankLink?.to).toBe('/$slug/bank');
    expect(bankLink?.search).toEqual({ month: '2026-12' });
    expect(bankLink?.className).toContain('hover:bg-warning/15');
    expect(bankLink?.className).toContain('dark:text-foreground');

    const cashLink = capturedLinks.find((l) => l.testId === 'books-health-pill-negative_cash_days');
    expect(cashLink?.to).toBe('/$slug/vouchers');
    expect(cashLink?.search).toEqual({ from: '2026-12-01', to: '2026-12-31' });

    const crossAuditLink = capturedLinks.find((l) => l.to === '/$slug/accounting/month-end' && l.search?.tab === 'cross_audit');
    expect(crossAuditLink?.search).toEqual({ tab: 'cross_audit', month: '2026-12' });

    const checklistLink = capturedLinks.find((l) => l.to === '/$slug/accounting/month-end' && l.search?.tab === 'checklist');
    expect(checklistLink?.search).toEqual({ tab: 'checklist', month: '2026-12' });
  });

  it('falls back to scored month on portal-invoices link when purchasePeriod is null', () => {
    renderCard({
      month: '2026-11',
      legalEntityId: '00000000-0000-4000-8000-0000000000e1',
      purchasePeriod: null,
      score: 100,
      band: 'healthy',
      items: [
        { key: 'missing_purchase_invoices', count: 0, amountVnd: null, severity: 'ok', weightDeducted: 0, maxWeight: 20, recoverablePoints: 0 },
      ],
      priorityHint: { kind: 'deterministic', text: '', topKey: null, hintCode: 'healthy' },
      receivedPendingReview: 0,
      overdueCount: 0,
    });

    const portalLink = capturedLinks.find((l) => l.to === '/$slug/portal-invoices');
    expect(portalLink?.search).toEqual({ period: '2026-11' });
  });

  it('renders document-request received and overdue badges with deep-link search param without duplicating overdue pill', () => {
    const html = renderCard({
      month: '2026-12',
      legalEntityId: '00000000-0000-4000-8000-0000000000e1',
      purchasePeriod: '2026-12',
      score: 70,
      band: 'attention',
      items: [
        { key: 'unmatched_bank_lines', count: 1, amountVnd: null, severity: 'warning', weightDeducted: 2, maxWeight: 18, recoverablePoints: 2 },
        { key: 'overdue_doc_requests', count: 2, amountVnd: null, severity: 'warning', weightDeducted: 3, maxWeight: 7, recoverablePoints: 3 },
      ],
      priorityHint: { kind: 'deterministic', text: '', topKey: 'overdue_doc_requests', hintCode: 'overdue_doc_requests' },
      receivedPendingReview: 3,
      overdueCount: 2,
    });

    expect(html).toContain('Đã nhận chứng từ chờ duyệt');
    expect(html).toContain('Quá hạn bổ sung');
    const docReqLinks = capturedLinks.filter((l) => l.to === '/$slug/bank' && l.search?.docRequests === 'open');
    expect(docReqLinks).toHaveLength(2);
    expect(docReqLinks[0]?.search).toEqual({ month: '2026-12', docRequests: 'open' });

    // If overdue_doc_requests item has count 0 while overdueCount > 0, fallback overdue badge still renders.
    const fallbackHtml = renderCard({
      month: '2026-12',
      legalEntityId: '00000000-0000-4000-8000-0000000000e1',
      purchasePeriod: '2026-12',
      score: 98,
      band: 'healthy',
      items: [
        { key: 'overdue_doc_requests', count: 0, amountVnd: null, severity: 'ok', weightDeducted: 0, maxWeight: 7, recoverablePoints: 0 },
      ],
      priorityHint: { kind: 'deterministic', text: '', topKey: null, hintCode: 'healthy' },
      receivedPendingReview: 0,
      overdueCount: 2,
    });
    expect(fallbackHtml).toContain('data-testid="books-health-doc-req-overdue"');
  });

  it('displays true server-computed 0-100 score on Global orgs with zero VN-only items and zero Vietnamese text in EN locale', () => {
    const html = renderCard(
      {
        month: '2026-10',
        legalEntityId: '00000000-0000-4000-8000-0000000000e1',
        purchasePeriod: null,
        localizationPack: 'global',
        bookCurrency: 'USD',
        score: 38,
        band: 'critical',
        items: [
          { key: 'unmatched_bank_lines', count: 10, amountVnd: null, severity: 'critical', weightDeducted: 28, maxWeight: 28, recoverablePoints: 28 },
          { key: 'bank_balance_breaks', count: 2, amountVnd: null, severity: 'critical', weightDeducted: 12, maxWeight: 18, recoverablePoints: 12 },
          { key: 'month_close_readiness', count: 3, amountVnd: null, severity: 'critical', weightDeducted: 12, maxWeight: 20, recoverablePoints: 12 },
          { key: 'overdue_doc_requests', count: 4, amountVnd: null, severity: 'critical', weightDeducted: 10, maxWeight: 12, recoverablePoints: 10 },
          { key: 'negative_cash_days', count: 0, amountVnd: null, severity: 'ok', weightDeducted: 0, maxWeight: 12, recoverablePoints: 0 },
          { key: 'pending_proposals', count: 0, amountVnd: null, severity: 'ok', weightDeducted: 0, maxWeight: 10, recoverablePoints: 0 },
        ],
        priorityHint: { kind: 'deterministic', text: 'Prioritize matching bank statements.', topKey: 'unmatched_bank_lines', hintCode: 'unmatched_bank_lines' },
        receivedPendingReview: 0,
        overdueCount: 4,
      },
      { slug: 'acme-us', locale: 'en', isGlobalPack: true },
    );

    expect(html).toContain('38/100');
    expect(html).toContain('Critical');
    expect(html).toContain('+28 pts');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('aria-valuenow="38"');
    expect(html).not.toContain('Purchase Invoices');
    expect(html).not.toContain('Tax Risks');
    expect(html).not.toContain('Hóa đơn');
    expect(html).not.toContain('Cần ưu tiên');
    expect(html).not.toContain('Hỏi Ly');
    expect(html).not.toContain('Ask Ly');
    expect(html).not.toContain('An Nhan');
  });

  it('fails closed when org.get is pending or mismatched with route slug', () => {
    const sample: FinanceBooksHealthResult = {
      month: '2026-10',
      legalEntityId: '00000000-0000-4000-8000-0000000000e1',
      purchasePeriod: null,
      localizationPack: 'global',
      bookCurrency: 'USD',
      score: 45,
      band: 'critical',
      items: [
        { key: 'unmatched_bank_lines', count: 9, amountVnd: null, severity: 'critical', weightDeducted: 25, maxWeight: 28, recoverablePoints: 25 },
      ],
      priorityHint: { kind: 'deterministic', text: '', topKey: 'unmatched_bank_lines', hintCode: 'unmatched_bank_lines' },
      receivedPendingReview: 0,
      overdueCount: 0,
    };

    const pendingHtml = renderCard(sample, { slug: 'acme-us', locale: 'en', org: null });
    expect(pendingHtml).toContain('data-testid="books-health-skeleton"');
    expect(pendingHtml).not.toContain('45/100');

    const mismatchHtml = renderCard(sample, {
      slug: 'acme-us',
      locale: 'en',
      org: { slug: 'other-org', localizationPack: 'vn', baseCurrency: 'VND' },
    });
    expect(mismatchHtml).toContain('data-testid="books-health-skeleton"');
    expect(mismatchHtml).not.toContain('45/100');

    // When org.get fails with no cached data, render the error alert instead of staying stuck on skeleton.
    cache.current.clear();
    cache.current.getQueryCache().build(cache.current, { queryKey: ['org', 'get'] }).setState({
      status: 'error',
      error: new Error('network error'),
      data: undefined,
      fetchStatus: 'idle',
    });
    setActiveLocale('en');
    const orgErrorHtml = renderToStaticMarkup(
      <QueryClientProvider client={cache.current}>
        <I18nProvider>
          <BooksHealthCard slug="acme-us" isGlobalPack />
        </I18nProvider>
      </QueryClientProvider>,
    );
    expect(orgErrorHtml).toContain('role="alert"');
    expect(orgErrorHtml).toContain('Failed to load books health.');
  });

  it('renders honest no_data empty state with --/100 score, neutral badge, 0% bar, and onboarding CTAs', () => {
    const emptyData: FinanceBooksHealthResult = {
      month: '2026-12',
      legalEntityId: '00000000-0000-4000-8000-0000000000e1',
      purchasePeriod: null,
      localizationPack: 'vn',
      bookCurrency: 'VND',
      hasData: false,
      score: 0,
      band: 'no_data',
      items: [
        { key: 'missing_purchase_invoices', count: 0, amountVnd: null, severity: 'ok', weightDeducted: 0, maxWeight: 20, recoverablePoints: 0 },
      ],
      priorityHint: { kind: 'deterministic', text: 'Chưa có dữ liệu kế toán.', topKey: null, hintCode: 'no_data' },
      receivedPendingReview: 0,
      overdueCount: 0,
    };

    const vnHtml = renderCard(emptyData, { slug: 'demo-vn', locale: 'vi', isGlobalPack: false });
    expect(vnHtml).toContain('--/100');
    expect(vnHtml).not.toContain('100/100');
    expect(vnHtml).toContain('Chưa có dữ liệu');
    expect(vnHtml).not.toContain('Mọi chỉ số đều tốt');
    expect(vnHtml).toContain('aria-valuenow="0"');
    expect(vnHtml).toContain('bg-muted-foreground/30');
    expect(vnHtml).toContain('data-testid="books-health-empty-state"');
    expect(capturedLinks.find((l) => l.testId === 'books-health-cta-inbox')?.to).toBe('/$slug/inbox');
    expect(capturedLinks.find((l) => l.testId === 'books-health-cta-bank')?.to).toBe('/$slug/bank');
    expect(capturedLinks.find((l) => l.testId === 'books-health-cta-portal-invoices')?.to).toBe('/$slug/portal-invoices');

    const globalHtml = renderCard(
      { ...emptyData, localizationPack: 'global', bookCurrency: 'USD', priorityHint: { kind: 'deterministic', text: 'No accounting data yet.', topKey: null, hintCode: 'no_data' } },
      { slug: 'demo-us', locale: 'en', isGlobalPack: true },
    );
    expect(globalHtml).toContain('--/100');
    expect(globalHtml).toContain('No data yet');
    expect(globalHtml).not.toContain('All indicators are healthy');
    expect(capturedLinks.find((l) => l.testId === 'books-health-cta-inbox')).toBeTruthy();
    expect(capturedLinks.find((l) => l.testId === 'books-health-cta-bank')).toBeTruthy();
    expect(capturedLinks.find((l) => l.testId === 'books-health-cta-portal-invoices')).toBeUndefined();
  });

  it('enforces 1:1 EN/VI i18n key and ICU placeholder parity for booksHealth.*', () => {
    const enKeys = collectKeyPaths(en.booksHealth as unknown as Record<string, unknown>);
    const viKeys = collectKeyPaths(viMessages.booksHealth as unknown as Record<string, unknown>);
    expect(enKeys).toEqual(viKeys);

    for (const keyPath of enKeys) {
      const enVal = getValueAtPath(en.booksHealth as unknown as Record<string, unknown>, keyPath);
      const viVal = getValueAtPath(viMessages.booksHealth as unknown as Record<string, unknown>, keyPath);
      expect(extractPlaceholders(enVal), `placeholder mismatch at booksHealth.${keyPath}`).toEqual(
        extractPlaceholders(viVal),
      );
      expect(enVal).not.toContain('\u2014');
      expect(viVal).not.toContain('\u2014');
    }
  });
});

describe('BooksHealthCard expandable blocker checklist, WCAG 2.5.3, and scope reset (#12640)', () => {
  const dom = createScopedDomHarness();

  beforeEach(() => {
    capturedLinks.length = 0;
    entityState.ready = true;
    entityState.legalEntityId = '00000000-0000-4000-8000-0000000000e1';
    dom.installScopedDom();
    (globalThis.document as unknown as Record<string, unknown>).oninput = null;
    (globalThis.document as unknown as Record<string, unknown>).onchange = null;
  });

  afterEach(async () => {
    await dom.teardownScopedDom();
  });

  it('expands live blockers on click, enforces WCAG 2.5.3 verbatim visible-text prefix in EN & VI, and resets on [slug, legalEntityId] change', async () => {
    const data: FinanceBooksHealthResult = {
      month: '2026-10',
      legalEntityId: '00000000-0000-4000-8000-0000000000e1',
      purchasePeriod: null,
      localizationPack: 'global',
      bookCurrency: 'USD',
      score: 54,
      band: 'critical',
      items: [
        { key: 'unmatched_bank_lines', count: 8, amountVnd: null, severity: 'critical', weightDeducted: 22, maxWeight: 28, recoverablePoints: 22 },
        { key: 'bank_balance_breaks', count: 2, amountVnd: null, severity: 'critical', weightDeducted: 12, maxWeight: 18, recoverablePoints: 12 },
        { key: 'negative_cash_days', count: 5, amountVnd: null, severity: 'critical', weightDeducted: 12, maxWeight: 12, recoverablePoints: 12 },
        { key: 'month_close_readiness', count: 0, amountVnd: null, severity: 'ok', weightDeducted: 0, maxWeight: 20, recoverablePoints: 0 },
        { key: 'overdue_doc_requests', count: 0, amountVnd: null, severity: 'ok', weightDeducted: 0, maxWeight: 12, recoverablePoints: 0 },
        { key: 'pending_proposals', count: 0, amountVnd: null, severity: 'ok', weightDeducted: 0, maxWeight: 10, recoverablePoints: 0 },
      ],
      priorityHint: { kind: 'deterministic', text: 'Prioritize matching bank statements.', topKey: 'unmatched_bank_lines', hintCode: 'unmatched_bank_lines' },
      receivedPendingReview: 0,
      overdueCount: 0,
    };

    for (const locale of ['en', 'vi'] as const) {
      cache.current.clear();
      cache.current.setQueryData(['org', 'get'], { slug: 'acme-us', localizationPack: 'global', baseCurrency: 'USD' });
      cache.current.setQueryData(['financeBooksHealth', 'summary'], data);
      setActiveLocale(locale);

      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      dom.setMountedRoot(root);

      try {
        await act(async () => {
          root.render(
            <QueryClientProvider client={cache.current}>
              <I18nProvider>
                <BooksHealthCard slug="acme-us" isGlobalPack />
              </I18nProvider>
            </QueryClientProvider>,
          );
        });

        const rootNode = container as unknown as FakeDomNode;
        const toggleBtn = rootNode.querySelector('[data-testid="books-health-toggle-blockers"]') as FakeDomNode | null;
        expect(toggleBtn).not.toBeNull();
        expect(toggleBtn!.getAttribute('aria-expanded')).toBe('false');
        expect(rootNode.querySelector('[data-testid="books-health-blocker-list"]')).toBeNull();

        await act(async () => {
          toggleBtn!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        });

        expect(toggleBtn!.getAttribute('aria-expanded')).toBe('true');
        const list = rootNode.querySelector('[data-testid="books-health-blocker-list"]') as FakeDomNode | null;
        expect(list).not.toBeNull();

        // WCAG 2.5.3 Label-in-Name: every button or link with aria-label must start with its exact visible text.
        const interactiveNodes = rootNode.querySelectorAll('a, button') as FakeDomNode[];
        expect(interactiveNodes.length).toBeGreaterThan(0);
        for (const node of interactiveNodes) {
          expect(node.className).toContain('min-h-11');
          const ariaLabel = node.getAttribute('aria-label');
          if (ariaLabel !== null) {
            const visibleText = (node.textContent ?? '').trim();
            expect(visibleText.length).toBeGreaterThan(0);
            expect(ariaLabel.startsWith(visibleText)).toBe(true);
          }
        }

        // Switching legalEntityId must reset blockersExpanded back to false.
        entityState.legalEntityId = '00000000-0000-4000-8000-0000000000e2';
        await act(async () => {
          root.render(
            <QueryClientProvider client={cache.current}>
              <I18nProvider>
                <BooksHealthCard slug="acme-us" isGlobalPack />
              </I18nProvider>
            </QueryClientProvider>,
          );
        });
        const afterEntityToggle = rootNode.querySelector('[data-testid="books-health-toggle-blockers"]') as FakeDomNode | null;
        expect(afterEntityToggle!.getAttribute('aria-expanded')).toBe('false');
        expect(rootNode.querySelector('[data-testid="books-health-blocker-list"]')).toBeNull();

        // Re-expand then switch slug -> must reset blockersExpanded back to false.
        await act(async () => {
          afterEntityToggle!.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
        });
        expect(afterEntityToggle!.getAttribute('aria-expanded')).toBe('true');

        cache.current.setQueryData(['org', 'get'], { slug: 'beta-uk', localizationPack: 'global', baseCurrency: 'GBP' });
        await act(async () => {
          root.render(
            <QueryClientProvider client={cache.current}>
              <I18nProvider>
                <BooksHealthCard slug="beta-uk" isGlobalPack />
              </I18nProvider>
            </QueryClientProvider>,
          );
        });
        const afterSlugToggle = rootNode.querySelector('[data-testid="books-health-toggle-blockers"]') as FakeDomNode | null;
        expect(afterSlugToggle!.getAttribute('aria-expanded')).toBe('false');
        expect(rootNode.querySelector('[data-testid="books-health-blocker-list"]')).toBeNull();

        entityState.legalEntityId = '00000000-0000-4000-8000-0000000000e1';
      } finally {
        await act(async () => {
          root.unmount();
        });
        dom.setMountedRoot(null);
        if (container.parentNode) container.parentNode.removeChild(container);
      }
    }
  });
});
