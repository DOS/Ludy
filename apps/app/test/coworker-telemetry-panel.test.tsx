// SPDX-License-Identifier: AGPL-3.0-only
// SSR & mounted DOM unit tests for CoworkerTelemetrySection (#9315):
// window switching (7d / 30d / 90d), per-coworker breakdown (Dy, Uy, Ly), role scope display,
// empty states (0 proposals and pending-only), and accessibility invariants.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  EMPTY_COWORKER_TELEMETRY_METRICS,
  buildCoworkerTelemetryMetrics,
  type CoworkerTelemetrySummary,
  type CoworkerTelemetryWindow,
} from '@ludy/kernel-contract';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { en as enMessages } from '../src/i18n/messages/en.ts';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

function makeSummary(
  windowKey: CoworkerTelemetryWindow,
  overrides: Partial<CoworkerTelemetrySummary> = {},
): CoworkerTelemetrySummary {
  const days = windowKey === '7d' ? 7 : windowKey === '30d' ? 30 : 90;
  const dy = buildCoworkerTelemetryMetrics({
    preparedCount: windowKey === '7d' ? 6 : windowKey === '30d' ? 12 : 20,
    pendingCount: 1,
    acceptedAsIsCount: windowKey === '7d' ? 2 : windowKey === '30d' ? 6 : 10,
    acceptedWithEditCount: windowKey === '7d' ? 1 : windowKey === '30d' ? 3 : 5,
    dismissedCount: windowKey === '7d' ? 1 : windowKey === '30d' ? 1 : 2,
    expiredCount: windowKey === '7d' ? 1 : windowKey === '30d' ? 1 : 2,
    medianTimeToActionSeconds: windowKey === '7d' ? 540 : windowKey === '30d' ? 720 : 900,
    manualActionsSaved: windowKey === '7d' ? 7 : windowKey === '30d' ? 19 : 31,
  });
  const uy = buildCoworkerTelemetryMetrics({
    preparedCount: 4,
    pendingCount: 0,
    acceptedAsIsCount: 2,
    acceptedWithEditCount: 1,
    dismissedCount: 1,
    expiredCount: 0,
    medianTimeToActionSeconds: 1200,
    manualActionsSaved: 3,
  });
  const ly = buildCoworkerTelemetryMetrics({
    preparedCount: 2,
    pendingCount: 0,
    acceptedAsIsCount: 1,
    acceptedWithEditCount: 1,
    dismissedCount: 0,
    expiredCount: 0,
    medianTimeToActionSeconds: 45,
    manualActionsSaved: 2,
  });
  const overall = buildCoworkerTelemetryMetrics({
    preparedCount: dy.preparedCount + uy.preparedCount + ly.preparedCount,
    pendingCount: dy.pendingCount + uy.pendingCount + ly.pendingCount,
    acceptedAsIsCount: dy.acceptedAsIsCount + uy.acceptedAsIsCount + ly.acceptedAsIsCount,
    acceptedWithEditCount: dy.acceptedWithEditCount + uy.acceptedWithEditCount + ly.acceptedWithEditCount,
    dismissedCount: dy.dismissedCount + uy.dismissedCount + ly.dismissedCount,
    expiredCount: dy.expiredCount + uy.expiredCount + ly.expiredCount,
    medianTimeToActionSeconds: dy.medianTimeToActionSeconds,
    manualActionsSaved: dy.manualActionsSaved + uy.manualActionsSaved + ly.manualActionsSaved,
  });

  return {
    window: windowKey,
    days,
    from: '2026-11-17T00:00:00.000Z',
    to: '2026-12-17T00:00:00.000Z',
    scope: 'org',
    enabledCoworkers: ['sales', 'marketing', 'books'],
    overall,
    coworkers: [
      { coworker: 'sales', ...dy },
      { coworker: 'marketing', ...uy },
      { coworker: 'books', ...ly },
    ],
    ...overrides,
  };
}

