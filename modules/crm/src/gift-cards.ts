// SPDX-License-Identifier: AGPL-3.0-only
// Digital Gift Cards and Prepaid Store Credit Wallets VND (#12629, Wave H3):
//   - Tenant tables `ludy_crm.gift_card` and append-only `ludy_crm.gift_card_ledger`.
//   - Atomic `FOR UPDATE` row locking + `NUMERIC(20,4)` arithmetic via `decimal.js` (`@ludy/l10n-vn`)
//     guaranteeing concurrent redemptions can never overdraw a balance.
//   - Strictly CRM-side prepaid balance tracking; never auto-posts Finance accounting entries.
//   - Deterministic expiry alerts (<= 14 days) powering AI-off screens, zero-PII Dy wake (`crm.wake.gift_cards`),
//     and R2 expiry reminder outreach (`crm.gift_card.send_expiry_reminder`).
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { sql } from 'kysely';
import {
  GIFT_CARD_EXPIRING_SOON_DAYS,
  GIFT_CARD_LEDGER_LIMIT,
  GIFT_CARD_LIST_MAX,
  GIFT_CARD_PAGE_PATH,
  GIFT_CARD_REMINDER_COOLDOWN_DAYS,
  daysUntilGiftCardExpiry,
  effectiveGiftCardStatus,
  isGiftCardExpiringSoon,
  normalizeGiftCardCode,
  vietnamDate,
  zEngageWakeGiftCards,
  zGiftCardDetail,
  zGiftCardGetInput,
  zGiftCardIssueInput,
  zGiftCardIssueResult,
  zGiftCardLedgerEntryView,
  zGiftCardLedgerListInput,
  zGiftCardLedgerListResult,
  zGiftCardLinkCreated,
  zGiftCardLinkCreateInput,
  zGiftCardLinkRevoked,
  zGiftCardLinkRevokeInput,
  zGiftCardListInput,
  zGiftCardListResult,
  zGiftCardPartySummaryInput,
  zGiftCardPartySummaryResult,
  zGiftCardRedeemInput,
  zGiftCardRedeemResult,
  zGiftCardRestoreInput,
  zGiftCardRestoreResult,
  zGiftCardSendExpiryReminderInput,
  zGiftCardSendExpiryReminderResult,
  zGiftCardView,
  zGiftCardVoidInput,
  zGiftCardVoidResult,
  zMcpGiftCardsInput,
  zMcpGiftCardsResult,
  type EngageWakeGiftCards,
  type GiftCardDetail,
  type GiftCardIssueResult,
  type GiftCardKind,
  type GiftCardLedgerEntryKind,
  type GiftCardLedgerEntryView,
  type GiftCardLedgerListResult,
  type GiftCardLinkCreated,
  type GiftCardLinkRevoked,
  type GiftCardListResult,
  type GiftCardPartySummaryResult,
  type GiftCardRedeemResult,
  type GiftCardRestoreResult,
  type GiftCardSendExpiryReminderResult,
  type GiftCardStatus,
  type GiftCardView,
  type GiftCardVoidResult,
  type LocalizationPack,
  type McpGiftCardsResult,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { createMailMessage, isEmailUnsubscribed, isSuppressed, mailAddressHash } from '@ludy/kernel';
import { money } from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const STAFF: readonly MemberRole[] = ['owner', 'admin', 'member'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const DAY_MS = 86_400_000;
const WAKE_CARDS_MAX = 100;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export const GIFT_CARD_EXPIRY_MAIL_TEMPLATE = 'crm.gift_card_expiry_reminder';
export const GIFT_CARD_EXPIRY_MAIL_SOURCE = 'crm.gift_card.send_expiry_reminder';

type DbReader = Pick<QueryContext, 'trx' | 'orgId'>;

function requireUserActor(actor: QueryContext['actor']): string {
  if (actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
  }
  return actor.userId;
}

function requireCompanyMcp(actor: QueryContext['actor']): void {
  if (actor.type !== 'user' || actor.mcp === undefined || actor.mcp.kind === 'member') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP của công ty mới dùng được truy vấn này');
  }
}

function trimDecimalString(value: string): string {
  const normalized = money(value).toFixed(4);
  if (!normalized.includes('.')) return normalized;
  return normalized.replace(/\.?0+$/, '') || '0';
}

function iso(value: Date | string): string {
  return new Date(value).toISOString();
}

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

function mintGiftCardToken(): { token: string; tokenHash: string; path: string } {
  const token = randomBytes(32).toString('base64url');
  return {
    token,
    tokenHash: sha256Hex(token),
    path: `${GIFT_CARD_PAGE_PATH}#${token}`,
  };
}

export function maskGiftCardCode(code: string): string {
  const trimmed = code.trim();
  if (trimmed.length <= 4) return '••••';
  return `••••-${trimmed.slice(-4)}`;
}

// Always generate 12 CSPRNG base32 characters (60 bits of cryptographic entropy; 256 % 32 === 0
// so modulo reduction has zero bias). An optional human-readable prefix may be prepended, never
// replacing the server-generated random suffix.
function generateGiftCardCode(kind: GiftCardKind, prefix?: string): string {
  const defaultPrefix = kind === 'store_credit' ? 'SC' : 'GC';
  const cleanPrefix = prefix ? normalizeGiftCardCode(prefix).replace(/[-_]+$/g, '').slice(0, 16) : defaultPrefix;
  const tag = cleanPrefix.length >= 2 ? cleanPrefix : defaultPrefix;
  const bytes = randomBytes(12);
  let body = '';
  for (let i = 0; i < 12; i++) {
    body += CODE_ALPHABET[bytes[i]! % CODE_ALPHABET.length];
  }
  return `${tag}-${body.slice(0, 4)}-${body.slice(4, 8)}-${body.slice(8, 12)}`;
}

function vietnamWeekMonday(now: Date): string {
  const vnDay = vietnamDate(now);
  const utc = new Date(`${vnDay}T00:00:00Z`);
  const dow = utc.getUTCDay();
  const offset = dow === 0 ? 6 : dow - 1;
  utc.setUTCDate(utc.getUTCDate() - offset);
  return utc.toISOString().slice(0, 10);
}

function formatVndReadable(amount: string, currency: string): string {
  const trimmed = trimDecimalString(amount);
  if (currency === 'VND') {
    const intPart = trimmed.split('.')[0] ?? trimmed;
    const grouped = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
    return `${grouped} VND`;
  }
  return `${trimmed} ${currency}`;
}

export function formatDefaultGiftCardExpiryEmail(params: {
  code: string;
  kind: GiftCardKind;
  orgName: string;
  balanceAmount: string;
  currency: string;
  expiresAt: string | null;
  locale: 'vi' | 'en';
}): { subject: string; body: string } {
  const bal = formatVndReadable(params.balanceAmount, params.currency);
  const expDate = params.expiresAt ? vietnamDate(new Date(params.expiresAt)) : null;
  if (params.locale === 'en') {
    const label = params.kind === 'store_credit' ? 'store credit' : 'gift card';
    const subject = expDate
      ? `[${params.orgName}] Reminder: Your ${label} (${bal}) expires on ${expDate}`
      : `[${params.orgName}] Reminder: Your ${label} balance is ${bal}`;
    const body = expDate
      ? `Hello,\n\nYou still have ${bal} remaining on your ${label} (${params.code}) at ${params.orgName}. It is valid until ${expDate}.\n\nShow or mention code ${params.code} on your next quote or order to apply your remaining balance.\n\nBest regards,\n${params.orgName}`
      : `Hello,\n\nYou still have ${bal} remaining on your ${label} (${params.code}) at ${params.orgName}.\n\nShow or mention code ${params.code} on your next quote or order to apply your remaining balance.\n\nBest regards,\n${params.orgName}`;
    return { subject, body };
  }
  const label = params.kind === 'store_credit' ? 'tài khoản trả trước' : 'thẻ quà tặng';
  const subject = expDate
    ? `[${params.orgName}] Nhắc sử dụng ${label} còn ${bal} (hết hạn ${expDate})`
    : `[${params.orgName}] Nhắc số dư ${label} còn ${bal}`;
  const body = expDate
    ? `Xin chào,\n\nQuý khách hiện còn số dư ${bal} trên ${label} mã ${params.code} tại ${params.orgName}. Hạn sử dụng đến ngày ${expDate}.\n\nQuý khách có thể dùng mã ${params.code} để thanh toán cho đơn hàng hoặc báo giá tiếp theo trước khi hết hạn.\n\nTrân trọng,\n${params.orgName}`
    : `Xin chào,\n\nQuý khách hiện còn số dư ${bal} trên ${label} mã ${params.code} tại ${params.orgName}.\n\nQuý khách có thể dùng mã ${params.code} để thanh toán cho đơn hàng hoặc báo giá tiếp theo.\n\nTrân trọng,\n${params.orgName}`;
  return { subject, body };
}

async function resolveCanonicalPartyForWrite(
  ctx: Pick<CommandContext, 'trx' | 'orgId'>,
  partyId: string,
): Promise<{ canonicalId: string; name: string | null; email: string | null }> {
  const initial = await ctx.trx
    .selectFrom('ludy_kernel.party')
    .select(['id', 'duplicate_of', 'erased_at'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', partyId)
    .executeTakeFirst();
  if (!initial) {
    throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy khách hàng này');
  }
  const canonicalId = initial.duplicate_of ?? initial.id;
  const idsToLock = canonicalId === initial.id ? [canonicalId] : [initial.id, canonicalId].sort();
  const locked = await sql<{ id: string; name: string | null; email: string | null; erased_at: Date | null }>`
    SELECT p.id, p.name, p.email, p.erased_at
    FROM ludy_kernel.party p
    WHERE p.org_id = ${ctx.orgId}::uuid
      AND p.id = ANY(${idsToLock}::uuid[])
    ORDER BY p.id
    FOR SHARE
  `.execute(ctx.trx);
  if (locked.rows.length !== idsToLock.length) {
    throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy khách hàng này');
  }
  if (locked.rows.some((r) => r.erased_at !== null)) {
    throw new DomainError('PARTY_ERASED', 409, 'Liên hệ này đã bị xóa dữ liệu cá nhân nên không thể gắn thẻ quà tặng');
  }
  const keeper = locked.rows.find((r) => r.id === canonicalId);
  if (!keeper) {
    throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy khách hàng này');
  }
  return { canonicalId: keeper.id, name: keeper.name, email: keeper.email };
}

async function resolveCanonicalPartyForRead(ctx: DbReader, partyId: string): Promise<string | null> {
  const row = await ctx.trx
    .selectFrom('ludy_kernel.party')
    .select(['id', 'duplicate_of'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', partyId)
    .executeTakeFirst();
  if (!row) return null;
  return row.duplicate_of ?? row.id;
}

interface RawGiftCardRow {
  id: string;
  kind: string;
  code_norm: string;
  currency: string;
  initial_amount: string;
  balance_amount: string;
  party_id: string | null;
  party_kind: string | null;
  party_name: string | null;
  party_email: string | null;
  source_order_id: string | null;
  recipient_label: string | null;
  note: string | null;
  token_sha256: string | null;
  token_revoked_at: Date | string | null;
  issued_at: Date | string;
  expires_at: Date | string | null;
  status: string;
  voided_at: Date | string | null;
  void_reason: string | null;
  expiry_reminded_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function mapGiftCardRow(r: RawGiftCardRow, nowMs: number, maskCode = false): GiftCardView {
  const status = r.status as GiftCardStatus;
  const balanceTrimmed = trimDecimalString(r.balance_amount);
  const expiresAtIso = r.expires_at ? iso(r.expires_at) : null;
  const effectiveStatus = effectiveGiftCardStatus(status, balanceTrimmed, expiresAtIso, nowMs);
  const expiringSoon = isGiftCardExpiringSoon(status, balanceTrimmed, expiresAtIso, nowMs);
  const daysUntilExpiry = daysUntilGiftCardExpiry(expiresAtIso, nowMs);
  return zGiftCardView.parse({
    id: r.id,
    kind: r.kind as GiftCardKind,
    code: maskCode ? maskGiftCardCode(r.code_norm) : r.code_norm,
    currency: r.currency,
    initialAmount: trimDecimalString(r.initial_amount),
    balanceAmount: balanceTrimmed,
    partyId: r.party_id,
    partyKind: r.party_kind === 'organization' ? 'organization' : r.party_kind === 'person' ? 'person' : null,
    partyName: r.party_name,
    partyEmail: r.party_email,
    sourceOrderId: r.source_order_id,
    recipientLabel: r.recipient_label,
    note: r.note,
    hasActiveLink: r.token_sha256 !== null && r.token_revoked_at === null,
    issuedAt: iso(r.issued_at),
    expiresAt: expiresAtIso,
    status,
    effectiveStatus,
    expiringSoon,
    daysUntilExpiry,
    voidedAt: r.voided_at ? iso(r.voided_at) : null,
    voidReason: r.void_reason,
    expiryRemindedAt: r.expiry_reminded_at ? iso(r.expiry_reminded_at) : null,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  });
}

function mapLedgerRow(r: {
  id: string;
  gift_card_id: string;
  entry_kind: string;
  delta_amount: string;
  balance_after: string;
  currency: string;
  quote_id: string | null;
  sales_order_id: string | null;
  party_id: string | null;
  note: string | null;
  actor_user_id: string | null;
  occurred_at: Date | string;
}): GiftCardLedgerEntryView {
  return zGiftCardLedgerEntryView.parse({
    id: r.id,
    giftCardId: r.gift_card_id,
    entryKind: r.entry_kind as GiftCardLedgerEntryKind,
    deltaAmount: trimDecimalString(r.delta_amount),
    balanceAfter: trimDecimalString(r.balance_after),
    currency: r.currency,
    quoteId: r.quote_id,
    salesOrderId: r.sales_order_id,
    partyId: r.party_id,
    note: r.note,
    actorUserId: r.actor_user_id,
    occurredAt: iso(r.occurred_at),
  });
}

async function loadGiftCardView(
  ctx: DbReader,
  giftCardId: string,
  nowMs: number,
  maskCode = false,
): Promise<GiftCardView | null> {
  const res = await sql<RawGiftCardRow>`
    SELECT
      gc.id,
      gc.kind,
      gc.code_norm,
      gc.currency,
      gc.initial_amount::text AS initial_amount,
      gc.balance_amount::text AS balance_amount,
      COALESCE(pk.id, gc.party_id) AS party_id,
      pk.kind AS party_kind,
      pk.name AS party_name,
      pk.email AS party_email,
      gc.source_order_id,
      gc.recipient_label,
      gc.note,
      gc.token_sha256,
      gc.token_revoked_at,
      gc.issued_at,
      gc.expires_at,
      gc.status,
      gc.voided_at,
      gc.void_reason,
      gc.expiry_reminded_at,
      gc.created_at,
      gc.updated_at
    FROM ludy_crm.gift_card gc
    LEFT JOIN ludy_kernel.party p
      ON p.org_id = gc.org_id
     AND p.id = gc.party_id
    LEFT JOIN ludy_kernel.party pk
      ON pk.org_id = gc.org_id
     AND pk.id = COALESCE(p.duplicate_of, p.id)
    WHERE gc.org_id = ${ctx.orgId}::uuid
      AND gc.id = ${giftCardId}::uuid
      AND gc.erased_at IS NULL
    LIMIT 1
  `.execute(ctx.trx);
  const row = res.rows[0];
  return row ? mapGiftCardRow(row, nowMs, maskCode) : null;
}

async function loadGiftCardLedger(
  ctx: DbReader,
  giftCardId: string,
  limit = GIFT_CARD_LEDGER_LIMIT,
): Promise<GiftCardLedgerEntryView[]> {
  const rows = await ctx.trx
    .selectFrom('ludy_crm.gift_card_ledger')
    .select([
      'id',
      'gift_card_id',
      'entry_kind',
      'delta_amount',
      'balance_after',
      'currency',
      'quote_id',
      'sales_order_id',
      'party_id',
      'note',
      'actor_user_id',
      'occurred_at',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('gift_card_id', '=', giftCardId)
    .orderBy('occurred_at', 'desc')
    .orderBy('id', 'desc')
    .limit(limit)
    .execute();
  return rows.map((r) =>
    mapLedgerRow({
      ...r,
      delta_amount: String(r.delta_amount),
      balance_after: String(r.balance_after),
    }),
  );
}

// ---------------------------------------------------------------------------
// Internal Tx Helper: restore redeemed gift card balance on quote delete/decline or order cancel
// ---------------------------------------------------------------------------
export async function restoreGiftCardForTarget(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  params: {
    giftCardId: string;
    amount: string;
    quoteId?: string | null;
    salesOrderId?: string | null;
    partyId?: string | null;
    actorUserId?: string | null;
    note: string;
    strict?: boolean;
  },
): Promise<{ restored: boolean; amount: string; skippedReason?: 'voided' | 'erased' | 'not_found' }> {
  const restoreAmt = money(params.amount);
  if (restoreAmt.lte(0)) return { restored: false, amount: '0' };

  const locked = await sql<{
    id: string;
    currency: string;
    initial_amount: string;
    balance_amount: string;
    status: string;
    expires_at: Date | string | null;
    erased_at: Date | string | null;
  }>`
    SELECT id, currency, initial_amount::text AS initial_amount, balance_amount::text AS balance_amount,
           status, expires_at, erased_at
    FROM ludy_crm.gift_card
    WHERE org_id = ${ctx.orgId}::uuid
      AND id = ${params.giftCardId}::uuid
    FOR UPDATE
  `.execute(ctx.trx);
  const card = locked.rows[0];
  if (!card) {
    return { restored: false, amount: '0', skippedReason: 'not_found' };
  }
  if (card.erased_at !== null) {
    return { restored: false, amount: '0', skippedReason: 'erased' };
  }
  if (card.status === 'voided') {
    return { restored: false, amount: '0', skippedReason: 'voided' };
  }

  const initial = money(card.initial_amount);
  const current = money(card.balance_amount);
  const headroom = initial.minus(current);
  if (headroom.lte(0)) {
    if (params.strict) {
      throw new DomainError(
        'GIFT_CARD_RESTORE_FAILED',
        409,
        'Không thể hoàn lại số dư thẻ quà tặng đã áp dụng vì thẻ không còn hạn mức hoàn',
      );
    }
    return { restored: false, amount: '0' };
  }

  let cap = headroom;
  if (params.quoteId && params.salesOrderId) {
    const netRes = await sql<{ net_redeemed: string }>`
      SELECT COALESCE(pg_catalog.sum(-delta_amount), 0)::text AS net_redeemed
      FROM ludy_crm.gift_card_ledger
      WHERE org_id = ${ctx.orgId}::uuid
        AND gift_card_id = ${card.id}::uuid
        AND (quote_id = ${params.quoteId}::uuid OR sales_order_id = ${params.salesOrderId}::uuid)
        AND entry_kind IN ('redeem', 'refund_restore')
    `.execute(ctx.trx);
    const netRedeemed = money(netRes.rows[0]?.net_redeemed ?? '0');
    if (netRedeemed.lte(0)) {
      if (params.strict) {
        throw new DomainError(
          'GIFT_CARD_RESTORE_FAILED',
          409,
          'Không tìm thấy khoản khấu trừ thẻ quà tặng cần hoàn cho đơn hàng này',
        );
      }
      return { restored: false, amount: '0' };
    }
    if (netRedeemed.lt(cap)) cap = netRedeemed;
  } else if (params.quoteId) {
    const netRes = await sql<{ net_redeemed: string }>`
      SELECT COALESCE(pg_catalog.sum(-delta_amount), 0)::text AS net_redeemed
      FROM ludy_crm.gift_card_ledger
      WHERE org_id = ${ctx.orgId}::uuid
        AND gift_card_id = ${card.id}::uuid
        AND quote_id = ${params.quoteId}::uuid
        AND entry_kind IN ('redeem', 'refund_restore')
    `.execute(ctx.trx);
    const netRedeemed = money(netRes.rows[0]?.net_redeemed ?? '0');
    if (netRedeemed.lte(0)) {
      if (params.strict) {
        throw new DomainError(
          'GIFT_CARD_RESTORE_FAILED',
          409,
          'Không tìm thấy khoản khấu trừ thẻ quà tặng cần hoàn cho báo giá này',
        );
      }
      return { restored: false, amount: '0' };
    }
    if (netRedeemed.lt(cap)) cap = netRedeemed;
  } else if (params.salesOrderId) {
    const netRes = await sql<{ net_redeemed: string }>`
      SELECT COALESCE(pg_catalog.sum(-delta_amount), 0)::text AS net_redeemed
      FROM ludy_crm.gift_card_ledger
      WHERE org_id = ${ctx.orgId}::uuid
        AND gift_card_id = ${card.id}::uuid
        AND sales_order_id = ${params.salesOrderId}::uuid
        AND entry_kind IN ('redeem', 'refund_restore')
    `.execute(ctx.trx);
    const netRedeemed = money(netRes.rows[0]?.net_redeemed ?? '0');
    if (netRedeemed.lte(0)) {
      if (params.strict) {
        throw new DomainError(
          'GIFT_CARD_RESTORE_FAILED',
          409,
          'Không tìm thấy khoản khấu trừ thẻ quà tặng cần hoàn cho đơn hàng này',
        );
      }
      return { restored: false, amount: '0' };
    }
    if (netRedeemed.lt(cap)) cap = netRedeemed;
  }

  const actualRestore = restoreAmt.gt(cap) ? cap : restoreAmt;
  if (actualRestore.lte(0)) {
    return { restored: false, amount: '0' };
  }
  const nextBalance = current.plus(actualRestore);
  const isExpired = card.status === 'expired' || (card.expires_at !== null && new Date(card.expires_at).getTime() <= ctx.now.getTime());
  const nextStatus: GiftCardStatus = isExpired ? 'expired' : 'active';

  await ctx.trx
    .updateTable('ludy_crm.gift_card')
    .set({
      balance_amount: nextBalance.toFixed(4),
      status: nextStatus,
      updated_by: params.actorUserId ?? null,
      updated_at: ctx.now,
    })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', card.id)
    .execute();

  await ctx.trx
    .insertInto('ludy_crm.gift_card_ledger')
    .values({
      org_id: ctx.orgId,
      gift_card_id: card.id,
      entry_kind: 'refund_restore',
      delta_amount: actualRestore.toFixed(4),
      balance_after: nextBalance.toFixed(4),
      currency: card.currency,
      quote_id: params.quoteId ?? null,
      sales_order_id: params.salesOrderId ?? null,
      party_id: params.partyId ?? null,
      note: params.note.slice(0, 300),
      actor_user_id: params.actorUserId ?? null,
      occurred_at: ctx.now,
    })
    .execute();

  return { restored: true, amount: trimDecimalString(actualRestore.toFixed(4)) };
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------
export const giftCardIssue = defineCommand({
  name: 'crm.gift_card.issue',
  input: zGiftCardIssueInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  handler: async (ctx, input): Promise<GiftCardIssueResult> => {
    const userId = requireUserActor(ctx.actor);
    const amount = money(input.amount);
    if (amount.lte(0)) {
      throw new DomainError('GIFT_CARD_AMOUNT_INVALID', 422, 'Giá trị thẻ quà tặng phải lớn hơn 0');
    }

    const currencyRow = await ctx.trx
      .selectFrom('ludy_kernel.currency')
      .select(['code', 'minor_units'])
      .where('code', '=', input.currency)
      .executeTakeFirst();
    if (!currencyRow) {
      throw new DomainError('CURRENCY_NOT_SUPPORTED', 422, 'Loại tiền tệ không được hỗ trợ');
    }
    if (amount.decimalPlaces() > currencyRow.minor_units) {
      throw new DomainError(
        'GIFT_CARD_AMOUNT_INVALID',
        422,
        currencyRow.minor_units === 0
          ? `Giá trị thẻ bằng ${input.currency} phải là số nguyên`
          : `Giá trị thẻ bằng ${input.currency} chỉ hỗ trợ tối đa ${currencyRow.minor_units} chữ số thập phân`,
      );
    }

    let canonicalPartyId: string | null = null;
    if (input.partyId) {
      const party = await resolveCanonicalPartyForWrite(ctx, input.partyId);
      canonicalPartyId = party.canonicalId;
    }

    let sourceOrderId: string | null = null;
    if (input.sourceOrderId) {
      const orderRes = await sql<{
        id: string;
        party_id: string;
        status: string;
        currency: string;
        total: string;
        gift_card_applied_amount: string;
      }>`
        SELECT id, party_id, status, currency, total::text AS total, gift_card_applied_amount::text AS gift_card_applied_amount
        FROM ludy_crm.sales_order
        WHERE org_id = ${ctx.orgId}::uuid
          AND id = ${input.sourceOrderId}::uuid
        FOR UPDATE
      `.execute(ctx.trx);
      const order = orderRes.rows[0];
      if (!order) {
        throw new DomainError('SALES_ORDER_NOT_FOUND', 404, 'Không tìm thấy đơn hàng nguồn');
      }
      if (order.status !== 'cancelled') {
        throw new DomainError(
          'SALES_ORDER_NOT_CANCELLED',
          409,
          'Chỉ cấp ví trả trước hoàn giữ giá trị từ đơn hàng đã hủy',
        );
      }
      if (order.currency !== input.currency) {
        throw new DomainError(
          'GIFT_CARD_CURRENCY_MISMATCH',
          422,
          'Loại tiền tệ của ví trả trước phải trùng với loại tiền tệ của đơn hàng nguồn',
        );
      }
      const orderParty = await resolveCanonicalPartyForWrite(ctx, order.party_id);
      if (canonicalPartyId && canonicalPartyId !== orderParty.canonicalId) {
        throw new DomainError(
          'STORE_CREDIT_PARTY_MISMATCH',
          422,
          'Khách hàng nhận ví trả trước phải trùng với khách hàng của đơn hàng đã hủy',
        );
      }
      canonicalPartyId = orderParty.canonicalId;

      const netOrderCap = money(order.total).minus(money(order.gift_card_applied_amount ?? '0'));
      // Count all cards issued from this order (including voided/erased ones), subtracting only the
      // unspent balance cancelled by each card's negative `void` ledger entry so partial spends before
      // voiding or PDPL erasure cannot be re-issued beyond the cancelled order's net cap.
      const issuedRes = await sql<{ issued_total: string }>`
        SELECT COALESCE(
          pg_catalog.sum(
            gc.initial_amount + COALESCE(
              (
                SELECT pg_catalog.sum(l.delta_amount)
                FROM ludy_crm.gift_card_ledger l
                WHERE l.org_id = gc.org_id
                  AND l.gift_card_id = gc.id
                  AND l.entry_kind = 'void'
              ),
              0
            )
          ),
          0
        )::text AS issued_total
        FROM ludy_crm.gift_card gc
        WHERE gc.org_id = ${ctx.orgId}::uuid
          AND gc.source_order_id = ${order.id}::uuid
      `.execute(ctx.trx);
      const alreadyIssued = money(issuedRes.rows[0]?.issued_total ?? '0');
      if (alreadyIssued.plus(amount).gt(netOrderCap)) {
        throw new DomainError(
          'STORE_CREDIT_EXCEEDS_ORDER_TOTAL',
          422,
          'Tổng giá trị ví trả trước cấp từ đơn hàng đã hủy không được vượt quá số tiền sau khi trừ thẻ quà tặng đã hoàn riêng',
        );
      }
      sourceOrderId = order.id;
    }

    if (input.kind === 'store_credit' && !canonicalPartyId) {
      throw new DomainError(
        'STORE_CREDIT_REQUIRES_PARTY',
        422,
        'Ví trả trước (store credit) phải gắn với một khách hàng cụ thể',
      );
    }

    // Always generate a unique code with >= 60 bits of server CSPRNG entropy (optional prefix only).
    let codeNorm: string | null = null;
    for (let attempt = 0; attempt < 8; attempt++) {
      const candidate = generateGiftCardCode(input.kind, input.code);
      const dup = await ctx.trx
        .selectFrom('ludy_crm.gift_card')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('code_norm', '=', candidate)
        .executeTakeFirst();
      if (!dup) {
        codeNorm = candidate;
        break;
      }
    }
    if (!codeNorm) {
      throw new DomainError('GIFT_CARD_CODE_EXISTS', 409, 'Mã thẻ quà tặng này đã tồn tại trong tổ chức');
    }

    const issuedAt = ctx.now;
    const expiresAt =
      input.expiresInDays !== undefined && input.expiresInDays !== null
        ? new Date(issuedAt.getTime() + input.expiresInDays * DAY_MS)
        : null;

    const amountFixed = amount.toFixed(4);

    const inserted = await ctx.trx
      .insertInto('ludy_crm.gift_card')
      .values({
        org_id: ctx.orgId,
        kind: input.kind,
        code_norm: codeNorm,
        currency: input.currency,
        initial_amount: amountFixed,
        balance_amount: amountFixed,
        party_id: canonicalPartyId,
        source_order_id: sourceOrderId,
        recipient_label: input.recipientLabel ?? null,
        note: input.note ?? null,
        token_sha256: null,
        issued_at: issuedAt,
        expires_at: expiresAt,
        status: 'active',
        created_by: userId,
        updated_by: userId,
        updated_at: issuedAt,
      })
      .returning(['id'])
      .executeTakeFirstOrThrow();

    const ledgerRow = await ctx.trx
      .insertInto('ludy_crm.gift_card_ledger')
      .values({
        org_id: ctx.orgId,
        gift_card_id: inserted.id,
        entry_kind: 'issue',
        delta_amount: amountFixed,
        balance_after: amountFixed,
        currency: input.currency,
        quote_id: null,
        sales_order_id: sourceOrderId,
        party_id: canonicalPartyId,
        // Keep free-text note only on ludy_crm.gift_card so PDPL erasure clears it completely.
        note: null,
        actor_user_id: userId,
        occurred_at: issuedAt,
      })
      .returning([
        'id',
        'gift_card_id',
        'entry_kind',
        'delta_amount',
        'balance_after',
        'currency',
        'quote_id',
        'sales_order_id',
        'party_id',
        'note',
        'actor_user_id',
        'occurred_at',
      ])
      .executeTakeFirstOrThrow();

    const cardView = await loadGiftCardView(ctx, inserted.id, issuedAt.getTime());
    if (!cardView) {
      throw new DomainError('GIFT_CARD_NOT_FOUND', 404, 'Không tìm thấy thẻ quà tặng vừa phát hành');
    }

    if (canonicalPartyId) {
      const maskedCode = maskGiftCardCode(codeNorm);
      await ctx.activity(
        'kernel.party',
        canonicalPartyId,
        'crm.gift_card.issued',
        input.kind === 'store_credit'
          ? `Đã cấp ví trả trước ${maskedCode} (${formatVndReadable(amountFixed, input.currency)})`
          : `Đã phát hành thẻ quà tặng ${maskedCode} (${formatVndReadable(amountFixed, input.currency)})`,
      );
    }

    ctx.audit({
      giftCardId: inserted.id,
      kind: input.kind,
      code: codeNorm,
      currency: input.currency,
      initialAmount: trimDecimalString(amountFixed),
      partyId: canonicalPartyId,
      sourceOrderId,
    });

    return zGiftCardIssueResult.parse({
      card: cardView,
      entry: mapLedgerRow({
        ...ledgerRow,
        delta_amount: String(ledgerRow.delta_amount),
        balance_after: String(ledgerRow.balance_after),
      }),
    });
  },
});

export const giftCardRedeem = defineCommand({
  name: 'crm.gift_card.redeem',
  input: zGiftCardRedeemInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF,
  target: (input) => (input.giftCardId ? { type: 'crm.gift_card', id: input.giftCardId } : null),
  handler: async (ctx, input): Promise<GiftCardRedeemResult> => {
    const userId = requireUserActor(ctx.actor);

    // Lock target (quote or sales_order) BEFORE gift_card to match quoteDeleteDraft, quoteSend,
    // quoteDecline, quotePublicDeclineFinalize, and salesOrderCancel lock order (no AB-BA deadlocks).
    let lockedQuote: {
      id: string;
      party_id: string;
      status: string;
      currency: string;
      total: string;
      version: number;
      gift_card_id: string | null;
      gift_card_applied_amount: string;
    } | null = null;
    if (input.quoteId) {
      const quoteRes = await sql<{
        id: string;
        party_id: string;
        status: string;
        currency: string;
        total: string;
        version: number;
        gift_card_id: string | null;
        gift_card_applied_amount: string;
      }>`
        SELECT id, party_id, status, currency, total::text AS total, version,
               gift_card_id, gift_card_applied_amount::text AS gift_card_applied_amount
        FROM ludy_crm.quote
        WHERE org_id = ${ctx.orgId}::uuid
          AND id = ${input.quoteId}::uuid
        FOR UPDATE
      `.execute(ctx.trx);
      lockedQuote = quoteRes.rows[0] ?? null;
      if (!lockedQuote) {
        throw new DomainError('QUOTE_NOT_FOUND', 404, 'Không tìm thấy báo giá');
      }
      if (lockedQuote.status !== 'draft') {
        throw new DomainError('QUOTE_NOT_DRAFT', 409, 'Chỉ áp dụng thẻ quà tặng cho báo giá ở trạng thái nháp');
      }
      if (lockedQuote.gift_card_id !== null) {
        throw new DomainError('GIFT_CARD_ALREADY_APPLIED', 409, 'Báo giá này đã áp dụng một thẻ quà tặng');
      }
      const quoteMilestone = await ctx.trx
        .selectFrom('ludy_crm.quote_payment_milestone')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('quote_id', '=', lockedQuote.id)
        .limit(1)
        .executeTakeFirst();
      if (quoteMilestone) {
        throw new DomainError(
          'GIFT_CARD_MILESTONE_CONFLICT',
          409,
          'Báo giá đang chia lịch thanh toán theo đợt nên chưa hỗ trợ áp dụng thẻ quà tặng; hãy xóa lịch chia đợt trước',
        );
      }
    }

    let lockedOrder: {
      id: string;
      quote_id: string | null;
      party_id: string;
      status: string;
      payment_status: string;
      currency: string;
      total: string;
      version: number;
      gift_card_id: string | null;
      gift_card_applied_amount: string;
    } | null = null;
    if (input.salesOrderId) {
      // Peek quote_id first so we always lock quote -> sales_order -> gift_card (matching quoteConfirmPayment)
      // and prevent concurrent giftCardRedeem + quoteConfirmPayment from both succeeding.
      const orderPeek = await ctx.trx
        .selectFrom('ludy_crm.sales_order')
        .select('quote_id')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.salesOrderId)
        .executeTakeFirst();
      if (!orderPeek) {
        throw new DomainError('SALES_ORDER_NOT_FOUND', 404, 'Không tìm thấy đơn hàng');
      }
      let lockedLinkedQuote: { payment_status: string } | undefined;
      if (orderPeek.quote_id) {
        lockedLinkedQuote = await ctx.trx
          .selectFrom('ludy_crm.quote')
          .select('payment_status')
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', orderPeek.quote_id)
          .forUpdate()
          .executeTakeFirst();
      }
      const orderRes = await sql<{
        id: string;
        quote_id: string | null;
        party_id: string;
        status: string;
        payment_status: string;
        currency: string;
        total: string;
        version: number;
        gift_card_id: string | null;
        gift_card_applied_amount: string;
      }>`
        SELECT id, quote_id, party_id, status, payment_status, currency, total::text AS total, version,
               gift_card_id, gift_card_applied_amount::text AS gift_card_applied_amount
        FROM ludy_crm.sales_order
        WHERE org_id = ${ctx.orgId}::uuid
          AND id = ${input.salesOrderId}::uuid
        FOR UPDATE
      `.execute(ctx.trx);
      lockedOrder = orderRes.rows[0] ?? null;
      if (!lockedOrder) {
        throw new DomainError('SALES_ORDER_NOT_FOUND', 404, 'Không tìm thấy đơn hàng');
      }
      if (lockedOrder.status === 'cancelled') {
        throw new DomainError('SALES_ORDER_CANCELLED', 409, 'Không thể áp dụng thẻ quà tặng cho đơn hàng đã hủy');
      }
      if (lockedOrder.payment_status === 'paid') {
        throw new DomainError('SALES_ORDER_ALREADY_PAID', 409, 'Đơn hàng này đã xác nhận thanh toán đủ');
      }
      if (lockedOrder.payment_status !== 'unpaid') {
        throw new DomainError(
          'GIFT_CARD_ORDER_PAYMENT_LOCKED',
          409,
          'Đơn hàng đang có đề xuất khớp thanh toán chờ xử lý; hãy bỏ qua đề xuất trước khi áp dụng thẻ quà tặng',
        );
      }
      if (lockedOrder.quote_id) {
        const linkedQuote =
          orderPeek.quote_id === lockedOrder.quote_id
            ? lockedLinkedQuote
            : await ctx.trx
                .selectFrom('ludy_crm.quote')
                .select('payment_status')
                .where('org_id', '=', ctx.orgId)
                .where('id', '=', lockedOrder.quote_id)
                .forUpdate()
                .executeTakeFirst();
        if (linkedQuote && linkedQuote.payment_status === 'paid') {
          throw new DomainError('SALES_ORDER_ALREADY_PAID', 409, 'Báo giá gốc của đơn hàng này đã xác nhận thanh toán');
        }
        if (linkedQuote && linkedQuote.payment_status !== 'unpaid') {
          throw new DomainError(
            'GIFT_CARD_ORDER_PAYMENT_LOCKED',
            409,
            'Báo giá gốc của đơn hàng đang có đề xuất khớp thanh toán chờ xử lý nên chưa thể áp dụng thẻ quà tặng',
          );
        }
      }
      const collectionRes = await sql<{ collected: boolean | null }>`
        SELECT ludy_crm.sales_order_has_collection(${ctx.orgId}::uuid, ${lockedOrder.id}::uuid) AS collected
      `.execute(ctx.trx);
      const collected = collectionRes.rows[0]?.collected ?? null;
      if (collected === null) {
        throw new DomainError(
          'FORBIDDEN',
          403,
          'Bạn không có quyền kiểm tra khoản thu của pháp nhân bán đơn hàng này nên không thể áp dụng thẻ quà tặng',
        );
      }
      if (collected) {
        throw new DomainError(
          'GIFT_CARD_ORDER_PAYMENT_LOCKED',
          409,
          'Đơn hàng này đã ghi nhận khoản thu từ ngân hàng hoặc cổng thanh toán nên không thể áp dụng thẻ quà tặng',
        );
      }
      if (lockedOrder.gift_card_id !== null) {
        throw new DomainError('GIFT_CARD_ALREADY_APPLIED', 409, 'Đơn hàng này đã áp dụng một thẻ quà tặng');
      }
      const orderMilestone = await ctx.trx
        .selectFrom('ludy_crm.sales_order_payment_milestone')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('order_id', '=', lockedOrder.id)
        .limit(1)
        .executeTakeFirst();
      if (orderMilestone) {
        throw new DomainError(
          'GIFT_CARD_MILESTONE_CONFLICT',
          409,
          'Đơn hàng đang chia lịch thanh toán theo đợt nên chưa hỗ trợ áp dụng thẻ quà tặng; hãy xóa lịch chia đợt trước',
        );
      }
    }

    // Atomic row-level lock on gift_card prevents any concurrent overdraw race.
    const lockedCardRes = input.giftCardId
      ? await sql<{
          id: string;
          kind: string;
          code_norm: string;
          currency: string;
          initial_amount: string;
          balance_amount: string;
          party_id: string | null;
          expires_at: Date | string | null;
          status: string;
          erased_at: Date | string | null;
        }>`
          SELECT id, kind, code_norm, currency, initial_amount::text AS initial_amount,
                 balance_amount::text AS balance_amount, party_id, expires_at, status, erased_at
          FROM ludy_crm.gift_card
          WHERE org_id = ${ctx.orgId}::uuid
            AND id = ${input.giftCardId}::uuid
          FOR UPDATE
        `.execute(ctx.trx)
      : await sql<{
          id: string;
          kind: string;
          code_norm: string;
          currency: string;
          initial_amount: string;
          balance_amount: string;
          party_id: string | null;
          expires_at: Date | string | null;
          status: string;
          erased_at: Date | string | null;
        }>`
          SELECT id, kind, code_norm, currency, initial_amount::text AS initial_amount,
                 balance_amount::text AS balance_amount, party_id, expires_at, status, erased_at
          FROM ludy_crm.gift_card
          WHERE org_id = ${ctx.orgId}::uuid
            AND code_norm = ${normalizeGiftCardCode(input.code!)}
          FOR UPDATE
        `.execute(ctx.trx);

    const card = lockedCardRes.rows[0];
    if (!card || card.erased_at !== null) {
      throw new DomainError('GIFT_CARD_NOT_FOUND', 404, 'Không tìm thấy thẻ quà tặng hoặc ví trả trước');
    }

    const nowMs = ctx.now.getTime();
    const effStatus = effectiveGiftCardStatus(card.status as GiftCardStatus, card.balance_amount, card.expires_at, nowMs);
    if (effStatus === 'voided') {
      throw new DomainError('GIFT_CARD_VOIDED', 409, 'Thẻ quà tặng này đã bị hủy');
    }
    if (effStatus === 'expired') {
      throw new DomainError('GIFT_CARD_EXPIRED', 409, 'Thẻ quà tặng này đã hết hạn sử dụng');
    }
    const currentBalance = money(card.balance_amount);
    if (effStatus === 'depleted' || currentBalance.lte(0)) {
      throw new DomainError('GIFT_CARD_INSUFFICIENT_BALANCE', 409, 'Thẻ quà tặng này đã hết số dư');
    }

    let cardCanonicalPartyId: string | null = null;
    if (card.party_id) {
      cardCanonicalPartyId = await resolveCanonicalPartyForRead(ctx, card.party_id);
    }

    let targetPartyId: string | null = cardCanonicalPartyId;
    const currencyRow = await ctx.trx
      .selectFrom('ludy_kernel.currency')
      .select('minor_units')
      .where('code', '=', card.currency)
      .executeTakeFirst();
    const minorUnits = currencyRow?.minor_units ?? 0;
    if (input.amount && money(input.amount).decimalPlaces() > minorUnits) {
      throw new DomainError(
        'GIFT_CARD_AMOUNT_INVALID',
        422,
        minorUnits === 0
          ? `Số tiền khấu trừ bằng ${card.currency} phải là số nguyên`
          : `Số tiền khấu trừ bằng ${card.currency} chỉ hỗ trợ tối đa ${minorUnits} chữ số thập phân`,
      );
    }
    let applied = input.amount ? money(input.amount) : currentBalance;
    let targetAmountDue: string | null = null;

    if (lockedQuote) {
      if (lockedQuote.currency !== card.currency) {
        throw new DomainError('GIFT_CARD_CURRENCY_MISMATCH', 422, 'Loại tiền tệ của thẻ không khớp với báo giá');
      }
      const quoteCanonicalParty = await resolveCanonicalPartyForRead(ctx, lockedQuote.party_id);
      if (card.kind === 'store_credit' && cardCanonicalPartyId && quoteCanonicalParty !== cardCanonicalPartyId) {
        throw new DomainError('STORE_CREDIT_PARTY_MISMATCH', 403, 'Ví trả trước chỉ dùng cho đúng khách hàng sở hữu');
      }
      targetPartyId = quoteCanonicalParty;
      const quoteTotal = money(lockedQuote.total);
      if (quoteTotal.lte(0)) {
        throw new DomainError('GIFT_CARD_AMOUNT_INVALID', 422, 'Tổng báo giá phải lớn hơn 0 để áp dụng thẻ quà tặng');
      }
      if (input.amount) {
        const requested = money(input.amount);
        if (requested.gt(currentBalance)) {
          throw new DomainError('GIFT_CARD_INSUFFICIENT_BALANCE', 409, 'Số tiền muốn trừ vượt quá số dư còn lại trên thẻ');
        }
        if (requested.gt(quoteTotal)) {
          throw new DomainError('GIFT_CARD_EXCEEDS_TARGET', 422, 'Số tiền áp dụng không được vượt quá tổng báo giá');
        }
        applied = requested;
      } else {
        applied = currentBalance.gt(quoteTotal) ? quoteTotal : currentBalance;
      }
      targetAmountDue = trimDecimalString(quoteTotal.minus(applied).toFixed(4));

      await ctx.trx
        .updateTable('ludy_crm.quote')
        .set({
          gift_card_id: card.id,
          gift_card_code: card.code_norm,
          gift_card_applied_amount: applied.toFixed(4),
          version: lockedQuote.version + 1,
          updated_by: userId,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', lockedQuote.id)
        .execute();
    } else if (lockedOrder) {
      if (lockedOrder.currency !== card.currency) {
        throw new DomainError('GIFT_CARD_CURRENCY_MISMATCH', 422, 'Loại tiền tệ của thẻ không khớp với đơn hàng');
      }
      const orderCanonicalParty = await resolveCanonicalPartyForRead(ctx, lockedOrder.party_id);
      if (card.kind === 'store_credit' && cardCanonicalPartyId && orderCanonicalParty !== cardCanonicalPartyId) {
        throw new DomainError('STORE_CREDIT_PARTY_MISMATCH', 403, 'Ví trả trước chỉ dùng cho đúng khách hàng sở hữu');
      }
      targetPartyId = orderCanonicalParty;
      const orderTotal = money(lockedOrder.total);
      if (orderTotal.lte(0)) {
        throw new DomainError('GIFT_CARD_AMOUNT_INVALID', 422, 'Tổng đơn hàng phải lớn hơn 0 để áp dụng thẻ quà tặng');
      }
      if (input.amount) {
        const requested = money(input.amount);
        if (requested.gt(currentBalance)) {
          throw new DomainError('GIFT_CARD_INSUFFICIENT_BALANCE', 409, 'Số tiền muốn trừ vượt quá số dư còn lại trên thẻ');
        }
        if (requested.gt(orderTotal)) {
          throw new DomainError('GIFT_CARD_EXCEEDS_TARGET', 422, 'Số tiền áp dụng không được vượt quá tổng đơn hàng');
        }
        applied = requested;
      } else {
        applied = currentBalance.gt(orderTotal) ? orderTotal : currentBalance;
      }
      targetAmountDue = trimDecimalString(orderTotal.minus(applied).toFixed(4));

      await ctx.trx
        .updateTable('ludy_crm.sales_order')
        .set({
          gift_card_id: card.id,
          gift_card_code: card.code_norm,
          gift_card_applied_amount: applied.toFixed(4),
          version: lockedOrder.version + 1,
          updated_by: userId,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', lockedOrder.id)
        .execute();
    } else {
      if (applied.lte(0)) {
        throw new DomainError('GIFT_CARD_AMOUNT_INVALID', 422, 'Số tiền sử dụng phải lớn hơn 0');
      }
      if (applied.gt(currentBalance)) {
        throw new DomainError('GIFT_CARD_INSUFFICIENT_BALANCE', 409, 'Số tiền muốn trừ vượt quá số dư còn lại trên thẻ');
      }
    }

    const nextBalance = currentBalance.minus(applied);
    if (nextBalance.lt(0)) {
      throw new DomainError('GIFT_CARD_INSUFFICIENT_BALANCE', 409, 'Số tiền muốn trừ vượt quá số dư còn lại trên thẻ');
    }
    const nextStatus: GiftCardStatus = nextBalance.eq(0) ? 'depleted' : 'active';
    const deltaNeg = applied.negated().toFixed(4);

    await ctx.trx
      .updateTable('ludy_crm.gift_card')
      .set({
        balance_amount: nextBalance.toFixed(4),
        status: nextStatus,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', card.id)
      .execute();

    const ledgerRow = await ctx.trx
      .insertInto('ludy_crm.gift_card_ledger')
      .values({
        org_id: ctx.orgId,
        gift_card_id: card.id,
        entry_kind: 'redeem',
        delta_amount: deltaNeg,
        balance_after: nextBalance.toFixed(4),
        currency: card.currency,
        quote_id: input.quoteId ?? null,
        sales_order_id: input.salesOrderId ?? null,
        party_id: targetPartyId,
        note: input.note ? input.note.slice(0, 300) : null,
        actor_user_id: userId,
        occurred_at: ctx.now,
      })
      .returning([
        'id',
        'gift_card_id',
        'entry_kind',
        'delta_amount',
        'balance_after',
        'currency',
        'quote_id',
        'sales_order_id',
        'party_id',
        'note',
        'actor_user_id',
        'occurred_at',
      ])
      .executeTakeFirstOrThrow();

    const cardView = await loadGiftCardView(ctx, card.id, nowMs);
    if (!cardView) {
      throw new DomainError('GIFT_CARD_NOT_FOUND', 404, 'Không tìm thấy thẻ quà tặng');
    }

    if (targetPartyId) {
      const maskedCode = maskGiftCardCode(card.code_norm);
      await ctx.activity(
        'kernel.party',
        targetPartyId,
        'crm.gift_card.redeemed',
        `Đã sử dụng ${formatVndReadable(applied.toFixed(4), card.currency)} từ mã ${maskedCode} (còn ${formatVndReadable(nextBalance.toFixed(4), card.currency)})`,
      );
    }

    ctx.audit({
      giftCardId: card.id,
      code: card.code_norm,
      appliedAmount: trimDecimalString(applied.toFixed(4)),
      balanceAfter: trimDecimalString(nextBalance.toFixed(4)),
      quoteId: input.quoteId ?? null,
      salesOrderId: input.salesOrderId ?? null,
      partyId: targetPartyId,
    });

    return zGiftCardRedeemResult.parse({
      card: cardView,
      entry: mapLedgerRow({
        ...ledgerRow,
        delta_amount: String(ledgerRow.delta_amount),
        balance_after: String(ledgerRow.balance_after),
      }),
      appliedAmount: trimDecimalString(applied.toFixed(4)),
      targetAmountDue,
    });
  },
});

export const giftCardRestore = defineCommand({
  name: 'crm.gift_card.restore',
  input: zGiftCardRestoreInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'crm.gift_card', id: input.giftCardId }),
  handler: async (ctx, input): Promise<GiftCardRestoreResult> => {
    const userId = requireUserActor(ctx.actor);
    const restoreAmt = money(input.amount);
    if (restoreAmt.lte(0)) {
      throw new DomainError('GIFT_CARD_AMOUNT_INVALID', 422, 'Số tiền hoàn lại phải lớn hơn 0');
    }

    // Lock target first when provided (matching canonical target -> gift_card lock order)
    // and refuse restoring credit still actively applied to an open quote or sales order.
    let expiredSentQuoteToAdjust: { id: string; gift_card_applied_amount: string } | null = null;
    if (input.quoteId) {
      const qRes = await sql<{
        id: string;
        status: string;
        valid_until: Date | string | null;
        payment_status: string;
        gift_card_id: string | null;
        gift_card_applied_amount: string;
      }>`
        SELECT id, status, valid_until, payment_status, gift_card_id, gift_card_applied_amount::text AS gift_card_applied_amount
        FROM ludy_crm.quote
        WHERE org_id = ${ctx.orgId}::uuid
          AND id = ${input.quoteId}::uuid
        FOR UPDATE
      `.execute(ctx.trx);
      const q = qRes.rows[0];
      if (!q) {
        throw new DomainError('QUOTE_NOT_FOUND', 404, 'Không tìm thấy báo giá');
      }
      if (q.gift_card_id === input.giftCardId && q.status !== 'declined' && q.status !== 'superseded') {
        const todayRes = await sql<{ today: string }>`
          SELECT (pg_catalog.now() AT TIME ZONE 'Asia/Ho_Chi_Minh')::date::text AS today
        `.execute(ctx.trx);
        const todayVn = todayRes.rows[0]?.today ?? vietnamDate(ctx.now);
        const validUntilStr =
          q.valid_until instanceof Date ? q.valid_until.toISOString().slice(0, 10) : q.valid_until ? String(q.valid_until).slice(0, 10) : null;
        const hasOpenOrder = await ctx.trx
          .selectFrom('ludy_crm.sales_order')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('quote_id', '=', q.id)
          .where('status', '<>', 'cancelled')
          .executeTakeFirst();
        if (
          q.status === 'sent' &&
          q.payment_status === 'unpaid' &&
          validUntilStr !== null &&
          validUntilStr < todayVn &&
          !hasOpenOrder
        ) {
          expiredSentQuoteToAdjust = { id: q.id, gift_card_applied_amount: q.gift_card_applied_amount };
        } else {
          throw new DomainError(
            'GIFT_CARD_STILL_APPLIED',
            409,
            'Thẻ quà tặng vẫn đang áp dụng trên báo giá đang hoạt động nên chưa thể hoàn lại số dư',
          );
        }
      }
    }
    let orderLinkedQuoteId: string | null = null;
    if (input.salesOrderId) {
      const oRes = await sql<{ id: string; quote_id: string | null; status: string; gift_card_id: string | null }>`
        SELECT id, quote_id, status, gift_card_id
        FROM ludy_crm.sales_order
        WHERE org_id = ${ctx.orgId}::uuid
          AND id = ${input.salesOrderId}::uuid
        FOR UPDATE
      `.execute(ctx.trx);
      const o = oRes.rows[0];
      if (!o) {
        throw new DomainError('SALES_ORDER_NOT_FOUND', 404, 'Không tìm thấy đơn hàng');
      }
      if (o.gift_card_id === input.giftCardId && o.status !== 'cancelled') {
        throw new DomainError(
          'GIFT_CARD_STILL_APPLIED',
          409,
          'Thẻ quà tặng vẫn đang áp dụng trên đơn hàng chưa hủy nên chưa thể hoàn lại số dư',
        );
      }
      orderLinkedQuoteId = o.quote_id;
    }

    const locked = await sql<{
      id: string;
      code_norm: string;
      currency: string;
      initial_amount: string;
      balance_amount: string;
      party_id: string | null;
      status: string;
      expires_at: Date | string | null;
      erased_at: Date | string | null;
    }>`
      SELECT id, code_norm, currency, initial_amount::text AS initial_amount,
             balance_amount::text AS balance_amount, party_id, status, expires_at, erased_at
      FROM ludy_crm.gift_card
      WHERE org_id = ${ctx.orgId}::uuid
        AND id = ${input.giftCardId}::uuid
      FOR UPDATE
    `.execute(ctx.trx);
    const card = locked.rows[0];
    if (!card || card.erased_at !== null) {
      throw new DomainError('GIFT_CARD_NOT_FOUND', 404, 'Không tìm thấy thẻ quà tặng');
    }
    if (card.status === 'voided') {
      throw new DomainError('GIFT_CARD_VOIDED', 409, 'Không thể hoàn số dư cho thẻ quà tặng đã bị hủy');
    }

    const currencyRow = await ctx.trx
      .selectFrom('ludy_kernel.currency')
      .select('minor_units')
      .where('code', '=', card.currency)
      .executeTakeFirst();
    const minorUnits = currencyRow?.minor_units ?? 0;
    if (restoreAmt.decimalPlaces() > minorUnits) {
      throw new DomainError(
        'GIFT_CARD_AMOUNT_INVALID',
        422,
        minorUnits === 0
          ? `Số tiền hoàn lại bằng ${card.currency} phải là số nguyên`
          : `Số tiền hoàn lại bằng ${card.currency} chỉ hỗ trợ tối đa ${minorUnits} chữ số thập phân`,
      );
    }

    if (input.quoteId) {
      const netRes = await sql<{ net_redeemed: string }>`
        SELECT COALESCE(pg_catalog.sum(-delta_amount), 0)::text AS net_redeemed
        FROM ludy_crm.gift_card_ledger
        WHERE org_id = ${ctx.orgId}::uuid
          AND gift_card_id = ${card.id}::uuid
          AND quote_id = ${input.quoteId}::uuid
          AND entry_kind IN ('redeem', 'refund_restore')
      `.execute(ctx.trx);
      if (restoreAmt.gt(money(netRes.rows[0]?.net_redeemed ?? '0'))) {
        throw new DomainError(
          'GIFT_CARD_RESTORE_EXCEEDS_INITIAL',
          422,
          'Số tiền hoàn lại vượt quá số tiền thẻ quà tặng đã khấu trừ trên báo giá này',
        );
      }
    } else if (input.salesOrderId) {
      const netRes = orderLinkedQuoteId
        ? await sql<{ net_redeemed: string }>`
            SELECT COALESCE(pg_catalog.sum(-delta_amount), 0)::text AS net_redeemed
            FROM ludy_crm.gift_card_ledger
            WHERE org_id = ${ctx.orgId}::uuid
              AND gift_card_id = ${card.id}::uuid
              AND (sales_order_id = ${input.salesOrderId}::uuid OR quote_id = ${orderLinkedQuoteId}::uuid)
              AND entry_kind IN ('redeem', 'refund_restore')
          `.execute(ctx.trx)
        : await sql<{ net_redeemed: string }>`
            SELECT COALESCE(pg_catalog.sum(-delta_amount), 0)::text AS net_redeemed
            FROM ludy_crm.gift_card_ledger
            WHERE org_id = ${ctx.orgId}::uuid
              AND gift_card_id = ${card.id}::uuid
              AND sales_order_id = ${input.salesOrderId}::uuid
              AND entry_kind IN ('redeem', 'refund_restore')
          `.execute(ctx.trx);
      if (restoreAmt.gt(money(netRes.rows[0]?.net_redeemed ?? '0'))) {
        throw new DomainError(
          'GIFT_CARD_RESTORE_EXCEEDS_INITIAL',
          422,
          'Số tiền hoàn lại vượt quá số tiền thẻ quà tặng đã khấu trừ trên đơn hàng này',
        );
      }
    } else {
      const netRes = await sql<{ net_redeemed: string }>`
        SELECT COALESCE(pg_catalog.sum(-delta_amount), 0)::text AS net_redeemed
        FROM ludy_crm.gift_card_ledger
        WHERE org_id = ${ctx.orgId}::uuid
          AND gift_card_id = ${card.id}::uuid
          AND quote_id IS NULL
          AND sales_order_id IS NULL
          AND entry_kind IN ('redeem', 'refund_restore')
      `.execute(ctx.trx);
      if (restoreAmt.gt(money(netRes.rows[0]?.net_redeemed ?? '0'))) {
        throw new DomainError(
          'GIFT_CARD_RESTORE_EXCEEDS_INITIAL',
          422,
          'Số tiền hoàn lại thủ công vượt quá số tiền đã khấu trừ thủ công chưa gắn báo giá hoặc đơn hàng',
        );
      }
    }

    const initial = money(card.initial_amount);
    const current = money(card.balance_amount);
    const nextBalance = current.plus(restoreAmt);
    if (nextBalance.gt(initial)) {
      throw new DomainError('GIFT_CARD_RESTORE_EXCEEDS_INITIAL', 422, 'Số dư sau hoàn lại không được vượt quá mệnh giá ban đầu');
    }
    const nowMs = ctx.now.getTime();
    const isExpired = card.status === 'expired' || (card.expires_at !== null && new Date(card.expires_at).getTime() <= nowMs);
    const nextStatus: GiftCardStatus = isExpired ? 'expired' : 'active';

    await ctx.trx
      .updateTable('ludy_crm.gift_card')
      .set({
        balance_amount: nextBalance.toFixed(4),
        status: nextStatus,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', card.id)
      .execute();

    if (expiredSentQuoteToAdjust) {
      const remainingOnQuote = money(expiredSentQuoteToAdjust.gift_card_applied_amount).minus(restoreAmt);
      if (remainingOnQuote.lte(0)) {
        await ctx.trx
          .updateTable('ludy_crm.quote')
          .set({
            gift_card_id: null,
            gift_card_code: null,
            gift_card_applied_amount: '0',
            version: sql`version + 1`,
            updated_by: userId,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', expiredSentQuoteToAdjust.id)
          .execute();
      } else {
        await ctx.trx
          .updateTable('ludy_crm.quote')
          .set({
            gift_card_applied_amount: remainingOnQuote.toFixed(4),
            version: sql`version + 1`,
            updated_by: userId,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', expiredSentQuoteToAdjust.id)
          .execute();
      }
    }

    const ledgerRow = await ctx.trx
      .insertInto('ludy_crm.gift_card_ledger')
      .values({
        org_id: ctx.orgId,
        gift_card_id: card.id,
        entry_kind: 'refund_restore',
        delta_amount: restoreAmt.toFixed(4),
        balance_after: nextBalance.toFixed(4),
        currency: card.currency,
        quote_id: input.quoteId ?? null,
        sales_order_id: input.salesOrderId ?? null,
        party_id: card.party_id,
        note: input.note ? input.note.slice(0, 300) : null,
        actor_user_id: userId,
        occurred_at: ctx.now,
      })
      .returning([
        'id',
        'gift_card_id',
        'entry_kind',
        'delta_amount',
        'balance_after',
        'currency',
        'quote_id',
        'sales_order_id',
        'party_id',
        'note',
        'actor_user_id',
        'occurred_at',
      ])
      .executeTakeFirstOrThrow();

    const cardView = await loadGiftCardView(ctx, card.id, nowMs);
    if (!cardView) {
      throw new DomainError('GIFT_CARD_NOT_FOUND', 404, 'Không tìm thấy thẻ quà tặng');
    }

    ctx.audit({
      giftCardId: card.id,
      code: card.code_norm,
      restoredAmount: trimDecimalString(restoreAmt.toFixed(4)),
      balanceAfter: trimDecimalString(nextBalance.toFixed(4)),
    });

    return zGiftCardRestoreResult.parse({
      card: cardView,
      entry: mapLedgerRow({
        ...ledgerRow,
        delta_amount: String(ledgerRow.delta_amount),
        balance_after: String(ledgerRow.balance_after),
      }),
    });
  },
});

export const giftCardVoid = defineCommand({
  name: 'crm.gift_card.void',
  input: zGiftCardVoidInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'crm.gift_card', id: input.giftCardId }),
  handler: async (ctx, input): Promise<GiftCardVoidResult> => {
    const userId = requireUserActor(ctx.actor);

    const locked = await sql<{
      id: string;
      code_norm: string;
      currency: string;
      balance_amount: string;
      party_id: string | null;
      status: string;
      erased_at: Date | string | null;
    }>`
      SELECT id, code_norm, currency, balance_amount::text AS balance_amount,
             party_id, status, erased_at
      FROM ludy_crm.gift_card
      WHERE org_id = ${ctx.orgId}::uuid
        AND id = ${input.giftCardId}::uuid
      FOR UPDATE
    `.execute(ctx.trx);
    const card = locked.rows[0];
    if (!card || card.erased_at !== null) {
      throw new DomainError('GIFT_CARD_NOT_FOUND', 404, 'Không tìm thấy thẻ quà tặng');
    }
    if (card.status === 'voided') {
      throw new DomainError('GIFT_CARD_ALREADY_VOIDED', 409, 'Thẻ quà tặng này đã bị hủy trước đó');
    }

    const activeQuoteRef = await ctx.trx
      .selectFrom('ludy_crm.quote')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('gift_card_id', '=', card.id)
      .where('gift_card_applied_amount', '>', '0')
      .where('status', 'in', ['draft', 'sent'])
      .limit(1)
      .executeTakeFirst();
    if (activeQuoteRef) {
      throw new DomainError(
        'GIFT_CARD_ACTIVE_REFERENCE',
        409,
        'Không thể hủy thẻ quà tặng đang được áp dụng trên báo giá còn hiệu lực',
      );
    }

    const activeOrderRef = await ctx.trx
      .selectFrom('ludy_crm.sales_order')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('gift_card_id', '=', card.id)
      .where('gift_card_applied_amount', '>', '0')
      .where('status', 'in', ['pending_confirmation', 'confirmed'])
      .where('payment_status', '!=', 'paid')
      .limit(1)
      .executeTakeFirst();
    if (activeOrderRef) {
      throw new DomainError(
        'GIFT_CARD_ACTIVE_REFERENCE',
        409,
        'Không thể hủy thẻ quà tặng đang được áp dụng trên đơn hàng chưa thanh toán',
      );
    }

    const remaining = money(card.balance_amount);
    await ctx.trx
      .updateTable('ludy_crm.gift_card')
      .set({
        balance_amount: '0.0000',
        status: 'voided',
        voided_at: ctx.now,
        voided_by: userId,
        void_reason: input.reason ?? null,
        token_sha256: null,
        token_revoked_at: ctx.now,
        token_revoked_by: userId,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', card.id)
      .execute();

    let entryView: GiftCardLedgerEntryView | null = null;
    if (remaining.gt(0)) {
      const ledgerRow = await ctx.trx
        .insertInto('ludy_crm.gift_card_ledger')
        .values({
          org_id: ctx.orgId,
          gift_card_id: card.id,
          entry_kind: 'void',
          delta_amount: remaining.negated().toFixed(4),
          balance_after: '0.0000',
          currency: card.currency,
          quote_id: null,
          sales_order_id: null,
          party_id: card.party_id,
          // Keep free-text void reason only on ludy_crm.gift_card.void_reason so PDPL erasure clears it completely.
          note: null,
          actor_user_id: userId,
          occurred_at: ctx.now,
        })
        .returning([
          'id',
          'gift_card_id',
          'entry_kind',
          'delta_amount',
          'balance_after',
          'currency',
          'quote_id',
          'sales_order_id',
          'party_id',
          'note',
          'actor_user_id',
          'occurred_at',
        ])
        .executeTakeFirstOrThrow();
      entryView = mapLedgerRow({
        ...ledgerRow,
        delta_amount: String(ledgerRow.delta_amount),
        balance_after: String(ledgerRow.balance_after),
      });
    }

    const cardView = await loadGiftCardView(ctx, card.id, ctx.now.getTime());
    if (!cardView) {
      throw new DomainError('GIFT_CARD_NOT_FOUND', 404, 'Không tìm thấy thẻ quà tặng');
    }

    ctx.audit({
      giftCardId: card.id,
      code: card.code_norm,
      voidedBalance: trimDecimalString(remaining.toFixed(4)),
    });

    return zGiftCardVoidResult.parse({
      card: cardView,
      entry: entryView,
    });
  },
});

export const giftCardLinkCreate = defineCommand({
  name: 'crm.gift_card.link_create',
  input: zGiftCardLinkCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF,
  noIdempotency: true,
  target: (input) => ({ type: 'crm.gift_card', id: input.giftCardId }),
  handler: async (ctx, input): Promise<GiftCardLinkCreated> => {
    const userId = requireUserActor(ctx.actor);
    const locked = await sql<{ id: string; code_norm: string; status: string; erased_at: Date | string | null }>`
      SELECT id, code_norm, status, erased_at
      FROM ludy_crm.gift_card
      WHERE org_id = ${ctx.orgId}::uuid
        AND id = ${input.giftCardId}::uuid
      FOR UPDATE
    `.execute(ctx.trx);
    const card = locked.rows[0];
    if (!card || card.erased_at !== null) {
      throw new DomainError('GIFT_CARD_NOT_FOUND', 404, 'Không tìm thấy thẻ quà tặng');
    }
    if (card.status === 'voided') {
      throw new DomainError('GIFT_CARD_VOIDED', 409, 'Không thể tạo liên kết công khai cho thẻ đã bị hủy');
    }

    const minted = mintGiftCardToken();
    await ctx.trx
      .updateTable('ludy_crm.gift_card')
      .set({
        token_sha256: minted.tokenHash,
        token_revoked_at: null,
        token_revoked_by: null,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', card.id)
      .execute();

    ctx.audit({ giftCardId: card.id, code: card.code_norm, linkRotated: true });
    return zGiftCardLinkCreated.parse({
      giftCardId: card.id,
      code: card.code_norm,
      token: minted.token,
      path: minted.path,
    });
  },
});

export const giftCardLinkRevoke = defineCommand({
  name: 'crm.gift_card.revoke_link',
  input: zGiftCardLinkRevokeInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF,
  target: (input) => ({ type: 'crm.gift_card', id: input.giftCardId }),
  handler: async (ctx, input): Promise<GiftCardLinkRevoked> => {
    const userId = requireUserActor(ctx.actor);
    const locked = await sql<{ id: string; erased_at: Date | string | null }>`
      SELECT id, erased_at
      FROM ludy_crm.gift_card
      WHERE org_id = ${ctx.orgId}::uuid
        AND id = ${input.giftCardId}::uuid
      FOR UPDATE
    `.execute(ctx.trx);
    const card = locked.rows[0];
    if (!card || card.erased_at !== null) {
      throw new DomainError('GIFT_CARD_NOT_FOUND', 404, 'Không tìm thấy thẻ quà tặng');
    }

    await ctx.trx
      .updateTable('ludy_crm.gift_card')
      .set({
        token_sha256: null,
        token_revoked_at: ctx.now,
        token_revoked_by: userId,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', card.id)
      .execute();

    ctx.audit({ giftCardId: card.id, linkRevoked: true });
    return zGiftCardLinkRevoked.parse({
      giftCardId: card.id,
      revokedAt: ctx.now.toISOString(),
    });
  },
});

export const giftCardSendExpiryReminder = defineCommand({
  name: 'crm.gift_card.send_expiry_reminder',
  input: zGiftCardSendExpiryReminderInput,
  risk: 'R2',
  sideEffect: 'external',
  access: STAFF,
  target: (input) => ({ type: 'crm.gift_card', id: input.giftCardId }),
  handler: async (ctx, input): Promise<GiftCardSendExpiryReminderResult> => {
    const userId = requireUserActor(ctx.actor);

    // Peek party_id without a lock first so we always acquire party -> gift_card lock order
    // (matching PDPL personal-data erasure) and avoid 40P01 deadlocks.
    const peekCard = await ctx.trx
      .selectFrom('ludy_crm.gift_card')
      .select(['party_id', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.giftCardId)
      .executeTakeFirst();
    if (!peekCard || peekCard.erased_at !== null) {
      throw new DomainError('GIFT_CARD_NOT_FOUND', 404, 'Không tìm thấy thẻ quà tặng');
    }
    if (peekCard.party_id) {
      await sql`
        SELECT id FROM ludy_kernel.party
        WHERE org_id = ${ctx.orgId}::uuid
          AND id = ${peekCard.party_id}::uuid
        FOR SHARE
      `.execute(ctx.trx);
    }

    const locked = await sql<{
      id: string;
      kind: string;
      code_norm: string;
      currency: string;
      balance_amount: string;
      party_id: string | null;
      expires_at: Date | string | null;
      expiry_reminded_at: Date | string | null;
      status: string;
      erased_at: Date | string | null;
    }>`
      SELECT id, kind, code_norm, currency, balance_amount::text AS balance_amount,
             party_id, expires_at, expiry_reminded_at, status, erased_at
      FROM ludy_crm.gift_card
      WHERE org_id = ${ctx.orgId}::uuid
        AND id = ${input.giftCardId}::uuid
      FOR UPDATE
    `.execute(ctx.trx);
    const card = locked.rows[0];
    if (!card || card.erased_at !== null) {
      throw new DomainError('GIFT_CARD_NOT_FOUND', 404, 'Không tìm thấy thẻ quà tặng');
    }
    if (card.party_id !== peekCard.party_id) {
      throw new DomainError(
        'GIFT_CARD_STATE_CHANGED',
        409,
        'Thông tin thẻ quà tặng vừa thay đổi; vui lòng tải lại và thử lại',
      );
    }
    const effStatus = effectiveGiftCardStatus(card.status as GiftCardStatus, card.balance_amount, card.expires_at, ctx.now.getTime());
    if (effStatus !== 'active') {
      throw new DomainError('GIFT_CARD_NOT_ACTIVE', 409, 'Chỉ gửi nhắc hạn cho thẻ còn hoạt động và còn số dư');
    }
    const expiresAtIso = card.expires_at ? iso(card.expires_at) : null;
    if (
      (input.expectedBalanceAmount !== undefined && !money(card.balance_amount).equals(money(input.expectedBalanceAmount))) ||
      (input.expectedExpiresAt !== undefined && expiresAtIso !== input.expectedExpiresAt)
    ) {
      throw new DomainError(
        'GIFT_CARD_STATE_CHANGED',
        409,
        'Số dư hoặc ngày hết hạn của thẻ quà tặng đã thay đổi kể từ lúc tạo bản nháp; vui lòng tạo lại bản nháp mới',
      );
    }
    if (
      card.expiry_reminded_at !== null &&
      ctx.now.getTime() - new Date(card.expiry_reminded_at).getTime() < GIFT_CARD_REMINDER_COOLDOWN_DAYS * DAY_MS
    ) {
      throw new DomainError(
        'GIFT_CARD_REMINDER_COOLDOWN',
        409,
        'Thẻ quà tặng này vừa được gửi nhắc hạn gần đây; vui lòng chờ hết thời gian giãn cách trước khi gửi lại',
      );
    }
    if (!card.party_id) {
      throw new DomainError('GIFT_CARD_NO_PARTY', 422, 'Thẻ quà tặng chưa gắn khách hàng nên không có địa chỉ email nhận nhắc hạn');
    }

    const party = await resolveCanonicalPartyForWrite(ctx, card.party_id);
    const email = party.email?.trim() ?? '';
    const normalizedEmail = email.toLowerCase();
    if (input.expectedRecipientEmail !== undefined) {
      const expectedEmail = input.expectedRecipientEmail.trim().toLowerCase();
      if (!normalizedEmail || normalizedEmail !== expectedEmail) {
        throw new DomainError(
          'GIFT_CARD_RECIPIENT_CHANGED',
          409,
          'Địa chỉ email nhận nhắc hạn của khách hàng đã thay đổi kể từ lúc tạo đề xuất; vui lòng tạo lại đề xuất mới',
        );
      }
    }
    if (!email || !email.includes('@')) {
      throw new DomainError('GIFT_CARD_NO_EMAIL', 422, 'Khách hàng chưa có địa chỉ email để gửi nhắc hạn thẻ');
    }

    const addrHash = await mailAddressHash(ctx, email);
    if (
      (await isSuppressed(ctx, addrHash, 'transactional', ctx.now)) ||
      (await isSuppressed(ctx, addrHash, 'marketing', ctx.now)) ||
      (await isEmailUnsubscribed(ctx, email, party.canonicalId))
    ) {
      throw new DomainError(
        'GIFT_CARD_EMAIL_SUPPRESSED',
        422,
        'Địa chỉ email này đã từ chối nhận thư hoặc đang bị chặn nên không thể gửi nhắc hạn thẻ',
      );
    }

    const tenant = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['name', 'localization_pack'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirstOrThrow();
    const locale: 'vi' | 'en' = tenant.localization_pack === 'global' ? 'en' : 'vi';
    const orgName = tenant.name.trim() || 'Shop';
    const balanceTrimmed = trimDecimalString(card.balance_amount);

    const defaults = formatDefaultGiftCardExpiryEmail({
      code: card.code_norm,
      kind: card.kind as GiftCardKind,
      orgName,
      balanceAmount: balanceTrimmed,
      currency: card.currency,
      expiresAt: expiresAtIso,
      locale,
    });
    const subject = (input.subject?.trim() || defaults.subject).slice(0, 200);
    const body = (input.body?.trim() || defaults.body).slice(0, 2000);

    const mail = await createMailMessage(ctx, {
      stream: 'transactional',
      source: GIFT_CARD_EXPIRY_MAIL_SOURCE,
      sourceId: card.id,
      templateKey: GIFT_CARD_EXPIRY_MAIL_TEMPLATE,
      to: email,
      subject,
      payload: {
        giftCardId: card.id,
        kind: card.kind,
        code: card.code_norm,
        orgName,
        balanceAmount: balanceTrimmed,
        currency: card.currency,
        expiresAt: expiresAtIso,
        body,
        locale,
      },
      status: 'queued',
    });
    if (mail.status === 'suppressed') {
      throw new DomainError(
        'GIFT_CARD_EMAIL_SUPPRESSED',
        422,
        'Địa chỉ email này đang bị chặn nên không thể gửi nhắc hạn thẻ',
      );
    }

    await ctx.trx
      .updateTable('ludy_crm.gift_card')
      .set({
        expiry_reminded_at: ctx.now,
        expiry_reminded_by: userId,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', card.id)
      .execute();

    await ctx.activity(
      'kernel.party',
      party.canonicalId,
      'crm.gift_card.expiry_reminded',
      `Đã gửi nhắc sử dụng thẻ ${maskGiftCardCode(card.code_norm)} (số dư còn ${formatVndReadable(balanceTrimmed, card.currency)})`,
    );

    ctx.audit({
      giftCardId: card.id,
      code: card.code_norm,
      partyId: party.canonicalId,
      mailId: mail.id,
      balanceAmount: balanceTrimmed,
    });

    return zGiftCardSendExpiryReminderResult.parse({
      giftCardId: card.id,
      mailId: mail.id,
      expiryRemindedAt: ctx.now.toISOString(),
    });
  },
});

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------
export const giftCardList = defineQuery({
  name: 'crm.gift_card.list',
  input: zGiftCardListInput,
  access: ALL,
  handler: async (ctx, input): Promise<GiftCardListResult> => {
    const limit = input.limit ?? GIFT_CARD_LIST_MAX;
    let canonicalPartyId: string | null = null;
    if (input.partyId) {
      canonicalPartyId = await resolveCanonicalPartyForRead(ctx, input.partyId);
      if (!canonicalPartyId) {
        return zGiftCardListResult.parse({
          cards: [],
          activeCount: 0,
          expiringSoonCount: 0,
          totalActiveBalanceVnd: '0',
        });
      }
    }

    const now = new Date();
    const nowMs = now.getTime();
    const expiringCutoff = new Date(nowMs + GIFT_CARD_EXPIRING_SOON_DAYS * DAY_MS);

    const maskCode = ctx.role === 'viewer';
    const kindClause = input.kind ? sql`AND gc.kind = ${input.kind}` : sql``;
    const partyClause =
      canonicalPartyId !== null
        ? sql`AND COALESCE(pk.id, gc.party_id) = ${canonicalPartyId}::uuid`
        : sql``;
    const searchTerm = input.search?.trim();
    const searchPattern = searchTerm ? `%${searchTerm.replace(/[\\%_]/g, '\\$&')}%` : null;
    const searchClause = searchPattern
      ? maskCode
        ? sql`AND (pk.name ILIKE ${searchPattern} ESCAPE '\' OR gc.recipient_label ILIKE ${searchPattern} ESCAPE '\')`
        : sql`AND (gc.code_norm ILIKE ${searchPattern} ESCAPE '\' OR pk.name ILIKE ${searchPattern} ESCAPE '\' OR gc.recipient_label ILIKE ${searchPattern} ESCAPE '\')`
      : sql``;

    const filterClause =
      input.filter === 'active'
        ? sql`AND gc.status = 'active' AND gc.balance_amount > 0 AND (gc.expires_at IS NULL OR gc.expires_at > ${now}::timestamptz)`
        : input.filter === 'expiring_soon'
          ? sql`AND gc.status = 'active' AND gc.balance_amount > 0 AND gc.expires_at IS NOT NULL AND gc.expires_at > ${now}::timestamptz AND gc.expires_at <= ${expiringCutoff}::timestamptz`
          : input.filter === 'depleted'
            ? sql`AND (gc.status = 'depleted' OR (gc.status = 'active' AND gc.balance_amount <= 0))`
            : input.filter === 'expired'
              ? sql`AND (gc.status = 'expired' OR (gc.status = 'active' AND gc.expires_at IS NOT NULL AND gc.expires_at <= ${now}::timestamptz))`
              : input.filter === 'voided'
                ? sql`AND gc.status = 'voided'`
                : sql``;

    const [rowsRes, statsRes] = await Promise.all([
      sql<RawGiftCardRow>`
        SELECT
          gc.id,
          gc.kind,
          gc.code_norm,
          gc.currency,
          gc.initial_amount::text AS initial_amount,
          gc.balance_amount::text AS balance_amount,
          COALESCE(pk.id, gc.party_id) AS party_id,
          pk.kind AS party_kind,
          pk.name AS party_name,
          pk.email AS party_email,
          gc.source_order_id,
          gc.recipient_label,
          gc.note,
          gc.token_sha256,
          gc.token_revoked_at,
          gc.issued_at,
          gc.expires_at,
          gc.status,
          gc.voided_at,
          gc.void_reason,
          gc.expiry_reminded_at,
          gc.created_at,
          gc.updated_at
        FROM ludy_crm.gift_card gc
        LEFT JOIN ludy_kernel.party p
          ON p.org_id = gc.org_id
         AND p.id = gc.party_id
        LEFT JOIN ludy_kernel.party pk
          ON pk.org_id = gc.org_id
         AND pk.id = COALESCE(p.duplicate_of, p.id)
        WHERE gc.org_id = ${ctx.orgId}::uuid
          AND gc.erased_at IS NULL
          ${kindClause}
          ${partyClause}
          ${searchClause}
          ${filterClause}
        ORDER BY
          CASE WHEN gc.status = 'active' AND gc.balance_amount > 0 AND (gc.expires_at IS NULL OR gc.expires_at > ${now}::timestamptz) THEN 0 ELSE 1 END,
          gc.expires_at ASC NULLS LAST,
          gc.created_at DESC,
          gc.id DESC
        LIMIT ${limit}
      `.execute(ctx.trx),
      sql<{ active_count: string; expiring_soon_count: string; total_active_vnd: string }>`
        SELECT
          pg_catalog.count(*) FILTER (
            WHERE gc.status = 'active'
              AND gc.balance_amount > 0
              AND (gc.expires_at IS NULL OR gc.expires_at > ${now}::timestamptz)
          )::text AS active_count,
          pg_catalog.count(*) FILTER (
            WHERE gc.status = 'active'
              AND gc.balance_amount > 0
              AND gc.expires_at IS NOT NULL
              AND gc.expires_at > ${now}::timestamptz
              AND gc.expires_at <= ${expiringCutoff}::timestamptz
          )::text AS expiring_soon_count,
          COALESCE(
            SUM(gc.balance_amount) FILTER (
              WHERE gc.status = 'active'
                AND gc.balance_amount > 0
                AND gc.currency = 'VND'
                AND (gc.expires_at IS NULL OR gc.expires_at > ${now}::timestamptz)
            ),
            0
          )::text AS total_active_vnd
        FROM ludy_crm.gift_card gc
        LEFT JOIN ludy_kernel.party p
          ON p.org_id = gc.org_id
         AND p.id = gc.party_id
        LEFT JOIN ludy_kernel.party pk
          ON pk.org_id = gc.org_id
         AND pk.id = COALESCE(p.duplicate_of, p.id)
        WHERE gc.org_id = ${ctx.orgId}::uuid
          AND gc.erased_at IS NULL
          ${kindClause}
          ${partyClause}
      `.execute(ctx.trx),
    ]);

    const stats = statsRes.rows[0];
    return zGiftCardListResult.parse({
      cards: rowsRes.rows.map((r) => mapGiftCardRow(r, nowMs, maskCode)),
      activeCount: Number.parseInt(stats?.active_count ?? '0', 10),
      expiringSoonCount: Number.parseInt(stats?.expiring_soon_count ?? '0', 10),
      totalActiveBalanceVnd: trimDecimalString(stats?.total_active_vnd ?? '0'),
    });
  },
});

export const giftCardGet = defineQuery({
  name: 'crm.gift_card.get',
  input: zGiftCardGetInput,
  access: ALL,
  handler: async (ctx, input): Promise<GiftCardDetail> => {
    const nowMs = Date.now();
    const card = await loadGiftCardView(ctx, input.giftCardId, nowMs, ctx.role === 'viewer');
    if (!card) {
      throw new DomainError('GIFT_CARD_NOT_FOUND', 404, 'Không tìm thấy thẻ quà tặng');
    }
    const ledger = await loadGiftCardLedger(ctx, card.id);
    return zGiftCardDetail.parse({ card, ledger });
  },
});

export const giftCardLedgerList = defineQuery({
  name: 'crm.gift_card.ledger_list',
  input: zGiftCardLedgerListInput,
  access: ALL,
  handler: async (ctx, input): Promise<GiftCardLedgerListResult> => {
    const exists = await ctx.trx
      .selectFrom('ludy_crm.gift_card')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.giftCardId)
      .where('erased_at', 'is', null)
      .executeTakeFirst();
    if (!exists) {
      throw new DomainError('GIFT_CARD_NOT_FOUND', 404, 'Không tìm thấy thẻ quà tặng');
    }
    const entries = await loadGiftCardLedger(ctx, input.giftCardId, input.limit ?? GIFT_CARD_LEDGER_LIMIT);
    return zGiftCardLedgerListResult.parse({ giftCardId: input.giftCardId, entries });
  },
});

export const giftCardPartySummary = defineQuery({
  name: 'crm.gift_card.party_summary',
  input: zGiftCardPartySummaryInput,
  access: ALL,
  handler: async (ctx, input): Promise<GiftCardPartySummaryResult> => {
    const canonicalPartyId = await resolveCanonicalPartyForRead(ctx, input.partyId);
    if (!canonicalPartyId) {
      throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy khách hàng');
    }
    const now = new Date();
    const nowMs = now.getTime();
    const res = await sql<RawGiftCardRow>`
      SELECT
        gc.id,
        gc.kind,
        gc.code_norm,
        gc.currency,
        gc.initial_amount::text AS initial_amount,
        gc.balance_amount::text AS balance_amount,
        COALESCE(pk.id, gc.party_id) AS party_id,
        pk.kind AS party_kind,
        pk.name AS party_name,
        pk.email AS party_email,
        gc.source_order_id,
        gc.recipient_label,
        gc.note,
        gc.token_sha256,
        gc.token_revoked_at,
        gc.issued_at,
        gc.expires_at,
        gc.status,
        gc.voided_at,
        gc.void_reason,
        gc.expiry_reminded_at,
        gc.created_at,
        gc.updated_at
      FROM ludy_crm.gift_card gc
      JOIN ludy_kernel.party p
        ON p.org_id = gc.org_id
       AND p.id = gc.party_id
      JOIN ludy_kernel.party pk
        ON pk.org_id = gc.org_id
       AND pk.id = COALESCE(p.duplicate_of, p.id)
      WHERE gc.org_id = ${ctx.orgId}::uuid
        AND pk.id = ${canonicalPartyId}::uuid
        AND gc.erased_at IS NULL
      ORDER BY
        CASE WHEN gc.status = 'active' AND gc.balance_amount > 0 AND (gc.expires_at IS NULL OR gc.expires_at > ${now}::timestamptz) THEN 0 ELSE 1 END,
        gc.expires_at ASC NULLS LAST,
        gc.created_at DESC
      LIMIT 50
    `.execute(ctx.trx);

    const maskCode = ctx.role === 'viewer';
    const cards = res.rows.map((r) => mapGiftCardRow(r, nowMs, maskCode));
    let activeCount = 0;
    let totalVnd = money('0');
    for (const c of cards) {
      if (c.effectiveStatus === 'active') {
        activeCount += 1;
        if (c.currency === 'VND') {
          totalVnd = totalVnd.plus(money(c.balanceAmount));
        }
      }
    }
    return zGiftCardPartySummaryResult.parse({
      partyId: canonicalPartyId,
      cards,
      activeCount,
      totalActiveBalanceVnd: trimDecimalString(totalVnd.toFixed(4)),
    });
  },
});

export interface GiftCardExpiryDraftSource {
  giftCardId: string;
  kind: GiftCardKind;
  code: string;
  balanceAmount: string;
  currency: string;
  expiresAt: string | null;
  daysLeft: number | null;
  orgName: string;
  localizationPack: LocalizationPack;
  aiBlocked: boolean;
}

// Read-only minimal non-PII facts for Dy's gift card expiry reminder drafting (zero customer name/email/notes).
// Enforces ALL AI kill switches: global `ai`, org/module `kill_switch`, and `conversation_setting.auto_draft`.
export const giftCardExpiryDraftSource = defineQuery({
  name: 'crm.gift_card.expiry_draft_source',
  input: z.strictObject({ giftCardId: z.uuid() }),
  access: STAFF,
  handler: async (ctx, input): Promise<GiftCardExpiryDraftSource> => {
    const nowMs = Date.now();
    const [card, tenant, gateResult] = await Promise.all([
      loadGiftCardView(ctx, input.giftCardId, nowMs),
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['name', 'localization_pack'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirstOrThrow(),
      sql<{ blocked: boolean }>`
        SELECT (
          ludy_kernel.global_kill_switch_on('ai')
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.kill_switch k
            WHERE k.org_id = ${ctx.orgId}::uuid
              AND k.released_at IS NULL
              AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'crm'))
          )
          OR NOT COALESCE((SELECT cs.auto_draft FROM ludy_kernel.conversation_setting cs WHERE cs.org_id = ${ctx.orgId}::uuid), true)
        ) AS blocked
      `.execute(ctx.trx),
    ]);
    if (!card) {
      throw new DomainError('GIFT_CARD_NOT_FOUND', 404, 'Không tìm thấy thẻ quà tặng');
    }
    if (card.effectiveStatus !== 'active') {
      throw new DomainError('GIFT_CARD_NOT_ACTIVE', 409, 'Thẻ quà tặng này không còn hoạt động để soạn nhắc hạn');
    }
    return {
      giftCardId: card.id,
      kind: card.kind,
      code: card.code,
      balanceAmount: card.balanceAmount,
      currency: card.currency,
      expiresAt: card.expiresAt,
      daysLeft: card.daysUntilExpiry,
      orgName: tenant.name.trim() || 'Shop',
      localizationPack: (tenant.localization_pack === 'global' ? 'global' : 'vn') as LocalizationPack,
      aiBlocked: gateResult.rows[0]?.blocked ?? false,
    };
  },
});

export interface GiftCardPromoDraftSource {
  orgName: string;
  localizationPack: LocalizationPack;
  aiBlocked: boolean;
}

export const giftCardPromoDraftSource = defineQuery({
  name: 'crm.gift_card.promo_draft_source',
  input: z.strictObject({}),
  access: STAFF,
  handler: async (ctx): Promise<GiftCardPromoDraftSource> => {
    const [tenant, gateResult] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['name', 'localization_pack'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirstOrThrow(),
      sql<{ blocked: boolean }>`
        SELECT (
          ludy_kernel.global_kill_switch_on('ai')
          OR EXISTS (
            SELECT 1 FROM ludy_kernel.kill_switch k
            WHERE k.org_id = ${ctx.orgId}::uuid
              AND k.released_at IS NULL
              AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'crm'))
          )
          OR NOT COALESCE((SELECT cs.auto_draft FROM ludy_kernel.conversation_setting cs WHERE cs.org_id = ${ctx.orgId}::uuid), true)
        ) AS blocked
      `.execute(ctx.trx),
    ]);
    return {
      orgName: tenant.name.trim() || 'Shop',
      localizationPack: (tenant.localization_pack === 'global' ? 'global' : 'vn') as LocalizationPack,
      aiBlocked: gateResult.rows[0]?.blocked ?? false,
    };
  },
});

// ---------------------------------------------------------------------------
// Zero-PII MCP Read & Wake Read for Dy
// ---------------------------------------------------------------------------
export const crmMcpGiftCards = defineQuery({
  name: 'crm.mcp.gift_cards',
  input: zMcpGiftCardsInput,
  access: MANAGERS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpGiftCardsResult> => {
    requireCompanyMcp(ctx.actor);
    const limit = input.limit ?? 50;

    let canonicalPartyId: string | null = null;
    if (input.partyId) {
      canonicalPartyId = await resolveCanonicalPartyForRead(ctx, input.partyId);
      if (!canonicalPartyId) {
        return zMcpGiftCardsResult.parse({ cards: [], expiringSoonCount: 0, tainted: true });
      }
    }

    const now = new Date();
    const nowMs = now.getTime();
    const expiringCutoff = new Date(nowMs + GIFT_CARD_EXPIRING_SOON_DAYS * DAY_MS);

    const kindClause = input.kind ? sql`AND gc.kind = ${input.kind}` : sql``;
    const partyClause =
      canonicalPartyId !== null
        ? sql`AND COALESCE(pk.id, gc.party_id) = ${canonicalPartyId}::uuid`
        : sql``;
    const expiringClause = sql`AND gc.status = 'active' AND gc.balance_amount > 0 AND gc.expires_at IS NOT NULL AND gc.expires_at > ${now}::timestamptz AND gc.expires_at <= ${expiringCutoff}::timestamptz`;
    const filterClause =
      input.filter === 'active'
        ? sql`AND gc.status = 'active' AND gc.balance_amount > 0 AND (gc.expires_at IS NULL OR gc.expires_at > ${now}::timestamptz)`
        : input.filter === 'expiring_soon'
          ? expiringClause
          : input.filter === 'depleted'
            ? sql`AND (gc.status = 'depleted' OR (gc.status = 'active' AND gc.balance_amount <= 0))`
            : input.filter === 'expired'
              ? sql`AND (gc.status = 'expired' OR (gc.status = 'active' AND gc.expires_at IS NOT NULL AND gc.expires_at <= ${now}::timestamptz))`
              : input.filter === 'voided'
                ? sql`AND gc.status = 'voided'`
                : sql``;

    const [res, countRes] = await Promise.all([
      sql<{
        id: string;
        kind: string;
        party_id: string | null;
        currency: string;
        initial_amount: string;
        balance_amount: string;
        status: string;
        issued_at: Date | string;
        expires_at: Date | string | null;
        expiry_reminded_at: Date | string | null;
      }>`
        SELECT
          gc.id,
          gc.kind,
          pk.id AS party_id,
          gc.currency,
          gc.initial_amount::text AS initial_amount,
          gc.balance_amount::text AS balance_amount,
          gc.status,
          gc.issued_at,
          gc.expires_at,
          gc.expiry_reminded_at
        FROM ludy_crm.gift_card gc
        LEFT JOIN ludy_kernel.party p
          ON p.org_id = gc.org_id
         AND p.id = gc.party_id
         AND p.erased_at IS NULL
        LEFT JOIN ludy_kernel.party pk
          ON pk.org_id = gc.org_id
         AND pk.id = COALESCE(p.duplicate_of, p.id)
         AND pk.erased_at IS NULL
        WHERE gc.org_id = ${ctx.orgId}::uuid
          AND gc.erased_at IS NULL
          ${kindClause}
          ${partyClause}
          ${filterClause}
        ORDER BY
          CASE WHEN gc.status = 'active' AND gc.balance_amount > 0 THEN 0 ELSE 1 END,
          gc.expires_at ASC NULLS LAST,
          gc.created_at DESC
        LIMIT ${limit}
      `.execute(ctx.trx),
      sql<{ count: string }>`
        SELECT pg_catalog.count(*)::text AS count
        FROM ludy_crm.gift_card gc
        LEFT JOIN ludy_kernel.party p
          ON p.org_id = gc.org_id
         AND p.id = gc.party_id
         AND p.erased_at IS NULL
        LEFT JOIN ludy_kernel.party pk
          ON pk.org_id = gc.org_id
         AND pk.id = COALESCE(p.duplicate_of, p.id)
         AND pk.erased_at IS NULL
        WHERE gc.org_id = ${ctx.orgId}::uuid
          AND gc.erased_at IS NULL
          ${kindClause}
          ${partyClause}
          ${expiringClause}
      `.execute(ctx.trx),
    ]);

    const cards = res.rows.map((r) => {
      const status = r.status as GiftCardStatus;
      const balanceTrimmed = trimDecimalString(r.balance_amount);
      const expiresAtIso = r.expires_at ? iso(r.expires_at) : null;
      return {
        giftCardId: r.id,
        kind: r.kind as GiftCardKind,
        partyId: r.party_id,
        currency: r.currency,
        initialAmount: trimDecimalString(r.initial_amount),
        balanceAmount: balanceTrimmed,
        status: effectiveGiftCardStatus(status, balanceTrimmed, expiresAtIso, nowMs),
        expiringSoon: isGiftCardExpiringSoon(status, balanceTrimmed, expiresAtIso, nowMs),
        issuedAt: iso(r.issued_at),
        expiresAt: expiresAtIso,
        expiryRemindedAt: r.expiry_reminded_at ? iso(r.expiry_reminded_at) : null,
      };
    });

    return zMcpGiftCardsResult.parse({
      cards,
      expiringSoonCount: Number.parseInt(countRes.rows[0]?.count ?? '0', 10),
      tainted: true,
    });
  },
});

// Zero-PII wake read for Dy (`engage.gift_card_expiring`).
// Returns active gift cards / store credit wallets with positive balance expiring within <= 14 days
// for non-erased canonical parties not reminded within the past 7 days.
export const crmWakeGiftCards = defineQuery({
  name: 'crm.wake.gift_cards',
  input: z.strictObject({}),
  access: MANAGERS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx): Promise<EngageWakeGiftCards> => {
    requireCompanyMcp(ctx.actor);
    const now = new Date();
    const nowMs = now.getTime();
    const cooldownCutoff = new Date(nowMs - GIFT_CARD_REMINDER_COOLDOWN_DAYS * DAY_MS);
    const expiringCutoff = new Date(nowMs + GIFT_CARD_EXPIRING_SOON_DAYS * DAY_MS);
    const asOf = vietnamWeekMonday(now);

    const res = await sql<{
      id: string;
      party_id: string;
      kind: string;
      balance_amount: string;
      currency: string;
      expires_at: Date | string;
    }>`
      SELECT
        gc.id,
        pk.id AS party_id,
        gc.kind,
        gc.balance_amount::text AS balance_amount,
        gc.currency,
        gc.expires_at
      FROM ludy_crm.gift_card gc
      JOIN ludy_kernel.party p
        ON p.org_id = gc.org_id
       AND p.id = gc.party_id
       AND p.erased_at IS NULL
      JOIN ludy_kernel.party pk
        ON pk.org_id = gc.org_id
       AND pk.id = COALESCE(p.duplicate_of, p.id)
       AND pk.erased_at IS NULL
      WHERE gc.org_id = ${ctx.orgId}::uuid
        AND gc.erased_at IS NULL
        AND gc.status = 'active'
        AND gc.balance_amount > 0
        AND gc.expires_at IS NOT NULL
        AND gc.expires_at > ${now}::timestamptz
        AND gc.expires_at <= ${expiringCutoff}::timestamptz
        AND (gc.expiry_reminded_at IS NULL OR gc.expiry_reminded_at < ${cooldownCutoff}::timestamptz)
      ORDER BY gc.expires_at ASC, gc.id ASC
      LIMIT ${WAKE_CARDS_MAX}
    `.execute(ctx.trx);

    const cards: EngageWakeGiftCards['cards'] = [];
    for (const r of res.rows) {
      const daysLeft = daysUntilGiftCardExpiry(r.expires_at, nowMs);
      if (daysLeft === null || daysLeft < 1 || daysLeft > GIFT_CARD_EXPIRING_SOON_DAYS) continue;
      cards.push({
        giftCardId: r.id,
        partyId: r.party_id,
        kind: r.kind as GiftCardKind,
        balanceAmount: trimDecimalString(r.balance_amount),
        currency: r.currency,
        expiresOn: vietnamDate(iso(r.expires_at)),
        asOf,
      });
    }
    return zEngageWakeGiftCards.parse({ cards });
  },
});

export const giftCardCommands = [
  giftCardIssue,
  giftCardRedeem,
  giftCardRestore,
  giftCardVoid,
  giftCardLinkCreate,
  giftCardLinkRevoke,
  giftCardSendExpiryReminder,
];

export const giftCardQueries = [
  giftCardList,
  giftCardGet,
  giftCardLedgerList,
  giftCardPartySummary,
  giftCardExpiryDraftSource,
  giftCardPromoDraftSource,
  crmMcpGiftCards,
  crmWakeGiftCards,
];
