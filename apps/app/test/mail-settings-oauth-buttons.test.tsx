// SPDX-License-Identifier: AGPL-3.0-only
// Verifies Ludy Mail OAuth connect buttons never truncate labels and distinguish configured, unconfigured, loading, and error states (#13976, #14094).
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MailProviderStatusView } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';
import { FakeDomNode, createScopedDomHarness } from './fake-dom.ts';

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
  options?: {
    providerStatusLoading?: boolean | undefined;
    providerStatusError?: boolean | undefined;
    onRetryProviderStatus?: (() => void) | undefined;
  },
): string {
  return renderToStaticMarkup(
    <IntlProvider locale={locale} messages={catalog(locale)}>
      <MailOAuthConnectButtons
        providerStatus={providerStatus}
        providerStatusLoading={options?.providerStatusLoading}
        providerStatusError={options?.providerStatusError}
        onRetryProviderStatus={options?.onRetryProviderStatus}
        canManageShared={canManageShared}
        pending={false}
        onStartOAuth={() => undefined}
      />
    </IntlProvider>,
  );
}

describe('MailOAuthConnectButtons (#13976, #14094)', () => {
  const domHarness = createScopedDomHarness();

  afterEach(async () => {
    await domHarness.teardownScopedDom();
  });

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
    expect(html).not.toContain(messages.providerStatusChecking);
    expect(html).not.toContain(messages.providerStatusLoadError);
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
    expect(viHtml).not.toContain(viMessages.providerStatusChecking);
    expect(viHtml).not.toContain(viMessages.providerStatusLoadError);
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

  it('shows checking badge and disables buttons while loading without claiming unconfigured', () => {
    const viMessages = catalog('vi').ludyMail;
    const enMessages = catalog('en').ludyMail;

    for (const options of [undefined, { providerStatusLoading: true }, { providerStatusLoading: true, providerStatusError: true }]) {
      const html = renderButtons(null, 'vi', true, options);
      expect(html).toContain(viMessages.providerStatusChecking);
      expect(html).not.toContain(viMessages.providerNotConfigured);
      expect(html).not.toContain(viMessages.providerStatusLoadError);
      const buttons = html.match(/<button\b[^>]*>/g) ?? [];
      expect(buttons).toHaveLength(2);
      for (const button of buttons) {
        expect(button).toMatch(/\sdisabled=""/);
        expect(button).toContain('aria-busy="true"');
      }
    }

    const enHtml = renderButtons(null, 'en', true, { providerStatusLoading: true });
    expect(enHtml).toContain(enMessages.providerStatusChecking);
    expect(enHtml).not.toContain(enMessages.providerNotConfigured);
  });

  it('shows inline error hint and retry button on load error without claiming unconfigured', () => {
    const viMessages = catalog('vi').ludyMail;
    const enMessages = catalog('en').ludyMail;
    const viHtml = renderButtons(null, 'vi', true, {
      providerStatusError: true,
      onRetryProviderStatus: () => undefined,
    });
    expect(viHtml).toContain(viMessages.providerStatusLoadError);
    expect(viHtml).toContain(viMessages.providerStatusRetry);
    expect(viHtml).toContain('role="alert"');
    expect(viHtml).toContain('data-testid="mail-oauth-provider-status-retry"');
    expect(viHtml).not.toContain(viMessages.providerNotConfigured);
    expect(viHtml).not.toContain(viMessages.providerStatusChecking);
    const oauthButtons = viHtml.match(/<button\b[^>]*data-testid="mail-connect-(?:gmail|outlook)-btn"[^>]*>/g) ?? [];
    expect(oauthButtons).toHaveLength(2);
    for (const button of oauthButtons) {
      expect(button).toMatch(/\sdisabled=""/);
    }

    const enHtml = renderButtons(null, 'en', true, {
      providerStatusError: true,
      onRetryProviderStatus: () => undefined,
    });
    expect(enHtml).toContain(enMessages.providerStatusLoadError);
    expect(enHtml).toContain(enMessages.providerStatusRetry);
    expect(enHtml).not.toContain(enMessages.providerNotConfigured);

    const noRetryHtml = renderButtons(null, 'vi', true, { providerStatusError: true });
    expect(noRetryHtml).toContain(viMessages.providerStatusLoadError);
    expect(noRetryHtml).not.toContain('data-testid="mail-oauth-provider-status-retry"');

    // Stale confirmed data stays usable if a background refetch fails.
    const staleHtml = renderButtons(
      {
        gmailConfigured: true,
        outlookConfigured: false,
        imapSmtpEnabled: true,
        sandboxAvailable: false,
      },
      'vi',
      true,
      { providerStatusError: true, onRetryProviderStatus: () => undefined },
    );
    expect(staleHtml).not.toContain(viMessages.providerStatusLoadError);
    expect(staleHtml).toContain(viMessages.providerNotConfigured);
  });

  it('invokes onRetryProviderStatus when clicking the retry button in error state', async () => {
    const onRetry = vi.fn();
    const body = domHarness.installScopedDom();
    const { createRoot } = await import('react-dom/client');
    const container = new FakeDomNode(1, 'div');
    body.appendChild(container);
    const root = createRoot(container as unknown as Element);
    domHarness.setMountedRoot(root);

    await act(async () => {
      root.render(
        <IntlProvider locale="vi" messages={catalog('vi')}>
          <MailOAuthConnectButtons
            providerStatus={null}
            providerStatusLoading={false}
            providerStatusError={true}
            onRetryProviderStatus={onRetry}
            canManageShared={true}
            pending={false}
            onStartOAuth={() => undefined}
          />
        </IntlProvider>,
      );
    });

    const gmailBtn = container.querySelector('[data-testid="mail-connect-gmail-btn"]');
    const outlookBtn = container.querySelector('[data-testid="mail-connect-outlook-btn"]');
    const retryBtn = container.querySelector('[data-testid="mail-oauth-provider-status-retry"]');
    expect(gmailBtn?.disabled).toBe(true);
    expect(outlookBtn?.disabled).toBe(true);
    expect(retryBtn).not.toBeNull();
    expect(retryBtn?.disabled).toBe(false);

    await act(async () => {
      retryBtn?.dispatchEvent({ type: 'click', button: 0, bubbles: true, cancelable: true });
    });

    expect(onRetry).toHaveBeenCalledTimes(1);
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