const state = vi.hoisted(() => ({
  queryClient: null as unknown as QueryClient,
  byWindow: {} as Partial<Record<CoworkerTelemetryWindow, CoworkerTelemetrySummary>>,
  requestedWindows: [] as CoworkerTelemetryWindow[],
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  state.queryClient = new QC({ defaultOptions: { queries: { retry: false } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (o?: { input?: unknown }) => ({
            queryKey: [...path, o?.input ?? null],
            queryFn: async () => {
              const joined = path.join('.');
              if (joined === 'crm.coworkerTelemetry.summary') {
                const win = ((o?.input as { window?: CoworkerTelemetryWindow } | undefined)?.window ?? '30d');
                state.requestedWindows.push(win);
                const found = state.byWindow[win];
                if (!found) throw new Error(`missing fixture for ${win}`);
                return found;
              }
              if (joined === 'chart.get') return { agents: [] };
              if (joined === 'chart.templates') return [];
              return null;
            },
          });
        }
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), client: {}, queryClient: state.queryClient, errorMessage: (e: unknown) => String(e) };
});

const domHarness = createScopedDomHarness();
domHarness.installScopedDom();
const { createRoot } = await import('react-dom/client');
await domHarness.teardownScopedDom();

const { CoworkerTelemetrySection, formatTelemetryPct, splitTelemetrySeconds } = await import(
  '../src/components/coworker-telemetry-section.tsx'
);

let activeRoot: ReturnType<typeof createRoot> | null = null;

function clickNode(node: FakeDomNode): void {
  node.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
}

async function waitUntil(predicate: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 40; i += 1) {
    if (predicate()) return;
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
    });
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function renderSsr(locale: 'vi' | 'en' = 'vi', initialWindow: CoworkerTelemetryWindow = '30d'): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={state.queryClient}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        <CoworkerTelemetrySection initialWindow={initialWindow} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

