// SPDX-License-Identifier: AGPL-3.0-only
// Node SSR & unit tests for eSign Slice 24 (#7786):
//   - SignConversionPulseStrip renders conversion %, median turnaround, clickable >48h stuck filter,
//     collapsible Vy 3-line brief card, 1-tap Zalo nudge, and 44px mobile targets in VI & EN
//   - buildLocalPulseBriefLines produces deterministic 1-3 line summaries with AI off
//   - SignEnvelopesPage preserves all existing sign-overview-stats & sign-stat-* testids
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { catalog } from '../src/i18n/runtime.ts';
import type { SignEnvelopePulseResult } from '../src/lib/sign-api.ts';

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const { createElement } = await import('react');
  return {
    ...(await importOriginal<object>()),
    Link: ({ children, to }: { children?: ReactNode; to: string }) => createElement('a', { href: to }, children),
    useParams: () => ({ id: '01900000-0000-7000-8000-000000002401', slug: 'acme' }),
    useNavigate: () => vi.fn(),
  };
});

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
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
    queryClient: new QC(),
    client: {},
    clientForOrg: () => ({}),
    orglessClient: {},
    getCurrentOrg: () => 'acme',
    errorMessage: (e: unknown) => (e instanceof Error ? e.message : String(e)),
    isStepUpRequired: () => false,
    apiFetch: vi.fn(),
    fetchFile: vi.fn(),
    uploadFiles: vi.fn(),
  };
});

const { SignConversionPulseStrip, buildLocalPulseBriefLines } = await import(
  '../src/components/sign/conversion-pulse-strip.tsx'
);
const { SignEnvelopesPage } = await import('../src/routes/sign-envelopes.tsx');

function renderWithIntl(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  const qc = new QueryClient();
  return renderToStaticMarkup(
    <QueryClientProvider client={qc}>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

const SAMPLE_PULSE: SignEnvelopePulseResult = {
  windowDays: 30,
  sentCount: 8,
  completedCount: 6,
  conversionRatePct: '75.0',
  medianTurnaroundHours: '14.5',
  avgTurnaroundHours: '16.0',
  stuckViewed48hCount: 2,
  topStuckDeals: [
    {
      envelopeId: '01900000-0000-7000-8000-000000002411',
      title: 'Báo giá thiết kế nội thất Q4',
      status: 'sent',
      sourceKind: 'standalone',
      dealValue: '50000000',
      currency: 'VND',
      oldestViewedAt: '2026-12-06T09:00:00.000Z',
      hoursSinceViewed: 64,
      stuckSignerName: 'Nguyễn Văn An',
      expiresAt: null,
    },
  ],
};

describe('eSign Slice 24 Conversion Pulse UI & SSR (#7786)', () => {
  it('renders Conversion Pulse strip with conversion %, turnaround, stuck filter, 1-tap Zalo nudge, and Vy brief card in VI & EN', () => {
    const htmlVi = renderWithIntl(
      <SignConversionPulseStrip
        pulse={SAMPLE_PULSE}
        windowDays={30}
        onWindowChange={() => {}}
        stuckOnly={false}
        onToggleStuckOnly={() => {}}
        briefOpen
        onToggleBriefOpen={() => {}}
        canAskVy
        canCopyZalo
        vyBrief={null}
        vyBriefPending={false}
        onRequestVyBrief={() => {}}
        onCopyZaloNudge={() => {}}
      />,
      'vi',
    );
    expect(htmlVi).toContain('data-testid="sign-conversion-pulse-strip"');
    expect(htmlVi).toContain('data-testid="sign-pulse-conversion"');
    expect(htmlVi).toContain('75.0%');
    expect(htmlVi).toContain('14.5 giờ');
    expect(htmlVi).toContain('data-testid="sign-pulse-stuck-toggle"');
    expect(htmlVi).toContain('Đã xem &gt; 48h chưa ký');
    expect(htmlVi).toContain('data-testid="sign-pulse-brief-card"');
    expect(htmlVi).toContain('data-testid="sign-pulse-brief-vy-btn"');
    expect(htmlVi).toContain('data-testid="sign-pulse-zalo-nudge-01900000-0000-7000-8000-000000002411"');
    expect(htmlVi).toContain('max-md:min-h-11');
    expect(htmlVi).not.toContain('\u2014');

    const htmlEn = renderWithIntl(
      <SignConversionPulseStrip
        pulse={SAMPLE_PULSE}
        windowDays={30}
        onWindowChange={() => {}}
        stuckOnly
        onToggleStuckOnly={() => {}}
        briefOpen
        onToggleBriefOpen={() => {}}
        canAskVy
        canCopyZalo
        vyBrief={null}
        vyBriefPending={false}
        onRequestVyBrief={() => {}}
        onCopyZaloNudge={() => {}}
      />,
      'en',
    );
    expect(htmlEn).toContain('Viewed &gt; 48h, unsigned');
    expect(htmlEn).toContain('Zalo nudge');
    expect(htmlEn).toContain('aria-pressed="true"');
  });

  it('builds deterministic 3-line local brief when AI is off', () => {
    const linesVi = buildLocalPulseBriefLines(SAMPLE_PULSE, 'vi');
    expect(linesVi).toHaveLength(3);
    expect(linesVi[0]).toContain('75.0%');
    expect(linesVi[2]).toContain('64 giờ');

    const linesEn = buildLocalPulseBriefLines(SAMPLE_PULSE, 'en');
    expect(linesEn).toHaveLength(3);
    expect(linesEn[0]).toContain('75.0%');
    expect(linesEn[2]).toContain('64h');
  });

  it('preserves all existing sign-overview-stats and sign-stat-* testids on SignEnvelopesPage', () => {
    const html = renderWithIntl(<SignEnvelopesPage />, 'vi');
    expect(html).toContain('data-testid="sign-overview-stats"');
    expect(html).toContain('data-testid="sign-stat-actionNeeded"');
    expect(html).toContain('data-testid="sign-stat-waiting"');
    expect(html).toContain('data-testid="sign-stat-completed"');
    expect(html).toContain('data-testid="sign-conversion-pulse-strip"');
  });
});
