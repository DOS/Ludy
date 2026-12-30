// SPDX-License-Identifier: AGPL-3.0-only
// POS sync preview -> unposted draft journal voucher proposal mapper and guards (Wave 41-3, Refs #14018).
// - Converts a verified org-scoped PosReconciliationPreview snapshot into balanced double-entry draft lines
//   strictly with decimal.js (@ludy/l10n-vn money helpers); zero JS floating-point arithmetic.
// - Never auto-posts and never writes back to POS. Every proposal runs through kernel.proposal.request
//   for R3 human approval via finance.journal_voucher.record.
// - Reserves [POS-PREVIEW:<sha24>] via a single-use in-process capability grant (same pattern as
//   withIntakeAiApplyAuth in intake.ts) and enforces idempotency with pg_advisory_xact_lock.
import { sql } from 'kysely';
import {
  JOURNAL_VOUCHER_COMMAND,
  zId,
  type AccountingRegime,
  type JournalVoucherLineRequest,
  type PosPlatformKey,
  type PosReconciliationPreview,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { journalIsBalanced, money, toMoney } from '@ludy/l10n-vn';
import { z } from 'zod';
import { orgBookCurrency, roundBookAmount } from './book-currency.ts';
import { booksOn, regimeOf } from './books.ts';
import { accountFor, isInternationalRegime } from './domain/account-map.ts';
import { journalVoucherProblems, journalVoucherTotal } from './domain/journal-voucher.ts';
import { resolveLegalEntity } from './legal-entity.ts';

export const POS_PREVIEW_TAG_PREFIX = '[POS-PREVIEW:';
const POS_PREVIEW_TAG_RE = /\[POS-PREVIEW:([0-9a-f]{24})\]/i;
const PERIOD_YM_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;

const POS_PLATFORM_LABELS: Readonly<Record<PosPlatformKey, string>> = {
  kiotviet: 'KiotViet',
  sapo: 'Sapo',
  haravan: 'Haravan',
};

export interface PosPreviewProposalGrant {
  readonly orgId: string;
  readonly userId: string;
  readonly previewSha256: string;
}

interface PosPreviewProposalGrantState extends PosPreviewProposalGrant {
  consumed: boolean;
}

// Single-use in-process capability scope bound to one verified BlobStore POS preview snapshot.
// Prevents callers of finance.journal_voucher.prepare from forging [POS-PREVIEW:...] tags directly.
const posPreviewGrants = new Map<string, PosPreviewProposalGrantState>();

function posPreviewGrantKey(orgId: string, userId: string, sha24: string): string {
  return `${orgId.toLowerCase()}:${userId.toLowerCase()}:${sha24.toLowerCase()}`;
}

export function posPreviewTag(previewSha256: string): string {
  const normalized = previewSha256.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(normalized)) {
    throw new DomainError('POS_PREVIEW_NOT_FOUND', 422, 'Mã kiểm tra bản xem trước POS không hợp lệ');
  }
  return `${POS_PREVIEW_TAG_PREFIX}${normalized.slice(0, 24)}]`;
}

export function parsePosPreviewTag(description: string): string | null {
  if (!description.toUpperCase().includes(POS_PREVIEW_TAG_PREFIX)) return null;
  const match = POS_PREVIEW_TAG_RE.exec(description);
  return match?.[1]?.toLowerCase() ?? null;
}

export function posPreviewTagReserved(): DomainError {
  return new DomainError(
    'POS_PREVIEW_TAG_RESERVED',
    422,
    'Nhãn [POS-PREVIEW:...] chỉ được tạo từ bản xem trước POS đã xác thực trên màn hình Tích hợp',
  );
}

