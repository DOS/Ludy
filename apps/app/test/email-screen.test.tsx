// SPDX-License-Identifier: AGPL-3.0-only
import { readFileSync } from 'node:fs';
import { QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { EmailMessageListResult, EmailTemplateList } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { isAllowedEmailPreviewOriginUrl } from '../src/lib/email-preview-url.ts';

const client = vi.hoisted(() => ({ current: null as unknown as import('@tanstack/react-query').QueryClient }));

vi.mock('../src/lib/api.ts', async () => {
  const { QueryClient: QC } = await import('@tanstack/react-query');
  client.current = new QC();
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
    queryClient: client.current,
    errorMessage: (e: unknown) => String(e),
    fetchEmailPreviewTicket: vi.fn(),
    isTrustedEmailPreviewUrl: (url: string) => url.startsWith('https://usercontent.example.com/api/email/preview'),
  };
});

const { EmailTemplatesPanel } = await import('../src/components/email-templates-panel.tsx');
const { EmailMessagesPanel } = await import('../src/components/email-messages-panel.tsx');
const { EmailCampaignsPanel } = await import('../src/components/email-campaigns-panel.tsx');
const { EmailLintChecklist } = await import('../src/components/email-lint-checklist.tsx');
const { CsvImportTab, hostedSignupFormUrl } = await import('../src/routes/email.tsx');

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

