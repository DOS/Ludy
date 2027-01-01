// SPDX-License-Identifier: AGPL-3.0-only
// UI tests for EmailAudiencesPanel dynamic CRM & email-activity segment builder, presets, live preview, and VI/EN parity (#8944).
import { QueryClientProvider } from '@tanstack/react-query';
import { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import {
  PARTY_SEARCH_LIMIT,
  zEmailSegmentFilter,
  type EmailAudienceList,
  type EmailAudiencePreviewCountResult,
  type EmailTopic,
} from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';

vi.mock('../src/lib/org-modules.ts', () => ({
  installedModules: () => ['email', 'crm'],
  useModulesVersion: () => 0,
}));

vi.mock('@ludy/ui/components/sheet', async () => {
  const { createElement } = await import('react');
  return {
    Sheet: ({ children, open }: { children?: ReactNode; open?: boolean }) =>
      (open === false ? null : createElement('div', { 'data-mock-sheet': 'true' }, children)),
    SheetContent: ({
      children,
      closeLabel: _closeLabel,
      side: _side,
      showCloseButton: _showCloseButton,
      ...rest
    }: {
      children?: ReactNode;
      closeLabel?: string;
      side?: string;
      showCloseButton?: boolean;
      [k: string]: unknown;
    }) => createElement('div', rest, children),
    SheetHeader: ({ children, ...rest }: { children?: ReactNode }) => createElement('header', rest, children),
    SheetTitle: ({ children, ...rest }: { children?: ReactNode }) => createElement('h2', rest, children),
    SheetDescription: ({ children, ...rest }: { children?: ReactNode }) => createElement('p', rest, children),
    SheetBody: ({ children, ...rest }: { children?: ReactNode }) => createElement('div', rest, children),
    SheetFooter: ({ children, ...rest }: { children?: ReactNode }) => createElement('footer', rest, children),
  };
});

const client = vi.hoisted(() => ({
  current: null as unknown as import('@tanstack/react-query').QueryClient,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC({ defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY } } });
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? path : [...path, options.input],
            queryFn: () => Promise.resolve({}),
          });
        }
        if (prop === 'mutationOptions') {
          return (options?: Record<string, unknown>) => ({
            ...options,
            mutationFn: () => Promise.resolve({}),
          });
        }
        if (prop === 'key') return () => path;
        return node([...path, prop]);
      },
    });
  return {
    orpc: node([]),
    queryClient: client.current,
    errorMessage: (e: unknown) => String(e),
  };
});

const {
  EMAIL_SEGMENT_PRESETS,
  EmailAudiencesPanel,
  buildLoyaltyCampaignSuggestInput,
  resolveGoldVipPresetFilter,
} = await import('../src/components/email-audiences-panel.tsx');

function renderWithIntl(locale: 'vi' | 'en', node: ReactNode): string {
  setActiveLocale(locale);
  return renderToStaticMarkup(
    <I18nProvider>
      <QueryClientProvider client={client.current}>
        <IntlProvider locale={locale} messages={catalog(locale)} timeZone="Asia/Ho_Chi_Minh">
          {node}
        </IntlProvider>
      </QueryClientProvider>
    </I18nProvider>,
  );
}

