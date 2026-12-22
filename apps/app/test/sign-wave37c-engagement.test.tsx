// SPDX-License-Identifier: AGPL-3.0-only
// Unit & SSR tests for Wave 37C Slice 105 (#11285): EnvelopeEngagementCard rendering, duration formatting,
// confidential exclusion, empty state, and VI/EN i18n key parity.
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi as vitest } from 'vitest';
import type { SignEnvelopeEngagementResult } from '@ludy/kernel-contract';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';
import { catalog } from '../src/i18n/runtime.ts';

vitest.mock('../src/lib/api-base.ts', () => ({
  serverOrigin: () => 'http://localhost:8080',
  apiUrl: (path: string) => path,
  apiFetch: vitest.fn(),
  apiErrorFromResponse: vitest.fn(),
  retryWhileBusy: vitest.fn(),
  getCurrentOrg: () => 'demo',
}));

vitest.mock('../src/lib/api.ts', async () => {
  const { QueryClient: Client } = await import('@tanstack/react-query');
  return {
    queryClient: new Client({ defaultOptions: { queries: { retry: false } } }),
    errorMessage: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    getCurrentOrg: () => 'demo',
    orpc: {},
  };
});

vitest.mock('../src/components/ai-action-button.tsx', async () => {
  const { createElement: h } = await import('react');
  return {
    AiActionButton: ({
      children,
      'data-testid': testId,
      disabled,
    }: {
      children?: ReactNode;
      'data-testid'?: string;
      disabled?: boolean;
    }) => h('button', { type: 'button', 'data-testid': testId, disabled }, children),
  };
});

import {
  EnvelopeEngagementCard,
  formatEngagementDuration,
} from '../src/components/sign/envelope-engagement-card.tsx';

function renderCard(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

const SAMPLE_ENGAGEMENT: SignEnvelopeEngagementResult = {
  envelopeId: '00000000-0000-7000-8000-000000000001',
  pageCount: 3,
  totalViewCount: 5,
  totalDwellMs: 135_000,
  topPageNumber: 2,
  pages: [
    { pageNumber: 1, viewCount: 2, dwellMs: 30_000, lastViewedAt: '2026-12-21T10:00:00.000Z' },
    { pageNumber: 2, viewCount: 3, dwellMs: 105_000, lastViewedAt: '2026-12-21T10:02:00.000Z' },
  ],
  signers: [
    {
      signerId: '00000000-0000-7000-8000-000000000002',
      signerName: 'Nguyen Van A',
      roleLabel: 'Ben B',
      status: 'viewed',
      totalViewCount: 5,
      totalDwellMs: 135_000,
      topPageNumber: 2,
      lastViewedAt: '2026-12-21T10:02:00.000Z',
      pages: [
        { pageNumber: 1, viewCount: 2, dwellMs: 30_000, lastViewedAt: '2026-12-21T10:00:00.000Z' },
        { pageNumber: 2, viewCount: 3, dwellMs: 105_000, lastViewedAt: '2026-12-21T10:02:00.000Z' },
      ],
    },
  ],
};

describe('Wave 37C EnvelopeEngagementCard (#11285)', () => {
  it('formats durations cleanly in Vietnamese and English', () => {
    expect(formatEngagementDuration(45_000, 'vi')).toBe('45 giây');
    expect(formatEngagementDuration(120_000, 'vi')).toBe('2 phút');
    expect(formatEngagementDuration(135_000, 'vi')).toBe('2 phút 15 giây');
    expect(formatEngagementDuration(45_000, 'en')).toBe('45s');
    expect(formatEngagementDuration(135_000, 'en')).toBe('2m 15s');
  });

  it('renders nothing for draft envelopes and renders empty state when no page views exist', () => {
    const draftHtml = renderCard(
      <EnvelopeEngagementCard
        envelopeId={SAMPLE_ENGAGEMENT.envelopeId}
        docTitle="HD 01"
        envelopeStatus="draft"
        engagementOverride={SAMPLE_ENGAGEMENT}
      />,
    );
    expect(draftHtml).toBe('');

    const emptyHtml = renderCard(
      <EnvelopeEngagementCard
        envelopeId={SAMPLE_ENGAGEMENT.envelopeId}
        docTitle="HD 01"
        envelopeStatus="sent"
        engagementOverride={{
          ...SAMPLE_ENGAGEMENT,
          totalViewCount: 0,
          totalDwellMs: 0,
          topPageNumber: null,
          pages: [],
          signers: [],
        }}
      />,
    );
    expect(emptyHtml).toContain('data-testid="sign-engagement-empty"');
  });

  it('renders per-page dwell bars, highlighted top page, and Vy follow-up trigger', () => {
    const html = renderCard(
      <EnvelopeEngagementCard
        envelopeId={SAMPLE_ENGAGEMENT.envelopeId}
        docTitle="Hop dong dich vu"
        envelopeStatus="sent"
        engagementOverride={SAMPLE_ENGAGEMENT}
        onDraftOverride={async () => ({
          ai: 'off',
          tainted: true,
          subject: 'Nhắc ký',
          message: 'Chào bạn, trang 2...',
          tone: 'friendly',
          language: 'vi',
        })}
      />,
    );
    expect(html).toContain('Mức độ đọc từng trang');
    expect(html).toContain('data-testid="sign-engagement-total-views"');
    expect(html).toContain('data-testid="sign-engagement-top-page"');
    expect(html).toContain('Trang 2 xem lâu nhất');
    expect(html).toContain('data-testid="sign-engagement-page-1"');
    expect(html).toContain('data-testid="sign-engagement-page-2"');
    expect(html).toContain('data-testid="sign-engagement-vy-followup-btn"');
  });

  it('hides Vy follow-up trigger on confidential envelopes while keeping engagement bars visible', () => {
    const html = renderCard(
      <EnvelopeEngagementCard
        envelopeId={SAMPLE_ENGAGEMENT.envelopeId}
        docTitle="Hop dong lao dong"
        envelopeStatus="sent"
        confidentialBlocked
        engagementOverride={SAMPLE_ENGAGEMENT}
      />,
    );
    expect(html).toContain('data-testid="sign-engagement-page-2"');
    expect(html).toContain('data-testid="sign-engagement-confidential-note"');
    expect(html).not.toContain('data-testid="sign-engagement-vy-followup-btn"');
  });

  it('keeps vi and en sign.engagement i18n keys in parity', () => {
    const viKeys = Object.keys(vi.sign.engagement).sort();
    const enKeys = Object.keys(en.sign.engagement).sort();
    expect(viKeys).toEqual(enKeys);
  });
});
