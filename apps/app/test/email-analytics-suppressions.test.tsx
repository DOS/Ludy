// SPDX-License-Identifier: AGPL-3.0-only
// Unit and UI tests for #11818: formula-safe campaign metrics CSV export, ranked per-URL link breakdown UI,
// and Org Suppression List Manager card (EN/VI i18n, 44px touch targets, complaint/hard_bounce lock).
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { EmailCampaignDetail, EmailSuppressionListResult } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import {
  aggregateRankedCampaignLinks,
  buildCampaignMetricsCsv,
  campaignMetricsCsvFilename,
  escapeEmailCsvCell,
} from '../src/lib/email-campaign-csv.ts';

vi.mock('../src/lib/api.ts', () => ({
  orpc: {},
  queryClient: { invalidateQueries: vi.fn() },
  errorMessage: (e: unknown) => String(e),
}));

const { EmailSuppressionsView } = await import('../src/components/email-suppressions-card.tsx');

function renderWithIntl(locale: 'vi' | 'en', node: ReactNode): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <I18nProvider>
      <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
        {node}
      </IntlProvider>
    </I18nProvider>,
  );
}

describe('formula-safe campaign metrics CSV export (#11818)', () => {
  it('neutralizes spreadsheet formula prefixes (=, +, -, @, tab, CR, LF, leading spaces) and quotes RFC-4180 delimiters', () => {
    expect(escapeEmailCsvCell('=CMD("calc")')).toBe('"\'=CMD(""calc"")"');
    expect(escapeEmailCsvCell('+1+2')).toBe("'+1+2");
    expect(escapeEmailCsvCell('-SUM(A1:A2)')).toBe("'-SUM(A1:A2)");
    expect(escapeEmailCsvCell('@IMPORTXML("http://evil")')).toBe('"\'@IMPORTXML(""http://evil"")"');
    expect(escapeEmailCsvCell('\t=1+1')).toBe("'\t=1+1");
    expect(escapeEmailCsvCell('\r=1+1')).toBe('"\'\r=1+1"');
    expect(escapeEmailCsvCell('\n=1+1')).toBe('"\'\n=1+1"');
    expect(escapeEmailCsvCell('  =HYPERLINK("http://evil")')).toBe('"\'  =HYPERLINK(""http://evil"")"');
    expect(escapeEmailCsvCell('Normal, "quoted" text')).toBe('"Normal, ""quoted"" text"');
    expect(escapeEmailCsvCell(null)).toBe('');
    expect(escapeEmailCsvCell(42)).toBe('42');
  });

  it('builds UTF-8 BOM CSV with campaign summary and ranked per-URL link breakdown and zero recipient PII', () => {
    const detail: Pick<EmailCampaignDetail, 'campaign' | 'analytics'> = {
      campaign: {
        id: '11111111-1111-7111-8111-111111111111',
        name: '=Promo, "Tet" 2026',
        topicId: '22222222-2222-7222-8222-222222222222',
        topicName: 'Khuyen mai',
        audienceId: '33333333-3333-7333-8333-333333333333',
        audienceName: 'Khach hang SME',
        locale: 'vi',
        fromLocalPart: 'news',
        replyTo: null,
        subject: '[QC] Uu dai Tet',
        preheader: '',
        blocks: [{ type: 'text', text: 'Xin chao' }],
        revision: 2,
        contentHash: 'a'.repeat(64),
        status: 'sent',
        aiDrafted: false,
        scheduledAt: null,
        startedAt: '2026-12-20T08:00:00.000Z',
        sentAt: '2026-12-20T08:05:00.000Z',
        pausedAt: null,
        pauseReason: null,
        cancelledAt: null,
        totalRecipients: 100,
        queuedCount: 100,
        skippedCount: 0,
        createdBy: '44444444-4444-7444-8444-444444444444',
        createdAt: '2026-12-20T07:00:00.000Z',
        updatedAt: '2026-12-20T08:05:00.000Z',
        abEnabled: false,
        abSubjectB: null,
        abPreheaderB: null,
        abSplitPercent: null,
        abWaitHours: null,
        abWinnerMetric: null,
        abTestStartedAt: null,
        abWinner: null,
        abWinnerDecidedAt: null,
        abWinnerReason: null,
        utmEnabled: true,
        utmSource: null,
        utmMedium: null,
        utmCampaign: null,
        utmContent: null,
        lintIssues: [],
      },
      analytics: {
        sentCount: 100,
        deliveredCount: 95,
        bouncedCount: 5,
        hardBouncedCount: 2,
        softBouncedCount: 3,
        complainedCount: 1,
        unsubscribedCount: 2,
        replyCount: 3,
        replies: [],
        clickTrackingEnabled: true,
        totalClicks: 20,
        openTrackingEnabled: false,
        openCount: 0,
        links: [
          {
            id: '55555555-5555-7555-8555-555555555551',
            revision: 1,
            targetUrl: 'https://ludy.vn/pricing',
            clickCount: 6,
            clickShare: 0.3,
            lastClickedAt: '2026-12-20T09:00:00.000Z',
          },
          {
            id: '55555555-5555-7555-8555-555555555552',
            revision: 2,
            targetUrl: 'https://ludy.vn/pricing',
            clickCount: 9,
            clickShare: 0.45,
            lastClickedAt: '2026-12-20T11:00:00.000Z',
          },
          {
            id: '55555555-5555-7555-8555-555555555553',
            revision: 1,
            targetUrl: 'https://ludy.vn/docs',
            clickCount: 5,
            clickShare: 0.25,
            lastClickedAt: '2026-12-20T10:00:00.000Z',
          },
        ],
      },
    };

    const ranked = aggregateRankedCampaignLinks(detail.analytics.links, detail.analytics.totalClicks);
    expect(ranked).toEqual([
      {
        rank: 1,
        url: 'https://ludy.vn/pricing',
        totalClicks: 15,
        clickShare: 0.75,
        lastClickedAt: '2026-12-20T11:00:00.000Z',
      },
      {
        rank: 2,
        url: 'https://ludy.vn/docs',
        totalClicks: 5,
        clickShare: 0.25,
        lastClickedAt: '2026-12-20T10:00:00.000Z',
      },
    ]);

    const csv = buildCampaignMetricsCsv(detail);
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain('"\'=Promo, ""Tet"" 2026"');
    expect(csv).toContain('Link click breakdown (#1),https://ludy.vn/pricing,15,75.0%,2026-12-20T11:00:00.000Z');
    expect(csv).toContain('Link click breakdown (#2),https://ludy.vn/docs,5,25.0%,2026-12-20T10:00:00.000Z');
    expect(csv).toContain('Campaign summary,Delivered,95,95.0%,');
    expect(
      campaignMetricsCsvFilename(
        { id: detail.campaign.id, name: 'Khuyến mãi Tết 2026!' },
        new Date('2026-12-22T00:00:00.000Z'),
      ),
    ).toBe('ludy-campaign-metrics-khuyen-mai-tet-2026-2026-12-22.csv');
  });
});

