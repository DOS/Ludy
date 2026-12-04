// The invite email (issue #129). Sent by the API right after kernel.member.invite.create commits, because only that
// response holds the raw token: the database keeps its SHA-256, and the outbox payload is stored as plain JSON, so a
// worker could never build the link. The trade-off: delivery is synchronous with a few retries inside the request,
// not a durable job. If every attempt fails the failure is logged (error codes only) and the answer is unchanged:
// the inviter always sees the one-time link and can pass it on, and a new invite for the same email replaces the old
// one and sends a new mail.
//
// The mail is the same whether or not the email has an account, and says nothing about one.
import type { EmailBlock, EmailTemplateLocale } from '@ludy/kernel-contract';
import { builtinTemplateFor, renderEmailTemplate } from '@ludy/mod-email';
import { deliver, type DeliverOptions, type DeliveryResult, type MailProvider, type OutboundMail } from './mail.ts';
import { DEFAULT_BRAND_NAME } from './config.ts';

export type InviteRole = 'admin' | 'member' | 'viewer';

const ROLE_LABEL: Record<InviteRole, string> = { admin: 'quản trị', member: 'thành viên', viewer: 'chỉ xem' };
const ROLE_LABEL_EN: Record<InviteRole, string> = { admin: 'admin', member: 'member', viewer: 'viewer' };

export interface InviteTemplateOverride {
  locale: EmailTemplateLocale;
  subject: string;
  preheader: string;
  blocks: EmailBlock[];
}

export interface InviteMailInput {
  to: string;
  orgName: string;
  inviterName: string | null;
  inviterEmail: string;
  role: InviteRole;
  expiresAt: string;
  // The accept path from the command (`/-/invite#<token>`), joined to PUBLIC_URL here.
  acceptPath: string;
  // The Message-ID of the invite's mail_message row (#538), so the mail and its row name the same message.
  messageId?: string;
  // The row's bounce token (#539): with INBOUND_DOMAIN set, the Return-Path is bounce+<token>@INBOUND_DOMAIN.
  bounceToken?: string | null;
  // Optional published org template override (#541, Email E4) when the Email module is active.
  template?: InviteTemplateOverride;
}

export type SendInviteMail = (invite: InviteMailInput) => Promise<DeliveryResult>;

// Operator configuration only (plan §7.7): the link never takes its host from the request.
export function acceptUrl(publicUrl: string, acceptPath: string): string {
  return `${publicUrl.replace(/\/+$/, '')}${acceptPath}`;
}

// Names come from users (org name, display name): one line, no control characters, bounded.
function oneLine(value: string, max = 120): string {
  // Control, line separator and format characters (bidi overrides could reorder a subject among them).
  const flat = value
    .replace(/\p{Cf}+/gu, '')
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

const EXPIRY_PARTS = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Ho_Chi_Minh',
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

// "10:00 ngày 23/10/2026 (giờ Việt Nam)", the same on every ICU build.
export function formatExpiry(iso: string, locale: EmailTemplateLocale = 'vi'): string {
  const parts = Object.fromEntries(EXPIRY_PARTS.formatToParts(new Date(iso)).map((p) => [p.type, p.value]));
  if (locale === 'en') {
    return `${parts.hour}:${parts.minute} on ${parts.day}/${parts.month}/${parts.year} (Vietnam time)`;
  }
  return `${parts.hour}:${parts.minute} ngày ${parts.day}/${parts.month}/${parts.year} (giờ Việt Nam)`;
}

// brand: the product name users see (BRAND_NAME, #1040).
export function inviteMail(input: InviteMailInput, publicUrl: string, brand = DEFAULT_BRAND_NAME): OutboundMail {
  const url = acceptUrl(publicUrl, input.acceptPath);
  const org = oneLine(input.orgName);
  const inviterEmail = oneLine(input.inviterEmail, 320);
  const inviter = input.inviterName ? `${oneLine(input.inviterName)} (${inviterEmail})` : inviterEmail;
  const tpl = input.template ?? builtinTemplateFor('kernel.member.invite', 'vi');
  const role = tpl.locale === 'en' ? ROLE_LABEL_EN[input.role] : ROLE_LABEL[input.role];
  const expires = formatExpiry(input.expiresAt, tpl.locale);
  const rendered = renderEmailTemplate(
    {
      kind: 'transactional',
      locale: tpl.locale,
      subject: tpl.subject,
      preheader: tpl.preheader,
      blocks: tpl.blocks,
    },
    {
      org_name: org,
      brand_name: brand,
      inviter,
      role_label: role,
      accept_url: url,
      recipient_email: input.to,
      expires_at: expires,
    },
  );
  return {
    to: input.to,
    subject: rendered.subject,
    text: rendered.text,
    html: rendered.html,
    ...(input.messageId ? { messageId: input.messageId } : {}),
  };
}

// The Return-Path of a mail with this bounce token (#539), or nothing without an inbound domain to receive reports.
export function bounceAddress(token: string | null | undefined, inboundDomain: string | null | undefined): string | undefined {
  return token && inboundDomain ? `bounce+${token}@${inboundDomain.toLowerCase()}` : undefined;
}

export function createInviteMailSender(mailer: MailProvider, publicUrl: string, options: DeliverOptions = {}, inboundDomain?: string | null, brand = DEFAULT_BRAND_NAME): SendInviteMail {
  // async: a template error becomes a rejected promise, never a synchronous throw past the caller's handler.
  return async (invite) => {
    const returnPath = bounceAddress(invite.bounceToken, inboundDomain);
    return deliver(mailer, { ...inviteMail(invite, publicUrl, brand), ...(returnPath ? { returnPath } : {}) }, { label: 'invite mail', ...options });
  };
}
