// SPDX-License-Identifier: AGPL-3.0-only
// The servers filled in when a mailbox is connected by password (#14009).
import { describe, expect, it } from 'vitest';
import { zMailConnectImapInput } from '@ludy/kernel-contract';
import {
  MAIL_SERVER_PRESETS,
  resolveMailServerForm,
  type MailServerFormEdits,
} from '../src/components/mail/mail-server-presets.ts';
import { catalog } from '../src/i18n/runtime.ts';

const at = (domain: string, name = 'an') => `${name}@${domain}`;
const resolve = (edits: Partial<MailServerFormEdits>) =>
  resolveMailServerForm({
    email: '',
    presetId: null,
    imapHost: null,
    smtpHost: null,
    smtpPort: null,
    username: null,
    ...edits,
  });

describe('mail server presets (#14009)', () => {
  it('recognises a well-known address and fills in its servers', () => {
    expect(resolve({ email: ` ${at('Yahoo.com')} ` })).toMatchObject({
      preset: { id: 'yahoo' },
      imapHost: 'imap.mail.yahoo.com',
      smtpHost: 'smtp.mail.yahoo.com',
      smtpPort: 465,
      username: at('Yahoo.com'),
    });
    expect(resolve({ email: at('icloud.com') })).toMatchObject({ imapHost: 'imap.mail.me.com', smtpPort: 587 });
  });

  it('fills nothing for a company domain until a provider is chosen', () => {
    for (const email of ['', 'an', 'an@', 'an@example.com']) {
      expect(resolve({ email })).toMatchObject({ preset: { id: 'other' }, imapHost: '', smtpHost: '', smtpPort: 587 });
    }
    expect(resolve({ email: 'an@example.com', presetId: 'hosting' })).toMatchObject({
      imapHost: 'mail.example.com',
      smtpHost: 'mail.example.com',
      smtpPort: 465,
    });
    expect(resolve({ email: 'an@', presetId: 'hosting' }).imapHost).toBe('');
    expect(resolve({ email: 'an@example.com', presetId: 'zoho_business' }).imapHost).toBe('imappro.zoho.com');
  });

  it('keeps what the person typed or chose when the address changes', () => {
    const edits = { imapHost: 'imap.example.net', smtpHost: '', smtpPort: 587 as const, username: 'ketoan' };
    expect(resolve({ email: at('gmail.com'), ...edits })).toMatchObject(edits);
    expect(resolve({ email: at('gmail.com'), presetId: 'other' })).toMatchObject({ preset: { id: 'other' }, imapHost: '' });
  });

  it('uses the address as the user name, and only its first part for a Yandex address', () => {
    expect(resolve({ email: 'ketoan@example.com' }).username).toBe('ketoan@example.com');
    expect(resolve({ email: at('yandex.com', 'an.nguyen') }).username).toBe('an.nguyen');
    expect(resolve({ email: 'an@example.com', presetId: 'yandex' }).username).toBe('an@example.com');
  });

  it('does not offer a password sign-in to Microsoft', () => {
    expect(resolve({ email: at('hotmail.com') })).toMatchObject({ preset: { id: 'microsoft' }, passwordAccepted: false });
    expect(resolve({ email: at('hotmail.com'), presetId: 'other' }).passwordAccepted).toBe(true);
  });

  it('uses the servers the help page of each service gives', () => {
    const servers = MAIL_SERVER_PRESETS.flatMap(({ id, servers: s }) => (s ? [[id, s.imapHost, s.smtpHost, s.smtpPort]] : []));
    expect(servers).toEqual([
      ['gmail', 'imap.gmail.com', 'smtp.gmail.com', 465],
      ['zoho_business', 'imappro.zoho.com', 'smtppro.zoho.com', 465],
      ['zoho_personal', 'imap.zoho.com', 'smtp.zoho.com', 465],
      ['yandex', 'imap.yandex.com', 'smtp.yandex.com', 465],
      ['yahoo', 'imap.mail.yahoo.com', 'smtp.mail.yahoo.com', 465],
      ['icloud', 'imap.mail.me.com', 'smtp.mail.me.com', 587],
    ]);
  });

  it('gives servers the connect command accepts, and a text for every choice in both languages', () => {
    for (const preset of MAIL_SERVER_PRESETS) {
      for (const locale of ['vi', 'en'] as const) {
        const messages: Record<string, unknown> = catalog(locale).ludyMail;
        expect(messages[preset.hintKey]).toEqual(expect.any(String));
        if ('key' in preset.label) expect(messages[preset.label.key]).toEqual(expect.any(String));
      }
      if (!preset.servers) continue;
      const input = {
        scope: 'private',
        emailAddress: 'an@example.com',
        displayName: 'An',
        imapPort: 993,
        username: 'an@example.com',
        password: 'x',
        ...preset.servers,
      };
      expect(zMailConnectImapInput.safeParse(input).success).toBe(true);
    }
  });
});