export async function withPosPreviewProposalAuth<T>(
  grant: PosPreviewProposalGrant,
  fn: () => Promise<T>,
): Promise<T> {
  const sha24 = grant.previewSha256.trim().toLowerCase().slice(0, 24);
  if (!/^[0-9a-f]{24}$/.test(sha24)) {
    throw new DomainError('POS_PREVIEW_NOT_FOUND', 422, 'Mã kiểm tra bản xem trước POS không hợp lệ');
  }
  const key = posPreviewGrantKey(grant.orgId, grant.userId, sha24);
  if (posPreviewGrants.has(key)) {
    throw new DomainError(
      'POS_PREVIEW_ALREADY_PROPOSED',
      409,
      'Bản xem trước POS này đang được xử lý tạo đề xuất phiếu nháp',
    );
  }
  const state: PosPreviewProposalGrantState = {
    orgId: grant.orgId,
    userId: grant.userId,
    previewSha256: grant.previewSha256.toLowerCase(),
    consumed: false,
  };
  posPreviewGrants.set(key, state);
  try {
    return await fn();
  } finally {
    if (posPreviewGrants.get(key) === state) {
      posPreviewGrants.delete(key);
    }
  }
}

export function consumePosPreviewProposalGrant(
  ctx: Pick<QueryContext, 'actor' | 'orgId'>,
  description: string,
): void {
  const sha24 = parsePosPreviewTag(description);
  if (sha24 === null) {
    if (description.toUpperCase().includes(POS_PREVIEW_TAG_PREFIX)) {
      throw posPreviewTagReserved();
    }
    return;
  }
  if (ctx.actor.type !== 'user') {
    throw posPreviewTagReserved();
  }
  const key = posPreviewGrantKey(ctx.orgId, ctx.actor.userId, sha24);
  const state = posPreviewGrants.get(key);
  if (!state || state.consumed) {
    throw posPreviewTagReserved();
  }
  state.consumed = true;
}

export interface PosDraftAccounts {
  readonly revenueAccount: string;
  readonly feeExpenseAccount: string;
  readonly receivableAccount: string;
  readonly otherReceivableAccount: string;
  readonly otherPayableAccount: string;
}

export function resolvePosDraftAccounts(regime: AccountingRegime): PosDraftAccounts {
  if (isInternationalRegime(regime)) {
    return {
      revenueAccount: accountFor(regime, 'operating_revenue'),
      feeExpenseAccount: accountFor(regime, 'selling_expense'),
      receivableAccount: accountFor(regime, 'accounts_receivable'),
      otherReceivableAccount: accountFor(regime, 'other_receivables'),
      otherPayableAccount: accountFor(regime, 'other_payables'),
    };
  }
  return {
    revenueAccount: regime === 'tt133' ? '5111' : '511',
    feeExpenseAccount: regime === 'tt133' ? '6421' : '6418',
    receivableAccount: accountFor(regime, 'accounts_receivable'),
    otherReceivableAccount: accountFor(regime, 'other_receivables'),
    otherPayableAccount: accountFor(regime, 'other_payables'),
  };
}