describe('EmailAudiencesPanel dynamic segments UI (#8944)', () => {
  const sampleTopics: EmailTopic[] = [
    {
      id: '00000000-0000-7000-8000-000000000001',
      name: 'Bản tin SME',
      preferenceText: 'Nhận bản tin SME',
      isDefault: true,
      archivedAt: null,
      welcomeTemplateId: null,
      welcomeTemplateName: null,
      subscribedCount: 15,
      pendingCount: 1,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
  ];

  it('validates all 7 built-in SME presets against zEmailSegmentFilter', () => {
    expect(EMAIL_SEGMENT_PRESETS).toHaveLength(7);
    for (const preset of EMAIL_SEGMENT_PRESETS) {
      expect(zEmailSegmentFilter.safeParse(preset.filter).success).toBe(true);
    }
    expect(EMAIL_SEGMENT_PRESETS.find((p) => p.key === 'goldVip')?.filter).toEqual({
      matchMode: 'all',
      loyaltyTiers: ['gold', 'vip'],
    });
    expect(EMAIL_SEGMENT_PRESETS.find((p) => p.key === 'b2bTaxCode')?.filter).toEqual({
      matchMode: 'all',
      partyKind: 'organization',
      hasTaxCode: true,
    });
    expect(EMAIL_SEGMENT_PRESETS.find((p) => p.key === 'newLeadsNeverEmailed')?.filter).toEqual({
      matchMode: 'all',
      createdWithinDays: 30,
      neverEmailed: true,
    });
    expect(EMAIL_SEGMENT_PRESETS.find((p) => p.key === 'openDeals')?.filter).toEqual({
      matchMode: 'all',
      dealStatus: 'open',
    });
    expect(EMAIL_SEGMENT_PRESETS.find((p) => p.key === 'clickedLinks60d')?.filter).toEqual({
      matchMode: 'all',
      clickedWithinDays: 60,
    });
    expect(EMAIL_SEGMENT_PRESETS.find((p) => p.key === 'birthdayThisMonth')?.filter).toEqual({
      matchMode: 'all',
      birthdayMonth: 'current',
    });
    expect(EMAIL_SEGMENT_PRESETS.find((p) => p.key === 'reorderDue')?.filter).toEqual({
      matchMode: 'all',
      reorderDue: true,
    });
  });

  it('renders audience cards with CRM and email-activity rule badges in VI and EN', () => {
    const list: EmailAudienceList = {
      audiences: [
        {
          id: '00000000-0000-7000-8000-000000000010',
          kind: 'segment',
          name: 'B2B Hà Nội tiềm năng',
          description: 'Doanh nghiệp có MST tại Hà Nội',
          filter: {
            matchMode: 'any',
            hasTaxCode: true,
            dealStatus: 'open',
            addressQuery: 'Hà Nội',
            createdWithinDays: 30,
            clickedWithinDays: 60,
            neverEmailed: true,
          },
          memberCount: 24,
          archivedAt: null,
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-02T00:00:00.000Z',
        },
      ],
    };
    client.current.setQueryData(['email', 'audiences', { includeArchived: false }], list);

    const htmlVi = renderWithIntl('vi', <EmailAudiencesPanel topics={sampleTopics} />);
    expect(htmlVi).toContain('B2B Hà Nội tiềm năng');
    expect(htmlVi).toContain('Khớp bất kỳ');
    expect(htmlVi).toContain('Deal: Đang mở');
    expect(htmlVi).toContain('Có MST (B2B)');
    expect(htmlVi).toContain('Địa chỉ: Hà Nội');
    expect(htmlVi).toContain('Tạo &lt;= 30 ngày');
    expect(htmlVi).toContain('Bấm link &lt;= 60 ngày');
    expect(htmlVi).toContain('Chưa từng gửi');
    expect(htmlVi).toContain('24 liên hệ');
    expect(htmlVi).toContain('Sửa bộ lọc');

    const htmlEn = renderWithIntl('en', <EmailAudiencesPanel topics={sampleTopics} />);
    expect(htmlEn).toContain('Match any');
    expect(htmlEn).toContain('Deal: Open');
    expect(htmlEn).toContain('B2B (tax code)');
    expect(htmlEn).toContain('Address: Hà Nội');
    expect(htmlEn).toContain('Created &lt;= 30d');
    expect(htmlEn).toContain('Clicked &lt;= 60d');
    expect(htmlEn).toContain('Never emailed');
    expect(htmlEn).toContain('24 contacts');
    expect(htmlEn).toContain('Edit rules');
  });

  it('renders segment builder presets, live count preview badges, and localized controls in VI and EN', () => {
    const preview: EmailAudiencePreviewCountResult = {
      totalMatched: 18,
      subscribedMailable: 11,
    };
    client.current.setQueryData(['email', 'audiences', { includeArchived: false }], { audiences: [] });
    client.current.setQueryData(['email', 'previewAudienceCount', { filter: {} }], preview);
    client.current.setQueryData(['crm', 'pipeline', 'stages', {}], [
      { id: '00000000-0000-7000-8000-000000000021', name: 'Báo giá', kind: 'open', position: 1, winProbability: 0 },
    ]);
    client.current.setQueryData(['crm', 'parties', 'search', { q: '', limit: PARTY_SEARCH_LIMIT }], [
      { id: '00000000-0000-7000-8000-000000000031', name: 'Công ty TNHH Sao Mai', kind: 'organization', taxCode: '0101234567' },
    ]);

    const htmlVi = renderWithIntl(
      'vi',
      <EmailAudiencesPanel topics={sampleTopics} initialEditorOpen initialKind="segment" />,
    );
    expect(htmlVi).toContain('Khách B2B có MST');
    expect(htmlVi).toContain('Lead mới 30 ngày chưa gửi email');
    expect(htmlVi).toContain('Có deal đang mở');
    expect(htmlVi).toContain('Từng bấm link 60 ngày');
    expect(htmlVi).toContain('Khớp bộ lọc: 18');
    expect(htmlVi).toContain('Đủ điều kiện gửi: 11');
    expect(htmlVi).toContain('Khớp tất cả');
    expect(htmlVi).toContain('Khớp bất kỳ');
    expect(htmlVi).toContain('Báo giá');
    expect(htmlVi).toContain('Công ty TNHH Sao Mai');

    const htmlEn = renderWithIntl(
      'en',
      <EmailAudiencesPanel topics={sampleTopics} initialEditorOpen initialKind="segment" />,
    );
    expect(htmlEn).toContain('B2B with tax code');
    expect(htmlEn).toContain('New leads 30d never emailed');
    expect(htmlEn).toContain('With open deals');
    expect(htmlEn).toContain('Clicked link in 60d');
    expect(htmlEn).toContain('Matched: 18');
    expect(htmlEn).toContain('Subscribed mailable: 11');
    expect(htmlEn).toContain('Match all');
    expect(htmlEn).toContain('Match any');
  });

  it('preserves matchMode: any in buildLoyaltyCampaignSuggestInput and guards goldVip preset while custom tiers load (#12499)', () => {
    expect(
      buildLoyaltyCampaignSuggestInput({
        matchMode: 'any',
        loyaltyTiers: ['gold', 'vip'],
        minLtv: '20000000',
        repeatBuyer: 'yes',
        locale: 'vi',
      }),
    ).toEqual({
      matchMode: 'any',
      loyaltyTiers: ['gold', 'vip'],
      minLtv: '20000000',
      repeatBuyer: true,
      locale: 'vi',
    });

    expect(
      buildLoyaltyCampaignSuggestInput({
        matchMode: 'all',
        loyaltyTiers: ['vip'],
        minLtv: undefined,
        repeatBuyer: 'no',
        locale: 'en-US',
      }),
    ).toEqual({
      loyaltyTiers: ['vip'],
      repeatBuyer: false,
      locale: 'en',
    });

    const goldVipPreset = EMAIL_SEGMENT_PRESETS.find((p) => p.key === 'goldVip')!;
    // While custom tiers are loading or empty, never fall back to hardcoded ['gold', 'vip'].
    expect(resolveGoldVipPresetFilter(goldVipPreset.filter, undefined, false)).toBeNull();
    expect(resolveGoldVipPresetFilter(goldVipPreset.filter, [], true)).toBeNull();
    expect(
      resolveGoldVipPresetFilter(
        goldVipPreset.filter,
        [{ code: 'starter' }, { code: 'pro' }, { code: 'enterprise' }],
        true,
      ),
    ).toEqual({
      matchMode: 'all',
      loyaltyTiers: ['pro', 'enterprise'],
    });
    expect(
      resolveGoldVipPresetFilter(
        goldVipPreset.filter,
        [{ code: 'base' }, { code: 'plus' }],
        true,
      ),
    ).toEqual({
      matchMode: 'all',
      loyaltyTiers: ['plus'],
    });

    // SSR renders goldVip button disabled with aria-busy while crm.loyalty.tiers is pending.
    client.current.removeQueries({ queryKey: ['crm', 'loyalty', 'tiers', {}] });
    const pendingHtml = renderWithIntl(
      'vi',
      <EmailAudiencesPanel topics={sampleTopics} initialEditorOpen initialKind="segment" />,
    );
    expect(pendingHtml).toMatch(/disabled=""[^>]*aria-busy="true"[^>]*data-testid="email-segment-preset-goldVip"|data-testid="email-segment-preset-goldVip"[^>]*disabled=""|aria-busy="true"[^>]*data-testid="email-segment-preset-goldVip"/);

    // Once custom tiers are loaded, goldVip button is enabled without aria-busy.
    client.current.setQueryData(['crm', 'loyalty', 'tiers', {}], {
      currency: 'USD',
      windowMode: 'rolling_12m',
      isDefault: false,
      tiers: [
        { id: null, code: 'starter', name: 'Starter', minSpend: '0', currency: 'USD', windowMode: 'rolling_12m', accentColor: 'slate', position: 0 },
        { id: null, code: 'pro', name: 'Pro', minSpend: '500', currency: 'USD', windowMode: 'rolling_12m', accentColor: 'sky', position: 1 },
        { id: null, code: 'enterprise', name: 'Enterprise', minSpend: '2000', currency: 'USD', windowMode: 'rolling_12m', accentColor: 'violet', position: 2 },
      ],
    });
    const loadedHtml = renderWithIntl(
      'en',
      <EmailAudiencesPanel topics={sampleTopics} initialEditorOpen initialKind="segment" />,
    );
    const goldVipTag = loadedHtml.match(/<button[^>]*data-testid="email-segment-preset-goldVip"[^>]*>/)?.[0] ?? '';
    expect(goldVipTag).toContain('data-testid="email-segment-preset-goldVip"');
    expect(goldVipTag).not.toContain('disabled=""');
    expect(goldVipTag).not.toContain('aria-busy="true"');
  });
});
