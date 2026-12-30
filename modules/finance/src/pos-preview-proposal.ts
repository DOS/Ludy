// SPDX-License-Identifier: AGPL-3.0-only
// POS sync preview -> unposted draft journal voucher proposal mapper and guards (Wave 41-3, Refs #14018).
// - Converts a verified org-scoped PosReconciliationPreview snapshot into balanced double-entry draft lines
//   strictly with decimal.js (@ludy/l10n-vn money helpers) and assertBookAmount; zero JS floating-point arithmetic.
// - Never auto-posts and never writes back to POS. Every proposal runs through kernel.proposal.request
//   for R3 human approval via finance.journal_voucher.record.
// - Deduplicates by (orgId, connectionId, periodYm) via tag [POS-PREVIEW:<connectionId>:<YYYY-MM>] so re-syncing
//   a month never double-books revenue and two shops with identical totals never collide.
// - Reserves the tag via a single-use exact-payload-keyed capability set (same pattern as
//   tax-audit-dossier.ts, avoiding AsyncLocalStorage.run() so job-egress static analysis stays clean)
//   and enforces idempotency with pg_advisory_xact_lock.
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import {
  JOURNAL_VOUCHER_COMMAND,
  POS_PROVIDER_KEYS,
  zId,
  type AccountingRegime,
  type JournalVoucherLineRequest,
  type JournalVoucherRequest,
  type PosPlatformKey,
  type PosReconciliationPreview,
} from '@ludy/kernel-contract';
import { decodePosStatusState } from '@ludy/kernel';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { journalIsBalanced, money, toMoney } from '@ludy/l10n-vn';
import { z } from 'zod';
import { assertBookAmount, orgBookCurrency } from './book-currency.ts';
import { booksOn, regimeOf } from './books.ts';
import { accountFor, isInternationalRegime } from './domain/account-map.ts';
import { journalVoucherProblems, journalVoucherTotal } from './domain/journal-voucher.ts';
import { resolveLegalEntity } from './legal-entity.ts';

export const POS_PREVIEW_TAG_PREFIX = '[POS-PREVIEW:';
const POS_PREVIEW_TAG_RE = /\[POS-PREVIEW:([0-9a-f]{24}):(\d{4}-(?:0[1-9]|1[0-2]))\]/i;
const PERIOD_YM_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
const SHOP_KEY_RE = /^[0-9a-f]{24}$/i;
const POS_SHA256_RE = /^[0-9a-f]{64}$/i;

/**
 * Stable per-shop identity derived from (provider, externalAccountId), or for Haravan, from the
 * upstream-verified canonical numeric shop.id so aliases (id, myharavan.com domain, slug, custom domain)
 * always hash to the exact same key and never double-book a month's revenue.
 */
export function posShopKey(
  provider: string,
  externalAccountId: string,
  canonicalShopId?: string | null,
): string {
  const normalizedProvider = provider.trim().toLowerCase();
  if (normalizedProvider === 'pos_haravan') {
    const cid = canonicalShopId?.trim() ?? '';
    if (!/^\d+$/.test(cid)) {
      throw new DomainError(
        'POS_PREVIEW_STALE',
        409,
        'Bản xem trước Haravan chưa có mã cửa hàng gốc (shop.id). Hãy kéo lại bản xem trước trước khi lập đề xuất.',
      );
    }
    return createHash('sha256').update(`pos_haravan\0haravan:${cid}`, 'utf8').digest('hex').slice(0, 24);
  }
  const normalized = `${normalizedProvider}\0${externalAccountId.trim().toLowerCase()}`;
  return createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 24);
}

const POS_PLATFORM_LABELS: Readonly<Record<PosPlatformKey, string>> = {
  kiotviet: 'KiotViet',
  sapo: 'Sapo',
  haravan: 'Haravan',
};

export interface PosPreviewProposalGrant {
  readonly orgId: string;
  readonly userId: string;
  readonly connectionId: string;
  readonly expectedPreviewSha256: string;
  readonly shopKey: string;
  readonly periodYm: string;
  readonly legalEntityId: string;
  readonly date: string;
  readonly description: string;
  readonly lines: readonly JournalVoucherLineRequest[];
}

