// SPDX-License-Identifier: AGPL-3.0-only
// Zalo OA delivery for approved payment reminders (#7985, Wave 63b).
// All outbound network calls stay in apps/kernel (never inside modules/finance, obeying #1653 job-egress).
// Delivery routes strictly through @ludy/channel sendZaloOaCsText over an allowlisted openapi.zalo.me fetch.
import { ZALO_REPLY_MAX, sendZaloOaCsText, zaloSecretOf, type Fetch } from '@ludy/channel';
import type { PaymentReminderDraft } from '@ludy/kernel-contract';
import type { Runtime } from '@ludy/kernel-runtime';
import type { CredentialBroker, SealedChannelCredential } from './credentials.ts';
import { egressFetch, type EgressOptions } from './egress.ts';

const SYSTEM_ACTOR = { type: 'system' as const, component: 'finance.payment_reminder.zalo' };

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
  const lines: string[] = [input.greeting.trim(), '', input.lead.trim(), ''];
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
    : draft.payTo[0];
  if (payTo) {
    lines.push(
      '',
      isEn ? 'Transfer details:' : 'Thông tin chuyển khoản:',
      `${isEn ? 'Bank' : 'Ngân hàng'}: ${payTo.bank}`,
      `${isEn ? 'Account' : 'Số tài khoản'}: ${payTo.number}`,
      `${isEn ? 'Holder' : 'Chủ tài khoản'}: ${payTo.holder}`,
    );
    const singleTag = draft.invoices.length === 1 ? draft.invoices[0]?.transferTag : undefined;
    const note = singleTag ?? draft.memo;
    if (note) {
      lines.push(`${isEn ? 'Transfer note' : 'Nội dung CK'}: ${note}`);
    }
  }
  if (input.closing.trim()) {
    lines.push('', input.closing.trim());
  }
  lines.push('', draft.org);
  const full = lines.join('\n').trim();
  return full.length <= ZALO_REPLY_MAX ? full : `${full.slice(0, ZALO_REPLY_MAX - 3)}...`;
}

export interface DeliverZaloReminderDeps {
  runtime: Runtime;
  broker: CredentialBroker;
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
    const secret = zaloSecretOf(opened);
    if (!secret) return settle('failed', null);
    accessToken = secret.accessToken;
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
