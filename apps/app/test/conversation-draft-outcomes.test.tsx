// SPDX-License-Identifier: AGPL-3.0-only
// Render tests for ConversationDraftOutcomesPanel (#7951): comparable metrics, low-sample warning,
// role-gated AI cost visibility, and empty/AI-off safety.
import { QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConversationDraftOutcomes } from '@ludy/kernel-contract';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') return (o?: { input?: unknown }) => ({ queryKey: [...path, o?.input ?? null], queryFn: () => Promise.reject(new Error('not fetched')) });
        return node([...path, prop]);
      },
    });
  return { orpc: node([]), client: {}, queryClient: client.current, errorMessage: (e: unknown) => String(e) };
});

const { ConversationDraftOutcomesPanel } = await import('../src/components/conversation-draft-outcomes.tsx');

function render(initialBreakdown: 'channel' | 'intent' = 'channel'): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={client.current}>
      <IntlProvider locale="vi" messages={catalog('vi')}>
        <ConversationDraftOutcomesPanel initialBreakdown={initialBreakdown} />
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function makeReport(overrides: Partial<ConversationDraftOutcomes> = {}): ConversationDraftOutcomes {
  return {
    days: 30,
    from: '2026-11-14T00:00:00.000Z',
    to: '2026-12-14T00:00:00.000Z',
    providerFilter: null,
    availableProviders: ['zalo_oa', 'facebook_page'],
    totals: {
      totalReplies: 40,
      aiAssistedReplies: 18,
      savedReplyReplies: 4,
      manualReplies: 18,
      unattributedReplies: 0,
      coveragePct: 45,
    },
    drafts: {
      written: 25,
      decided: 23,
      used: 18,
      unchanged: 6,
      minorEdit: 9,
      majorEdit: 3,
      discardedDismissed: 2,
      discardedManualReply: 1,
      retried: 2,
      stale: 2,
      systemNone: 1,
      useRatePct: 78.3,
      retryRatePct: 8,
    },
    timing: {
      aiAssisted: { count: 14, medianActiveMs: 18_000, avgActiveMs: 20_000, medianElapsedMs: 45_000, avgElapsedMs: 50_000 },
      manual: { count: 15, medianActiveMs: 25_000, avgActiveMs: 28_000, medianElapsedMs: 60_000, avgElapsedMs: 65_000 },
      netActiveDeltaMs: 7_000,
      netActiveSavedPct: 28,
      comparable: true,
    },
    byChannel: [
      {
        key: 'zalo_oa',
        totalReplies: 24,
        aiAssistedReplies: 12,
        savedReplyReplies: 2,
        manualReplies: 10,
        coveragePct: 50,
        writtenDrafts: 16,
        usedDrafts: 12,
        unchanged: 4,
        minorEdit: 6,
        majorEdit: 2,
        discarded: 2,
        retried: 1,
        stale: 1,
        useRatePct: 80,
        retryRatePct: 6.3,
        comparison: {
          aiAssisted: { count: 10, medianActiveMs: 16_000, avgActiveMs: 18_000, medianElapsedMs: 40_000, avgElapsedMs: 44_000 },
          manual: { count: 10, medianActiveMs: 24_000, avgActiveMs: 26_000, medianElapsedMs: 55_000, avgElapsedMs: 58_000 },
          netActiveDeltaMs: 8_000,
          netActiveSavedPct: 33.3,
          comparable: true,
        },
      },
    ],
    byIntent: [
      {
        key: 'order_or_price',
        totalReplies: 20,
        aiAssistedReplies: 10,
        savedReplyReplies: 2,
        manualReplies: 8,
        coveragePct: 50,
        writtenDrafts: 14,
        usedDrafts: 10,
        unchanged: 4,
        minorEdit: 5,
        majorEdit: 1,
        discarded: 2,
        retried: 1,
        stale: 1,
        useRatePct: 76.9,
        retryRatePct: 7.1,
        comparison: {
          aiAssisted: { count: 10, medianActiveMs: 15_000, avgActiveMs: 17_000, medianElapsedMs: 35_000, avgElapsedMs: 40_000 },
          manual: { count: 8, medianActiveMs: 24_000, avgActiveMs: 26_000, medianElapsedMs: 50_000, avgElapsedMs: 54_000 },
          netActiveDeltaMs: null,
          netActiveSavedPct: null,
          comparable: false,
        },
      },
      {
        key: 'unclassified',
        totalReplies: 20,
        aiAssistedReplies: 8,
        savedReplyReplies: 2,
        manualReplies: 10,
        coveragePct: 40,
        writtenDrafts: 11,
        usedDrafts: 8,
        unchanged: 2,
        minorEdit: 4,
        majorEdit: 2,
        discarded: 1,
        retried: 1,
        stale: 1,
        useRatePct: 80,
        retryRatePct: 9.1,
        comparison: {
          aiAssisted: { count: 4, medianActiveMs: 21_000, avgActiveMs: 22_000, medianElapsedMs: 50_000, avgElapsedMs: 52_000 },
          manual: { count: 7, medianActiveMs: 26_000, avgActiveMs: 28_000, medianElapsedMs: 65_000, avgElapsedMs: 70_000 },
          netActiveDeltaMs: null,
          netActiveSavedPct: null,
          comparable: false,
        },
      },
    ],
    aiCost: {
      costVisible: true,
      calls: 26,
      inputTokens: 32000,
      outputTokens: 6400,
      totalCost: '0.051200',
      costPerUsedDraft: '0.002844',
    },
    meta: {
      minSampleSize: 10,
      activeCapMs: 1_800_000,
      humanApprovedOnly: true,
      lowSample: false,
    },
    ...overrides,
  };
}