export interface PosPreviewProposalGrantRef {
  readonly connectionId: string;
  readonly expectedPreviewSha256: string;
}

interface PosPreviewProposalGrantState {
  readonly orgId: string;
  readonly userId: string;
  readonly connectionId: string;
  readonly expectedPreviewSha256: string;
  readonly shopKey: string;
  readonly periodYm: string;
  readonly legalEntityId: string;
  readonly date: string;
  readonly description: string;
  readonly linesDigest: string;
  consumed: boolean;
}

// Keyed by the FULL canonical payload tuple (orgId, userId, shopKey, periodYm, legalEntityId, date,
// description, linesDigest) inside a per-key Set so overlapping calls never clobber each other or steal
// a grant for modified lines, while avoiding AsyncLocalStorage.run() (job-egress rule).
// Per-key execution is serialized via posPreviewGrantQueues so two overlapping calls with the exact same
// payload tuple but different connectionId/expectedPreviewSha256 can never consume each other's grant.
const posPreviewGrants = new Map<string, Set<PosPreviewProposalGrantState>>();
const posPreviewGrantQueues = new Map<string, Promise<void>>();

function posPreviewGrantKey(
  orgId: string,
  userId: string,
  shopKey: string,
  periodYm: string,
  legalEntityId: string,
  date: string,
  description: string,
  linesDigest: string,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        orgId.toLowerCase(),
        userId.toLowerCase(),
        shopKey.toLowerCase(),
        periodYm,
        legalEntityId.toLowerCase(),
        date,
        description.trim(),
        linesDigest,
      ]),
      'utf8',
    )
    .digest('hex');
}

function canonicalLinesDigest(lines: readonly JournalVoucherLineRequest[]): string {
  const normalized = lines.map((l) => ({
    account: l.account,
    partyId: l.partyId ?? null,
    debit: toMoney(money(l.debit)),
    credit: toMoney(money(l.credit)),
    memo: (l.memo ?? '').trim(),
  }));
  return createHash('sha256').update(JSON.stringify(normalized), 'utf8').digest('hex');
}

export function posPreviewTag(shopKey: string, periodYm: string): string {
  const normalizedKey = shopKey.trim().toLowerCase();
  const normalizedPeriod = periodYm.trim();
  if (!SHOP_KEY_RE.test(normalizedKey)) {
    throw new DomainError('POS_PREVIEW_NOT_FOUND', 422, 'Khóa định danh cửa hàng POS không hợp lệ');
  }
  if (!PERIOD_YM_RE.test(normalizedPeriod)) {
    throw new DomainError('POS_INVALID_PERIOD', 400, `Kỳ kế toán POS không hợp lệ: ${periodYm}`);
  }
  return `${POS_PREVIEW_TAG_PREFIX}${normalizedKey}:${normalizedPeriod}]`;
}

export function parsePosPreviewTag(
  description: string,
): { readonly shopKey: string; readonly periodYm: string } | null {
  if (!description.toUpperCase().includes(POS_PREVIEW_TAG_PREFIX)) return null;
  const match = POS_PREVIEW_TAG_RE.exec(description);
  if (!match?.[1] || !match?.[2]) return null;
  return { shopKey: match[1].toLowerCase(), periodYm: match[2] };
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
  // Validate shopKey, periodYm, connectionId, and expectedPreviewSha256 upfront.
  posPreviewTag(grant.shopKey, grant.periodYm);
  const parsedConnectionId = zId.safeParse(grant.connectionId);
  if (!parsedConnectionId.success) {
    throw new DomainError('INVALID', 400, 'Mã kết nối POS không hợp lệ');
  }
  const normalizedSha = grant.expectedPreviewSha256.trim().toLowerCase();
  if (!POS_SHA256_RE.test(normalizedSha)) {
    throw new DomainError('POS_PREVIEW_STALE', 409, 'Mã băm bản xem trước POS không hợp lệ; hãy tải lại trước khi lập đề xuất');
  }
  const linesDigest = canonicalLinesDigest(grant.lines);
  const state: PosPreviewProposalGrantState = {
    orgId: grant.orgId.toLowerCase(),
    userId: grant.userId.toLowerCase(),
    connectionId: parsedConnectionId.data.toLowerCase(),
    expectedPreviewSha256: normalizedSha,
    shopKey: grant.shopKey.toLowerCase(),
    periodYm: grant.periodYm,
    legalEntityId: grant.legalEntityId.toLowerCase(),
    date: grant.date,
    description: grant.description.trim(),
    linesDigest,
    consumed: false,
  };
  const key = posPreviewGrantKey(
    state.orgId,
    state.userId,
    state.shopKey,
    state.periodYm,
    state.legalEntityId,
    state.date,
    state.description,
    linesDigest,
  );
  const previous = posPreviewGrantQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  posPreviewGrantQueues.set(key, tail);
  await previous;
  let set = posPreviewGrants.get(key);
  if (!set) {
    set = new Set();
    posPreviewGrants.set(key, set);
  }
  set.add(state);
  try {
    return await fn();
  } finally {
    set.delete(state);
    if (set.size === 0) posPreviewGrants.delete(key);
    release();
    if (posPreviewGrantQueues.get(key) === tail) {
      posPreviewGrantQueues.delete(key);
    }
  }
}

