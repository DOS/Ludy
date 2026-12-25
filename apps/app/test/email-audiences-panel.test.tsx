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

const { EMAIL_SEGMENT_PRESETS, EmailAudiencesPanel } = await import('../src/components/email-audiences-panel.tsx');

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
    expect(EMAIL_SEGMENT_PRESETS.find((p) => p.key === 'consumableReorderDue')?.filter).toEqual({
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
});