describe('Email E4 UI panels (#541)', () => {
  it('renders templates and built-in slots without unsafe HTML sinks', () => {
    const data: EmailTemplateList = {
      templates: [
        {
          id: '11111111-1111-1111-1111-111111111111',
          kind: 'transactional',
          slot: 'kernel.member.invite',
          locale: 'vi',
          name: 'Mời thành viên',
          subject: 'Lời mời tham gia {{org_name}}',
          preheader: '',
          blocks: [{ type: 'text', text: 'Nội dung {{org_name}}' }],
          publishedVersion: 2,
          archivedAt: null,
          createdAt: '2026-10-20T00:00:00.000Z',
          updatedAt: '2026-10-20T00:00:00.000Z',
          lintIssues: [],
        },
      ],
      builtins: [
        {
          slot: 'kernel.member.invite',
          locale: 'vi',
          subject: 'Lời mời tham gia {{org_name}} trên {{brand_name}}',
          preheader: '',
          blocks: [{ type: 'text', text: 'Mặc định' }],
          allowedFields: ['org_name', 'brand_name'],
          overridden: true,
        },
      ],
    };
    client.current.setQueryData(['email', 'templates'], data);

    const html = renderWithIntl('vi', <EmailTemplatesPanel />);
    expect(html).toContain('Mời thành viên');
    expect(html).toContain('Phiên bản 2');
    expect(html).toContain('Đã tùy chỉnh');
    expect(html).not.toContain('srcdoc');
  });

  it('renders message log statuses and recipient rows in English and Vietnamese', () => {
    const data: EmailMessageListResult = {
      total: 2,
      messages: [
        {
          id: '22222222-2222-2222-2222-222222222222',
          stream: 'transactional',
          source: 'kernel.member.invite.create',
          templateKey: 'kernel.member.invite',
          templateVersion: 1,
          toAddress: 'alice@example.test',
          status: 'delivered',
          attempts: 1,
          provider: 'smtp',
          errorCode: null,
          createdAt: '2026-10-20T01:00:00.000Z',
          updatedAt: '2026-10-20T01:01:00.000Z',
          sentAt: '2026-10-20T01:01:00.000Z',
          lastEvent: {
            id: '33333333-3333-3333-3333-333333333333',
            kind: 'delivered',
            provider: 'smtp',
            occurredAt: '2026-10-20T01:02:00.000Z',
          },
        },
        {
          id: '44444444-4444-4444-4444-444444444444',
          stream: 'system',
          source: 'kernel.member.invite.create',
          templateKey: 'kernel.member.invite',
          templateVersion: 1,
          toAddress: null,
          status: 'bounced',
          attempts: 1,
          provider: 'smtp',
          errorCode: '550',
          createdAt: '2026-10-20T02:00:00.000Z',
          updatedAt: '2026-10-20T02:01:00.000Z',
          sentAt: '2026-10-20T02:01:00.000Z',
          lastEvent: null,
        },
      ],
    };
    client.current.setQueryData(['email', 'messages', { limit: 50, offset: 0 }], data);

    const viHtml = renderWithIntl('vi', <EmailMessagesPanel />);
    expect(viHtml).toContain('alice@example.test');
    expect(viHtml).toContain('Đã tới hộp thư');
    expect(viHtml).toContain('Bị trả lại');

    const enHtml = renderWithIntl('en', <EmailMessagesPanel />);
    expect(enHtml).toContain('Delivered');
    expect(enHtml).toContain('Bounced');
  });

  it('validates preview iframe URLs against configured userContentUrl or expected server/page origin', () => {
    expect(
      isAllowedEmailPreviewOriginUrl('https://usercontent.example.com/api/email/preview?ticket=t1', {
        userContentUrl: 'https://usercontent.example.com',
        serverOrigin: 'https://api.example.com',
        pageOrigin: 'https://app.example.com',
      }),
    ).toBe(true);

    expect(
      isAllowedEmailPreviewOriginUrl('https://evil.example/api/email/preview?ticket=t1', {
        userContentUrl: 'https://usercontent.example.com',
        serverOrigin: 'https://api.example.com',
        pageOrigin: 'https://app.example.com',
      }),
    ).toBe(false);

    expect(
      isAllowedEmailPreviewOriginUrl('https://api.example.com/other?ticket=t1', {
        userContentUrl: null,
        serverOrigin: 'https://api.example.com',
        pageOrigin: 'https://app.example.com',
      }),
    ).toBe(false);

    expect(
      isAllowedEmailPreviewOriginUrl('https://api.example.com/api/email/preview?ticket=t1', {
        userContentUrl: null,
        serverOrigin: 'https://api.example.com',
        pageOrigin: 'https://app.example.com',
      }),
    ).toBe(true);
  });

  it('builds copyable hosted signup form URLs using serverOrigin() rather than window.location.origin (#6306)', () => {
    expect(hostedSignupFormUrl('ban-tin', 'https://api.ludy.vn')).toBe('https://api.ludy.vn/-/f/ban-tin');
    const routeSource = readFileSync(new URL('../src/routes/email.tsx', import.meta.url), 'utf8');
    expect(routeSource).not.toContain('window.location.origin');
    expect(routeSource).toContain('serverOrigin()');
  });

  it('renders attested CSV import consent origin options using email.contacts translator tc (#6306)', () => {
    const viHtml = renderWithIntl('vi', <CsvImportTab topics={[]} initialConsentMode="import_attested" />);
    expect(viHtml).toContain('Quầy lễ tân');
    expect(viHtml).toContain('Hội thảo / sự kiện');

    const enHtml = renderWithIntl('en', <CsvImportTab topics={[]} initialConsentMode="import_attested" />);
    expect(enHtml).toContain('Front desk');
    expect(enHtml).toContain('Trade show / event');
  });

  it('renders deterministic email lint checklist and campaign composer AI controls in vi and en (#546)', () => {
    const cleanVi = renderWithIntl('vi', <EmailLintChecklist issues={[]} />);
    expect(cleanVi).toContain('email-lint-checklist');

    const issuesEn = renderWithIntl(
      'en',
      <EmailLintChecklist
        issues={[
          { code: 'ALL_CAPS_SUBJECT', severity: 'warning', path: 'subject', detail: 'Subject is all uppercase' },
          { code: 'LINK_SHORTENER', severity: 'warning', path: 'blocks[0].url', detail: 'Avoid bit.ly links' },
          {
            code: 'PROMOTIONAL_IN_TRANSACTIONAL',
            severity: 'error',
            path: 'blocks[1]',
            detail: 'Promotional block not allowed in transactional template',
          },
        ]}
      />,
    );
    expect(issuesEn).toContain('Subject is all uppercase');
    expect(issuesEn).toContain('Avoid bit.ly links');
    expect(issuesEn).toContain('Promotional block not allowed in transactional template');

    client.current.setQueryData(['email', 'marketingStatus'], {
      setting: {
        qcLabelEnabled: true,
        fourEyesEnabled: true,
        fourEyesAbove: 500,
        warmupDailyCap: 200,
        maxDailyCap: 5000,
        guardPausedAt: null,
        guardPauseReason: null,
        guardResumedAt: null,
        guardResumeReason: null,
      },
      metrics: {
        windowDays: 7,
        sentCount: 0,
        complaintCount: 0,
        hardBounceCount: 0,
        complaintRate: 0,
        hardBounceRate: 0,
        sentToday: 0,
        effectiveDailyCap: 200,
        complaintsSupported: true,
      },
    });
    client.current.setQueryData(['email', 'audiences', { includeArchived: false }], { audiences: [] });
    client.current.setQueryData(['email', 'campaigns', {}], { campaigns: [] });

    const campaignVi = renderWithIntl('vi', <EmailCampaignsPanel topics={[]} role="owner" />);
    expect(campaignVi).toContain('email-campaign-lint-checklist');

    const campaignEn = renderWithIntl('en', <EmailCampaignsPanel topics={[]} role="owner" />);
    expect(campaignEn).toContain('email-campaign-lint-checklist');
  });
});
