// SPDX-License-Identifier: AGPL-3.0-only
// Reconnecting a mailbox whose password or sign-in expired (#13945): who may do it, what is sent, and what the notice and form say.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it, vi } from 'vitest';
import { zMailConnectImapInput, type MailMailboxView } from '@ludy/kernel-contract';
import { catalog } from '../src/i18n/runtime.ts';

vi.mock('../src/lib/api.ts', () => ({
  client: { mail: { mailboxConnectImap: vi.fn() } },
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  orpc: { mail: { mailboxList: { key: () => ['mail.mailboxList'] } } },
  queryClient: { invalidateQueries: vi.fn() },
}));

const { MailReconnectNotice, MailboxReconnectForm, canReconnectMailbox, imapReconnectInput } = await import(
  '../src/components/mail/mail-reconnect.tsx'
);

const MAILBOX: MailMailboxView = {
  id: '11111111-1111-4111-8111-111111111111',
  scope: 'shared',
  ownerUserId: null,
  provider: 'imap_smtp',
  emailAddress: 'sales@example.com',
  displayName: 'Sales',
  signatureMarkdown: 'Regards,\nSales',
  status: 'needs_reauth',
  lastSyncedAt: null,
  autoAiTriageEnabled: false,
  imapHost: 'imap.example.com',
  imapPort: 993,
  smtpHost: 'smtp.example.com',
  smtpPort: 465,
  callerRole: 'manager',
  createdAt: '2026-12-29T00:00:00.000Z',
  updatedAt: '2026-12-29T00:00:00.000Z',
};
const ALL_PROVIDERS = { gmailConfigured: true, outlookConfigured: true, imapSmtpEnabled: true, sandboxAvailable: false };

function render(node: ReactNode, locale: 'vi' | 'en' = 'vi'): string {
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <IntlProvider locale={locale} messages={catalog(locale)}>
        {node}
      </IntlProvider>
    </QueryClientProvider>,
  );
}

function renderForm(patch: Partial<MailMailboxView>, providers = ALL_PROVIDERS): string {
  return render(
    <MailboxReconnectForm
      mailbox={{ ...MAILBOX, ...patch }}
      providerStatus={providers}
      oauthPending={false}
      onStartOAuth={() => undefined}
      onReconnected={() => undefined}
      onCancel={() => undefined}
    />,
  );
}

describe('reconnecting a mailbox (#13945)', () => {
  it('is offered only to people the server lets connect that mailbox again', () => {
    const can = (patch: Partial<MailMailboxView>, admin = false, member = true) =>
      canReconnectMailbox({ ...MAILBOX, ...patch }, admin, member);
    // IMAP/SMTP: the owner of a private mailbox, an org owner or admin for a shared one.
    expect(can({ scope: 'private', callerRole: 'owner' })).toBe(true);
    expect(can({}, true)).toBe(true);
    expect(can({ callerRole: 'manager' })).toBe(false);
    // Google and Microsoft: an org owner or admin only, for a private mailbox too.
    for (const provider of ['gmail', 'outlook'] as const) {
      expect(can({ provider, scope: 'private', callerRole: 'owner' })).toBe(false);
      expect(can({ provider, scope: 'private', callerRole: 'owner' }, true)).toBe(true);
      expect(can({ provider }, true)).toBe(true);
    }
    expect(can({ scope: 'private', callerRole: 'owner' }, false, false)).toBe(false);
    expect(can({ provider: 'hosted_jmap' }, true)).toBe(false);
    for (const status of ['active', 'suspended', 'disconnecting', 'disconnected'] as const) {
      expect(can({ status }, true)).toBe(false);
    }
  });

  it('sends the saved servers, scope and sender name, omits a blank username to keep the sealed one, and leaves signature and triage alone', () => {
    const input = imapReconnectInput(MAILBOX, { username: ' ', password: ' secret ' });
    expect(input).toEqual({
      scope: 'shared',
      emailAddress: 'sales@example.com',
      displayName: 'Sales',
      imapHost: 'imap.example.com',
      imapPort: 993,
      smtpHost: 'smtp.example.com',
      smtpPort: 465,
      password: ' secret ',
    });
    expect(zMailConnectImapInput.safeParse(input).success).toBe(true);
    expect(imapReconnectInput({ ...MAILBOX, smtpPort: 587 }, { username: 'sales', password: 'x' })).toMatchObject({
      smtpPort: 587,
      username: 'sales',
    });
  });

  it('shows the notice only while a new sign-in is needed, and says who to ask without the right to reconnect', () => {
    const m = catalog('vi').ludyMail;
    const notice = (status: MailMailboxView['status'], canReconnect: boolean, scope: MailMailboxView['scope'] = 'shared') =>
      render(
        <MailReconnectNotice
          mailbox={{ emailAddress: MAILBOX.emailAddress, scope, status }}
          canReconnect={canReconnect}
          onReconnect={() => undefined}
        />,
      );
    expect(notice('active', true)).toBe('');
    expect(notice('needs_reauth', true)).toContain('mail-reconnect-notice-btn');
    expect(notice('needs_reauth', true)).toContain('sales@example.com');
    expect(notice('needs_reauth', true)).not.toContain(m.reconnectAskAdmin);
    expect(notice('needs_reauth', false)).toContain(m.reconnectAskAdmin);
    expect(notice('needs_reauth', false)).not.toContain('mail-reconnect-notice-btn');
    // No admin can reconnect someone else's private mailbox, so its owner is told to ask for the role.
    expect(notice('needs_reauth', false, 'private')).toContain(m.reconnectAskRole);
  });

  it('asks for a password only for IMAP/SMTP, and names the address to sign in with otherwise', () => {
    const m = catalog('vi').ludyMail;
    const imap = renderForm({});
    expect(imap).toContain('type="password"');
    expect(imap).toContain('imap.example.com');
    expect(imap).toContain(m.reconnectUsernamePlaceholder);
    const gmail = renderForm({ provider: 'gmail' });
    expect(gmail).not.toContain('type="password"');
    expect(gmail).toContain('sales@example.com');
    expect(gmail).toContain(m.reconnectGoogleBtn);
    expect(renderForm({ provider: 'outlook' })).toContain(m.reconnectMicrosoftBtn);
    expect(renderForm({ provider: 'outlook' }, { ...ALL_PROVIDERS, outlookConfigured: false })).toContain(m.providerNotConfigured);
  });
});
