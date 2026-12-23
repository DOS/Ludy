// SPDX-License-Identifier: AGPL-3.0-only
// UI tests for the Unified Deliverability Health Dashboard and email.api_guard_paused notification (#10875).
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { EmailDeliverabilityHealth } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { isKnownKind, notificationApp, notificationKinds, notificationTarget } from '../src/lib/notifications.ts';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

vi.mock('../src/lib/api.ts', () => ({
  orpc: {},
  queryClient: { invalidateQueries: vi.fn() },
  errorMessage: (e: unknown) => String(e),
}));

const { EmailDeliverabilityHealthView } = await import('../src/components/email-deliverability-health-card.tsx');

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

const baseHealth: EmailDeliverabilityHealth = {
  marketing: {
    status: 'healthy',
    windowStart: '2026-12-13T00:00:00.000Z',
    sent: 120,
    delivered: 118,
    hardBounced: 1,
    softBounced: 1,
    complained: 0,
    hardBounceRate: 1 / 120,
    complaintRate: 0,
    pausedAt: null,
    pauseReason: null,
    resumedAt: null,
  },
  apiV1: {
    status: 'healthy',
    windowStart: '2026-12-13T00:00:00.000Z',
    sent: 400,
    delivered: 396,
    hardBounced: 2,
    softBounced: 2,
    complained: 0,
    hardBounceRate: 2 / 400,
    complaintRate: 0,
    pausedAt: null,
    pauseReason: null,
    resumedAt: null,
  },
  quotas: {
    warmupDailyCap: 250,
    maxDailyCap: 10000,
    marketingSentToday: 40,
    marketingSentMonth: 1200,
    monthlySendCap: 5000,
    apiDailyCap: 1000,
    apiSentToday: 75,
  },
  provider: {
    mailProvider: 'ses',
    complaintsSupported: true,
    requireVerifiedDomain: true,
    spfInclude: 'amazonses.com',
  },
  domains: [
    {
      id: '11111111-1111-7111-8111-111111111111',
      domain: 'mail.acme.vn',
      status: 'verified',
      isDefault: true,
      effectiveDefault: true,
      spfOk: true,
      dkimOk: true,
      dmarcPresent: true,
      dmarcPolicy: 'none',
    },
  ],
};

