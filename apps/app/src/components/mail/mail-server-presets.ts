// SPDX-License-Identifier: AGPL-3.0-only
// Servers of well-known email services for connecting a mailbox by password (#14009). Hosts, ports and password rules
// come from each service's own help page, read on 2026-12-30.

export type MailServerPresetId =
  | 'other'
  | 'hosting'
  | 'gmail'
  | 'zoho_business'
  | 'zoho_personal'
  | 'yandex'
  | 'yahoo'
  | 'icloud'
  | 'microsoft';

/** What the form says about the password. */
export type MailServerPresetHintKey =
  | 'serverHintOther'
  | 'serverHintHosting'
  | 'serverHintAppPassword'
  | 'serverHintZoho'
  | 'serverHintMicrosoft';

interface MailServerPreset {
  id: MailServerPresetId;
  /** A product name, or the catalog key of a label that needs translating. */
  label: { name: string } | { key: 'serverPresetOther' | 'serverPresetHosting' | 'serverPresetZohoBusiness' };
  hintKey: MailServerPresetHintKey;
  /** The service's own page about signing in from another app. */
  helpUrl?: string;
  /** Addresses that are always at this service. A company domain never tells where its email is. */
  domains?: readonly string[];
  servers?: { imapHost: string; smtpHost: string; smtpPort: 465 | 587 };
}

export const MAIL_SERVER_PRESETS: readonly MailServerPreset[] = [
  { id: 'other', label: { key: 'serverPresetOther' }, hintKey: 'serverHintOther' },
  // cPanel's default is mail.<domain>: https://docs.cpanel.net/cpanel/email/set-up-mail-client/
  { id: 'hosting', label: { key: 'serverPresetHosting' }, hintKey: 'serverHintHosting' },
  {
    id: 'gmail',
    label: { name: 'Gmail / Google Workspace' },
    hintKey: 'serverHintAppPassword',
    helpUrl: 'https://support.google.com/accounts/answer/185833',
    domains: ['gmail.com', 'googlemail.com'],
    servers: { imapHost: 'imap.gmail.com', smtpHost: 'smtp.gmail.com', smtpPort: 465 },
  },
  {
    id: 'zoho_business',
    label: { key: 'serverPresetZohoBusiness' },
    hintKey: 'serverHintZoho',
    helpUrl: 'https://www.zoho.com/mail/help/imap-access.html',
    servers: { imapHost: 'imappro.zoho.com', smtpHost: 'smtppro.zoho.com', smtpPort: 465 },
  },
  {
    id: 'zoho_personal',
    label: { name: 'Zoho Mail (@zoho.com)' },
    hintKey: 'serverHintZoho',
    helpUrl: 'https://www.zoho.com/mail/help/imap-access.html',
    domains: ['zoho.com'],
    servers: { imapHost: 'imap.zoho.com', smtpHost: 'smtp.zoho.com', smtpPort: 465 },
  },
  {
    id: 'yandex',
    label: { name: 'Yandex Mail' },
    hintKey: 'serverHintAppPassword',
    helpUrl: 'https://yandex.com/support/mail/mail-clients/others.html',
    domains: ['yandex.com', 'yandex.ru', 'ya.ru'],
    servers: { imapHost: 'imap.yandex.com', smtpHost: 'smtp.yandex.com', smtpPort: 465 },
  },
  {
    id: 'yahoo',
    label: { name: 'Yahoo Mail' },
    hintKey: 'serverHintAppPassword',
    helpUrl: 'https://help.yahoo.com/kb/SLN4075.html',
    domains: ['yahoo.com', 'yahoo.com.vn', 'ymail.com'],
    servers: { imapHost: 'imap.mail.yahoo.com', smtpHost: 'smtp.mail.yahoo.com', smtpPort: 465 },
  },
  {
    id: 'icloud',
    label: { name: 'iCloud Mail' },
    hintKey: 'serverHintAppPassword',
    helpUrl: 'https://support.apple.com/en-us/102654',
    domains: ['icloud.com', 'me.com', 'mac.com'],
    servers: { imapHost: 'imap.mail.me.com', smtpHost: 'smtp.mail.me.com', smtpPort: 587 },
  },
  {
    id: 'microsoft',
    label: { name: 'Outlook / Microsoft 365' },
    hintKey: 'serverHintMicrosoft',
    domains: ['outlook.com', 'hotmail.com', 'live.com', 'msn.com'],
  },
];

/** What the person typed or chose. `null` means untouched, so the value follows the address and the provider. */
export interface MailServerFormEdits {
  email: string;
  presetId: MailServerPresetId | null;
  imapHost: string | null;
  smtpHost: string | null;
  smtpPort: 465 | 587 | null;
  username: string | null;
}

export interface MailServerFormValues {
  preset: MailServerPreset;
  imapHost: string;
  smtpHost: string;
  smtpPort: 465 | 587;
  username: string;
  /** Microsoft takes no password from other apps, so the form cannot connect it. */
  passwordAccepted: boolean;
}

function domainOf(email: string): string {
  const at = email.lastIndexOf('@');
  return at > 0 ? email.slice(at + 1).trim().toLowerCase() : '';
}

export function resolveMailServerForm(edits: MailServerFormEdits): MailServerFormValues {
  const email = edits.email.trim();
  const domain = domainOf(email);
  const preset =
    MAIL_SERVER_PRESETS.find((p) =>
      edits.presetId === null ? Boolean(domain) && p.domains?.includes(domain) : p.id === edits.presetId,
    ) ?? MAIL_SERVER_PRESETS[0]!;
  const hostingHost = preset.id === 'hosting' && domain.includes('.') ? `mail.${domain}` : '';
  // Yandex signs its own addresses in by the part before the @; every other service here takes the whole address.
  const username =
    preset.id === 'yandex' && preset.domains?.includes(domain) ? email.slice(0, email.lastIndexOf('@')) : email;
  return {
    preset,
    imapHost: edits.imapHost ?? preset.servers?.imapHost ?? hostingHost,
    smtpHost: edits.smtpHost ?? preset.servers?.smtpHost ?? hostingHost,
    smtpPort: edits.smtpPort ?? preset.servers?.smtpPort ?? (preset.id === 'hosting' ? 465 : 587),
    username: edits.username ?? username,
    passwordAccepted: preset.id !== 'microsoft',
  };
}