export function consumePosPreviewProposalGrant(
  ctx: Pick<QueryContext, 'actor' | 'orgId'>,
  request: Pick<JournalVoucherRequest, 'date' | 'description' | 'legalEntityId' | 'lines'>,
  resolvedLegalEntityId: string,
): PosPreviewProposalGrantRef | null {
  const parsed = parsePosPreviewTag(request.description);
  if (parsed === null) {
    if (request.description.toUpperCase().includes(POS_PREVIEW_TAG_PREFIX)) {
      throw posPreviewTagReserved();
    }
    return null;
  }
  if (ctx.actor.type !== 'user') {
    throw posPreviewTagReserved();
  }
  const key = posPreviewGrantKey(
    ctx.orgId,
    ctx.actor.userId,
    parsed.shopKey,
    parsed.periodYm,
    resolvedLegalEntityId,
    request.date,
    request.description,
    canonicalLinesDigest(request.lines),
  );
  const set = posPreviewGrants.get(key);
  if (!set) {
    throw posPreviewTagReserved();
  }
  for (const state of set) {
    if (!state.consumed) {
      state.consumed = true;
      return {
        connectionId: state.connectionId,
        expectedPreviewSha256: state.expectedPreviewSha256,
      };
    }
  }
  throw posPreviewTagReserved();
}

/**
 * Re-verifies inside the proposal-creation transaction (FOR SHARE) that the POS connection
 * is still active and its stored preview SHA-256 matches the snapshot validated before AI ran.
 */