const T = viMessages.reports.conversations.draftOutcomes;

describe('ConversationDraftOutcomesPanel', () => {
  beforeEach(() => client.current.clear());

  it('renders comparable outcomes, edit bands, channel comparison, and owner AI cost context', () => {
    client.current.setQueryData(['conversations', 'draftOutcomes', { days: 30 }], makeReport());
    const html = render();
    expect(html).toContain('data-testid="draft-outcomes-panel"');
    expect(html).toContain('data-testid="draft-outcomes-delta"');
    expect(html).toContain('Zalo OA');
    expect(html).toContain(T.aiCostLabel);
    expect(html).toContain('data-testid="draft-outcomes-bands"');
    expect(html).toContain('data-testid="draft-outcomes-caveat"');
  });

  it('renders intent breakdown labels cleanly via conversations.intent.label without missing messages', () => {
    client.current.setQueryData(['conversations', 'draftOutcomes', { days: 30 }], makeReport());
    const html = render('intent');
    expect(html).toContain(viMessages.conversations.intent.label.order_or_price);
    expect(html).toContain(T.unclassifiedIntent);
  });

  it('flags low-sample windows cleanly and hides AI cost for members/viewers', () => {
    client.current.setQueryData(
      ['conversations', 'draftOutcomes', { days: 30 }],
      makeReport({
        timing: {
          aiAssisted: { count: 3, medianActiveMs: 12_000, avgActiveMs: 12_000, medianElapsedMs: 20_000, avgElapsedMs: 20_000 },
          manual: { count: 4, medianActiveMs: 20_000, avgActiveMs: 20_000, medianElapsedMs: 30_000, avgElapsedMs: 30_000 },
          netActiveDeltaMs: null,
          netActiveSavedPct: null,
          comparable: false,
        },
        aiCost: { costVisible: false, calls: null, inputTokens: null, outputTokens: null, totalCost: null, costPerUsedDraft: null },
        meta: { minSampleSize: 10, activeCapMs: 1_800_000, humanApprovedOnly: true, lowSample: true },
      }),
    );
    const html = render();
    expect(html).toContain('data-testid="draft-outcomes-low-sample"');
    expect(html).not.toContain('data-testid="draft-outcomes-delta"');
    expect(html).not.toContain(T.aiCostLabel);
    expect(html).toContain(T.retryRateLabel);
  });

  it('renders empty state cleanly when AI is off or no reply activity exists', () => {
    client.current.setQueryData(
      ['conversations', 'draftOutcomes', { days: 30 }],
      makeReport({
        availableProviders: [],
        totals: { totalReplies: 0, aiAssistedReplies: 0, savedReplyReplies: 0, manualReplies: 0, unattributedReplies: 0, coveragePct: null },
        drafts: {
          written: 0,
          decided: 0,
          used: 0,
          unchanged: 0,
          minorEdit: 0,
          majorEdit: 0,
          discardedDismissed: 0,
          discardedManualReply: 0,
          retried: 0,
          stale: 0,
          systemNone: 0,
          useRatePct: null,
          retryRatePct: null,
        },
        byChannel: [],
        byIntent: [],
      }),
    );
    const html = render();
    expect(html).toContain(T.empty);
  });
});
