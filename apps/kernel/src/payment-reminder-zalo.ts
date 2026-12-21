// SPDX-License-Identifier: AGPL-3.0-only
// Zalo OA delivery for approved payment reminders (#7985, Wave 63b).
// All outbound network calls stay in apps/kernel (never inside modules/finance, obeying #1653 job-egress).
// Delivery routes strictly through @ludy/channel sendZaloOaCsText over an allowlisted openapi.zalo.me fetch.
import { ZALO_REPLY_MAX, parseOAuthHubRef, sendZaloOaCsText, zaloSecretOf, type Fetch, type OAuthHubClient } from '@ludy/channel';
import type { SealedChannelCredential } from '@ludy/kernel';
import type { PaymentReminderDraft } from '@ludy/kernel-contract';
import { egressFetch, type CredentialBroker, type EgressOptions, type Runtime } from '@ludy/kernel-runtime';

const SYSTEM_ACTOR = { type: 'system' as const, component: 'finance.payment_reminder.zalo' };

// Strips Unicode format/control characters on single-line and multi-line text (matching payment-reminders.ts).
const sanitizeLine = (value: string): string =>
  value
    .replace(/\p{Cf}+/gu, '')
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();

const sanitizeParagraph = (value: string): string =>
  value
    .replace(/\p{Cf}+/gu, '')
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, (c) => (c === '\n' ? '\n' : ' '))
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

export interface FormatZaloReminderInput {
  greeting: string;
  lead: string;
  closing: string;
  draft: Pick<PaymentReminderDraft, 'org' | 'currency' | 'total' | 'invoices' | 'memo' | 'payTo' | 'lang'>;
  payToId: string | null;
}

// Formats a concise, deterministic Zalo OA plain-text reminder bounded to ZALO_REPLY_MAX (2000 chars).
export function formatZaloReminderText(input: FormatZaloReminderInput): string {
  const { draft } = input;
  const isEn = draft.lang === 'en';
  const greeting = sanitizeLine(input.greeting);
  const lead = sanitizeParagraph(input.lead);
  const closing = sanitizeParagraph(input.closing);
  const lines: string[] = [greeting, '', lead, ''];
  const shown = draft.invoices.slice(0, 10);
  for (const inv of shown) {
    const label = inv.opening
      ? isEn
        ? `Opening balance #${inv.number}`
        : `Số dư đầu kỳ #${inv.number}`
      : inv.series
        ? `${inv.series}-${inv.number}`
        : inv.number;
    const tagPart = inv.transferTag ? ` (${inv.transferTag})` : '';
    lines.push(`- ${label}: ${inv.amountDue} ${draft.currency}${tagPart}`);
  }
  if (draft.invoices.length > shown.length) {
    const more = draft.invoices.length - shown.length;
    lines.push(isEn ? `...and ${more} more invoice(s).` : `...và ${more} hóa đơn khác.`);
  }
  lines.push('', `${isEn ? 'Total due' : 'Tổng cộng'}: ${draft.total} ${draft.currency}`);
  const payTo = input.payToId
    ? draft.payTo.find((p) => p.id.toLowerCase() === input.payToId?.toLowerCase())
    : undefined;
  if (payTo) {
    lines.push(
      '',
      isEn ? 'Transfer details:' : 'Thông tin chuyển khoản:',
      `${isEn ? 'Bank' : 'Ngân hàng'}: ${sanitizeLine(payTo.bank)}`,
      `${isEn ? 'Account' : 'Số tài khoản'}: ${sanitizeLine(payTo.number)}`,
      `${isEn ? 'Holder' : 'Chủ tài khoản'}: ${sanitizeLine(payTo.holder)}`,
    );
    const singleTag = draft.invoices.length === 1 ? draft.invoices[0]?.transferTag : undefined;
    const note = singleTag ?? draft.memo;
    if (note) {
      lines.push(`${isEn ? 'Transfer note' : 'Nội dung CK'}: ${sanitizeLine(note)}`);
    }
  }
  if (closing) {
    lines.push('', closing);
  }
  lines.push('', sanitizeLine(draft.org));
  const full = lines.join('\n').trim();
  return full.length <= ZALO_REPLY_MAX ? full : `${full.slice(0, ZALO_REPLY_MAX - 3)}...`;
}

export interface DeliverZaloReminderDeps {
  runtime: Runtime;
  broker: CredentialBroker;
  oauthHub?: Pick<OAuthHubClient, 'resolveCredential'>;
  fetchImpl?: Fetch;
  egress?: Partial<EgressOptions>;
}

export interface DeliverZaloReminderInput {
  orgId: string;
  logId: string;
  connectionId: string;
  recipientId: string;
  text: string;
}

export interface DeliverZaloReminderResult {
  status: 'sent' | 'failed';
  externalMessageId: string | null;
}

export async function deliverZaloPaymentReminder(
  deps: DeliverZaloReminderDeps,
  input: DeliverZaloReminderInput,
): Promise<DeliverZaloReminderResult> {
  const settle = async (status: 'sent' | 'failed', externalMessageId: string | null): Promise<DeliverZaloReminderResult> => {
    await deps.runtime.execute(
      'finance.payment_reminder.zalo_settle',
      { logId: input.logId, status, externalMessageId },
      { actor: SYSTEM_ACTOR, orgId: input.orgId },
    );
    return { status, externalMessageId };
  };

  let accessToken: string;
  try {
    const sealed = await deps.runtime.query<SealedChannelCredential>(
      'kernel.channel.credential',
      { connectionId: input.connectionId },
      { actor: SYSTEM_ACTOR, orgId: input.orgId },
    );
    const opened = deps.broker.open(
      { keyId: sealed.keyId, envelope: Buffer.from(sealed.envelope, 'base64') },
      { orgId: input.orgId, provider: sealed.provider, externalAccountId: sealed.externalAccountId },
    );
    const hubRef = parseOAuthHubRef(opened);
    if (hubRef) {
      if (hubRef.hubSlug !== 'zalo-oa' || !deps.oauthHub) return settle('failed', null);
      const cred = await deps.oauthHub.resolveCredential('zalo-oa', hubRef.hubConnectionId);
      accessToken = cred.access_token;
    } else {
      const secret = zaloSecretOf(opened);
      if (!secret) return settle('failed', null);
      accessToken = secret.accessToken;
    }
  } catch {
    return settle('failed', null);
  }

  try {
    const fetchFn: Fetch =
      deps.fetchImpl ??
      egressFetch({
        timeoutMs: 15_000,
        maxBytes: 64 * 1024,
        overLimit: 'truncate',
        httpsOnly: true,
        userAgent: 'Ludy-Finance/1',
        hostAllowed: (host) => host === 'openapi.zalo.me',
        ...deps.egress,
      });
    const res = await sendZaloOaCsText(
      { oaAccessToken: accessToken, recipientId: input.recipientId },
      input.text,
      fetchFn,
    );
    return settle('sent', res.messageId);
  } catch {
    return settle('failed', null);
  }
}