describe('EmailDeliverabilityHealthView (#10875)', () => {
  it('renders dual-stream metrics, quotas, SES guidance, and DMARC p=none upgrade tip in vi and en', () => {
    const viHtml = renderWithIntl(
      'vi',
      <EmailDeliverabilityHealthView data={baseHealth} onResume={vi.fn()} resuming={false} resumeError={null} />,
    );
    expect(viHtml).toContain('Sức khỏe gửi thư (7 ngày gần nhất)');
    expect(viHtml).toContain('Email tiếp thị');
    expect(viHtml).toContain('External API (giao dịch)');
    expect(viHtml).toContain('Nhà cung cấp: AWS SES');
    expect(viHtml).toContain('mail.acme.vn');
    expect(viHtml).toContain('p=quarantine');
    expect(viHtml).not.toContain('email-api-guard-paused-banner');

    const enHtml = renderWithIntl(
      'en',
      <EmailDeliverabilityHealthView data={baseHealth} onResume={vi.fn()} resuming={false} resumeError={null} />,
    );
    expect(enHtml).toContain('Deliverability health (7-day rolling)');
    expect(enHtml).toContain('Marketing email');
    expect(enHtml).toContain('External API (transactional)');
    expect(enHtml).toContain('Provider: AWS SES');
    expect(enHtml).toContain('p=quarantine');
  });

  it('renders paused API guard alert banner, SMTP feedback limitation note, and resume trigger when apiV1 is paused', () => {
    const pausedHealth: EmailDeliverabilityHealth = {
      ...baseHealth,
      apiV1: {
        ...baseHealth.apiV1,
        status: 'paused',
        hardBounced: 32,
        hardBounceRate: 0.08,
        pausedAt: '2026-12-20T08:00:00.000Z',
        pauseReason: 'hard_bounce_rate',
      },
      provider: {
        mailProvider: 'smtp',
        complaintsSupported: false,
        requireVerifiedDomain: false,
        spfInclude: null,
      },
      domains: [
        {
          ...baseHealth.domains[0]!,
          dmarcPolicy: 'reject',
        },
      ],
    };

    const html = renderWithIntl(
      'vi',
      <EmailDeliverabilityHealthView data={pausedHealth} onResume={vi.fn()} resuming={false} resumeError={null} />,
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain('data-testid="email-api-guard-paused-banner"');
    expect(html).toContain('Gửi qua External API đang bị tạm dừng bởi cơ chế bảo vệ');
    expect(html).toContain('Mở lại gửi API');
    expect(html).toContain('Nhà cung cấp: Máy chủ gửi thư riêng');
    expect(html).toContain('Nhà cung cấp hiện tại chưa gửi phản hồi khiếu nại spam tự động.');
    // Domain already has DMARC p=reject, so no weak-DMARC upgrade tip should appear.
    expect(html).not.toContain('p=quarantine');
  });

  it('renders Postmark provider badge and Message Stream guidance in vi and en (#11939)', () => {
    const postmarkHealth: EmailDeliverabilityHealth = {
      ...baseHealth,
      provider: {
        mailProvider: 'postmark',
        complaintsSupported: true,
        requireVerifiedDomain: true,
        spfInclude: null,
      },
    };

    const viHtml = renderWithIntl(
      'vi',
      <EmailDeliverabilityHealthView data={postmarkHealth} onResume={vi.fn()} resuming={false} resumeError={null} />,
    );
    expect(viHtml).toContain('Nhà cung cấp: Postmark');
    expect(viHtml).toContain('Message Stream');
    expect(viHtml).not.toContain('Nhà cung cấp hiện tại chưa gửi phản hồi khiếu nại spam tự động.');

    const enHtml = renderWithIntl(
      'en',
      <EmailDeliverabilityHealthView data={postmarkHealth} onResume={vi.fn()} resuming={false} resumeError={null} />,
    );
    expect(enHtml).toContain('Provider: Postmark');
    expect(enHtml).toContain('Message Streams');
  });

  it('renders BYO badge and auth_error alert banner when org BYO provider fails authentication (#11940)', () => {
    const byoAuthErrorHealth: EmailDeliverabilityHealth = {
      ...baseHealth,
      provider: {
        mailProvider: 'resend',
        complaintsSupported: true,
        requireVerifiedDomain: true,
        spfInclude: null,
        byoProvider: {
          provider: 'resend',
          status: 'auth_error',
          webhookConfigured: true,
          lastHealthCheckStatus: 'auth_error',
          lastHealthCheckAt: '2026-12-23T02:00:00.000Z',
          lastErrorCode: 'RESEND_401',
        },
      },
    };
    const viHtml = renderWithIntl(
      'vi',
      <EmailDeliverabilityHealthView data={byoAuthErrorHealth} onResume={vi.fn()} resuming={false} resumeError={null} />,
    );
    expect(viHtml).toContain('data-testid="email-deliverability-byo-badge"');
    expect(viHtml).toContain('Lỗi xác thực BYO');
    expect(viHtml).toContain('data-testid="email-byo-auth-error-banner"');
    expect(viHtml).toContain('RESEND_401');
  });
});

describe('email.api_guard_paused required notification metadata (#10875)', () => {
  it('registers email.api_guard_paused as a non-mutable marketing/email notification in both languages', () => {
    expect(isKnownKind('email.api_guard_paused')).toBe(true);
    expect(notificationApp('email.api_guard_paused')).toBe('marketing');
    expect(notificationKinds(['email'])).not.toContain('email.api_guard_paused');
    expect(notificationTarget({ kind: 'email.api_guard_paused', subjectId: null, detail: { reason: 'hard_bounce_rate' } })).toEqual({
      to: 'email',
    });
    for (const messages of [viMessages, en]) {
      expect(messages.notifications.detail.titles.email_api_guard_paused).toBeTruthy();
      expect(messages.notifications.text.email_api_guard_paused).toBeTruthy();
      expect(messages.notifications.detail.actions.email).toBeTruthy();
    }
  });
});
