// SPDX-License-Identifier: AGPL-3.0-only
// UI & i18n tests for the per-org BYO Email Provider Settings card (#11940, Wave C5b).
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { EmailProviderGetResult } from '@ludy/kernel-contract';
import { I18nProvider } from '../src/i18n/provider.tsx';
import { catalog, setActiveLocale } from '../src/i18n/runtime.ts';
import { en } from '../src/i18n/messages/en.ts';
import { vi as viMessages } from '../src/i18n/messages/vi.ts';

vi.mock('../src/lib/api.ts', () => ({
  orpc: {},
  queryClient: { invalidateQueries: vi.fn() },
  errorMessage: (e: unknown) => String(e),
  isStepUpRequired: () => false,
}));

const { EmailProviderSettingsView } = await import('../src/components/email-provider-settings-card.tsx');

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

const platformDefaultData: EmailProviderGetResult = {
  mode: 'platform',
  platformProvider: 'resend',
  canManage: true,
  account: null,
};

const connectedSesData: EmailProviderGetResult = {
  mode: 'byo',
  platformProvider: 'resend',
  canManage: true,
  account: {
    id: '22222222-2222-7222-8222-222222222222',
    provider: 'ses',
    status: 'active',
    webhookPath: '/webhooks/mail/org/ses/0123456789abcdef0123456789abcdef',
    webhookUrl: 'https://api.ludy.test/webhooks/mail/org/ses/0123456789abcdef0123456789abcdef',
    webhookConfigured: true,
    maskedKeyHint: '••••WXYZ',
    sesRegion: 'ap-southeast-1',
    sesConfigurationSet: 'ludy-prod',
    sesSnsTopicArn: 'arn:aws:sns:ap-southeast-1:123456789012:ludy-ses-events',
    postmarkMessageStream: null,
    postmarkBroadcastStream: null,
    postmarkWebhookSecretHeader: null,
    lastHealthCheckAt: '2026-12-23T02:00:00.000Z',
    lastHealthCheckStatus: 'ok',
    lastErrorCode: null,
    lastErrorAt: null,
    createdAt: '2026-12-23T01:00:00.000Z',
    updatedAt: '2026-12-23T02:00:00.000Z',
  },
};

function collectKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const keys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      keys.push(...collectKeys(v as Record<string, unknown>, path));
    } else {
      keys.push(path);
    }
  }
  return keys.sort();
}

describe('EmailProviderSettingsView (#11940)', () => {
  it('renders zero-setup platform default with opt-in BYO button for owners in vi and en', () => {
    const viHtml = renderWithIntl(
      'vi',
      <EmailProviderSettingsView
        data={platformDefaultData}
        saving={false}
        testing={false}
        disconnecting={false}
        saveError={null}
        testError={null}
        disconnectError={null}
        onSave={vi.fn()}
        onTest={vi.fn()}
        onDisconnect={vi.fn()}
      />,
    );
    expect(viHtml).toContain('Nhà cung cấp gửi email riêng (BYO)');
    expect(viHtml).toContain('Mặc định Ludy');
    expect(viHtml).toContain('Kết nối nhà cung cấp riêng');
    expect(viHtml).toContain('data-testid="email-provider-connect-btn"');

    const enHtml = renderWithIntl(
      'en',
      <EmailProviderSettingsView
        data={platformDefaultData}
        saving={false}
        testing={false}
        disconnecting={false}
        saveError={null}
        testError={null}
        disconnectError={null}
        onSave={vi.fn()}
        onTest={vi.fn()}
        onDisconnect={vi.fn()}
      />,
    );
    expect(enHtml).toContain('Email sending provider (BYO)');
    expect(enHtml).toContain('Ludy default');
    expect(enHtml).toContain('Connect own provider');
  });

  it('renders connected BYO account with masked key hint, copyable webhook URL, and owner actions', () => {
    const html = renderWithIntl(
      'vi',
      <EmailProviderSettingsView
        data={connectedSesData}
        saving={false}
        testing={false}
        disconnecting={false}
        saveError={null}
        testError={null}
        disconnectError={null}
        onSave={vi.fn()}
        onTest={vi.fn()}
        onDisconnect={vi.fn()}
      />,
    );
    expect(html).toContain('Tài khoản riêng: Amazon SES');
    expect(html).toContain('••••WXYZ');
    expect(html).toContain('https://api.ludy.test/webhooks/mail/org/ses/0123456789abcdef0123456789abcdef');
    expect(html).toContain('ap-southeast-1');
    expect(html).toContain('data-testid="email-provider-test-btn"');
    expect(html).toContain('data-testid="email-provider-disconnect-btn"');
    expect(html).not.toContain('email-provider-auth-error-alert');
  });

  it('renders role=alert banner when BYO provider is in auth_error and read-only note for admins', () => {
    const authErrorAdmin: EmailProviderGetResult = {
      ...connectedSesData,
      canManage: false,
      account: {
        ...connectedSesData.account!,
        status: 'auth_error',
        lastErrorCode: 'SES_403',
        lastErrorAt: '2026-12-23T03:00:00.000Z',
      },
    };
    const html = renderWithIntl(
      'vi',
      <EmailProviderSettingsView
        data={authErrorAdmin}
        saving={false}
        testing={false}
        disconnecting={false}
        saveError={null}
        testError={null}
        disconnectError={null}
        onSave={vi.fn()}
        onTest={vi.fn()}
        onDisconnect={vi.fn()}
      />,
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain('data-testid="email-provider-auth-error-alert"');
    expect(html).toContain('SES_403');
    expect(html).toContain('data-testid="email-provider-owner-only-note"');
    expect(html).not.toContain('data-testid="email-provider-test-btn"');
    expect(html).not.toContain('data-testid="email-provider-disconnect-btn"');
  });

  it('renders write-only password inputs in editor mode with zero secret prefill', () => {
    const html = renderWithIntl(
      'en',
      <EmailProviderSettingsView
        data={platformDefaultData}
        saving={false}
        testing={false}
        disconnecting={false}
        saveError={null}
        testError={null}
        disconnectError={null}
        onSave={vi.fn()}
        onTest={vi.fn()}
        onDisconnect={vi.fn()}
        initialEditing
      />,
    );
    expect(html).toContain('data-testid="email-provider-form"');
    expect(html).toContain('type="password"');
    expect(html).toContain('autocomplete="off"');
    expect(html).toContain('Resend');
    expect(html).toContain('Amazon SES');
    expect(html).toContain('Postmark');
  });

  it('keeps 1:1 EN/VI i18n keys under email.provider', () => {
    const enKeys = collectKeys(en.email.provider as unknown as Record<string, unknown>);
    const viKeys = collectKeys(viMessages.email.provider as unknown as Record<string, unknown>);
    expect(viKeys).toEqual(enKeys);
    expect(enKeys.length).toBeGreaterThan(40);
  });
});
