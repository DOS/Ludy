// SPDX-License-Identifier: AGPL-3.0-only
// UI & helper tests for EmailSignupFormsPanel, iframe snippet generation, and sandboxed preview (#8946).
import { QueryClientProvider } from '@tanstack/react-query';
import { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { EmailSignupForm, EmailTopic } from '@ludy/kernel-contract';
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
            queryFn: () => Promise.resolve({ forms: [] }),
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
  EmailSignupFormsPanel,
  buildEmbedIframeSnippet,
  buildSandboxedSignupPreviewHtml,
  embedSignupFormUrl,
  parseOriginLines,
} = await import('../src/components/email-signup-forms-panel.tsx');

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

describe('EmailSignupFormsPanel UI (#8946)', () => {
  const sampleTopics: EmailTopic[] = [
    {
      id: '00000000-0000-7000-8000-000000000001',
      name: 'Bản tin tuần',
      preferenceText: 'Nhận bản tin hằng tuần',
      isDefault: true,
      archivedAt: null,
      welcomeTemplateId: null,
      welcomeTemplateName: null,
      subscribedCount: 10,
      pendingCount: 1,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
  ];

  const sampleForms: EmailSignupForm[] = [
    {
      id: '00000000-0000-7000-8000-000000000020',
      slug: 'ban-tin-web',
      title: 'Đăng ký nhận ưu đãi',
      description: 'Cập nhật mỗi tuần',
      topicId: sampleTopics[0]!.id,
      topicName: sampleTopics[0]!.name,
      consentText: 'Tôi đồng ý nhận email tiếp thị theo Nghị định 91.',
      consentTextVersion: 'v1',
      doubleOptIn: true,
      enabled: true,
      embedEnabled: true,
      embedAllowedOrigins: ['https://shop.vn', 'https://www.shop.vn'],
      buttonLabel: 'Tham gia ngay',
      accentPreset: 'emerald',
      collectPhone: true,
      collectCompany: false,
      redirectUrl: 'https://shop.vn/cam-on',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
    },
  ];

  it('renders embed-ready signup forms with 1-click iframe copy and customize actions in VI and EN', () => {
    const htmlVi = renderWithIntl(
      'vi',
      <EmailSignupFormsPanel canManage={true} topics={sampleTopics} forms={sampleForms} />,
    );
    expect(htmlVi).toContain('Đăng ký nhận ưu đãi');
    expect(htmlVi).toContain('Đã bật nhúng');
    expect(htmlVi).toContain('Sao chép mã nhúng');
    expect(htmlVi).toContain('Cấu hình &amp; nhúng');
    expect(htmlVi).toContain('https://shop.vn, https://www.shop.vn');

    const htmlEn = renderWithIntl(
      'en',
      <EmailSignupFormsPanel canManage={true} topics={sampleTopics} forms={sampleForms} />,
    );
    expect(htmlEn).toContain('Embed enabled');
    expect(htmlEn).toContain('Copy iframe snippet');
    expect(htmlEn).toContain('Customize &amp; embed');
  });

  it('generates safe HTML-escaped iframe snippets and parses valid/invalid embed origins', () => {
    expect(embedSignupFormUrl('ban-tin-web', 'https://api.ludy.vn')).toBe('https://api.ludy.vn/-/f/ban-tin-web?embed=1');
    const snippet = buildEmbedIframeSnippet({
      slug: 'ban-tin-web',
      title: 'Đăng ký "nhanh" <script>',
      origin: 'https://api.ludy.vn',
    });
    expect(snippet).toContain('src="https://api.ludy.vn/-/f/ban-tin-web?embed=1"');
    expect(snippet).toContain('title="Đăng ký &quot;nhanh&quot; &lt;script&gt;"');
    expect(snippet).toContain('referrerpolicy="no-referrer"');
    expect(snippet).not.toContain('<script>');

    const parsed = parseOriginLines('https://Shop.VN\nhttps://shop.vn\nhttps://*.evil.vn\nhttp://bad.vn\nhttps://www.shop.vn:8443');
    expect(parsed.valid).toEqual(['https://shop.vn', 'https://www.shop.vn:8443']);
    expect(parsed.invalid).toEqual(['https://*.evil.vn', 'http://bad.vn']);
  });

  it('escapes HTML in sandboxed preview and includes optional phone/company fields cleanly', () => {
    const html = buildSandboxedSignupPreviewHtml({
      title: '<script>alert(1)</script>',
      description: '<b>Mô tả</b>',
      topicName: 'Bản tin tuần',
      consentText: 'Đồng ý nhận thư',
      buttonLabel: 'Gửi ngay',
      doubleOptIn: true,
      accentPreset: 'emerald',
      collectPhone: true,
      collectCompany: true,
      locale: 'vi',
    });
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('Số điện thoại');
    expect(html).toContain('Công ty / Cửa hàng');
    expect(html).toContain('Gửi ngay');
  });
});