export function periodLastDay(periodYm: string): string {
  const match = PERIOD_YM_RE.exec(periodYm);
  if (!match) {
    throw new DomainError('POS_INVALID_PERIOD', 400, `Kỳ kế toán POS không hợp lệ: ${periodYm}`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${match[1]}-${match[2]}-${String(lastDay).padStart(2, '0')}`;
}

export interface BuiltPosDraftProposal {
  readonly date: string;
  readonly description: string;
  readonly lines: JournalVoucherLineRequest[];
  readonly total: string;
  readonly doubleTaxWarning: boolean;
  readonly requiresAccountantSignOff: boolean;
  readonly warnings: string[];
}

/**
 * Pure mapper from a verified PosReconciliationPreview snapshot to a balanced R3 journal voucher request.
 * All arithmetic uses decimal.js via @ludy/l10n-vn; zero JS float operations.
 * Handles positive sales, negative net revenue/refunds, negative fee rebates, and tax-withheld/adjustment gaps:
 *   -R (revenue) + F (fees) + G (implied gap = R - F - P) + P (net payout) = 0 identically.
 */
export function buildPosPreviewJournalLines(
  preview: PosReconciliationPreview,
  options: {
    readonly previewSha256: string;
    readonly regime: AccountingRegime;
    readonly bookCurrency: string;
    readonly partyId?: string | null | undefined;
    readonly lang?: 'vi' | 'en' | undefined;
  },
): BuiltPosDraftProposal {
  const normalizedCurrency = preview.currencyCode.trim().toUpperCase();
  const expectedCurrency = options.bookCurrency.trim().toUpperCase();
  if (normalizedCurrency !== expectedCurrency) {
    throw new DomainError(
      'POS_PREVIEW_CURRENCY_MISMATCH',
      422,
      `Đơn vị tiền tệ của bản xem trước POS (${normalizedCurrency}) khác với đồng tiền hạch toán (${expectedCurrency})`,
      { previewCurrency: normalizedCurrency, bookCurrency: expectedCurrency },
    );
  }

  const tag = posPreviewTag(options.previewSha256);
  const accounts = resolvePosDraftAccounts(options.regime);
  const partyId = options.partyId ? options.partyId.trim() : null;
  const label = POS_PLATFORM_LABELS[preview.platform];
  const lang = options.lang ?? 'vi';

  const netRevenueDec = money(roundBookAmount(money(preview.netRevenue), expectedCurrency));
  const platformFeesDec = money(roundBookAmount(money(preview.platformFees), expectedCurrency));
  const shippingFeesDec = money(roundBookAmount(money(preview.shippingFees), expectedCurrency));
  const totalFeesDec = platformFeesDec.plus(shippingFeesDec);
  const netPayoutDec = money(roundBookAmount(money(preview.netPayout), expectedCurrency));
  // Implied withheld-tax / other-adjustment gap: G = R - F - P.
  const impliedGapDec = netRevenueDec.minus(totalFeesDec).minus(netPayoutDec);

  const lines: JournalVoucherLineRequest[] = [];
  const pushLine = (account: string, debit: string, credit: string, memo: string, linePartyId: string | null = null) => {
    lines.push({
      account,
      partyId: linePartyId,
      debit,
      credit,
      memo: memo.slice(0, 300),
    });
  };

  // 1. Net payout receivable (or payable when net payout is negative).
  if (netPayoutDec.greaterThan(0)) {
    const recAccount = partyId ? accounts.receivableAccount : accounts.otherReceivableAccount;
    const memo =
      lang === 'en'
        ? `${label} ${preview.periodYm}: Draft net receivable (unposted)`
        : `${label} ${preview.periodYm}: Phải thu thực nhận dự kiến (nháp chưa ghi sổ)`;
    pushLine(recAccount, toMoney(netPayoutDec), '0', memo, partyId);
  } else if (netPayoutDec.isNegative()) {
    const memo =
      lang === 'en'
        ? `${label} ${preview.periodYm}: Draft net payable to POS (fees/refunds exceed sales)`
        : `${label} ${preview.periodYm}: Phải trả ròng POS (phí/hoàn vượt doanh thu, nháp)`;
    pushLine(accounts.otherPayableAccount, '0', toMoney(netPayoutDec.abs()), memo);
  }

  // 2. Platform + shipping fees (negative totalFees means a fee rebate/credit from platform).
  if (totalFeesDec.greaterThan(0)) {
    const memo =
      lang === 'en'
        ? `${label} ${preview.periodYm}: POS platform and shipping fees`
        : `${label} ${preview.periodYm}: Phí nền tảng và phí vận chuyển POS`;
    pushLine(accounts.feeExpenseAccount, toMoney(totalFeesDec), '0', memo);
  } else if (totalFeesDec.isNegative()) {
    const memo =
      lang === 'en'
        ? `${label} ${preview.periodYm}: POS fee rebate / adjustment credit`
        : `${label} ${preview.periodYm}: Hoàn/giảm phí nền tảng POS`;
    pushLine(accounts.feeExpenseAccount, '0', toMoney(totalFeesDec.abs()), memo);
  }

  // 3. Implied withholding tax / reconciliation adjustment gap (G = R - F - P).
  if (impliedGapDec.greaterThan(0)) {
    const memo =
      lang === 'en'
        ? `${label} ${preview.periodYm}: Tax withheld or adjustment pending reconciliation`
        : `${label} ${preview.periodYm}: Thuế khấu trừ hoặc điều chỉnh chờ đối chiếu`;
    pushLine(accounts.otherReceivableAccount, toMoney(impliedGapDec), '0', memo);
  } else if (impliedGapDec.isNegative()) {
    const memo =
      lang === 'en'
        ? `${label} ${preview.periodYm}: Reconciliation credit adjustment pending review`
        : `${label} ${preview.periodYm}: Điều chỉnh đối chiếu chờ kế toán kiểm tra`;
    pushLine(accounts.otherPayableAccount, '0', toMoney(impliedGapDec.abs()), memo);
  }

  // 4. Net revenue (negative netRevenue means returns/discounts exceed gross sales).
  if (netRevenueDec.greaterThan(0)) {
    const memo =
      lang === 'en'
        ? `${label} ${preview.periodYm}: Draft net sales revenue (${preview.orderCount} orders)`
        : `${label} ${preview.periodYm}: Doanh thu thuần dự kiến (${preview.orderCount} đơn, nháp)`;
    pushLine(accounts.revenueAccount, '0', toMoney(netRevenueDec), memo);
  } else if (netRevenueDec.isNegative()) {
    const memo =
      lang === 'en'
        ? `${label} ${preview.periodYm}: Draft net sales returns/refunds (${preview.orderCount} orders)`
        : `${label} ${preview.periodYm}: Hoàn trả/giảm trừ ròng vượt doanh thu (${preview.orderCount} đơn, nháp)`;
    pushLine(accounts.revenueAccount, toMoney(netRevenueDec.abs()), '0', memo);
  }

  if (lines.length < 2) {
    throw new DomainError(
      'POS_PREVIEW_EMPTY',
      422,
      'Bản xem trước POS không có số liệu phát sinh khác 0 để lập đề xuất phiếu nháp',
    );
  }

  const total = journalVoucherTotal(lines);
  const journalCheck = lines.map((l, i) => ({
    lineNo: i + 1,
    accountCode: l.account,
    debit: toMoney(money(l.debit)),
    credit: toMoney(money(l.credit)),
    memo: l.memo ?? '',
  }));
  if (!journalIsBalanced(journalCheck)) {
    throw new DomainError('POS_INVALID_MONEY', 500, 'Đề xuất bút toán nháp từ POS không cân bằng Nợ/Có');
  }
  const problems = journalVoucherProblems(
    lines.map((l) => ({ account: l.account, debit: l.debit, credit: l.credit, partyId: l.partyId ?? null })),
    options.regime,
  );
  if (problems.length > 0) {
    throw new DomainError('JOURNAL_VOUCHER_INVALID', 422, 'Không lập được phiếu nháp cân bằng từ bản xem trước POS', {
      problems,
    });
  }

  const warnings: string[] = [...preview.warnings];
  const flags: string[] = [];
  if (preview.doubleTaxWarning) {
    flags.push(lang === 'en' ? 'double-tax warning' : 'cảnh báo tính trùng thuế');
  }
  if (preview.truncated) {
    flags.push(lang === 'en' ? 'truncated pull' : 'chạm giới hạn trang');
  }
  if (preview.skippedOrderCount > 0) {
    flags.push(lang === 'en' ? `${preview.skippedOrderCount} skipped` : `${preview.skippedOrderCount} đơn bỏ qua`);
  }
  if (netRevenueDec.isNegative() || totalFeesDec.isNegative() || netPayoutDec.isNegative() || !impliedGapDec.isZero()) {
    if (!warnings.some((w) => w.toLowerCase().includes('accountant review'))) {
      warnings.push(
        lang === 'en'
          ? 'Snapshot contains refunds, negative fees, negative payout, or withholding/adjustment gap; verify accounts before R3 approval.'
          : 'Dữ liệu có hoàn trả, phí âm, thực nhận âm hoặc khoản khấu trừ/điều chỉnh; cần kế toán kiểm tra tài khoản trước khi duyệt R3.',
      );
    }
  }
  const baseDesc =
    lang === 'en'
      ? `${tag} ${label} ${preview.periodYm} draft POS voucher (${preview.orderCount} orders)`
      : `${tag} Đề xuất phiếu nháp POS ${label} kỳ ${preview.periodYm} (${preview.orderCount} đơn)`;
  const suffix = flags.length > 0 ? ` [${flags.join('; ')}]` : '';
  const description = `${baseDesc}${suffix}`.slice(0, 300);

  return {
    date: periodLastDay(preview.periodYm),
    description,
    lines,
    total,
    doubleTaxWarning: preview.doubleTaxWarning,
    requiresAccountantSignOff: preview.requiresAccountantSignOff || preview.doubleTaxWarning || flags.length > 0,
    warnings: warnings.slice(0, 50).map((w) => w.slice(0, 500)),
  };
}

export async function findPosPreviewProposal(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  previewSha256: string,
): Promise<{ readonly id: string; readonly status: 'pending' | 'approved' | 'executed' } | null> {
  const tag = posPreviewTag(previewSha256);
  const row = await ctx.trx
    .selectFrom('ludy_kernel.proposal')
    .select(['id', 'status'])
    .where('org_id', '=', ctx.orgId)
    .where('command', '=', JOURNAL_VOUCHER_COMMAND)
    .where('status', 'in', ['pending', 'approved', 'executed'])
    .where(sql<boolean>`pg_catalog.strpos(pg_catalog.lower(COALESCE(payload->>'description', '')), pg_catalog.lower(${tag})) > 0`)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst();
  if (!row) return null;
  return { id: row.id, status: row.status as 'pending' | 'approved' | 'executed' };
}

/**
 * Serializes and enforces one active/executed proposal per verified POS preview snapshot tag.
 */
export async function refuseSecondPosPreviewProposal(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  description: string,
  ownProposalId?: string,
): Promise<void> {
  const sha24 = parsePosPreviewTag(description);
  if (sha24 === null) return;
  const tag = `${POS_PREVIEW_TAG_PREFIX}${sha24}]`;
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`pos_preview:${ctx.orgId}:${sha24}`}, 0))`.execute(
    ctx.trx,
  );
  let query = ctx.trx
    .selectFrom('ludy_kernel.proposal')
    .select(['id', 'status'])
    .where('org_id', '=', ctx.orgId)
    .where('command', '=', JOURNAL_VOUCHER_COMMAND)
    .where('status', 'in', ['pending', 'approved', 'executed'])
    .where(sql<boolean>`pg_catalog.strpos(pg_catalog.lower(COALESCE(payload->>'description', '')), pg_catalog.lower(${tag})) > 0`)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc');
  if (ownProposalId) query = query.where('id', '<>', ownProposalId);
  const existing = await query.limit(1).executeTakeFirst();
  if (existing) {
    throw new DomainError(
      'POS_PREVIEW_ALREADY_PROPOSED',
      409,
      'Bản xem trước POS này đã có đề xuất phiếu kế toán đang chờ duyệt hoặc đã ghi sổ',
      { proposalId: existing.id, status: existing.status },
    );
  }
}

export const posPreviewProposalContextQuery = defineQuery({
  name: 'finance.pos_preview.proposal_context',
  input: z.strictObject({
    previewSha256: z.string().regex(/^[0-9a-f]{64}$/),
    periodYm: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
    legalEntityId: zId.optional(),
  }),
  access: ['owner', 'admin', 'member'],
  handler: async (ctx: QueryContext, input) => {
    const { rows: scope } = await sql<{ whole: boolean }>`SELECT coalesce('*' = ANY (ludy_kernel.ctx_le_scope()::text[]), false) AS whole`.execute(ctx.trx);
    if (!scope[0]?.whole) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên có phạm vi toàn tổ chức mới lập được đề xuất từ bản xem trước POS');
    }
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const date = periodLastDay(input.periodYm);
    const [existing, books, bookCurrency] = await Promise.all([
      findPosPreviewProposal(ctx, input.previewSha256),
      booksOn(ctx, legalEntityId, date),
      orgBookCurrency(ctx),
    ]);
    return {
      existing,
      legalEntityId,
      regime: regimeOf(books),
      bookCurrency,
    };
  },
});

export const posPreviewProposalQueries = [posPreviewProposalContextQuery];
