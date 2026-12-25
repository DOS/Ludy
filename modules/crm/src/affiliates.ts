// SPDX-License-Identifier: AGPL-3.0-only
// External Collaborator (CTV / KOC) Affiliate Tracking Links and Monthly Commission Statements (#12847, Wave I3):
//   - Single-level CTV/KOC model only (zero MLM tiers, zero sub-affiliate trees).
//   - Append-only VND commission ledger (`ludy_crm.affiliate_commission_ledger`, REVOKE UPDATE/DELETE).
//   - Exact `NUMERIC(20,4)` arithmetic via `decimal.js` (`@ludy/l10n-vn`), never JS floating-point numbers.
//   - Automatic paid-order accrual (net of VAT & promo discounts) across all 5 paid-order transition paths.
//   - Automatic negative clawback on Wave H5 approved returns/refunds and order cancellations (rolling into the
//     next unsettled month when the current month is already settled).
//   - `SELECT ... FOR UPDATE` settlement locking + partial unique index preventing double payout.
//   - Strictly CRM-side settlement tracking (never auto-posts to Finance accounting ledger).
//   - Formula-safe UTF-8 BOM CSV export, zero-PII MCP/wake reads, and R2 human-approved settlement email outreach.
import { z } from 'zod';
import { sql } from 'kysely';
import {
  AFFILIATE_LEDGER_LIST_MAX,
  AFFILIATE_PARTNER_LIST_MAX,
  currentVietnamMonth,
  escapeAffiliateCsvCell,
  nextStatementMonth,
  normalizeAffiliateCode,
  statementMonthStartDate,
  zAffiliateAttributeOrderInput,
  zAffiliateAttributeOrderResult,
  zAffiliateMonthlyStatementInput,
  zAffiliateMonthlyStatementResult,
  zAffiliatePartnerDetail,
  zAffiliatePartnerGetInput,
  zAffiliatePartnerListInput,
  zAffiliatePartnerListResult,
  zAffiliatePartnerRegisterInput,
  zAffiliatePartnerSetStatusInput,
  zAffiliatePartnerUpdateInput,
  zAffiliateSendSettlementNoticeInput,
  zAffiliateSendSettlementNoticeResult,
  zAffiliateSettleMonthInput,
  zAffiliateSettleMonthResult,
  zAffiliateStatementCsvInput,
  zAffiliateStatementCsvResult,
  zEngageWakeAffiliateSettlements,
  zId,
  type AffiliateAttributeOrderResult,
  type AffiliateLedgerEntryKind,
  type AffiliateLedgerEntryView,
  type AffiliateMonthlyPartnerRow,
  type AffiliateMonthlyStatementResult,
  type AffiliatePartnerDetail,
  type AffiliatePartnerListResult,
  type AffiliatePartnerStatus,
  type AffiliatePartnerView,
  type AffiliateRateKind,
  type AffiliateSendSettlementNoticeResult,
  type AffiliateSettleMonthResult,
  type AffiliateStatementCsvResult,
  type EngageWakeAffiliateSettlements,
  type LocalizationPack,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { createMailMessage, isEmailUnsubscribed, isSuppressed, mailAddressHash } from '@ludy/kernel';
import { money } from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const STAFF: readonly MemberRole[] = ['owner', 'admin', 'member'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];
const WAKE_AFFILIATES_MAX = 100;

export const AFFILIATE_SETTLEMENT_MAIL_TEMPLATE = 'crm.affiliate_settlement_notice';
export const AFFILIATE_SETTLEMENT_MAIL_SOURCE = 'crm.affiliate.send_settlement_notice';

type DbReader = Pick<QueryContext, 'trx' | 'orgId'>;
type ModuleReader = Pick<QueryContext, 'trx' | 'orgId' | 'installed' | 'query'>;

interface SocialLandingPageLite {
  slug: string;
  status: string;
  catalogEnabled: boolean;
}

interface SocialCampaignQrByCodeLite {
  id: string;
  code: string;
  affiliateCode: string | null;
  status: string;
}

function isModuleUnavailable(error: unknown): boolean {
  return (
    error instanceof DomainError &&
    (error.code === 'MODULE_DISABLED' || error.code === 'APP_DISABLED')
  );
}

function requireUserActor(actor: QueryContext['actor']): string {
  if (actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được thao tác này');
  }
  return actor.userId;
}

function requireCompanyMcp(actor: QueryContext['actor']): void {
  if (actor.type !== 'user' || actor.mcp === undefined || actor.mcp.kind === 'member') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP của công ty mới dùng được truy vấn này');
  }
}

function trimDecimal(value: string | number): string {
  const s = money(String(value)).toFixed(4);
  if (!s.includes('.')) return s;
  return s.replace(/\.?0+$/, '') || '0';
}

