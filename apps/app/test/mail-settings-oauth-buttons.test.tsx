// SPDX-License-Identifier: AGPL-3.0-only
// Verifies Ludy Mail OAuth connect buttons never truncate labels when configured or unconfigured (#13976).
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import type { MailProviderStatusView } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

vi.mock('../src/lib/api.ts', () => ({
  client: { mail: {} },
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  orpc: { mail: { mailboxList: { key: () => ['mail.mailboxList'] }, mailboxMembers: { queryOptions: () => ({ queryKey: [] }), queryKey: () => [] } } },
  queryClient: { invalidateQueries: vi.fn() },
}));

const { MailOAuthConnectButtons } = await import('../src/components/mail/mail-settings-dialog.tsx');

function renderButtons(
  providerStatus: MailProviderStatusView | null,
  locale: 'vi' | 'en' = 'vi',
  canManageShared = true,
): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)}>
      <MailOAuthConnectButtons
        providerStatus={providerStatus}
        canManageShared={canManageShared}
        pending={false}
        onStartOAuth={() => undefined}
      />
    </IntlProvider>,
  );
}

describe('MailOAuthConnectButtons (#13976)', () => {
  it('renders full Vietnamese labels and stacked wrapping badges when unconfigured', () => {
    const messages = catalog('vi').ludyMail;
    const html = renderButtons({
      gmailConfigured: false,
      outlookConfigured: false,
      imapSmtpEnabled: true,
      sandboxAvailable: false,
    });
    expect(html).toContain(messages.connectGmail);
    expect(html).toContain(messages.connectOutlook);
    expect(html).toContain(messages.providerNotConfigured);
    // Label spans must never truncate or force horizontal nowrap clipping at 1440px or 375px.
    expect(html).not.toContain('truncate');
    expect(html).toContain('grid-cols-1');
    expect(html).toContain('sm:grid-cols-2');
    expect(html).toContain('flex-col');
    expect(html).toContain('items-start');
    expect(html).toContain('whitespace-normal');
    expect(html).toContain('h-auto');
    expect(html).toContain('max-md:min-h-11');
    expect(html).toContain('min-w-0');
    expect(html).toContain('w-full');
    expect(html).toContain('max-w-full');
  });

  it('omits the unconfigured badge and keeps full labels when providers are configured', () => {
    const viMessages = catalog('vi').ludyMail;
    const viHtml = renderButtons({
      gmailConfigured: true,
      outlookConfigured: true,
      imapSmtpEnabled: true,
      sandboxAvailable: false,
    });
    expect(viHtml).toContain(viMessages.connectGmail);
    expect(viHtml).toContain(viMessages.connectOutlook);
    expect(viHtml).not.toContain(viMessages.providerNotConfigured);
    expect(viHtml).not.toContain('truncate');

    const enMessages = catalog('en').ludyMail;
    const enHtml = renderButtons(
      {
        gmailConfigured: false,
        outlookConfigured: true,
        imapSmtpEnabled: true,
        sandboxAvailable: false,
      },
      'en',
    );
    expect(enHtml).toContain(enMessages.connectGmail);
    expect(enHtml).toContain(enMessages.connectOutlook);
    expect(enHtml).toContain(enMessages.providerNotConfigured);
  });

  it('disables both buttons for non-admins even when providers are configured', () => {
    const html = renderButtons(
      {
        gmailConfigured: true,
        outlookConfigured: true,
        imapSmtpEnabled: true,
        sandboxAvailable: false,
      },
      'vi',
      false,
    );
    const buttons = html.match(/<button\b[^>]*>/g) ?? [];
    expect(buttons).toHaveLength(2);
    for (const button of buttons) {
      expect(button).toMatch(/\sdisabled=""/);
    }
  });
});