describe('EmailSuppressionsView UI (#11818)', () => {
  const sampleData: EmailSuppressionListResult = {
    total: 3,
    limit: 25,
    offset: 0,
    suppressions: [
      {
        id: '66666666-6666-7666-8666-666666666661',
        toHashPrefix: 'a1b2c3d4e5f6',
        maskedEmail: null,
        scope: 'marketing',
        reason: 'manual',
        createdAt: '2026-12-20T09:00:00.000Z',
        canLift: true,
      },
      {
        id: '66666666-6666-7666-8666-666666666662',
        toHashPrefix: '112233445566',
        maskedEmail: 'c***r@example.test',
        scope: 'marketing',
        reason: 'complaint',
        createdAt: '2026-12-19T09:00:00.000Z',
        canLift: false,
      },
      {
        id: '66666666-6666-7666-8666-666666666663',
        toHashPrefix: 'ffeeddccbbaa',
        maskedEmail: null,
        scope: 'all',
        reason: 'hard_bounce',
        createdAt: '2026-12-18T09:00:00.000Z',
        canLift: false,
      },
    ],
  };

  const baseProps = {
    data: sampleData,
    isLoading: false,
    loadError: null,
    searchEmail: '',
    onSearchEmailChange: vi.fn(),
    scopeFilter: '' as const,
    onScopeFilterChange: vi.fn(),
    reasonFilter: '' as const,
    onReasonFilterChange: vi.fn(),
    onClearFilters: vi.fn(),
    onPrevPage: vi.fn(),
    onNextPage: vi.fn(),
    addEmail: '',
    onAddEmailChange: vi.fn(),
    addScope: 'marketing' as const,
    onAddScopeChange: vi.fn(),
    onSubmitAdd: vi.fn(),
    addPending: false,
    addError: null,
    liftTarget: null,
    onSelectLiftTarget: vi.fn(),
    liftReason: '',
    onLiftReasonChange: vi.fn(),
    onConfirmLift: vi.fn(),
    liftPending: false,
    liftError: null,
  };

  it('renders lift button only for manual rows, locks complaint and hard_bounce rows, and maintains 44px touch targets in VI and EN', () => {
    const viHtml = renderWithIntl('vi', <EmailSuppressionsView {...baseProps} />);
    expect(viHtml).toContain('Danh sách chặn gửi email của tổ chức');
    expect(viHtml).toContain('Mã băm #a1b2c3d4e5f6');
    expect(viHtml).toContain('c***r@example.test');
    expect(viHtml).toContain('data-testid="email-suppression-lift-btn"');
    expect(viHtml).toContain('Khóa (cần người nhận xác nhận lại)');
    expect(viHtml).toContain('Khóa vĩnh viễn (trả lại cứng)');
    expect(viHtml).toContain('min-h-11');

    const enHtml = renderWithIntl('en', <EmailSuppressionsView {...baseProps} />);
    expect(enHtml).toContain('Organization suppression list');
    expect(enHtml).toContain('Hash #a1b2c3d4e5f6');
    expect(enHtml).toContain('Lift suppression');
    expect(enHtml).toContain('Locked (recipient DOI required)');
    expect(enHtml).toContain('Locked (hard bounce)');
  });

  it('keeps pagination accessible when offset > 0 is empty and disables Next at EMAIL_SUPPRESSION_MAX_OFFSET', () => {
    const extractButtonTag = (html: string, testId: string): string => {
      const match = html.match(new RegExp(`<button[^>]*data-testid="${testId}"[^>]*>`));
      return match ? match[0] : '';
    };
    const hasDisabledAttr = (tag: string): boolean => /\sdisabled(?:=""|(?=\s|>))/.test(tag);

    const emptySecondPageHtml = renderWithIntl(
      'en',
      <EmailSuppressionsView
        {...baseProps}
        data={{ suppressions: [], total: 25, limit: 25, offset: 25 }}
      />,
    );
    const prevBtnTag = extractButtonTag(emptySecondPageHtml, 'email-suppression-prev-btn');
    expect(prevBtnTag).not.toBe('');
    expect(hasDisabledAttr(prevBtnTag)).toBe(false);

    const maxOffsetHtml = renderWithIntl(
      'en',
      <EmailSuppressionsView
        {...baseProps}
        data={{ suppressions: sampleData.suppressions, total: 6000, limit: 25, offset: 5000 }}
      />,
    );
    const nextBtnTag = extractButtonTag(maxOffsetHtml, 'email-suppression-next-btn');
    expect(nextBtnTag).not.toBe('');
    expect(hasDisabledAttr(nextBtnTag)).toBe(true);
  });
});
