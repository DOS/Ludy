// SPDX-License-Identifier: AGPL-3.0-only
// UI tests for EmailSequencesPanel and sandboxed step preview (#8770).
import { QueryClientProvider } from '@tanstack/react-query';
import { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { EmailSequenceList, EmailTopic } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';

const client = vi.hoisted(() => ({
  current: null as unknown as import('@tanstack/react-query').QueryClient,
}));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
  const node = (path: string[]): unknown =>
    new Proxy(() => undefined, {
      get: (_t, prop: string) => {
        if (prop === 'queryOptions') {
          return (options?: { input?: unknown }) => ({
            queryKey: options?.input === undefined ? path : [...path, options.input],
            queryFn: () => Promise.resolve({ sequences: [] }),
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

const { EmailSequencesPanel, buildSandboxedStepPreviewHtml } = await import('../src/components/email-sequences-panel.tsx');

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

describe('EmailSequencesPanel UI (#8770)', () => {
  const sampleTopics: EmailTopic[] = [
    {
      id: '00000000-0000-7000-8000-000000000001',
      name: 'Bản tin tuần',
      preferenceText: 'Nhận bản tin hằng tuần',
      isDefault: true,
      archivedAt: null,
      welcomeTemplateId: null,
      welcomeTemplateName: null,
      subscribedCount: 12,
      pendingCount: 2,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
  ];

  it('renders sequence list cards with status badges and enrollment pills in VI and EN', () => {
    const seqList: EmailSequenceList = {
      sequences: [
        {
          id: '00000000-0000-7000-8000-000000000010',
          name: 'Chào mừng khách mới',
          topicId: sampleTopics[0]!.id,
          topicName: sampleTopics[0]!.name,
          triggerKind: 'topic_subscribed',
          status: 'active',
          stopOnReply: true,
          stopOnUnsubscribe: true,
          utmEnabled: true,
          utmSource: null,
          utmMedium: null,
          utmCampaign: null,
          utmContent: null,
          currentContentHash: 'a'.repeat(64),
          approvedContentHash: 'a'.repeat(64),
          approvedBy: '00000000-0000-7000-8000-000000000099',
          approvedAt: '2026-12-10T00:00:00.000Z',
          aiDrafted: false,
          stepCount: 3,
          counts: {
            active: 5,
            completed: 12,
            stoppedUnsubscribed: 1,
            stoppedReplied: 2,
            stoppedSuppressed: 0,
            stoppedManual: 0,
            paused: 0,
            total: 20,
          },
          createdBy: '00000000-0000-7000-8000-000000000099',
          updatedBy: '00000000-0000-7000-8000-000000000099',
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-10T00:00:00.000Z',
        },
      ],
    };
    client.current.setQueryData(['email', 'sequences', {}], seqList);

    const htmlVi = renderWithIntl('vi', <EmailSequencesPanel topics={sampleTopics} role="owner" />);
    expect(htmlVi).toContain('Chào mừng khách mới');
    expect(htmlVi).toContain('Đang chạy: 5');
    expect(htmlVi).toContain('Hoàn tất: 12');
    expect(htmlVi).toContain('Đã dừng: 3');

    const htmlEn = renderWithIntl('en', <EmailSequencesPanel topics={sampleTopics} role="owner" />);
    expect(htmlEn).toContain('Active: 5');
    expect(htmlEn).toContain('Completed: 12');
    expect(htmlEn).toContain('Stopped: 3');
  });

  it('escapes HTML and drops javascript: button URLs in sandboxed preview HTML', () => {
    const html = buildSandboxedStepPreviewHtml({
      subject: '<script>alert(1)</script>',
      preheader: '<b>pre</b>',
      locale: 'vi',
      blocks: [
        { type: 'heading', level: 2, text: '<img src=x onerror=alert(1)>' },
        { type: 'text', text: 'Safe body' },
        { type: 'button', label: 'Bad CTA', url: 'javascript:alert(1)' },
        { type: 'button', label: 'Good CTA', url: 'https://ludy.vn/offer' },
      ],
    });
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('javascript:');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('https://ludy.vn/offer');
    expect(html).toContain('[QC]');
  });
});
