// SPDX-License-Identifier: AGPL-3.0-only
// Mailbox settings in Ludy Mail (#13645): who may edit them, what a save sends, and the form's labels in both languages.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { IntlProvider } from 'use-intl';
import { describe, expect, it } from 'vitest';
import { zMailMailboxUpdateInput, type MailMailboxView } from '@ludy/kernel-contract';
import {
  MailboxPreferencesForm,
  canEditMailboxPreferences,
  mailboxPreferenceChanges,
} from '../src/components/mail/mail-mailbox-preferences.tsx';
import { catalog } from '../src/i18n/runtime.ts';

const MAILBOX: MailMailboxView = {
  id: '11111111-1111-4111-8111-111111111111',
  scope: 'shared',
  ownerUserId: null,
  provider: 'gmail',
  emailAddress: 'sales@example.com',
  displayName: 'Sales',
  signatureMarkdown: 'Regards,\nSales',
  status: 'active',
  lastSyncedAt: null,
  autoAiTriageEnabled: true,
  imapHost: null,
  imapPort: null,
  smtpHost: null,
  smtpPort: null,
  callerRole: 'manager',
  createdAt: '2026-12-29T00:00:00.000Z',
  updatedAt: '2026-12-29T00:00:00.000Z',
};
const UNCHANGED = { displayName: 'Sales', signature: 'Regards,\nSales', autoTriage: true };

describe('mailbox settings (#13645)', () => {
  it('opens to the same people as mail.mailbox.update', () => {
    const can = (patch: Partial<MailMailboxView>, admin = false, member = true) =>
      canEditMailboxPreferences({ ...MAILBOX, ...patch }, admin, member);
    expect(can({ scope: 'private', callerRole: 'owner' })).toBe(true);
    expect(can({ callerRole: 'manager' })).toBe(true);
    expect(can({ callerRole: 'org_admin' }, true)).toBe(true);
    expect(can({ callerRole: 'sender' })).toBe(false);
    expect(can({ callerRole: 'viewer' })).toBe(false);
    // An org viewer never can, even with a manager row left from an earlier role.
    expect(can({ callerRole: 'manager' }, false, false)).toBe(false);
    expect(can({ status: 'needs_reauth' })).toBe(true);
    expect(can({ status: 'disconnecting' })).toBe(false);
    expect(can({ status: 'disconnected' })).toBe(false);
  });

  it('sends only the settings that changed', () => {
    expect(mailboxPreferenceChanges(MAILBOX, UNCHANGED)).toBeNull();
    expect(mailboxPreferenceChanges(MAILBOX, { ...UNCHANGED, displayName: ' Sales ' })).toBeNull();
    expect(mailboxPreferenceChanges(MAILBOX, { ...UNCHANGED, signature: '' })).toEqual({ mailboxId: MAILBOX.id, signatureMarkdown: '' });
    expect(mailboxPreferenceChanges(MAILBOX, { ...UNCHANGED, displayName: 'Team', autoTriage: false })).toEqual({
      mailboxId: MAILBOX.id,
      displayName: 'Team',
      autoAiTriageEnabled: false,
    });
  });

  it('refuses an update with no setting, a blank name or a signature over 4,000 characters', () => {
    const ok = (patch: object) => zMailMailboxUpdateInput.safeParse({ mailboxId: MAILBOX.id, ...patch }).success;
    expect(ok({})).toBe(false);
    expect(ok({ displayName: '  ' })).toBe(false);
    expect(ok({ signatureMarkdown: 'x'.repeat(4001) })).toBe(false);
    expect(ok({ signatureMarkdown: '' })).toBe(true);
    expect(ok({ autoAiTriageEnabled: false })).toBe(true);
  });

  it.each(['vi', 'en'] as const)('labels every field and says the shared signature is common to all (%s)', (locale) => {
    const messages = catalog(locale);
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <IntlProvider locale={locale} messages={messages}>
          <MailboxPreferencesForm mailbox={MAILBOX} onSaved={() => undefined} onCancel={() => undefined} />
        </IntlProvider>
      </QueryClientProvider>,
    );
    const m = messages.ludyMail;
    for (const text of [m.prefsNameLabel, m.prefsSignatureLabel, m.prefsSignatureSharedHint, m.prefsTriageLabel, m.prefsSaveBtn]) {
      expect(html).toContain(text);
    }
    expect(html).toContain('Regards,\nSales');
    expect(html).not.toContain('{gm}');
  });
});