export async function verifyPosPreviewConnectionCurrent(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  expected: PosPreviewProposalGrantRef,
): Promise<void> {
  const row = await ctx.trx
    .selectFrom('ludy_kernel.channel_connection')
    .select(['status', 'status_reason'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', expected.connectionId)
    .where('provider', 'in', POS_PROVIDER_KEYS)
    .forShare()
    .executeTakeFirst();
  if (!row || row.status !== 'active') {
    throw new DomainError(
      'POS_PREVIEW_STALE',
      409,
      'Kết nối POS đã thay đổi hoặc ngắt kết nối trong lúc lập đề xuất; hãy tải lại trước khi thử lại',
      { connectionId: expected.connectionId, reason: row ? row.status : 'missing' },
    );
  }
  const state = decodePosStatusState(row.status, row.status_reason);
  if (!state.previewSha256 || state.previewSha256.toLowerCase() !== expected.expectedPreviewSha256.toLowerCase()) {
    throw new DomainError(
      'POS_PREVIEW_STALE',
      409,
      'Bản xem trước POS đã thay đổi trong lúc lập đề xuất; hãy tải lại trước khi lập đề xuất mới',
      { connectionId: expected.connectionId },
    );
  }
}

export interface PosDraftAccounts {
  readonly revenueAccount: string;
  readonly deductionAccount: string;
  readonly feeExpenseAccount: string;
  readonly receivableAccount: string;
  readonly otherReceivableAccount: string;
  readonly otherPayableAccount: string;
}

export function resolvePosDraftAccounts(regime: AccountingRegime): PosDraftAccounts {
  if (isInternationalRegime(regime)) {
    return {
      revenueAccount: accountFor(regime, 'operating_revenue'),
      deductionAccount: accountFor(regime, 'sales_deductions'),
      feeExpenseAccount: accountFor(regime, 'selling_expense'),
      receivableAccount: accountFor(regime, 'accounts_receivable'),
      otherReceivableAccount: accountFor(regime, 'other_receivables'),
      otherPayableAccount: accountFor(regime, 'other_payables'),
    };
  }
  return {
    revenueAccount: regime === 'tt133' ? '5111' : '511',
    deductionAccount: regime === 'tt133' ? '5111' : '521',
    // TT99 classifies outside services, shipping, and marketplace commissions under 6417 (matching marketplace-posting-map.ts).
    feeExpenseAccount: regime === 'tt133' ? '6421' : '6417',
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

/**
 * True only when `syncedAtIso` is strictly after the end of `periodYm` in Vietnam time (UTC+7).
 * Prevents booking a mid-month partial pull as the entire month's revenue.
 */
export function isPosPeriodClosedAt(periodYm: string, syncedAtIso: string | null | undefined): boolean {
  if (!syncedAtIso) return false;
  const match = PERIOD_YM_RE.exec(periodYm);
  if (!match) return false;
  const syncedMs = Date.parse(syncedAtIso);
  if (!Number.isFinite(syncedMs)) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  // Start of next month in UTC+7 = Date.UTC(year, month, 1, -7, 0, 0, 0).
  const nextMonthStartVnMs = Date.UTC(year, month, 1, -7, 0, 0, 0);
  return syncedMs >= nextMonthStartVnMs;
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

function compactWarningSnippet(raw: string): string {
  return raw.replace(/\s+/g, ' ').replace(/\[POS-PREVIEW:[^\]]*\]/gi, '').trim().slice(0, 80);
}

function assertPosBookAmount(value: string, expectedCurrency: string): ReturnType<typeof money> {
  try {
    return money(assertBookAmount(value, expectedCurrency));
  } catch (error) {
    if (error instanceof DomainError && error.code === 'AMOUNT_SCALE') {
      throw new DomainError(
        'POS_PREVIEW_FRACTIONAL_AMOUNT',
        422,
        `Bản xem trước POS có số lẻ vượt quá độ chính xác của đồng tiền ${expectedCurrency}. Hệ thống không tự làm tròn; hãy lập phiếu kế toán thủ công từ bảng xem trước này.`,
        { value, bookCurrency: expectedCurrency },
      );
    }
    throw error;
  }
}

/**
 * Pure mapper from a verified PosReconciliationPreview snapshot to a balanced R3 journal voucher request.
 * All arithmetic uses decimal.js via @ludy/l10n-vn; zero JS float operations.
 * Refuses truncated pulls and enforces exact book-currency scale via assertPosBookAmount so partial data or rounding never misstates revenue.
 *   -R (revenue) + F (fees) + G (implied gap = R - F - P) + P (net payout) = 0 identically.
 */
export function buildPosPreviewJournalLines(
  preview: PosReconciliationPreview,
  options: {
    readonly shopKey: string;
    readonly regime: AccountingRegime;
    readonly bookCurrency: string;
    readonly partyId?: string | null | undefined;
    readonly lang?: 'vi' | 'en' | undefined;
  },
): BuiltPosDraftProposal {
  if (preview.truncated) {
    throw new DomainError(
      'POS_PREVIEW_TRUNCATED',
      422,
      `Bản xem trước POS kỳ ${preview.periodYm} bị chạm giới hạn trang nên chưa đầy đủ. Hãy kéo lại dữ liệu đầy đủ hoặc lập phiếu kế toán thủ công thay vì ghi sổ một phần.`,
      { periodYm: preview.periodYm, orderCount: preview.orderCount },
    );
  }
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

  const tag = posPreviewTag(options.shopKey, preview.periodYm);
  const accounts = resolvePosDraftAccounts(options.regime);
  const partyId = options.partyId ? options.partyId.trim() : null;
  const label = POS_PLATFORM_LABELS[preview.platform];
  const lang = options.lang ?? 'vi';

  // Reject fractional digits beyond book currency minor units rather than silently inventing rounding gaps.
  const netRevenueDec = assertPosBookAmount(preview.netRevenue, expectedCurrency);
  const platformFeesDec = assertPosBookAmount(preview.platformFees, expectedCurrency);
  const shippingFeesDec = assertPosBookAmount(preview.shippingFees, expectedCurrency);
  const netPayoutDec = assertPosBookAmount(preview.netPayout, expectedCurrency);
  const totalFeesDec = platformFeesDec.plus(shippingFeesDec);
  // Exact implied withheld-tax / other-adjustment gap: G = R - F - P.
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

  // 4. Net revenue (negative netRevenue posts to regime sales deduction account: 5111 TT133, 521 TT99, 4100 intl).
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
    pushLine(accounts.deductionAccount, toMoney(netRevenueDec.abs()), '0', memo);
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
  const requiresAccountantSignOff = preview.requiresAccountantSignOff || preview.doubleTaxWarning || flags.length > 0 || warnings.length > 0;
  if (requiresAccountantSignOff) {
    flags.push(lang === 'en' ? 'accountant sign-off required' : 'cần kế toán xác nhận');
  }
  const firstWarn = warnings.find((w) => w.trim().length > 0);
  const warnNote = firstWarn ? ` | ${compactWarningSnippet(firstWarn)}` : '';
  const baseDesc =
    lang === 'en'
      ? `${tag} ${label} ${preview.periodYm} (${preview.orderCount} orders)`
      : `${tag} POS ${label} ${preview.periodYm} (${preview.orderCount} đơn)`;
  const suffix = flags.length > 0 ? ` [${flags.join('; ')}]` : '';
  const description = `${baseDesc}${suffix}${warnNote}`.slice(0, 300);

  return {
    date: periodLastDay(preview.periodYm),
    description,
    lines,
    total,
    doubleTaxWarning: preview.doubleTaxWarning,
    requiresAccountantSignOff,
    warnings: warnings.slice(0, 50).map((w) => w.slice(0, 500)),
  };
}

export interface ExistingPosPreviewProposal {
  readonly id: string;
  readonly status: 'pending' | 'approved' | 'executed';
  readonly total: string | null;
  readonly lineCount: number | null;
}

/**
 * Returns an active (pending/approved) proposal OR a standing (non-reversed) posted journal entry
 * for (orgId, shopKey, periodYm). Keying by stable shop identity survives disconnect/reconnect.
 * Reversed entries release the period so a corrected voucher can be proposed.
 */
export async function findPosPreviewProposal(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  shopKey: string,
  periodYm: string,
  ownProposalId?: string,
): Promise<ExistingPosPreviewProposal | null> {
  const tag = posPreviewTag(shopKey, periodYm);
  let proposalQuery = ctx.trx
    .selectFrom('ludy_kernel.proposal')
    .select([
      'id',
      'status',
      sql<string | null>`payload->>'total'`.as('total'),
      sql<number | null>`CASE WHEN pg_catalog.jsonb_typeof(payload->'lines') = 'array' THEN pg_catalog.jsonb_array_length(payload->'lines') ELSE NULL END`.as('line_count'),
    ])
    .where('org_id', '=', ctx.orgId)
    .where('command', '=', JOURNAL_VOUCHER_COMMAND)
    .where('status', 'in', ['pending', 'approved'])
    .where(sql<boolean>`pg_catalog.strpos(pg_catalog.lower(COALESCE(payload->>'description', '')), pg_catalog.lower(${tag})) > 0`)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc');
  if (ownProposalId) proposalQuery = proposalQuery.where('id', '<>', ownProposalId);
  const pendingRow = await proposalQuery.limit(1).executeTakeFirst();
  if (pendingRow) {
    return {
      id: pendingRow.id,
      status: pendingRow.status as 'pending' | 'approved',
      total: pendingRow.total ?? null,
      lineCount: pendingRow.line_count ?? null,
    };
  }

  const standingRow = await sql<{ id: string; proposal_id: string | null; total: string; line_count: string }>`
    SELECT e.id, v.proposal_id,
      COALESCE((SELECT pg_catalog.sum(l.debit)::text FROM ludy_finance.journal_line l WHERE l.org_id = e.org_id AND l.entry_id = e.id), '0') AS total,
      COALESCE((SELECT pg_catalog.count(*)::text FROM ludy_finance.journal_line l WHERE l.org_id = e.org_id AND l.entry_id = e.id), '0') AS line_count
    FROM ludy_finance.journal_entry e
    LEFT JOIN ludy_finance.journal_voucher v
      ON v.org_id = e.org_id AND v.id = e.source_id AND e.source_type = 'finance.journal_voucher'
    WHERE e.org_id = ${ctx.orgId}::uuid
      AND e.source_type = 'finance.journal_voucher'
      AND e.reverses_entry_id IS NULL
      AND pg_catalog.strpos(pg_catalog.lower(COALESCE(e.description, '')), pg_catalog.lower(${tag})) > 0
      AND NOT EXISTS (
        SELECT 1 FROM ludy_finance.journal_entry r
        WHERE r.org_id = e.org_id AND r.reverses_entry_id = e.id
      )
    ORDER BY e.entry_date DESC, e.id DESC
    LIMIT 1`.execute(ctx.trx);
  const entry = standingRow.rows[0];
  if (entry) {
    return {
      id: entry.proposal_id ?? entry.id,
      status: 'executed',
      total: toMoney(money(entry.total)),
      lineCount: Number(entry.line_count),
    };
  }
  return null;
}

/**
 * Serializes and enforces at most one active proposal or standing (non-reversed) posted entry
 * per (orgId, shopKey, periodYm). Keying by stable shop identity prevents double-booking after
 * disconnect/reconnect. Reversing a posted POS entry frees the period for re-proposal.
 */
export async function refuseSecondPosPreviewProposal(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  description: string,
  ownProposalId?: string,
): Promise<void> {
  const parsed = parsePosPreviewTag(description);
  if (parsed === null) return;
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`pos_preview:${ctx.orgId}:${parsed.shopKey}:${parsed.periodYm}`}, 0))`.execute(
    ctx.trx,
  );
  const existing = await findPosPreviewProposal(ctx, parsed.shopKey, parsed.periodYm, ownProposalId);
  if (existing) {
    throw new DomainError(
      'POS_PREVIEW_ALREADY_PROPOSED',
      409,
      'Kết nối POS này đã có đề xuất phiếu kế toán cho kỳ này đang chờ duyệt hoặc đã ghi sổ chưa đảo',
      {
        proposalId: existing.id,
        status: existing.status,
        total: existing.total,
        lineCount: existing.lineCount,
      },
    );
  }
}

export const posPreviewProposalContextQuery = defineQuery({
  name: 'finance.pos_preview.proposal_context',
  input: z.strictObject({
    provider: z.string().min(1).max(64),
    externalAccountId: z.string().min(1).max(200),
    canonicalShopId: z.string().regex(/^\d+$/).max(64).optional(),
    periodYm: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
    legalEntityId: zId.optional(),
  }),
  access: ['owner', 'admin', 'member'],
  handler: async (ctx: QueryContext, input) => {
    const { rows: scope } = await sql<{ whole: boolean }>`SELECT coalesce('*' = ANY (ludy_kernel.ctx_le_scope()::text[]), false) AS whole`.execute(ctx.trx);
    if (!scope[0]?.whole) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên có phạm vi toàn tổ chức mới lập được đề xuất từ bản xem trước POS');
    }
    const shopKey = posShopKey(input.provider, input.externalAccountId, input.canonicalShopId);
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const date = periodLastDay(input.periodYm);
    const [existing, books, bookCurrency] = await Promise.all([
      findPosPreviewProposal(ctx, shopKey, input.periodYm),
      booksOn(ctx, legalEntityId, date),
      orgBookCurrency(ctx),
    ]);
    return {
      shopKey,
      existing,
      legalEntityId,
      regime: regimeOf(books),
      bookCurrency,
    };
  },
});

export const posPreviewProposalQueries = [posPreviewProposalContextQuery];