describe('CoworkerTelemetrySection (#9315)', () => {
  beforeEach(() => {
    state.queryClient.clear();
    state.requestedWindows = [];
    state.byWindow = {
      '7d': makeSummary('7d'),
      '30d': makeSummary('30d'),
      '90d': makeSummary('90d'),
    };
  });

  afterEach(async () => {
    if (activeRoot) {
      await act(async () => {
        activeRoot!.unmount();
      });
      activeRoot = null;
    }
    await domHarness.teardownScopedDom();
  });

  it('formats durations and percentages deterministically', () => {
    expect(splitTelemetrySeconds(0)).toEqual({ kind: 'seconds', seconds: 0 });
    expect(splitTelemetrySeconds(45)).toEqual({ kind: 'seconds', seconds: 45 });
    expect(splitTelemetrySeconds(600)).toEqual({ kind: 'minutes', minutes: 10 });
    expect(splitTelemetrySeconds(750)).toEqual({ kind: 'minutesSeconds', minutes: 12, seconds: 30 });
    expect(splitTelemetrySeconds(5400)).toEqual({ kind: 'hoursMinutes', hours: 1, minutes: 30 });
    expect(formatTelemetryPct(null, '-', (v) => v)).toBe('-');
    expect(formatTelemetryPct(44.4, '-', (v) => v.replace('.', ','))).toBe('44,4%');
  });

  it('renders StatCard KPIs, tabular-nums, SegmentedControl windows, and per-coworker breakdown for Dy, Uy, and Ly in vi & en', () => {
    state.queryClient.setQueryData(['crm', 'coworkerTelemetry', 'summary', { window: '30d' }], makeSummary('30d'));
    const viHtml = renderSsr('vi');
    expect(viHtml).toContain(viMessages.reports.sales.coworkerTelemetry.title);
    expect(viHtml).toContain('data-slot="stat-strip"');
    expect(viHtml).toContain('data-slot="stat-card"');
    expect(viHtml).toContain('tabular-nums');
    expect(viHtml).toContain('role="radiogroup"');
    expect(viHtml).toContain('max-md:min-h-11');
    expect(viHtml).toContain('data-testid="coworker-telemetry-row-sales"');
    expect(viHtml).toContain('data-testid="coworker-telemetry-row-marketing"');
    expect(viHtml).toContain('data-testid="coworker-telemetry-row-books"');
    expect(viHtml).toContain('Dy');
    expect(viHtml).toContain('Uy');
    expect(viHtml).toContain('Ly');
    expect(viHtml).toContain('24');
    // Must NEVER render coworker chat buttons ("Hỏi Dy", "Hỏi Uy", "Hỏi Ly") or native title attributes.
    expect(viHtml).not.toMatch(/Hỏi\s+(?:Dy|Uy|Ly)/i);
    expect(viHtml).not.toContain(' title="');

    const enHtml = renderSsr('en');
    expect(enHtml).toContain(enMessages.reports.sales.coworkerTelemetry.title);
    expect(enHtml).toContain('24 manual actions saved');
  });

  it('renders clean empty states when zero proposals are decided (with and without pending items)', () => {
    const emptyNone: CoworkerTelemetrySummary = {
      window: '30d',
      days: 30,
      from: '2026-11-17T00:00:00.000Z',
      to: '2026-12-17T00:00:00.000Z',
      scope: 'engage',
      enabledCoworkers: ['sales', 'marketing'],
      overall: EMPTY_COWORKER_TELEMETRY_METRICS,
      coworkers: [
        { coworker: 'sales', ...EMPTY_COWORKER_TELEMETRY_METRICS },
        { coworker: 'marketing', ...EMPTY_COWORKER_TELEMETRY_METRICS },
      ],
    };
    state.queryClient.setQueryData(['crm', 'coworkerTelemetry', 'summary', { window: '30d' }], emptyNone);
    const htmlNone = renderSsr('vi');
    expect(htmlNone).toContain('data-testid="coworker-telemetry-empty"');
    expect(htmlNone).toContain(viMessages.reports.sales.coworkerTelemetry.empty);
    expect(htmlNone).toContain(viMessages.reports.sales.coworkerTelemetry.emptyHint);
    expect(htmlNone).not.toContain('data-testid="coworker-telemetry-row-books"');

    const pendingOnly: CoworkerTelemetrySummary = {
      ...emptyNone,
      overall: buildCoworkerTelemetryMetrics({
        preparedCount: 3,
        pendingCount: 3,
        acceptedAsIsCount: 0,
        acceptedWithEditCount: 0,
        dismissedCount: 0,
        expiredCount: 0,
        medianTimeToActionSeconds: null,
        manualActionsSaved: 0,
      }),
    };
    state.queryClient.setQueryData(['crm', 'coworkerTelemetry', 'summary', { window: '30d' }], pendingOnly);
    const htmlPending = renderSsr('vi');
    expect(htmlPending).toContain('data-testid="coworker-telemetry-empty"');
    expect(htmlPending).toContain('3');
  });

  it('switches windows interactively between 7d, 30d, and 90d via SegmentedControl', async () => {
    domHarness.installScopedDom();
    const container = document.createElement('div');
    document.body.appendChild(container);
    activeRoot = createRoot(container);

    await act(async () => {
      activeRoot!.render(
        <QueryClientProvider client={state.queryClient}>
          <IntlProvider locale="vi" messages={catalog('vi')}>
            <CoworkerTelemetrySection />
          </IntlProvider>
        </QueryClientProvider>,
      );
    });

    const rootNode = container as unknown as FakeDomNode;
    await waitUntil(
      () => Boolean(rootNode.querySelector('[data-testid="coworker-telemetry-actions-saved"]')),
      'initial 30d telemetry loaded',
    );
    expect(rootNode.querySelector('[data-testid="coworker-telemetry-actions-saved"]')?.textContent).toContain('24');

    const btn7d = rootNode.querySelector('[data-testid="coworker-telemetry-window-7d"]') as FakeDomNode;
    await act(async () => {
      clickNode(btn7d);
    });
    await waitUntil(
      () => Boolean(rootNode.querySelector('[data-testid="coworker-telemetry-actions-saved"]')?.textContent?.includes('12')),
      '7d telemetry loaded',
    );
    expect(btn7d.getAttribute('aria-checked')).toBe('true');

    const btn90d = rootNode.querySelector('[data-testid="coworker-telemetry-window-90d"]') as FakeDomNode;
    await act(async () => {
      clickNode(btn90d);
    });
    await waitUntil(
      () => Boolean(rootNode.querySelector('[data-testid="coworker-telemetry-actions-saved"]')?.textContent?.includes('36')),
      '90d telemetry loaded',
    );
    expect(btn90d.getAttribute('aria-checked')).toBe('true');
    expect(state.requestedWindows).toEqual(['30d', '7d', '90d']);
  });
});