function formatVndDisplay(value: string): string {
  const rounded = money(value).toDecimalPlaces(0).toFixed(0);
  const neg = rounded.startsWith('-');
  const digits = neg ? rounded.slice(1) : rounded;
  const formatted = digits.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${neg ? '-' : ''}${formatted} VND`;
}

function iso(value: Date | string): string {
  return new Date(value).toISOString();
}

function normalizePhoneDigits(phone: string | null): string | null {
  if (!phone) return null;
  const digits = phone.replace(/\D+/g, '');
  if (digits.length < 6) return null;
  return digits.startsWith('84') && digits.length >= 10 ? `0${digits.slice(2)}` : digits;
}

async function resolveCanonicalParty(
  ctx: DbReader,
  partyId: string,
): Promise<{ id: string; name: string; email: string | null; phone: string | null; erasedAt: Date | string | null } | null> {
  const { rows } = await sql<{
    id: string;
    name: string;
    email: string | null;
    phone: string | null;
    erased_at: Date | string | null;
  }>`
    SELECT pk.id, pk.name, pk.email, pk.phone, pk.erased_at
    FROM ludy_kernel.party p0
    JOIN ludy_kernel.party pk
      ON pk.org_id = p0.org_id
     AND pk.id = COALESCE(p0.duplicate_of, p0.id)
    WHERE p0.org_id = ${ctx.orgId}::uuid
      AND p0.id = ${partyId}::uuid
    LIMIT 1
  `.execute(ctx.trx);
  const row = rows[0];
  if (!row) return null;
  return { id: row.id, name: row.name, email: row.email, phone: row.phone, erasedAt: row.erased_at };
}

async function resolvePartyContactCluster(
  ctx: DbReader,
  partyId: string,
): Promise<{ canonicalId: string; emails: Set<string>; phones: Set<string> } | null> {
  const { rows: partyRows } = await sql<{
    canonical_id: string;
    p0_id: string;
    p0_email: string | null;
    p0_phone: string | null;
    pk_email: string | null;
    pk_phone: string | null;
  }>`
    SELECT
      pk.id AS canonical_id,
      p0.id AS p0_id,
      p0.email AS p0_email,
      p0.phone AS p0_phone,
      pk.email AS pk_email,
      pk.phone AS pk_phone
    FROM ludy_kernel.party p0
    JOIN ludy_kernel.party pk
      ON pk.org_id = p0.org_id
     AND pk.id = COALESCE(p0.duplicate_of, p0.id)
    WHERE p0.org_id = ${ctx.orgId}::uuid
      AND p0.id = ${partyId}::uuid
    LIMIT 1
  `.execute(ctx.trx);
  const row = partyRows[0];
  if (!row) return null;

  const emails = new Set<string>();
  const phones = new Set<string>();
  const addEmail = (e: string | null) => {
    if (e && e.trim()) emails.add(e.trim().toLowerCase());
  };
  const addPhone = (p: string | null) => {
    const norm = normalizePhoneDigits(p);
    if (norm) phones.add(norm);
  };
  addEmail(row.p0_email);
  addEmail(row.pk_email);
  addPhone(row.p0_phone);
  addPhone(row.pk_phone);

  // Include all active contact_points on the party cluster (canonical keeper + direct party + duplicates of keeper).
  const { rows: cpRows } = await sql<{ kind: string; value_norm: string | null }>`
    SELECT cp.kind, cp.value_norm
    FROM ludy_kernel.contact_point cp
    JOIN ludy_kernel.party p
      ON p.org_id = cp.org_id AND p.id = cp.party_id
    WHERE cp.org_id = ${ctx.orgId}::uuid
      AND cp.erased_at IS NULL
      AND cp.value_norm IS NOT NULL
      AND (
        p.id = ${row.canonical_id}::uuid
        OR p.id = ${row.p0_id}::uuid
        OR p.duplicate_of = ${row.canonical_id}::uuid
      )
  `.execute(ctx.trx);
  for (const cp of cpRows) {
    if (cp.kind === 'email') addEmail(cp.value_norm);
    else if (cp.kind === 'phone') addPhone(cp.value_norm);
  }
  return { canonicalId: row.canonical_id, emails, phones };
}

async function isSelfPurchase(ctx: DbReader, partnerPartyId: string, buyerPartyId: string): Promise<boolean> {
  const [partnerCluster, buyerCluster] = await Promise.all([
    resolvePartyContactCluster(ctx, partnerPartyId),
    resolvePartyContactCluster(ctx, buyerPartyId),
  ]);
  if (!partnerCluster || !buyerCluster) return false;
  if (partnerCluster.canonicalId === buyerCluster.canonicalId) return true;
  for (const email of partnerCluster.emails) {
    if (buyerCluster.emails.has(email)) return true;
  }
  for (const phone of partnerCluster.phones) {
    if (buyerCluster.phones.has(phone)) return true;
  }
  return false;
}

interface CarryForwardMonthItem {
  statementMonth: string;
  net: ReturnType<typeof money>;
}

interface CarryForwardResult {
  carryForwardDeficit: ReturnType<typeof money>;
  chain: CarryForwardMonthItem[];
}

function computeCarryForwardFromHistory(
  priorMonths: Array<{ statement_month: string; m_net: string; m_settled: boolean }>,
  targetMonth: string,
): CarryForwardResult {
  let deficit = money('0');
  let chain: CarryForwardMonthItem[] = [];
  for (const m of priorMonths) {
    if (m.statement_month >= targetMonth) break;
    if (m.m_settled) continue;
    const net = money(m.m_net);
    if (deficit.lessThan(0)) {
      const combined = deficit.plus(net);
      if (combined.greaterThanOrEqualTo(0)) {
        deficit = money('0');
        chain = [];
      } else {
        deficit = combined;
        if (!net.isZero()) {
          chain.push({ statementMonth: m.statement_month, net });
        }
      }
    } else if (net.lessThan(0)) {
      deficit = net;
      chain = [{ statementMonth: m.statement_month, net }];
    }
  }
  return { carryForwardDeficit: deficit, chain };
}

async function loadPriorCarryForwardByPartner(
  ctx: DbReader,
  partnerIds: readonly string[],
  targetMonth: string,
): Promise<Map<string, CarryForwardResult>> {
  const result = new Map<string, CarryForwardResult>();
  if (partnerIds.length === 0) return result;
  const { rows } = await sql<{
    affiliate_partner_id: string;
    statement_month: string;
    m_net: string;
    m_settled: boolean;
  }>`
    SELECT
      l.affiliate_partner_id,
      l.statement_month,
      COALESCE(pg_catalog.sum(l.amount) FILTER (WHERE l.entry_kind <> 'settlement'), 0)::text AS m_net,
      COALESCE(pg_catalog.bool_or(l.entry_kind = 'settlement'), false) AS m_settled
    FROM ludy_crm.affiliate_commission_ledger l
    WHERE l.org_id = ${ctx.orgId}::uuid
      AND l.affiliate_partner_id = ANY(${partnerIds}::uuid[])
      AND l.statement_month < ${targetMonth}
    GROUP BY l.affiliate_partner_id, l.statement_month
    ORDER BY l.affiliate_partner_id ASC, l.statement_month ASC
  `.execute(ctx.trx);

  const grouped = new Map<string, Array<{ statement_month: string; m_net: string; m_settled: boolean }>>();
  for (const r of rows) {
    const list = grouped.get(r.affiliate_partner_id) ?? [];
    list.push(r);
    grouped.set(r.affiliate_partner_id, list);
  }
  for (const id of partnerIds) {
    result.set(id, computeCarryForwardFromHistory(grouped.get(id) ?? [], targetMonth));
  }
  return result;
}

async function listSocialLandingPages(ctx: ModuleReader): Promise<SocialLandingPageLite[]> {
  if (!ctx.installed('social')) return [];
  try {
    const res = await ctx.query<{ pages: SocialLandingPageLite[] }>('social.landing_page.list', {});
    return res.status === 'ok' ? res.value.pages : [];
  } catch (error: unknown) {
    if (isModuleUnavailable(error)) return [];
    throw error;
  }
}

async function resolveDefaultPublishedLandingSlug(ctx: ModuleReader): Promise<string | null> {
  const pages = await listSocialLandingPages(ctx);
  const hit = pages.find((p) => p.status === 'published' && p.catalogEnabled);
  return hit?.slug ?? null;
}

async function findSocialCampaignQrByCode(
  ctx: ModuleReader,
  code: string,
): Promise<SocialCampaignQrByCodeLite | null> {
  if (!ctx.installed('social')) return null;
  try {
    const res = await ctx.query<SocialCampaignQrByCodeLite | null>('social.campaign_qr.get_by_code', { code });
    return res.status === 'ok' ? res.value : null;
  } catch (error: unknown) {
    if (isModuleUnavailable(error)) return null;
    throw error;
  }
}

async function findNextUnsettledMonth(ctx: DbReader, partnerId: string, startMonth: string): Promise<string> {
  let month = startMonth;
  for (let i = 0; i < 24; i += 1) {
    const settled = await ctx.trx
      .selectFrom('ludy_crm.affiliate_commission_ledger')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('affiliate_partner_id', '=', partnerId)
      .where('statement_month', '=', month)
      .where('entry_kind', '=', 'settlement')
      .executeTakeFirst();
    if (!settled) return month;
    month = nextStatementMonth(month);
  }
  return month;
}

async function resolveAdjustmentMonth(
  ctx: DbReader,
  partnerId: string,
  preferredMonth: string,
  fallbackMonth: string,
): Promise<string> {
  const preferredSettled = await ctx.trx
    .selectFrom('ludy_crm.affiliate_commission_ledger')
    .select(['id'])
    .where('org_id', '=', ctx.orgId)
    .where('affiliate_partner_id', '=', partnerId)
    .where('statement_month', '=', preferredMonth)
    .where('entry_kind', '=', 'settlement')
    .executeTakeFirst();
  if (!preferredSettled) return preferredMonth;
  return findNextUnsettledMonth(ctx, partnerId, fallbackMonth);
}

interface PartnerRowRaw {
  id: string;
  party_id: string;
  party_name: string;
  party_email: string | null;
  party_phone: string | null;
  code_norm: string;
  rate_kind: string;
  rate_value: string;
  currency: string;
  status: string;
  default_landing_slug: string | null;
  campaign_qr_code: string | null;
  note: string | null;
  finance_handoff_note: string | null;
  lifetime_orders: number;
  lifetime_accrued: string;
  lifetime_clawback: string;
  lifetime_settled: string;
  created_at: Date | string;
  updated_at: Date | string;
}

function mapPartnerView(row: PartnerRowRaw, fallbackLandingSlug: string | null): AffiliatePartnerView {
  const accrued = money(row.lifetime_accrued ?? '0');
  const clawback = money(row.lifetime_clawback ?? '0');
  const netEarned = accrued.plus(clawback);
  const settled = money(row.lifetime_settled ?? '0');
  const outstanding = netEarned.minus(settled);
  const slug = row.default_landing_slug ?? fallbackLandingSlug;
  return {
    id: row.id,
    partyId: row.party_id,
    partyName: row.party_name,
    partyEmail: row.party_email,
    partyPhone: row.party_phone,
    code: row.code_norm,
    rateKind: row.rate_kind as AffiliateRateKind,
    rateValue: trimDecimal(row.rate_value),
    currency: 'VND',
    status: row.status as AffiliatePartnerStatus,
    defaultLandingSlug: row.default_landing_slug,
    campaignQrCode: row.campaign_qr_code,
    sharePath: slug ? `/p/${slug}?ctv=${row.code_norm}` : null,
    qrPath: row.campaign_qr_code ? `/q/${row.campaign_qr_code}` : null,
    note: row.note,
    financeHandoffNote: row.finance_handoff_note,
    lifetimeOrders: Number(row.lifetime_orders ?? 0),
    lifetimeAccruedVnd: trimDecimal(accrued.toFixed(4)),
    lifetimeClawbackVnd: trimDecimal(clawback.toFixed(4)),
    lifetimeNetEarnedVnd: trimDecimal(netEarned.toFixed(4)),
    lifetimeSettledVnd: trimDecimal(settled.toFixed(4)),
    outstandingVnd: trimDecimal(outstanding.toFixed(4)),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

async function loadPartnerView(ctx: ModuleReader, partnerId: string): Promise<AffiliatePartnerView | null> {
  const [res, fallbackSlug] = await Promise.all([
    sql<PartnerRowRaw>`
      SELECT
        ap.id,
        ap.party_id,
        COALESCE(pk.name, p.name, 'CTV') AS party_name,
        COALESCE(pk.email, p.email) AS party_email,
        COALESCE(pk.phone, p.phone) AS party_phone,
        ap.code_norm,
        ap.rate_kind,
        ap.rate_value::text AS rate_value,
        ap.currency,
        ap.status,
        ap.default_landing_slug,
        ap.campaign_qr_code,
        ap.note,
        ap.finance_handoff_note,
        COALESCE(agg.order_count, 0)::int AS lifetime_orders,
        COALESCE(agg.accrued, 0)::text AS lifetime_accrued,
        COALESCE(agg.clawback, 0)::text AS lifetime_clawback,
        COALESCE(agg.settled, 0)::text AS lifetime_settled,
        ap.created_at,
        ap.updated_at
      FROM ludy_crm.affiliate_partner ap
      JOIN ludy_kernel.party p
        ON p.org_id = ap.org_id AND p.id = ap.party_id
      LEFT JOIN ludy_kernel.party pk
        ON pk.org_id = p.org_id AND pk.id = COALESCE(p.duplicate_of, p.id)
      LEFT JOIN LATERAL (
        SELECT
          pg_catalog.count(*) FILTER (WHERE l.entry_kind = 'accrual')::int AS order_count,
          COALESCE(pg_catalog.sum(l.amount) FILTER (WHERE l.entry_kind = 'accrual'), 0)::numeric(20,4) AS accrued,
          COALESCE(pg_catalog.sum(l.amount) FILTER (WHERE l.entry_kind IN ('clawback', 'clawback_reversal')), 0)::numeric(20,4) AS clawback,
          COALESCE(pg_catalog.sum(-l.amount) FILTER (WHERE l.entry_kind = 'settlement'), 0)::numeric(20,4) AS settled
        FROM ludy_crm.affiliate_commission_ledger l
        WHERE l.org_id = ap.org_id AND l.affiliate_partner_id = ap.id
      ) agg ON true
      WHERE ap.org_id = ${ctx.orgId}::uuid
        AND ap.id = ${partnerId}::uuid
        AND ap.erased_at IS NULL
      LIMIT 1
    `.execute(ctx.trx),
    resolveDefaultPublishedLandingSlug(ctx),
  ]);
  const row = res.rows[0];
  if (!row) return null;
  return mapPartnerView(row, fallbackSlug);
}

interface LedgerRowRaw {
  id: string;
  affiliate_partner_id: string;
  partner_code: string;
  partner_name: string;
  statement_month: string;
  entry_kind: string;
  amount: string;
  currency: string;
  order_net_base: string | null;
  rate_kind: string | null;
  rate_value: string | null;
  sales_order_id: string | null;
  sales_order_number: string | null;
  order_return_claim_id: string | null;
  source_ledger_id: string | null;
  payout_ref: string | null;
  finance_handoff_note: string | null;
  note: string | null;
  actor_user_id: string | null;
  created_at: Date | string;
}

function mapLedgerEntry(row: LedgerRowRaw): AffiliateLedgerEntryView {
  return {
    id: row.id,
    affiliatePartnerId: row.affiliate_partner_id,
    partnerCode: row.partner_code,
    partnerName: row.partner_name,
    statementMonth: row.statement_month,
    entryKind: row.entry_kind as AffiliateLedgerEntryKind,
    amount: trimDecimal(row.amount),
    currency: 'VND',
    orderNetBase: row.order_net_base !== null ? trimDecimal(row.order_net_base) : null,
    rateKind: (row.rate_kind as AffiliateRateKind | null) ?? null,
    rateValue: row.rate_value !== null ? trimDecimal(row.rate_value) : null,
    salesOrderId: row.sales_order_id,
    salesOrderNumber: row.sales_order_number,
    orderReturnClaimId: row.order_return_claim_id,
    sourceLedgerId: row.source_ledger_id,
    payoutRef: row.payout_ref,
    financeHandoffNote: row.finance_handoff_note,
    note: row.note,
    actorUserId: row.actor_user_id,
    createdAt: iso(row.created_at),
  };
}

async function loadLedgerEntryById(ctx: DbReader, entryId: string): Promise<AffiliateLedgerEntryView | null> {
  const { rows } = await sql<LedgerRowRaw>`
    SELECT
      l.id,
      l.affiliate_partner_id,
      ap.code_norm AS partner_code,
      COALESCE(pk.name, p.name, 'CTV') AS partner_name,
      l.statement_month,
      l.entry_kind,
      l.amount::text AS amount,
      l.currency,
      l.order_net_base::text AS order_net_base,
      l.rate_kind,
      l.rate_value::text AS rate_value,
      l.sales_order_id,
      so.number AS sales_order_number,
      l.order_return_claim_id,
      l.source_ledger_id,
      l.payout_ref,
      l.finance_handoff_note,
      l.note,
      l.actor_user_id,
      l.created_at
    FROM ludy_crm.affiliate_commission_ledger l
    JOIN ludy_crm.affiliate_partner ap
      ON ap.org_id = l.org_id AND ap.id = l.affiliate_partner_id
    JOIN ludy_kernel.party p
      ON p.org_id = ap.org_id AND p.id = ap.party_id
    LEFT JOIN ludy_kernel.party pk
      ON pk.org_id = p.org_id AND pk.id = COALESCE(p.duplicate_of, p.id)
    LEFT JOIN ludy_crm.sales_order so
      ON so.org_id = l.org_id AND so.id = l.sales_order_id
    WHERE l.org_id = ${ctx.orgId}::uuid
      AND l.id = ${entryId}::uuid
    LIMIT 1
  `.execute(ctx.trx);
  return rows[0] ? mapLedgerEntry(rows[0]) : null;
}

// ---------------------------------------------------------------------------
// Transactional Accrual & Clawback Hooks (called inside Runtime.execute() trx)
// ---------------------------------------------------------------------------
export async function accrueAffiliateCommissionInTrx(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  params: { salesOrderId: string; userId: string | null },
): Promise<AffiliateLedgerEntryView | null> {
  const order = await ctx.trx
    .selectFrom('ludy_crm.sales_order')
    .select([
      'id',
      'party_id',
      'status',
      'currency',
      'subtotal',
      'promo_discount_amount',
      'affiliate_partner_id',
      'affiliate_code',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', params.salesOrderId)
    .executeTakeFirst();
  if (!order || !order.affiliate_partner_id) return null;
  if (order.status !== 'confirmed' || order.currency !== 'VND') return null;

  // Lock affiliate_partner AFTER sales_order to maintain consistent lock ordering across all commands.
  // Note: status='paused' only blocks NEW order attribution, never accrual on already-attributed orders.
  const partner = await ctx.trx
    .selectFrom('ludy_crm.affiliate_partner')
    .select(['id', 'party_id', 'code_norm', 'rate_kind', 'rate_value', 'status', 'erased_at'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', order.affiliate_partner_id)
    .forUpdate()
    .executeTakeFirst();
  if (!partner || partner.erased_at !== null) return null;

  // Enforce anti-self-purchase against canonical buyer cluster.
  if (await isSelfPurchase(ctx, partner.party_id, order.party_id)) return null;

  // Idempotency check: at most one accrual per sales_order.
  const existing = await ctx.trx
    .selectFrom('ludy_crm.affiliate_commission_ledger')
    .select(['id'])
    .where('org_id', '=', ctx.orgId)
    .where('sales_order_id', '=', order.id)
    .where('entry_kind', '=', 'accrual')
    .executeTakeFirst();
  if (existing) {
    return loadLedgerEntryById(ctx, existing.id);
  }

  // Net order base = subtotal - promo_discount_amount (strictly net of VAT & discounts, floored at 0).
  const subtotal = money(order.subtotal);
  const promoDiscount = money(order.promo_discount_amount ?? '0');
  const netBaseRaw = subtotal.minus(promoDiscount);
  const netBase = netBaseRaw.greaterThan(0) ? netBaseRaw.toDecimalPlaces(0) : money('0');
  if (netBase.lessThanOrEqualTo(0)) return null;

  const rateVal = money(partner.rate_value);
  const commissionRaw =
    partner.rate_kind === 'percent'
      ? netBase.times(rateVal).div(100).toDecimalPlaces(0)
      : rateVal.toDecimalPlaces(0);
  if (commissionRaw.lessThanOrEqualTo(0)) return null;

  const baseMonth = currentVietnamMonth(ctx.now.getTime());
  const statementMonth = await findNextUnsettledMonth(ctx, partner.id, baseMonth);

  const inserted = await ctx.trx
    .insertInto('ludy_crm.affiliate_commission_ledger')
    .values({
      org_id: ctx.orgId,
      affiliate_partner_id: partner.id,
      statement_month: statementMonth,
      entry_kind: 'accrual',
      amount: commissionRaw.toFixed(4),
      currency: 'VND',
      order_net_base: netBase.toFixed(4),
      rate_kind: partner.rate_kind,
      rate_value: rateVal.toFixed(4),
      sales_order_id: order.id,
      order_return_claim_id: null,
      source_ledger_id: null,
      payout_ref: null,
      finance_handoff_note: null,
      note: `Auto-accrued from paid order (${partner.code_norm})`,
      actor_user_id: params.userId,
    })
    .onConflict((oc) => oc.doNothing())
    .returning(['id'])
    .executeTakeFirst();

  const accrualEntry = inserted
    ? await loadLedgerEntryById(ctx, inserted.id)
    : await (async () => {
        const again = await ctx.trx
          .selectFrom('ludy_crm.affiliate_commission_ledger')
          .select(['id'])
          .where('org_id', '=', ctx.orgId)
          .where('sales_order_id', '=', order.id)
          .where('entry_kind', '=', 'accrual')
          .executeTakeFirst();
        return again ? loadLedgerEntryById(ctx, again.id) : null;
      })();

  // Apply clawbacks for any refund/credit return claims already approved on this order before payment/attribution.
  if (accrualEntry) {
    const { rows: preApprovedClaims } = await sql<{
      id: string;
      line_no: number;
      quantity: string;
    }>`
      SELECT id, line_no, quantity::text AS quantity
      FROM ludy_crm.order_return_claim
      WHERE org_id = ${ctx.orgId}::uuid
        AND sales_order_id = ${order.id}::uuid
        AND (
          status IN ('approved_refund_pending', 'approved_credit')
          OR final_decision IN ('approved_refund_pending', 'approved_credit')
        )
      ORDER BY created_at ASC, id ASC
    `.execute(ctx.trx);
    for (const claim of preApprovedClaims) {
      await clawbackAffiliateCommissionForReturnInTrx(ctx, {
        claimId: claim.id,
        salesOrderId: order.id,
        lineNo: claim.line_no,
        returnedQuantity: claim.quantity,
        userId: params.userId,
      });
    }
  }
  return accrualEntry;
}

export async function clawbackAffiliateCommissionForReturnInTrx(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  params: {
    claimId: string;
    salesOrderId: string;
    lineNo: number;
    returnedQuantity: string;
    userId: string | null;
  },
): Promise<AffiliateLedgerEntryView | null> {
  const accrual = await ctx.trx
    .selectFrom('ludy_crm.affiliate_commission_ledger')
    .select(['id', 'affiliate_partner_id', 'statement_month', 'amount', 'order_net_base', 'rate_kind', 'rate_value'])
    .where('org_id', '=', ctx.orgId)
    .where('sales_order_id', '=', params.salesOrderId)
    .where('entry_kind', '=', 'accrual')
    .executeTakeFirst();
  if (!accrual) return null;

  // Lock affiliate_partner AFTER sales_order and order_return_claim locks held by caller.
  await ctx.trx
    .selectFrom('ludy_crm.affiliate_partner')
    .select(['id'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', accrual.affiliate_partner_id)
    .forUpdate()
    .executeTakeFirst();

  // Idempotency check based on net clawback for this return claim (supports refund reversal & re-approval).
  const { rows: claimNetRows } = await sql<{ net_claim_clawback: string; latest_id: string | null }>`
    SELECT
      COALESCE(pg_catalog.sum(amount) FILTER (WHERE entry_kind IN ('clawback', 'clawback_reversal')), 0)::text AS net_claim_clawback,
      (
        SELECT l2.id FROM ludy_crm.affiliate_commission_ledger l2
        WHERE l2.org_id = ${ctx.orgId}::uuid
          AND l2.order_return_claim_id = ${params.claimId}::uuid
          AND l2.entry_kind = 'clawback'
        ORDER BY l2.created_at DESC, l2.id DESC
        LIMIT 1
      ) AS latest_id
    FROM ludy_crm.affiliate_commission_ledger
    WHERE org_id = ${ctx.orgId}::uuid
      AND order_return_claim_id = ${params.claimId}::uuid
  `.execute(ctx.trx);
  if (money(claimNetRows[0]?.net_claim_clawback ?? '0').lessThan(0)) {
    return claimNetRows[0]?.latest_id ? loadLedgerEntryById(ctx, claimNetRows[0].latest_id) : null;
  }

  // Compute remaining un-clawed-back commission on this order (net of prior clawbacks & reversals).
  const { rows: clawRows } = await sql<{ total_clawback: string }>`
    SELECT COALESCE(pg_catalog.sum(amount), 0)::text AS total_clawback
    FROM ludy_crm.affiliate_commission_ledger
    WHERE org_id = ${ctx.orgId}::uuid
      AND sales_order_id = ${params.salesOrderId}::uuid
      AND entry_kind IN ('clawback', 'clawback_reversal')
  `.execute(ctx.trx);
  const accruedAmt = money(accrual.amount);
  const priorClawback = money(clawRows[0]?.total_clawback ?? '0'); // <= 0
  const remaining = accruedAmt.plus(priorClawback);
  if (remaining.lessThanOrEqualTo(0)) return null;

  const [order, line] = await Promise.all([
    ctx.trx
      .selectFrom('ludy_crm.sales_order')
      .select(['subtotal'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', params.salesOrderId)
      .executeTakeFirst(),
    ctx.trx
      .selectFrom('ludy_crm.sales_order_line')
      .select(['quantity', 'amount'])
      .where('org_id', '=', ctx.orgId)
      .where('order_id', '=', params.salesOrderId)
      .where('line_no', '=', params.lineNo)
      .executeTakeFirst(),
  ]);
  if (!order || !line || line.quantity === null) return null;
  const orderSubtotal = money(order.subtotal);
  const lineQty = money(line.quantity);
  const lineAmount = money(line.amount);
  const returnedQty = money(params.returnedQuantity);
  if (orderSubtotal.lessThanOrEqualTo(0) || lineQty.lessThanOrEqualTo(0) || returnedQty.lessThanOrEqualTo(0)) {
    return null;
  }

  const lineFraction = returnedQty.div(lineQty);
  const clampedLineFraction = lineFraction.greaterThan(1) ? money('1') : lineFraction;
  const returnedValue = lineAmount.times(clampedLineFraction);
  const orderRatioRaw = returnedValue.div(orderSubtotal);
  const orderRatio = orderRatioRaw.greaterThan(1) ? money('1') : orderRatioRaw;
  const proportional = accruedAmt.times(orderRatio).toDecimalPlaces(0);
  const clawbackPos = proportional.greaterThan(remaining) ? remaining : proportional;
  if (clawbackPos.lessThanOrEqualTo(0)) return null;

  const proportionalNetBase = money(accrual.order_net_base ?? '0').times(orderRatio).toDecimalPlaces(0);
  const baseMonth = currentVietnamMonth(ctx.now.getTime());
  const statementMonth = await resolveAdjustmentMonth(ctx, accrual.affiliate_partner_id, accrual.statement_month, baseMonth);

  const inserted = await ctx.trx
    .insertInto('ludy_crm.affiliate_commission_ledger')
    .values({
      org_id: ctx.orgId,
      affiliate_partner_id: accrual.affiliate_partner_id,
      statement_month: statementMonth,
      entry_kind: 'clawback',
      amount: clawbackPos.neg().toFixed(4),
      currency: 'VND',
      order_net_base: proportionalNetBase.toFixed(4),
      rate_kind: accrual.rate_kind,
      rate_value: accrual.rate_value,
      sales_order_id: params.salesOrderId,
      order_return_claim_id: params.claimId,
      source_ledger_id: accrual.id,
      payout_ref: null,
      finance_handoff_note: null,
      note: 'Automatic commission clawback on approved return/refund claim',
      actor_user_id: params.userId,
    })
    .returning(['id'])
    .executeTakeFirst();

  return inserted ? loadLedgerEntryById(ctx, inserted.id) : null;
}

export async function reverseAffiliateClawbackForReturnInTrx(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  params: {
    claimId: string;
    salesOrderId: string;
    userId: string | null;
  },
): Promise<AffiliateLedgerEntryView | null> {
  const order = await ctx.trx
    .selectFrom('ludy_crm.sales_order')
    .select(['status'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', params.salesOrderId)
    .executeTakeFirst();
  if (!order || order.status === 'cancelled') return null;

  const accrual = await ctx.trx
    .selectFrom('ludy_crm.affiliate_commission_ledger')
    .select(['id', 'affiliate_partner_id', 'statement_month', 'order_net_base', 'rate_kind', 'rate_value'])
    .where('org_id', '=', ctx.orgId)
    .where('sales_order_id', '=', params.salesOrderId)
    .where('entry_kind', '=', 'accrual')
    .executeTakeFirst();
  if (!accrual) return null;

  await ctx.trx
    .selectFrom('ludy_crm.affiliate_partner')
    .select(['id'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', accrual.affiliate_partner_id)
    .forUpdate()
    .executeTakeFirst();

  const { rows: claimNetRows } = await sql<{
    net_claim_clawback: string;
    last_clawback_id: string | null;
    last_clawback_month: string | null;
    last_net_base: string | null;
  }>`
    SELECT
      COALESCE(pg_catalog.sum(amount) FILTER (WHERE entry_kind IN ('clawback', 'clawback_reversal')), 0)::text AS net_claim_clawback,
      (
        SELECT l2.id FROM ludy_crm.affiliate_commission_ledger l2
        WHERE l2.org_id = ${ctx.orgId}::uuid
          AND l2.order_return_claim_id = ${params.claimId}::uuid
          AND l2.entry_kind = 'clawback'
        ORDER BY l2.created_at DESC, l2.id DESC
        LIMIT 1
      ) AS last_clawback_id,
      (
        SELECT l2.statement_month FROM ludy_crm.affiliate_commission_ledger l2
        WHERE l2.org_id = ${ctx.orgId}::uuid
          AND l2.order_return_claim_id = ${params.claimId}::uuid
          AND l2.entry_kind = 'clawback'
        ORDER BY l2.created_at DESC, l2.id DESC
        LIMIT 1
      ) AS last_clawback_month,
      (
        SELECT l2.order_net_base::text FROM ludy_crm.affiliate_commission_ledger l2
        WHERE l2.org_id = ${ctx.orgId}::uuid
          AND l2.order_return_claim_id = ${params.claimId}::uuid
          AND l2.entry_kind = 'clawback'
        ORDER BY l2.created_at DESC, l2.id DESC
        LIMIT 1
      ) AS last_net_base
    FROM ludy_crm.affiliate_commission_ledger
    WHERE org_id = ${ctx.orgId}::uuid
      AND order_return_claim_id = ${params.claimId}::uuid
  `.execute(ctx.trx);

  const netClaim = money(claimNetRows[0]?.net_claim_clawback ?? '0');
  if (netClaim.greaterThanOrEqualTo(0)) return null;

  const restoreAmt = netClaim.neg().toDecimalPlaces(0);
  if (restoreAmt.lessThanOrEqualTo(0)) return null;

  const baseMonth = currentVietnamMonth(ctx.now.getTime());
  const preferredMonth = claimNetRows[0]?.last_clawback_month ?? accrual.statement_month;
  const statementMonth = await resolveAdjustmentMonth(ctx, accrual.affiliate_partner_id, preferredMonth, baseMonth);

  const inserted = await ctx.trx
    .insertInto('ludy_crm.affiliate_commission_ledger')
    .values({
      org_id: ctx.orgId,
      affiliate_partner_id: accrual.affiliate_partner_id,
      statement_month: statementMonth,
      entry_kind: 'clawback_reversal',
      amount: restoreAmt.toFixed(4),
      currency: 'VND',
      order_net_base: claimNetRows[0]?.last_net_base ?? accrual.order_net_base,
      rate_kind: accrual.rate_kind,
      rate_value: accrual.rate_value,
      sales_order_id: params.salesOrderId,
      order_return_claim_id: params.claimId,
      source_ledger_id: claimNetRows[0]?.last_clawback_id ?? accrual.id,
      payout_ref: null,
      finance_handoff_note: null,
      note: 'Automatic commission restoration after return refund decision reversal',
      actor_user_id: params.userId,
    })
    .returning(['id'])
    .executeTakeFirst();

  return inserted ? loadLedgerEntryById(ctx, inserted.id) : null;
}

export async function clawbackAffiliateCommissionForOrderCancelInTrx(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  params: { salesOrderId: string; userId: string | null },
): Promise<AffiliateLedgerEntryView | null> {
  const accrual = await ctx.trx
    .selectFrom('ludy_crm.affiliate_commission_ledger')
    .select(['id', 'affiliate_partner_id', 'statement_month', 'amount', 'order_net_base', 'rate_kind', 'rate_value'])
    .where('org_id', '=', ctx.orgId)
    .where('sales_order_id', '=', params.salesOrderId)
    .where('entry_kind', '=', 'accrual')
    .executeTakeFirst();
  if (!accrual) return null;

  await ctx.trx
    .selectFrom('ludy_crm.affiliate_partner')
    .select(['id'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', accrual.affiliate_partner_id)
    .forUpdate()
    .executeTakeFirst();

  const { rows: clawRows } = await sql<{ total_clawback: string }>`
    SELECT COALESCE(pg_catalog.sum(amount), 0)::text AS total_clawback
    FROM ludy_crm.affiliate_commission_ledger
    WHERE org_id = ${ctx.orgId}::uuid
      AND sales_order_id = ${params.salesOrderId}::uuid
      AND entry_kind IN ('clawback', 'clawback_reversal')
  `.execute(ctx.trx);
  const remaining = money(accrual.amount).plus(money(clawRows[0]?.total_clawback ?? '0'));
  if (remaining.lessThanOrEqualTo(0)) return null;

  const baseMonth = currentVietnamMonth(ctx.now.getTime());
  const statementMonth = await resolveAdjustmentMonth(ctx, accrual.affiliate_partner_id, accrual.statement_month, baseMonth);

  const inserted = await ctx.trx
    .insertInto('ludy_crm.affiliate_commission_ledger')
    .values({
      org_id: ctx.orgId,
      affiliate_partner_id: accrual.affiliate_partner_id,
      statement_month: statementMonth,
      entry_kind: 'clawback',
      amount: remaining.neg().toFixed(4),
      currency: 'VND',
      order_net_base: accrual.order_net_base,
      rate_kind: accrual.rate_kind,
      rate_value: accrual.rate_value,
      sales_order_id: params.salesOrderId,
      order_return_claim_id: null,
      source_ledger_id: accrual.id,
      payout_ref: null,
      finance_handoff_note: null,
      note: 'Automatic commission clawback on sales order cancellation',
      actor_user_id: params.userId,
    })
    .onConflict((oc) => oc.doNothing())
    .returning(['id'])
    .executeTakeFirst();

  return inserted ? loadLedgerEntryById(ctx, inserted.id) : null;
}

async function ensureAndBindCampaignQr(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'installed' | 'query' | 'run'>,
  campaignQrCode: string,
  partnerCodeNorm: string,
): Promise<void> {
  const qr = await findSocialCampaignQrByCode(ctx, campaignQrCode);
  if (!qr) {
    throw new DomainError('CAMPAIGN_QR_NOT_FOUND', 404, 'Không tìm thấy mã QR chiến dịch đã chọn');
  }
  if (qr.affiliateCode !== null && qr.affiliateCode !== partnerCodeNorm) {
    throw new DomainError(
      'CAMPAIGN_QR_AFFILIATE_MISMATCH',
      409,
      `Mã QR chiến dịch này đang gắn mã CTV ${qr.affiliateCode}, không khớp với mã ${partnerCodeNorm}`,
    );
  }
  if (qr.affiliateCode === null) {
    await ctx.run('social.campaign_qr.update', {
      id: qr.id,
      affiliateCode: partnerCodeNorm,
    });
  }
}

// ---------------------------------------------------------------------------
// Commands (Runtime.execute() - Owner/Admin RBAC on partner, rate & settlement)
// ---------------------------------------------------------------------------
export const affiliatePartnerRegister = defineCommand({
  name: 'crm.affiliate.partner_register',
  input: zAffiliatePartnerRegisterInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'kernel.party', id: input.partyId }),
  handler: async (ctx, input): Promise<AffiliatePartnerView> => {
    const userId = requireUserActor(ctx.actor);
    const party = await resolveCanonicalParty(ctx, input.partyId);
    if (!party || party.erasedAt !== null) {
      throw new DomainError('PARTY_NOT_FOUND', 404, 'Không tìm thấy liên hệ khách hàng / cộng tác viên hợp lệ');
    }

    const codeNorm = normalizeAffiliateCode(input.code);

    if (input.defaultLandingSlug) {
      const pages = await listSocialLandingPages(ctx);
      if (!pages.some((p) => p.slug === input.defaultLandingSlug)) {
        throw new DomainError('LANDING_PAGE_NOT_FOUND', 404, 'Không tìm thấy trang đích đã chọn');
      }
    }

    if (input.campaignQrCode) {
      await ensureAndBindCampaignQr(ctx, input.campaignQrCode, codeNorm);
    }

    let insertedId: string;
    try {
      const inserted = await ctx.trx
        .insertInto('ludy_crm.affiliate_partner')
        .values({
          org_id: ctx.orgId,
          party_id: party.id,
          code: codeNorm,
          code_norm: codeNorm,
          rate_kind: input.rateKind,
          rate_value: money(input.rateValue).toFixed(4),
          currency: 'VND',
          status: 'active',
          default_landing_slug: input.defaultLandingSlug ?? null,
          campaign_qr_code: input.campaignQrCode ?? null,
          note: input.note ?? null,
          finance_handoff_note: input.financeHandoffNote ?? null,
          created_by: userId,
          updated_by: userId,
        })
        .returning(['id'])
        .executeTakeFirstOrThrow();
      insertedId = inserted.id;
    } catch (err: unknown) {
      const pgErr = err as { code?: string; constraint?: string };
      if (pgErr.code === '23505') {
        if (pgErr.constraint === 'affiliate_partner_org_party_uq') {
          throw new DomainError('AFFILIATE_PARTY_ALREADY_REGISTERED', 409, 'Liên hệ này đã được đăng ký làm CTV / KOC');
        }
        throw new DomainError('AFFILIATE_CODE_TAKEN', 409, 'Mã CTV này đã được sử dụng trong tổ chức');
      }
      throw err;
    }

    ctx.audit({
      affiliatePartnerId: insertedId,
      partyId: party.id,
      code: codeNorm,
      rateKind: input.rateKind,
      rateValue: trimDecimal(input.rateValue),
    });
    await ctx.activity('kernel.party', party.id, 'affiliate.partner_registered', `Đăng ký cộng tác viên (CTV) mã ${codeNorm}`);
    const view = await loadPartnerView(ctx, insertedId);
    if (!view) throw new DomainError('AFFILIATE_PARTNER_NOT_FOUND', 404, 'Không tìm thấy cộng tác viên');
    return view;
  },
});

export const affiliatePartnerUpdate = defineCommand({
  name: 'crm.affiliate.partner_update',
  input: zAffiliatePartnerUpdateInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'crm.affiliate_partner', id: input.affiliatePartnerId }),
  handler: async (ctx, input): Promise<AffiliatePartnerView> => {
    const userId = requireUserActor(ctx.actor);
    const existing = await ctx.trx
      .selectFrom('ludy_crm.affiliate_partner')
      .select(['id', 'party_id', 'code_norm', 'campaign_qr_code', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.affiliatePartnerId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing || existing.erased_at !== null) {
      throw new DomainError('AFFILIATE_PARTNER_NOT_FOUND', 404, 'Không tìm thấy cộng tác viên');
    }

    if (input.defaultLandingSlug) {
      const pages = await listSocialLandingPages(ctx);
      if (!pages.some((p) => p.slug === input.defaultLandingSlug)) {
        throw new DomainError('LANDING_PAGE_NOT_FOUND', 404, 'Không tìm thấy trang đích đã chọn');
      }
    }

    if (input.campaignQrCode) {
      await ensureAndBindCampaignQr(ctx, input.campaignQrCode, existing.code_norm);
    }

    await ctx.trx
      .updateTable('ludy_crm.affiliate_partner')
      .set({
        ...(input.rateKind !== undefined ? { rate_kind: input.rateKind } : {}),
        ...(input.rateValue !== undefined ? { rate_value: money(input.rateValue).toFixed(4) } : {}),
        ...(input.defaultLandingSlug !== undefined ? { default_landing_slug: input.defaultLandingSlug } : {}),
        ...(input.campaignQrCode !== undefined ? { campaign_qr_code: input.campaignQrCode } : {}),
        ...(input.note !== undefined ? { note: input.note } : {}),
        ...(input.financeHandoffNote !== undefined ? { finance_handoff_note: input.financeHandoffNote } : {}),
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    // Unlink old QR after updating affiliate_partner so social.campaign_qr.update's
    // cross-module linked-partner check sees the partner no longer references the old QR.
    if (
      input.campaignQrCode !== undefined &&
      existing.campaign_qr_code !== null &&
      input.campaignQrCode !== existing.campaign_qr_code
    ) {
      const oldQr = await findSocialCampaignQrByCode(ctx, existing.campaign_qr_code);
      if (oldQr && oldQr.affiliateCode === existing.code_norm) {
        await ctx.run('social.campaign_qr.update', {
          id: oldQr.id,
          affiliateCode: null,
        });
      }
    }

    ctx.audit({
      affiliatePartnerId: existing.id,
      code: existing.code_norm,
      ...(input.rateKind ? { rateKind: input.rateKind, rateValue: trimDecimal(input.rateValue!) } : {}),
    });
    const view = await loadPartnerView(ctx, existing.id);
    if (!view) throw new DomainError('AFFILIATE_PARTNER_NOT_FOUND', 404, 'Không tìm thấy cộng tác viên');
    return view;
  },
});

export const affiliatePartnerSetStatus = defineCommand({
  name: 'crm.affiliate.partner_set_status',
  input: zAffiliatePartnerSetStatusInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'crm.affiliate_partner', id: input.affiliatePartnerId }),
  handler: async (ctx, input): Promise<AffiliatePartnerView> => {
    const userId = requireUserActor(ctx.actor);
    const existing = await ctx.trx
      .selectFrom('ludy_crm.affiliate_partner')
      .select(['id', 'party_id', 'code_norm', 'status', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.affiliatePartnerId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing || existing.erased_at !== null) {
      throw new DomainError('AFFILIATE_PARTNER_NOT_FOUND', 404, 'Không tìm thấy cộng tác viên');
    }

    await ctx.trx
      .updateTable('ludy_crm.affiliate_partner')
      .set({ status: input.status, updated_by: userId, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({
      affiliatePartnerId: existing.id,
      code: existing.code_norm,
      fromStatus: existing.status,
      toStatus: input.status,
    });
    await ctx.activity(
      'kernel.party',
      existing.party_id,
      'affiliate.partner_status_changed',
      input.status === 'active' ? `Kích hoạt lại CTV ${existing.code_norm}` : `Tạm dừng CTV ${existing.code_norm}`,
    );
    const view = await loadPartnerView(ctx, existing.id);
    if (!view) throw new DomainError('AFFILIATE_PARTNER_NOT_FOUND', 404, 'Không tìm thấy cộng tác viên');
    return view;
  },
});

export const affiliateAttributeOrder = defineCommand({
  name: 'crm.affiliate.attribute_order',
  input: zAffiliateAttributeOrderInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'crm.sales_order', id: input.salesOrderId }),
  handler: async (ctx, input): Promise<AffiliateAttributeOrderResult> => {
    const userId = requireUserActor(ctx.actor);
    const order = await ctx.trx
      .selectFrom('ludy_crm.sales_order')
      .select(['id', 'quote_id', 'party_id', 'status', 'payment_status', 'affiliate_partner_id', 'version'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.salesOrderId)
      .forUpdate()
      .executeTakeFirst();
    if (!order) {
      throw new DomainError('SALES_ORDER_NOT_FOUND', 404, 'Không tìm thấy đơn hàng');
    }
    if (order.status === 'cancelled') {
      throw new DomainError('ORDER_CANCELLED', 409, 'Không thể gắn CTV cho đơn hàng đã hủy');
    }
    if (order.affiliate_partner_id !== null) {
      throw new DomainError('ORDER_ALREADY_ATTRIBUTED', 409, 'Đơn hàng này đã được gắn mã CTV');
    }

    const partner = await ctx.trx
      .selectFrom('ludy_crm.affiliate_partner')
      .select(['id', 'party_id', 'code_norm', 'status', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.affiliatePartnerId)
      .forUpdate()
      .executeTakeFirst();
    if (!partner || partner.erased_at !== null) {
      throw new DomainError('AFFILIATE_PARTNER_NOT_FOUND', 404, 'Không tìm thấy cộng tác viên');
    }
    if (partner.status !== 'active') {
      throw new DomainError('AFFILIATE_PARTNER_PAUSED', 409, 'Cộng tác viên đang tạm dừng nên không thể gắn cho đơn mới');
    }
    if (await isSelfPurchase(ctx, partner.party_id, order.party_id)) {
      throw new DomainError('AFFILIATE_SELF_PURCHASE_FORBIDDEN', 422, 'Không được tính hoa hồng cho đơn hàng CTV tự mua cho chính mình');
    }

    await ctx.trx
      .updateTable('ludy_crm.sales_order')
      .set({
        affiliate_partner_id: partner.id,
        affiliate_code: partner.code_norm,
        version: order.version + 1,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', order.id)
      .execute();

    let accruedEntry: AffiliateLedgerEntryView | null = null;
    if (order.status === 'confirmed') {
      let isPaid = order.payment_status === 'paid';
      if (!isPaid && order.quote_id !== null) {
        const linkedQuote = await ctx.trx
          .selectFrom('ludy_crm.quote')
          .select(['payment_status'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', order.quote_id)
          .executeTakeFirst();
        if (linkedQuote?.payment_status === 'paid') {
          isPaid = true;
        }
      }
      if (isPaid) {
        accruedEntry = await accrueAffiliateCommissionInTrx(ctx, { salesOrderId: order.id, userId });
      }
    }

    ctx.audit({
      salesOrderId: order.id,
      affiliatePartnerId: partner.id,
      affiliateCode: partner.code_norm,
      accruedEntryId: accruedEntry?.id ?? null,
    });

    return zAffiliateAttributeOrderResult.parse({
      salesOrderId: order.id,
      affiliatePartnerId: partner.id,
      affiliateCode: partner.code_norm,
      accruedEntry,
    });
  },
});

export const affiliateSettleMonth = defineCommand({
  name: 'crm.affiliate.settle_month',
  input: zAffiliateSettleMonthInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'crm.affiliate_partner', id: input.affiliatePartnerId }),
  handler: async (ctx, input): Promise<AffiliateSettleMonthResult> => {
    const userId = requireUserActor(ctx.actor);

    // Acquire FOR UPDATE lock on the partner row so concurrent double-settlement clicks serialize cleanly.
    const partner = await ctx.trx
      .selectFrom('ludy_crm.affiliate_partner')
      .select(['id', 'party_id', 'code_norm', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.affiliatePartnerId)
      .forUpdate()
      .executeTakeFirst();
    if (!partner || partner.erased_at !== null) {
      throw new DomainError('AFFILIATE_PARTNER_NOT_FOUND', 404, 'Không tìm thấy cộng tác viên');
    }

    const existingSettlement = await ctx.trx
      .selectFrom('ludy_crm.affiliate_commission_ledger')
      .select(['id'])
      .where('org_id', '=', ctx.orgId)
      .where('affiliate_partner_id', '=', partner.id)
      .where('statement_month', '=', input.statementMonth)
      .where('entry_kind', '=', 'settlement')
      .executeTakeFirst();
    if (existingSettlement) {
      throw new DomainError(
        'AFFILIATE_MONTH_ALREADY_SETTLED',
        409,
        `Kỳ ${input.statementMonth} của CTV ${partner.code_norm} đã được chốt thanh toán trước đó`,
      );
    }

    const { rows: sumRows } = await sql<{ net_payable: string }>`
      SELECT COALESCE(pg_catalog.sum(amount) FILTER (WHERE entry_kind <> 'settlement'), 0)::text AS net_payable
      FROM ludy_crm.affiliate_commission_ledger
      WHERE org_id = ${ctx.orgId}::uuid
        AND affiliate_partner_id = ${partner.id}::uuid
        AND statement_month = ${input.statementMonth}
    `.execute(ctx.trx);
    const carryMap = await loadPriorCarryForwardByPartner(ctx, [partner.id], input.statementMonth);
    const carry = carryMap.get(partner.id) ?? { carryForwardDeficit: money('0'), chain: [] };
    const monthRawNet = money(sumRows[0]?.net_payable ?? '0');
    const netPayable = monthRawNet.plus(carry.carryForwardDeficit).toDecimalPlaces(0);
    if (netPayable.lessThanOrEqualTo(0)) {
      throw new DomainError(
        'AFFILIATE_NOTHING_TO_SETTLE',
        422,
        `Không có số dư hoa hồng dương để chốt thanh toán cho kỳ ${input.statementMonth}`,
      );
    }
    const expectedNet = money(input.expectedNetPayableVnd).toDecimalPlaces(0);
    if (!netPayable.equals(expectedNet)) {
      throw new DomainError(
        'AFFILIATE_STATEMENT_STALE',
        409,
        `Số tiền hoa hồng ròng kỳ ${input.statementMonth} đã thay đổi (${netPayable.toFixed(0)} VND thay vì ${expectedNet.toFixed(0)} VND); vui lòng tải lại bảng đối soát trước khi chốt chi trả`,
      );
    }

    // Consume prior unsettled negative balance chain via zero-sum paired carry-forward ledger entries.
    if (carry.carryForwardDeficit.lessThan(0)) {
      for (const item of carry.chain) {
        if (item.net.lessThan(0)) {
          await ctx.trx
            .insertInto('ludy_crm.affiliate_commission_ledger')
            .values({
              org_id: ctx.orgId,
              affiliate_partner_id: partner.id,
              statement_month: item.statementMonth,
              entry_kind: 'carry_forward_out',
              amount: item.net.neg().toFixed(4),
              currency: 'VND',
              order_net_base: null,
              rate_kind: null,
              rate_value: null,
              sales_order_id: null,
              order_return_claim_id: null,
              source_ledger_id: null,
              payout_ref: null,
              finance_handoff_note: null,
              note: `Carry forward negative balance to ${input.statementMonth}`,
              actor_user_id: userId,
            })
            .execute();
        } else if (item.net.greaterThan(0)) {
          await ctx.trx
            .insertInto('ludy_crm.affiliate_commission_ledger')
            .values({
              org_id: ctx.orgId,
              affiliate_partner_id: partner.id,
              statement_month: item.statementMonth,
              entry_kind: 'carry_forward_in',
              amount: item.net.neg().toFixed(4),
              currency: 'VND',
              order_net_base: null,
              rate_kind: null,
              rate_value: null,
              sales_order_id: null,
              order_return_claim_id: null,
              source_ledger_id: null,
              payout_ref: null,
              finance_handoff_note: null,
              note: `Offset prior negative balance carried into ${input.statementMonth}`,
              actor_user_id: userId,
            })
            .execute();
        }
      }
      await ctx.trx
        .insertInto('ludy_crm.affiliate_commission_ledger')
        .values({
          org_id: ctx.orgId,
          affiliate_partner_id: partner.id,
          statement_month: input.statementMonth,
          entry_kind: 'carry_forward_in',
          amount: carry.carryForwardDeficit.toFixed(4),
          currency: 'VND',
          order_net_base: null,
          rate_kind: null,
          rate_value: null,
          sales_order_id: null,
          order_return_claim_id: null,
          source_ledger_id: null,
          payout_ref: null,
          finance_handoff_note: null,
          note: `Prior negative balance carried forward into ${input.statementMonth}`,
          actor_user_id: userId,
        })
        .execute();
    }

    let insertedId: string;
    try {
      const inserted = await ctx.trx
        .insertInto('ludy_crm.affiliate_commission_ledger')
        .values({
          org_id: ctx.orgId,
          affiliate_partner_id: partner.id,
          statement_month: input.statementMonth,
          entry_kind: 'settlement',
          amount: netPayable.neg().toFixed(4),
          currency: 'VND',
          order_net_base: null,
          rate_kind: null,
          rate_value: null,
          sales_order_id: null,
          order_return_claim_id: null,
          source_ledger_id: null,
          payout_ref: input.payoutRef.trim(),
          finance_handoff_note: input.financeHandoffNote?.trim() || null,
          note: input.note?.trim() || `Chốt chi trả hoa hồng CTV kỳ ${input.statementMonth}`,
          actor_user_id: userId,
        })
        .returning(['id'])
        .executeTakeFirstOrThrow();
      insertedId = inserted.id;
    } catch (err: unknown) {
      if ((err as { code?: string }).code === '23505') {
        throw new DomainError(
          'AFFILIATE_MONTH_ALREADY_SETTLED',
          409,
          `Kỳ ${input.statementMonth} của CTV ${partner.code_norm} đã được chốt thanh toán trước đó`,
        );
      }
      throw err;
    }

    ctx.audit({
      affiliatePartnerId: partner.id,
      code: partner.code_norm,
      statementMonth: input.statementMonth,
      settledAmountVnd: trimDecimal(netPayable.toFixed(4)),
      hasPayoutRef: input.payoutRef.trim().length > 0,
      crmOnlySettlement: true,
    });
    await ctx.activity(
      'kernel.party',
      partner.party_id,
      'affiliate.month_settled',
      `Đã chốt bảng kê hoa hồng CTV ${partner.code_norm} kỳ ${input.statementMonth}: ${formatVndDisplay(netPayable.toFixed(0))}`,
    );

    const entry = await loadLedgerEntryById(ctx, insertedId);
    if (!entry) throw new DomainError('AFFILIATE_LEDGER_ENTRY_NOT_FOUND', 404, 'Không tìm thấy dòng đối soát');

    return zAffiliateSettleMonthResult.parse({
      entry,
      settledAmountVnd: trimDecimal(netPayable.toFixed(4)),
      statementMonth: input.statementMonth,
      financeNotice:
        'Đã chốt theo dõi thanh toán trên CRM (không tự động hạch toán sổ kế toán). Vui lòng lập phiếu chi / ủy nhiệm chi thủ công tại Tài chính khi chuyển khoản thực tế.',
    });
  },
});

export const affiliateSendSettlementNotice = defineCommand({
  name: 'crm.affiliate.send_settlement_notice',
  input: zAffiliateSendSettlementNoticeInput,
  risk: 'R2',
  sideEffect: 'external',
  access: MANAGERS,
  target: (input) => ({ type: 'crm.affiliate_partner', id: input.affiliatePartnerId }),
  handler: async (ctx, input): Promise<AffiliateSendSettlementNoticeResult> => {
    requireUserActor(ctx.actor);

    const partner = await loadPartnerView(ctx, input.affiliatePartnerId);
    if (!partner) {
      throw new DomainError('AFFILIATE_PARTNER_NOT_FOUND', 404, 'Không tìm thấy cộng tác viên');
    }
    const toEmail = partner.partyEmail?.trim().toLowerCase() ?? '';
    if (!toEmail || !toEmail.includes('@')) {
      throw new DomainError('AFFILIATE_PARTNER_NO_EMAIL', 422, 'Cộng tác viên chưa có địa chỉ email hợp lệ để gửi đối soát');
    }

    const addrHash = await mailAddressHash(ctx, toEmail);
    if (
      (await isSuppressed(ctx, addrHash, 'transactional', ctx.now)) ||
      (await isSuppressed(ctx, addrHash, 'marketing', ctx.now)) ||
      (await isEmailUnsubscribed(ctx, toEmail, partner.partyId))
    ) {
      throw new DomainError(
        'AFFILIATE_RECIPIENT_SUPPRESSED',
        409,
        'Địa chỉ email của cộng tác viên đang nằm trong danh sách chặn hoặc hủy nhận email',
      );
    }

    const statement = await buildMonthlyStatement(ctx, {
      statementMonth: input.statementMonth,
      affiliatePartnerId: partner.id,
    });
    const row = statement.rows[0];
    if (!row) {
      throw new DomainError('AFFILIATE_STATEMENT_EMPTY', 422, `Không có phát sinh hoa hồng nào trong kỳ ${input.statementMonth}`);
    }
    if (
      (input.expectedNetPayableVnd !== undefined && !money(row.netPayableVnd).equals(money(input.expectedNetPayableVnd))) ||
      (input.expectedSettled !== undefined && row.settled !== input.expectedSettled)
    ) {
      throw new DomainError(
        'AFFILIATE_STATEMENT_STALE',
        409,
        `Số liệu hoặc trạng thái đối soát kỳ ${input.statementMonth} đã thay đổi; vui lòng tải lại bảng kê trước khi gửi email`,
      );
    }

    const tenant = await ctx.trx
      .selectFrom('ludy_kernel.tenant')
      .select(['name'])
      .where('org_id', '=', ctx.orgId)
      .executeTakeFirstOrThrow();
    const orgName = tenant.name.trim() || 'Ludy';

    const defaultSubject =
      input.locale === 'en'
        ? `[${orgName}] Affiliate Commission Statement ${input.statementMonth} (${partner.code})`
        : `[${orgName}] Bảng đối soát hoa hồng CTV tháng ${input.statementMonth} (${partner.code})`;

    const defaultBody =
      input.locale === 'en'
        ? [
            `Hello ${partner.partyName},`,
            `Here is your affiliate commission summary for ${input.statementMonth} (code ${partner.code}):`,
            `- Paid orders: ${row.orderCount}`,
            `- Gross accrued: ${formatVndDisplay(row.accruedVnd)}`,
            `- Return/cancel clawbacks: ${formatVndDisplay(row.clawbackVnd)}`,
            `- Net payable: ${formatVndDisplay(row.netPayableVnd)}`,
            `- Status: ${row.settled ? `Settled (ref: ${row.payoutRef ?? '-'})` : 'Pending payout confirmation'}`,
            'Thank you for partnering with us!',
          ].join('\n')
        : [
            `Chào ${partner.partyName},`,
            `Gửi bạn bảng tổng hợp hoa hồng CTV kỳ ${input.statementMonth} (mã ${partner.code}):`,
            `- Đơn hàng đã thanh toán: ${row.orderCount} đơn`,
            `- Hoa hồng ghi nhận: ${formatVndDisplay(row.accruedVnd)}`,
            `- Điều chỉnh hoàn trả / hủy đơn: ${formatVndDisplay(row.clawbackVnd)}`,
            `- Thực nhận kỳ này: ${formatVndDisplay(row.netPayableVnd)}`,
            `- Trạng thái: ${row.settled ? `Đã chốt chi trả (mã tham chiếu: ${row.payoutRef ?? '-'})` : 'Đang chờ xác nhận chuyển khoản'}`,
            'Cảm ơn bạn đã đồng hành cùng chúng tôi!',
          ].join('\n');

    const subject = (input.subject?.trim() || defaultSubject).slice(0, 200);
    const body = (input.body?.trim() || defaultBody).slice(0, 2000);

    const mail = await createMailMessage(ctx, {
      stream: 'transactional',
      source: AFFILIATE_SETTLEMENT_MAIL_SOURCE,
      sourceId: partner.id,
      templateKey: AFFILIATE_SETTLEMENT_MAIL_TEMPLATE,
      to: toEmail,
      subject,
      payload: {
        orgName,
        partnerName: partner.partyName,
        partnerCode: partner.code,
        statementMonth: input.statementMonth,
        orderCount: row.orderCount,
        accruedVnd: row.accruedVnd,
        clawbackVnd: row.clawbackVnd,
        netPayableVnd: row.netPayableVnd,
        settled: row.settled,
        payoutRef: row.payoutRef,
        locale: input.locale,
        body,
      },
      status: 'queued',
    });
    if (mail.status === 'suppressed') {
      throw new DomainError(
        'AFFILIATE_RECIPIENT_SUPPRESSED',
        409,
        'Địa chỉ email của cộng tác viên đang nằm trong danh sách chặn hoặc hủy nhận email',
      );
    }

    ctx.audit({
      affiliatePartnerId: partner.id,
      statementMonth: input.statementMonth,
      mailId: mail.id,
      netPayableVnd: row.netPayableVnd,
      settled: row.settled,
    });
    await ctx.activity(
      'kernel.party',
      partner.partyId,
      'affiliate.settlement_notice_queued',
      `Đã xếp hàng gửi email đối soát hoa hồng CTV kỳ ${input.statementMonth}`,
    );

    return zAffiliateSendSettlementNoticeResult.parse({
      affiliatePartnerId: partner.id,
      statementMonth: input.statementMonth,
      mailId: mail.id,
      queuedTo: toEmail,
      netPayableVnd: row.netPayableVnd,
      settled: row.settled,
    });
  },
});

// ---------------------------------------------------------------------------
// Queries (List, Detail, Monthly Statement, CSV Export, AI Sources, MCP, Wake)
// ---------------------------------------------------------------------------
async function buildMonthlyStatement(
  ctx: DbReader,
  input: { statementMonth?: string | undefined; affiliatePartnerId?: string | undefined },
): Promise<AffiliateMonthlyStatementResult> {
  const statementMonth = input.statementMonth ?? currentVietnamMonth();
  const partnerClause = input.affiliatePartnerId ? sql`AND ap.id = ${input.affiliatePartnerId}::uuid` : sql``;
  const ledgerPartnerClause = input.affiliatePartnerId
    ? sql`AND l.affiliate_partner_id = ${input.affiliatePartnerId}::uuid`
    : sql``;

  const [partnerAggRes, entriesRes] = await Promise.all([
    sql<{
      affiliate_partner_id: string;
      party_id: string;
      partner_name: string;
      partner_email: string | null;
      code_norm: string;
      status: string;
      rate_kind: string;
      rate_value: string;
      order_count: number;
      clawback_count: number;
      order_net_base: string;
      accrued: string;
      clawback: string;
      settled_amount: string;
      settled: boolean;
      settled_at: Date | string | null;
      payout_ref: string | null;
      finance_handoff_note: string | null;
    }>`
      SELECT
        ap.id AS affiliate_partner_id,
        ap.party_id,
        COALESCE(pk.name, p.name, 'CTV') AS partner_name,
        COALESCE(pk.email, p.email) AS partner_email,
        ap.code_norm,
        ap.status,
        ap.rate_kind,
        ap.rate_value::text AS rate_value,
        pg_catalog.count(*) FILTER (WHERE l.entry_kind = 'accrual')::int AS order_count,
        pg_catalog.count(*) FILTER (WHERE l.entry_kind = 'clawback')::int AS clawback_count,
        COALESCE(pg_catalog.sum(l.order_net_base) FILTER (WHERE l.entry_kind = 'accrual'), 0)::text AS order_net_base,
        COALESCE(pg_catalog.sum(l.amount) FILTER (WHERE l.entry_kind = 'accrual'), 0)::text AS accrued,
        COALESCE(pg_catalog.sum(l.amount) FILTER (WHERE l.entry_kind IN ('clawback', 'clawback_reversal', 'carry_forward_in', 'carry_forward_out')), 0)::text AS clawback,
        COALESCE(pg_catalog.sum(-l.amount) FILTER (WHERE l.entry_kind = 'settlement'), 0)::text AS settled_amount,
        COALESCE(pg_catalog.bool_or(l.entry_kind = 'settlement'), false) AS settled,
        pg_catalog.max(l.created_at) FILTER (WHERE l.entry_kind = 'settlement') AS settled_at,
        pg_catalog.max(l.payout_ref) FILTER (WHERE l.entry_kind = 'settlement') AS payout_ref,
        COALESCE(
          pg_catalog.max(l.finance_handoff_note) FILTER (WHERE l.entry_kind = 'settlement'),
          ap.finance_handoff_note
        ) AS finance_handoff_note
      FROM ludy_crm.affiliate_commission_ledger l
      JOIN ludy_crm.affiliate_partner ap
        ON ap.org_id = l.org_id AND ap.id = l.affiliate_partner_id
      JOIN ludy_kernel.party p
        ON p.org_id = ap.org_id AND p.id = ap.party_id
      LEFT JOIN ludy_kernel.party pk
        ON pk.org_id = p.org_id AND pk.id = COALESCE(p.duplicate_of, p.id)
      WHERE l.org_id = ${ctx.orgId}::uuid
        AND l.statement_month = ${statementMonth}
        AND ap.erased_at IS NULL
        ${partnerClause}
      GROUP BY ap.id, ap.party_id, pk.name, p.name, pk.email, p.email, ap.code_norm, ap.status, ap.rate_kind, ap.rate_value, ap.finance_handoff_note
      ORDER BY
        COALESCE(pg_catalog.sum(l.amount) FILTER (WHERE l.entry_kind <> 'settlement'), 0) DESC,
        ap.code_norm ASC
    `.execute(ctx.trx),
    sql<LedgerRowRaw>`
      SELECT
        l.id,
        l.affiliate_partner_id,
        ap.code_norm AS partner_code,
        COALESCE(pk.name, p.name, 'CTV') AS partner_name,
        l.statement_month,
        l.entry_kind,
        l.amount::text AS amount,
        l.currency,
        l.order_net_base::text AS order_net_base,
        l.rate_kind,
        l.rate_value::text AS rate_value,
        l.sales_order_id,
        so.number AS sales_order_number,
        l.order_return_claim_id,
        l.source_ledger_id,
        l.payout_ref,
        l.finance_handoff_note,
        l.note,
        l.actor_user_id,
        l.created_at
      FROM ludy_crm.affiliate_commission_ledger l
      JOIN ludy_crm.affiliate_partner ap
        ON ap.org_id = l.org_id AND ap.id = l.affiliate_partner_id
      JOIN ludy_kernel.party p
        ON p.org_id = ap.org_id AND p.id = ap.party_id
      LEFT JOIN ludy_kernel.party pk
        ON pk.org_id = p.org_id AND pk.id = COALESCE(p.duplicate_of, p.id)
      LEFT JOIN ludy_crm.sales_order so
        ON so.org_id = l.org_id AND so.id = l.sales_order_id
      WHERE l.org_id = ${ctx.orgId}::uuid
        AND l.statement_month = ${statementMonth}
        AND ap.erased_at IS NULL
        ${ledgerPartnerClause}
      ORDER BY l.created_at DESC, l.id DESC
      LIMIT ${AFFILIATE_LEDGER_LIST_MAX}
    `.execute(ctx.trx),
  ]);

  const unsettledPartnerIds = partnerAggRes.rows.filter((r) => !r.settled).map((r) => r.affiliate_partner_id);
  const carryByPartner = await loadPriorCarryForwardByPartner(ctx, unsettledPartnerIds, statementMonth);

  let totalOrders = 0;
  let totalAccrued = money('0');
  let totalClawback = money('0');
  let totalNet = money('0');
  let totalSettled = money('0');
  let totalUnsettledPayable = money('0');
  let settledCount = 0;

  const rows: AffiliateMonthlyPartnerRow[] = partnerAggRes.rows.map((r) => {
    const accrued = money(r.accrued);
    const carryDeficit = r.settled ? money('0') : (carryByPartner.get(r.affiliate_partner_id)?.carryForwardDeficit ?? money('0'));
    const clawback = money(r.clawback).plus(carryDeficit);
    const netPayable = accrued.plus(clawback);
    const settledAmt = money(r.settled_amount);
    const hasClawback = clawback.lessThan(0);
    // Flag anomaly when clawback absorbs >= 30% of gross accrual or net payable is negative.
    const highClawbackRatio =
      hasClawback && accrued.greaterThan(0) && clawback.abs().div(accrued).greaterThanOrEqualTo(money('0.3'));
    const hasAnomalyFlag = netPayable.lessThan(0) || highClawbackRatio;

    totalOrders += Number(r.order_count ?? 0);
    totalAccrued = totalAccrued.plus(accrued);
    totalClawback = totalClawback.plus(clawback);
    totalNet = totalNet.plus(netPayable);
    totalSettled = totalSettled.plus(settledAmt);
    if (r.settled) {
      settledCount += 1;
    } else if (netPayable.greaterThan(0)) {
      totalUnsettledPayable = totalUnsettledPayable.plus(netPayable);
    }

    return {
      affiliatePartnerId: r.affiliate_partner_id,
      partyId: r.party_id,
      partnerName: r.partner_name,
      partnerEmail: r.partner_email,
      code: r.code_norm,
      status: r.status as AffiliatePartnerStatus,
      rateKind: r.rate_kind as AffiliateRateKind,
      rateValue: trimDecimal(r.rate_value),
      statementMonth,
      orderCount: Number(r.order_count ?? 0),
      clawbackCount: Number(r.clawback_count ?? 0),
      orderNetBaseVnd: trimDecimal(r.order_net_base),
      accruedVnd: trimDecimal(accrued.toFixed(4)),
      clawbackVnd: trimDecimal(clawback.toFixed(4)),
      netPayableVnd: trimDecimal(netPayable.toFixed(4)),
      settledVnd: trimDecimal(settledAmt.toFixed(4)),
      settled: r.settled,
      settledAt: r.settled_at ? iso(r.settled_at) : null,
      payoutRef: r.payout_ref,
      financeHandoffNote: r.finance_handoff_note,
      hasAnomalyFlag,
    };
  });

  return zAffiliateMonthlyStatementResult.parse({
    statementMonth,
    currency: 'VND',
    rows,
    entries: entriesRes.rows.map(mapLedgerEntry),
    totals: {
      partnerCount: rows.length,
      settledPartnerCount: settledCount,
      unsettledPartnerCount: rows.length - settledCount,
      orderCount: totalOrders,
      accruedVnd: trimDecimal(totalAccrued.toFixed(4)),
      clawbackVnd: trimDecimal(totalClawback.toFixed(4)),
      netPayableVnd: trimDecimal(totalNet.toFixed(4)),
      settledVnd: trimDecimal(totalSettled.toFixed(4)),
      unsettledPayableVnd: trimDecimal(totalUnsettledPayable.toFixed(4)),
    },
  });
}

export const affiliatePartnerList = defineQuery({
  name: 'crm.affiliate.partner_list',
  input: zAffiliatePartnerListInput,
  access: ALL,
  handler: async (ctx, input): Promise<AffiliatePartnerListResult> => {
    const limit = input.limit ?? AFFILIATE_PARTNER_LIST_MAX;
    const statusClause = input.status ? sql`AND ap.status = ${input.status}` : sql``;
    const searchTerm = input.search?.trim();
    const searchClause = searchTerm
      ? sql`AND (ap.code_norm ILIKE ${`%${searchTerm.toUpperCase()}%`} OR COALESCE(pk.name, p.name) ILIKE ${`%${searchTerm}%`})`
      : sql``;

    const [res, totalsRes, fallbackSlug] = await Promise.all([
      sql<PartnerRowRaw>`
        SELECT
          ap.id,
          ap.party_id,
          COALESCE(pk.name, p.name, 'CTV') AS party_name,
          COALESCE(pk.email, p.email) AS party_email,
          COALESCE(pk.phone, p.phone) AS party_phone,
          ap.code_norm,
          ap.rate_kind,
          ap.rate_value::text AS rate_value,
          ap.currency,
          ap.status,
          ap.default_landing_slug,
          ap.campaign_qr_code,
          ap.note,
          ap.finance_handoff_note,
          COALESCE(agg.order_count, 0)::int AS lifetime_orders,
          COALESCE(agg.accrued, 0)::text AS lifetime_accrued,
          COALESCE(agg.clawback, 0)::text AS lifetime_clawback,
          COALESCE(agg.settled, 0)::text AS lifetime_settled,
          ap.created_at,
          ap.updated_at
        FROM ludy_crm.affiliate_partner ap
        JOIN ludy_kernel.party p
          ON p.org_id = ap.org_id AND p.id = ap.party_id
        LEFT JOIN ludy_kernel.party pk
          ON pk.org_id = p.org_id AND pk.id = COALESCE(p.duplicate_of, p.id)
        LEFT JOIN LATERAL (
          SELECT
            pg_catalog.count(*) FILTER (WHERE l.entry_kind = 'accrual')::int AS order_count,
            COALESCE(pg_catalog.sum(l.amount) FILTER (WHERE l.entry_kind = 'accrual'), 0)::numeric(20,4) AS accrued,
            COALESCE(pg_catalog.sum(l.amount) FILTER (WHERE l.entry_kind IN ('clawback', 'clawback_reversal')), 0)::numeric(20,4) AS clawback,
            COALESCE(pg_catalog.sum(-l.amount) FILTER (WHERE l.entry_kind = 'settlement'), 0)::numeric(20,4) AS settled
          FROM ludy_crm.affiliate_commission_ledger l
          WHERE l.org_id = ap.org_id AND l.affiliate_partner_id = ap.id
        ) agg ON true
        WHERE ap.org_id = ${ctx.orgId}::uuid
          AND ap.erased_at IS NULL
          ${statusClause}
          ${searchClause}
        ORDER BY (ap.status = 'active') DESC, ap.created_at DESC, ap.id DESC
        LIMIT ${limit}
      `.execute(ctx.trx),
      sql<{ active_count: number; paused_count: number; total_outstanding: string }>`
        SELECT
          pg_catalog.count(*) FILTER (WHERE ap.status = 'active')::int AS active_count,
          pg_catalog.count(*) FILTER (WHERE ap.status = 'paused')::int AS paused_count,
          COALESCE(pg_catalog.sum(GREATEST(COALESCE(bal.net_bal, 0), 0)), 0)::text AS total_outstanding
        FROM ludy_crm.affiliate_partner ap
        LEFT JOIN LATERAL (
          SELECT COALESCE(pg_catalog.sum(l.amount), 0)::numeric(20,4) AS net_bal
          FROM ludy_crm.affiliate_commission_ledger l
          WHERE l.org_id = ap.org_id AND l.affiliate_partner_id = ap.id
        ) bal ON true
        WHERE ap.org_id = ${ctx.orgId}::uuid
          AND ap.erased_at IS NULL
      `.execute(ctx.trx),
      resolveDefaultPublishedLandingSlug(ctx),
    ]);

    const partners = res.rows.map((r) => mapPartnerView(r, fallbackSlug));
    const totalsRow = totalsRes.rows[0];

    return zAffiliatePartnerListResult.parse({
      partners,
      activeCount: Number(totalsRow?.active_count ?? 0),
      pausedCount: Number(totalsRow?.paused_count ?? 0),
      totalOutstandingVnd: trimDecimal(money(totalsRow?.total_outstanding ?? '0').toFixed(4)),
    });
  },
});

export const affiliatePartnerGet = defineQuery({
  name: 'crm.affiliate.partner_get',
  input: zAffiliatePartnerGetInput,
  access: ALL,
  handler: async (ctx, input): Promise<AffiliatePartnerDetail> => {
    const partner = await loadPartnerView(ctx, input.affiliatePartnerId);
    if (!partner) {
      throw new DomainError('AFFILIATE_PARTNER_NOT_FOUND', 404, 'Không tìm thấy cộng tác viên');
    }
    const limit = input.limit ?? AFFILIATE_LEDGER_LIST_MAX;
    const { rows } = await sql<LedgerRowRaw>`
      SELECT
        l.id,
        l.affiliate_partner_id,
        ap.code_norm AS partner_code,
        COALESCE(pk.name, p.name, 'CTV') AS partner_name,
        l.statement_month,
        l.entry_kind,
        l.amount::text AS amount,
        l.currency,
        l.order_net_base::text AS order_net_base,
        l.rate_kind,
        l.rate_value::text AS rate_value,
        l.sales_order_id,
        so.number AS sales_order_number,
        l.order_return_claim_id,
        l.source_ledger_id,
        l.payout_ref,
        l.finance_handoff_note,
        l.note,
        l.actor_user_id,
        l.created_at
      FROM ludy_crm.affiliate_commission_ledger l
      JOIN ludy_crm.affiliate_partner ap
        ON ap.org_id = l.org_id AND ap.id = l.affiliate_partner_id
      JOIN ludy_kernel.party p
        ON p.org_id = ap.org_id AND p.id = ap.party_id
      LEFT JOIN ludy_kernel.party pk
        ON pk.org_id = p.org_id AND pk.id = COALESCE(p.duplicate_of, p.id)
      LEFT JOIN ludy_crm.sales_order so
        ON so.org_id = l.org_id AND so.id = l.sales_order_id
      WHERE l.org_id = ${ctx.orgId}::uuid
        AND l.affiliate_partner_id = ${partner.id}::uuid
      ORDER BY l.created_at DESC, l.id DESC
      LIMIT ${limit}
    `.execute(ctx.trx);

    return zAffiliatePartnerDetail.parse({
      partner,
      entries: rows.map(mapLedgerEntry),
    });
  },
});

export const affiliateMonthlyStatement = defineQuery({
  name: 'crm.affiliate.monthly_statement',
  input: zAffiliateMonthlyStatementInput,
  access: ALL,
  handler: async (ctx, input): Promise<AffiliateMonthlyStatementResult> => buildMonthlyStatement(ctx, input),
});

export const affiliateStatementCsv = defineQuery({
  name: 'crm.affiliate.statement_csv',
  input: zAffiliateStatementCsvInput,
  access: MANAGERS,
  handler: async (ctx, input): Promise<AffiliateStatementCsvResult> => {
    const statement = await buildMonthlyStatement(ctx, input);
    const headers = [
      'statement_month',
      'partner_code',
      'partner_name',
      'partner_email',
      'rate_kind',
      'rate_value',
      'order_count',
      'clawback_count',
      'order_net_base_vnd',
      'accrued_vnd',
      'clawback_vnd',
      'net_payable_vnd',
      'settled',
      'settled_vnd',
      'settled_at',
      'payout_ref',
      'finance_handoff_note',
    ];
    const lines = [headers.join(',')];
    for (const row of statement.rows) {
      lines.push(
        [
          escapeAffiliateCsvCell(row.statementMonth),
          escapeAffiliateCsvCell(row.code),
          escapeAffiliateCsvCell(row.partnerName),
          escapeAffiliateCsvCell(row.partnerEmail ?? ''),
          escapeAffiliateCsvCell(row.rateKind),
          escapeAffiliateCsvCell(row.rateValue),
          escapeAffiliateCsvCell(row.orderCount),
          escapeAffiliateCsvCell(row.clawbackCount),
          escapeAffiliateCsvCell(row.orderNetBaseVnd),
          escapeAffiliateCsvCell(row.accruedVnd),
          escapeAffiliateCsvCell(row.clawbackVnd),
          escapeAffiliateCsvCell(row.netPayableVnd),
          escapeAffiliateCsvCell(row.settled ? 'settled' : 'unsettled'),
          escapeAffiliateCsvCell(row.settledVnd),
          escapeAffiliateCsvCell(row.settledAt ?? ''),
          escapeAffiliateCsvCell(row.payoutRef ?? ''),
          escapeAffiliateCsvCell(row.financeHandoffNote ?? ''),
        ].join(','),
      );
    }
    return zAffiliateStatementCsvResult.parse({
      filename: `ludy-ctv-statement-${statement.statementMonth}.csv`,
      statementMonth: statement.statementMonth,
      rowCount: statement.rows.length,
      csv: `\uFEFF${lines.join('\n')}`,
    });
  },
});

// ---------------------------------------------------------------------------
// AI Draft Source Queries (Uy Promo-Kit & Dy Monthly Settlement Notice)
// ---------------------------------------------------------------------------
export interface AffiliatePromoKitDraftSource {
  orgName: string;
  localizationPack: LocalizationPack;
  aiBlocked: boolean;
  statementMonth: string;
  sharePath: string | null;
  topPartners: Array<{
    affiliatePartnerId: string;
    code: string;
    partnerName: string;
    orderCount: number;
    netPayableVnd: string;
  }>;
}

export const affiliatePromoKitDraftSource = defineQuery({
  name: 'crm.affiliate.promo_draft_source',
  input: z.strictObject({
    statementMonth: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(),
    affiliatePartnerId: zId.optional(),
  }),
  access: STAFF,
  handler: async (ctx, input): Promise<AffiliatePromoKitDraftSource> => {
    const statementMonth = input.statementMonth ?? currentVietnamMonth();
    const [tenant, gateResult, statement, landingPages, selectedPartner] = await Promise.all([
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
      buildMonthlyStatement(ctx, { statementMonth }),
      listSocialLandingPages(ctx),
      input.affiliatePartnerId ? loadPartnerView(ctx, input.affiliatePartnerId) : Promise.resolve(null),
    ]);

    const topPartners = statement.rows.slice(0, 5).map((r) => ({
      affiliatePartnerId: r.affiliatePartnerId,
      code: r.code,
      partnerName: r.partnerName,
      orderCount: r.orderCount,
      netPayableVnd: r.netPayableVnd,
    }));

    const publishedCatalogPages = landingPages.filter((p) => p.status === 'published' && p.catalogEnabled);
    const fallbackSlug = publishedCatalogPages[0]?.slug ?? null;
    const partnerPreferredSlug =
      selectedPartner?.defaultLandingSlug &&
      publishedCatalogPages.some((p) => p.slug === selectedPartner.defaultLandingSlug)
        ? selectedPartner.defaultLandingSlug
        : fallbackSlug;
    const sharePath = selectedPartner
      ? partnerPreferredSlug
        ? `/p/${partnerPreferredSlug}?ctv=${selectedPartner.code}`
        : null
      : fallbackSlug
        ? `/p/${fallbackSlug}`
        : null;

    return {
      orgName: tenant.name.trim() || 'Shop',
      localizationPack: (tenant.localization_pack === 'global' ? 'global' : 'vn') as LocalizationPack,
      aiBlocked: gateResult.rows[0]?.blocked ?? false,
      statementMonth,
      sharePath,
      topPartners,
    };
  },
});

export interface AffiliateSettlementDraftSource {
  orgName: string;
  localizationPack: LocalizationPack;
  aiBlocked: boolean;
  affiliatePartnerId: string;
  partnerName: string;
  partnerCode: string;
  partnerEmail: string | null;
  statementMonth: string;
  orderCount: number;
  clawbackCount: number;
  accruedVnd: string;
  clawbackVnd: string;
  netPayableVnd: string;
  settled: boolean;
  payoutRef: string | null;
  hasAnomalyFlag: boolean;
}

export const affiliateSettlementDraftSource = defineQuery({
  name: 'crm.affiliate.settlement_draft_source',
  input: z.strictObject({
    affiliatePartnerId: zId,
    statementMonth: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  }),
  access: MANAGERS,
  handler: async (ctx, input): Promise<AffiliateSettlementDraftSource> => {
    const [tenant, gateResult, partner, statement] = await Promise.all([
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
      loadPartnerView(ctx, input.affiliatePartnerId),
      buildMonthlyStatement(ctx, {
        statementMonth: input.statementMonth,
        affiliatePartnerId: input.affiliatePartnerId,
      }),
    ]);
    if (!partner) {
      throw new DomainError('AFFILIATE_PARTNER_NOT_FOUND', 404, 'Không tìm thấy cộng tác viên');
    }
    const row = statement.rows[0];
    return {
      orgName: tenant.name.trim() || 'Shop',
      localizationPack: (tenant.localization_pack === 'global' ? 'global' : 'vn') as LocalizationPack,
      aiBlocked: gateResult.rows[0]?.blocked ?? false,
      affiliatePartnerId: partner.id,
      partnerName: partner.partyName,
      partnerCode: partner.code,
      partnerEmail: partner.partyEmail,
      statementMonth: input.statementMonth,
      orderCount: row?.orderCount ?? 0,
      clawbackCount: row?.clawbackCount ?? 0,
      accruedVnd: row?.accruedVnd ?? '0',
      clawbackVnd: row?.clawbackVnd ?? '0',
      netPayableVnd: row?.netPayableVnd ?? '0',
      settled: row?.settled ?? false,
      payoutRef: row?.payoutRef ?? null,
      hasAnomalyFlag: row?.hasAnomalyFlag ?? false,
    };
  },
});

// ---------------------------------------------------------------------------
// Zero-PII MCP Read & Wake Read for Dy / Uy
// ---------------------------------------------------------------------------
export const zMcpAffiliatesInput = z.strictObject({
  statementMonth: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(),
  status: z.enum(['active', 'paused']).optional(),
  limit: z.number().int().min(1).max(50).optional(),
});

export const zMcpAffiliatesResult = z.strictObject({
  statementMonth: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  partners: z.array(
    z.strictObject({
      affiliatePartnerId: zId,
      partyId: zId,
      code: z.string(),
      status: z.enum(['active', 'paused']),
      rateKind: z.enum(['percent', 'fixed_vnd']),
      rateValue: z.string(),
      orderCount: z.number().int().min(0),
      clawbackCount: z.number().int().min(0),
      accruedVnd: z.string(),
      clawbackVnd: z.string(),
      netPayableVnd: z.string(),
      settled: z.boolean(),
      hasAnomalyFlag: z.boolean(),
    }),
  ),
  unsettledCount: z.number().int().min(0),
  tainted: z.literal(true),
});
export type McpAffiliatesResult = z.infer<typeof zMcpAffiliatesResult>;

export const crmMcpAffiliates = defineQuery({
  name: 'crm.mcp.affiliates',
  input: zMcpAffiliatesInput,
  access: MANAGERS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpAffiliatesResult> => {
    requireCompanyMcp(ctx.actor);
    const statementMonth = input.statementMonth ?? currentVietnamMonth();
    const limit = input.limit ?? 50;
    const statement = await buildMonthlyStatement(ctx, { statementMonth });
    const filtered = statement.rows
      .filter((r) => !input.status || r.status === input.status)
      .slice(0, limit);
    return zMcpAffiliatesResult.parse({
      statementMonth,
      partners: filtered.map((r) => ({
        affiliatePartnerId: r.affiliatePartnerId,
        partyId: r.partyId,
        code: r.code,
        status: r.status,
        rateKind: r.rateKind,
        rateValue: r.rateValue,
        orderCount: r.orderCount,
        clawbackCount: r.clawbackCount,
        accruedVnd: r.accruedVnd,
        clawbackVnd: r.clawbackVnd,
        netPayableVnd: r.netPayableVnd,
        settled: r.settled,
        hasAnomalyFlag: r.hasAnomalyFlag,
      })),
      unsettledCount: filtered.filter((r) => !r.settled && money(r.netPayableVnd).greaterThan(0)).length,
      tainted: true,
    });
  },
});

export const crmWakeAffiliates = defineQuery({
  name: 'crm.wake.affiliates',
  input: z.strictObject({}),
  access: MANAGERS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx): Promise<EngageWakeAffiliateSettlements> => {
    requireCompanyMcp(ctx.actor);
    const curMonth = currentVietnamMonth();

    const { rows } = await sql<{
      affiliate_partner_id: string;
      party_id: string;
      statement_month: string;
      net_payable: string;
      has_clawback: boolean;
    }>`
      SELECT
        ap.id AS affiliate_partner_id,
        pk.id AS party_id,
        l.statement_month,
        COALESCE(pg_catalog.sum(l.amount) FILTER (WHERE l.entry_kind <> 'settlement'), 0)::text AS net_payable,
        COALESCE(pg_catalog.bool_or(l.entry_kind IN ('clawback', 'carry_forward_in')), false) AS has_clawback
      FROM ludy_crm.affiliate_commission_ledger l
      JOIN ludy_crm.affiliate_partner ap
        ON ap.org_id = l.org_id AND ap.id = l.affiliate_partner_id
      JOIN ludy_kernel.party p
        ON p.org_id = ap.org_id AND p.id = ap.party_id AND p.erased_at IS NULL
      INNER JOIN ludy_kernel.party pk
        ON pk.org_id = p.org_id AND pk.id = COALESCE(p.duplicate_of, p.id) AND pk.erased_at IS NULL
      WHERE l.org_id = ${ctx.orgId}::uuid
        AND ap.erased_at IS NULL
        AND l.statement_month < ${curMonth}
      GROUP BY ap.id, pk.id, l.statement_month
      HAVING NOT COALESCE(pg_catalog.bool_or(l.entry_kind = 'settlement'), false)
         AND COALESCE(pg_catalog.sum(l.amount) FILTER (WHERE l.entry_kind <> 'settlement'), 0) > 0
      ORDER BY l.statement_month ASC, ap.id ASC
    `.execute(ctx.trx);

    const uniquePartnerIds = [...new Set(rows.map((r) => r.affiliate_partner_id))];
    const distinctMonths = [...new Set(rows.map((r) => r.statement_month))];
    const carryByMonth = new Map<string, Map<string, CarryForwardResult>>();
    await Promise.all(
      distinctMonths.map(async (m) => {
        carryByMonth.set(m, await loadPriorCarryForwardByPartner(ctx, uniquePartnerIds, m));
      }),
    );

    const due: EngageWakeAffiliateSettlements['due'] = [];
    for (const r of rows) {
      if (due.length >= WAKE_AFFILIATES_MAX) break;
      const carry = carryByMonth.get(r.statement_month)?.get(r.affiliate_partner_id)?.carryForwardDeficit ?? money('0');
      const adjustedNet = money(r.net_payable).plus(carry);
      if (adjustedNet.lessThanOrEqualTo(0)) continue;
      due.push({
        affiliatePartnerId: r.affiliate_partner_id,
        partyId: r.party_id,
        periodStart: statementMonthStartDate(r.statement_month),
        netPayable: trimDecimal(adjustedNet.toFixed(4)),
        currency: 'VND',
        clawbackFlag: r.has_clawback || carry.lessThan(0) ? 'present' : 'none',
      });
    }

    return zEngageWakeAffiliateSettlements.parse({ due });
  },
});

export const affiliatePartnerByQr = defineQuery({
  name: 'crm.affiliate.partner_by_qr',
  input: z.strictObject({ campaignQrCode: z.string().trim().min(1).max(32) }),
  access: ALL,
  handler: async (ctx, input): Promise<{ code: string } | null> => {
    const row = await ctx.trx
      .selectFrom('ludy_crm.affiliate_partner')
      .select(['code_norm'])
      .where('org_id', '=', ctx.orgId)
      .where('campaign_qr_code', '=', input.campaignQrCode)
      .where('erased_at', 'is', null)
      .executeTakeFirst();
    return row ? { code: row.code_norm } : null;
  },
});

export const affiliateCommands = [
  affiliatePartnerRegister,
  affiliatePartnerUpdate,
  affiliatePartnerSetStatus,
  affiliateAttributeOrder,
  affiliateSettleMonth,
  affiliateSendSettlementNotice,
];

export const affiliateQueries = [
  affiliatePartnerList,
  affiliatePartnerGet,
  affiliatePartnerByQr,
  affiliateMonthlyStatement,
  affiliateStatementCsv,
  affiliatePromoKitDraftSource,
  affiliateSettlementDraftSource,
  crmMcpAffiliates,
  crmWakeAffiliates,
];
