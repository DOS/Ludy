// SPDX-License-Identifier: AGPL-3.0-only
// Deferred fixed-asset end and disposal voucher approval guard (#8506, follow-up to #8439 and #6711).
// When finance.fixed_asset.end is called with input.disposal on an open asset, ended_month is not set up front:
// instead, an R3 finance.journal_voucher.record proposal is minted with an internal fixedAssetEnd tag (via a
// single-use in-process grant so manual journal voucher requests can never forge or bypass MANAGERS/R2).
// On approval inside finance.journal_voucher.record, this module locks the asset FOR UPDATE, re-validates entity,
// open depreciation months (COUNT(DISTINCT month)) and accumulated 214/811 amounts against the live books, and
// atomically sets ended_month/end_reason/ended_by, posts the disposal voucher, and writes fixed_asset_end_proposal.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import {
  JOURNAL_VOUCHER_COMMAND,
  JOURNAL_VOUCHER_KIND,
  type FixedAssetDisposal,
  type FixedAssetEndTag,
  type JournalVoucherProposal,
  type JournalVoucherRequest,
} from '@ludy/kernel-contract';
import { DomainError, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { booksOn, regimeOf } from './books.ts';
import { accountFor, isInternationalRegime } from './domain/account-map.ts';
import { addMonths, firstScheduledMonth, monthsBetween, remainingValue } from './domain/depreciation.ts';
import { journalVoucherTotal } from './domain/journal-voucher.ts';
import { canonical } from './domain/money.ts';
import { liveDepreciationLine } from './depreciation-live.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { chartChangeRefused } from './purchase-regime.ts';

// The loss on the disposal of a fixed asset (the book value left): 811, other expenses, in the charts of both regimes.
const DISPOSAL_LOSS_ACCOUNT = '811';

const monthOf = (date: string) => date.slice(0, 7);
const firstDay = (month: string) => `${month}-01`;
function lastDay(month: string): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}
const monthLabel = (month: string) => `${month.slice(5, 7)}/${month.slice(0, 4)}`;

export interface AssetRow {
  id: string;
  kind: 'fixed_asset' | 'prepaid_cost';
  name: string;
  cost: string;
  asset_account: string;
  accumulated_account: string | null;
  expense_account: string;
  start_month: string;
  months: number;
  ended_month: string | null;
  end_reason: string | null;
  source_document_id: string | null;
  source_line_no: number | null;
  legal_entity_id: string;
  // The books its accounts were checked under when it was registered.
  regime: string;
  chart_version: string;
  // What the opening entry carried for it (#6763): the accumulated depreciation and the months of use it covers, 0 and 0 for an asset bought after the books began.
  brought_forward_amount: string;
  brought_forward_months: number;
}

// The register of one legal entity (#1280), or every entity the caller sees when none is named (a lookup by id).
export function assetRows(ctx: QueryContext, legalEntityId?: string) {
  const rows = ctx.trx
    .selectFrom('ludy_finance.fixed_asset')
    .select([
      'id',
      'kind',
      'name',
      'cost',
      'asset_account',
      'accumulated_account',
      'expense_account',
      sql<string>`pg_catalog.to_char(start_month, 'YYYY-MM-DD')`.as('start_month'),
      'months',
      sql<string | null>`pg_catalog.to_char(ended_month, 'YYYY-MM-DD')`.as('ended_month'),
      'end_reason',
      'source_document_id',
      'source_line_no',
      'legal_entity_id',
      'regime',
      'chart_version',
      'brought_forward_amount',
      'brought_forward_months',
    ])
    .where('org_id', '=', ctx.orgId);
  return legalEntityId === undefined ? rows : rows.where('legal_entity_id', '=', legalEntityId);
}

export const scheduled = (a: AssetRow) => ({
  cost: a.cost,
  startMonth: a.start_month,
  months: a.months,
  endedMonth: a.ended_month,
  broughtForwardAmount: a.brought_forward_amount,
  broughtForwardMonths: a.brought_forward_months,
});

// Internal single-use, transaction-scoped grant so only finance.fixed_asset.end (MANAGERS + R2) can attach
// fixedAssetEnd to a prepared finance.journal_voucher.record proposal. The random nonce is bound to the active
// PostgreSQL transaction via set_config(..., true) so a concurrent manual journal_voucher request from the same
// user/org/entity in another transaction can never see or steal the grant, while working across runtime.ts's
// per-command trx.withPlugin(...) wrappers.
const FIXED_ASSET_END_GRANT_GUC = 'ludy_finance.fixed_asset_end_grant';

interface FixedAssetEndGrant {
  orgId: string;
  userId: string;
  legalEntityId: string;
  tag: FixedAssetEndTag;
}

interface FixedAssetEndGrantState extends FixedAssetEndGrant {
  used: boolean;
}

const fixedAssetEndGrants = new Map<string, FixedAssetEndGrantState>();

export async function withFixedAssetEndGrant<T>(ctx: Pick<QueryContext, 'trx'>, grant: FixedAssetEndGrant, fn: () => Promise<T>): Promise<T> {
  const nonce = randomUUID();
  const state: FixedAssetEndGrantState = { ...grant, used: false };
  fixedAssetEndGrants.set(nonce, state);
  let succeeded = false;
  try {
    await sql`SELECT pg_catalog.set_config(${FIXED_ASSET_END_GRANT_GUC}, ${nonce}, true)`.execute(ctx.trx);
    const result = await fn();
    succeeded = true;
    // Fail closed: finance.fixed_asset.end must never silently emit an untagged disposal voucher proposal.
    if (!state.used) {
      throw new DomainError('INTERNAL', 500, 'Không gắn được thông tin thanh lý vào đề xuất chứng từ');
    }
    return result;
  } finally {
    fixedAssetEndGrants.delete(nonce);
    if (succeeded) {
      await sql`SELECT pg_catalog.set_config(${FIXED_ASSET_END_GRANT_GUC}, '', true)`.execute(ctx.trx);
    }
  }
}

export async function consumeFixedAssetEndGrant(
  ctx: Pick<QueryContext, 'trx'>,
  orgId: string,
  userId: string,
  legalEntityId: string,
): Promise<FixedAssetEndTag | null> {
  const { rows } = await sql<{ nonce: string | null }>`SELECT pg_catalog.current_setting(${FIXED_ASSET_END_GRANT_GUC}, true) AS nonce`.execute(ctx.trx);
  const nonce = rows[0]?.nonce;
  if (!nonce) return null;
  const state = fixedAssetEndGrants.get(nonce);
  if (!state || state.used) return null;
  if (
    state.orgId.toLowerCase() !== orgId.toLowerCase() ||
    state.userId.toLowerCase() !== userId.toLowerCase() ||
    state.legalEntityId.toLowerCase() !== legalEntityId.toLowerCase()
  ) {
    return null;
  }
  state.used = true;
  fixedAssetEndGrants.delete(nonce);
  await sql`SELECT pg_catalog.set_config(${FIXED_ASSET_END_GRANT_GUC}, '', true)`.execute(ctx.trx);
  return state.tag;
}

// Reads the depreciation state of an asset up to `ended` (YYYY-MM-01):
// - distinctMonths: COUNT(DISTINCT month) of all lines up to `ended` (reversed months still count as attempted months so
//   an asset with a reversed month can be disposed of, while re-posted generations of one month never mask an unposted month, #8439).
// - lastLiveMonth and liveTotal: MAX(month) and SUM(amount) of lines whose journal entry still stands (not reversed, #6715).
export async function assetDepreciationState(ctx: QueryContext, assetId: string, ended: string): Promise<{ distinctMonths: number; lastLiveMonth: string | null; liveTotal: string }> {
  const lineMonths = await ctx.trx
    .selectFrom('ludy_finance.depreciation_line')
    .select(sql<string>`pg_catalog.count(DISTINCT month)`.as('months'))
    .where('org_id', '=', ctx.orgId)
    .where('asset_id', '=', assetId)
    .where('month', '<=', ended)
    .executeTakeFirst();
  const posted = await ctx.trx
    .selectFrom('ludy_finance.depreciation_line')
    .select(sql<string | null>`pg_catalog.to_char(pg_catalog.max(month), 'YYYY-MM-DD')`.as('last'))
    .select((eb) => eb.fn.sum<string | null>('amount').as('total'))
    .where('org_id', '=', ctx.orgId)
    .where('asset_id', '=', assetId)
    .where(liveDepreciationLine('depreciation_line'))
    .executeTakeFirst();
  return {
    distinctMonths: Number(lineMonths?.months ?? 0),
    lastLiveMonth: posted?.last ?? null,
    liveTotal: posted?.total ?? '0',
  };
}

// Validates that `ended` (YYYY-MM-01) is not before the asset's start month, brought-forward months, or last live posted month.
export function checkEndMonthBounds(asset: AssetRow, ended: string, lastLiveMonth: string | null): void {
  if (monthsBetween(asset.start_month, ended) < -1) {
    throw new DomainError('ASSET_END_BEFORE_START', 422, `Tháng dừng phải từ tháng trước tháng bắt đầu ${monthLabel(monthOf(asset.start_month))}`);
  }
  // An asset carried in with the opening balances cannot be stopped inside the months the opening entry already carries (#6763): its disposal voucher is dated the last day of the month it still counts, which
  // must be after the opening date.
  if (asset.brought_forward_months > 0 && ended < firstScheduledMonth(scheduled(asset))) {
    throw new DomainError(
      'ASSET_END_BEFORE_BOOKS',
      422,
      `Tài sản mang sang từ số dư đầu kỳ chỉ dừng được từ tháng ${monthLabel(monthOf(firstScheduledMonth(scheduled(asset))))}, tháng đầu tiên sau ngày bắt đầu sổ`,
    );
  }
  if (lastLiveMonth && lastLiveMonth > ended) {
    throw new DomainError('ASSET_END_BEFORE_POSTED', 409, `Tài sản đã khấu hao đến tháng ${monthLabel(monthOf(lastLiveMonth))}; hãy chọn tháng dừng từ tháng đó`);
  }
}

// The disposal voucher of a fixed asset (#6711), as the request of finance.journal_voucher.record: Dr 214x what was posted, Dr 811 what is left in the books (no line when it is 0), Cr the asset's account at cost,
// dated the last day of the month the asset still counts. Prepaid costs have no such entry. The depreciation of every month the schedule still counts must be posted first: the voucher expenses only what is
// left, so a month posted after it would be expensed twice. Amounts come from the register and the posted lines, never from the client.
export async function disposalVoucherRequest(ctx: QueryContext, asset: AssetRow, ended: string, disposal: FixedAssetDisposal, postedTotal: string, postedMonths: number): Promise<JournalVoucherRequest> {
  if (asset.kind !== 'fixed_asset' || asset.accumulated_account === null) {
    throw new DomainError('ASSET_NOT_DISPOSABLE', 422, 'Chỉ tài sản cố định mới có bút toán thanh lý; chi phí trả trước chỉ dừng phân bổ');
  }
  // The months the schedule counts, less those the opening entry already carries (#6763): Ludy posts only the rest.
  const due = Math.min(monthsBetween(asset.start_month, ended) + 1, asset.months);
  const dueHere = Math.max(0, due - asset.brought_forward_months);
  if (postedMonths < dueHere) {
    throw new DomainError(
      'ASSET_DEPRECIATION_OPEN',
      409,
      `Hãy ghi khấu hao đến hết tháng ${monthLabel(monthOf(addMonths(asset.start_month, due - 1)))} trước khi ghi thanh lý, hoặc chọn tháng dừng sớm hơn`,
      { postedMonths, dueMonths: dueHere },
    );
  }
  // As the monthly depreciation does: an account the two circulars use for different things (211, ...) is not posted under the other chart than the one the asset was registered under; the accountant decides what it becomes.
  const date = lastDay(monthOf(ended));
  const books = await booksOn(ctx, asset.legal_entity_id, date);
  const accounts = [asset.asset_account, asset.accumulated_account];
  if (chartChangeRefused({ from: { regime: asset.regime, version: asset.chart_version }, to: books, accounts })) {
    throw new DomainError(
      'ASSET_BOOKS_CHANGED',
      409,
      `Chế độ kế toán của sổ đã đổi từ khi đăng ký tài sản; tài khoản ${accounts.join(', ')} được hiểu khác nhau giữa hai thông tư nên chưa lập được chứng từ thanh lý. Hãy nhờ kế toán xác nhận tài khoản của tài sản này theo chế độ mới`,
      { assetId: asset.id },
    );
  }
  // Never more than the cost: a total above the cost would leave the voucher unbalanced. `postedTotal` is what the books carry (a reversed month is left out, #6715), so what it lacks falls to 811 with the rest.
  // What 214 holds for the asset: the amount the opening entry carried plus what Ludy posted.
  const carried = money(postedTotal).plus(money(asset.brought_forward_amount));
  const accumulated = carried.greaterThan(money(asset.cost)) ? canonical(money(asset.cost)) : canonical(carried);
  const remaining = remainingValue(asset.cost, [accumulated]);
  const label = disposal === 'disposed' ? 'Thanh lý' : 'Xóa sổ';
  const memo = `${label} ${asset.name}`.slice(0, 300).trim();
  const regime = regimeOf(books);
  const disposalLossAccount = isInternationalRegime(regime) ? accountFor(regime, 'other_expense') : DISPOSAL_LOSS_ACCOUNT;
  const lines: JournalVoucherRequest['lines'] = [];
  if (money(accumulated).greaterThan(0)) lines.push({ account: asset.accumulated_account, debit: accumulated, credit: '0', memo });
  if (money(remaining).greaterThan(0)) lines.push({ account: disposalLossAccount, debit: remaining, credit: '0', memo });
  lines.push({ account: asset.asset_account, debit: '0', credit: canonical(money(asset.cost)), memo });
  return { date, description: memo, lines, legalEntityId: asset.legal_entity_id };
}

// Looks up an existing pending or approved deferred disposal proposal for an open asset, backed by the #8445
// composite indexes on ludy_kernel.proposal (org_id, kind, status) / (org_id, command, status) WHERE status = 'pending'.
export async function pendingDeferredDisposal(ctx: QueryContext, assetId: string, legalEntityId: string): Promise<{ id: string; status: string } | null> {
  const row = await ctx.trx
    .selectFrom('ludy_kernel.proposal')
    .select(['id', 'status'])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('kind', '=', JOURNAL_VOUCHER_KIND)
    .where('command', '=', JOURNAL_VOUCHER_COMMAND)
    .where('status', 'in', ['pending', 'approved'])
    .where(sql<boolean>`payload->'fixedAssetEnd'->>'assetId' = ${assetId}`)
    .limit(1)
    .executeTakeFirst();
  return row ? { id: row.id, status: row.status } : null;
}

// Acquires the per-(org, entity) depreciation advisory lock before lockBooks/checkJournalVoucherLines when approving
// a deferred fixed-asset disposal (#8506), matching recordDepreciation's lock order
// (depreciation advisory lock -> period_lock FOR SHARE -> fixed_asset FOR UPDATE) so concurrent depreciation and
// disposal approvals strictly serialize and can never double-expense the asset.
export async function lockFixedAssetDepreciation(ctx: QueryContext, payload: JournalVoucherProposal): Promise<void> {
  if (!payload.fixedAssetEnd) return;
  const legalEntityId = await resolveLegalEntity(ctx, payload.legalEntityId);
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_finance.depreciation:${ctx.orgId}:${legalEntityId}`}, 0))`.execute(ctx.trx);
}

function disposalLinesMatch(expected: JournalVoucherRequest['lines'], actual: JournalVoucherProposal['lines']): boolean {
  if (expected.length !== actual.length) return false;
  return expected.every((exp, i) => {
    const act = actual[i];
    if (!act) return false;
    return (
      exp.account === act.account &&
      act.party === null &&
      canonical(money(exp.debit)) === canonical(money(act.debit)) &&
      canonical(money(exp.credit)) === canonical(money(act.credit))
    );
  });
}

export interface FinalizedFixedAssetEnd {
  assetId: string;
  assetName: string;
  requestedBy: string;
}

// Runs inside finance.journal_voucher.record (within the approval transaction, before postJournalVoucher) when the
// proposal carries a deferred fixedAssetEnd tag (#8506):
// 1. Locks ludy_finance.fixed_asset FOR UPDATE and verifies org_id + legal_entity_id + ended_month IS NULL.
// 2. Re-validates end month bounds, COUNT(DISTINCT month) open depreciation months, and exact 214/811/211 lines
//    against the live books (refusing stale proposals with 409 DEPRECIATION_STALE).
// 3. Sets ended_month/end_reason/ended_by on fixed_asset atomically in the same transaction as the voucher posting.
export async function prepareFixedAssetDisposalApproval(ctx: CommandContext, payload: JournalVoucherProposal): Promise<FinalizedFixedAssetEnd> {
  const tag = payload.fixedAssetEnd;
  if (!tag) throw new DomainError('INTERNAL', 500, 'Thiếu thông tin thanh lý tài sản');
  const asset = await assetRows(ctx).where('id', '=', tag.assetId).forUpdate().executeTakeFirst();
  if (!asset) throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy tài sản');
  const legalEntityId = await resolveLegalEntity(ctx, payload.legalEntityId);
  if (asset.legal_entity_id !== legalEntityId) {
    throw new DomainError('LEGAL_ENTITY_MISMATCH', 422, 'Tài sản không thuộc pháp nhân của chứng từ thanh lý');
  }
  if (asset.ended_month !== null) {
    throw new DomainError('ASSET_ENDED', 409, 'Tài sản này đã dừng');
  }
  const ended = firstDay(tag.month);
  const { distinctMonths, lastLiveMonth, liveTotal } = await assetDepreciationState(ctx, asset.id, ended);
  checkEndMonthBounds(asset, ended, lastLiveMonth);
  const expected = await disposalVoucherRequest(ctx, asset, ended, tag.disposal, liveTotal, distinctMonths);
  const expectedTotal = journalVoucherTotal(expected.lines);
  if (
    expected.date !== payload.date ||
    expected.description !== payload.description ||
    expected.legalEntityId !== legalEntityId ||
    expectedTotal !== payload.total ||
    !disposalLinesMatch(expected.lines, payload.lines)
  ) {
    throw new DomainError(
      'DEPRECIATION_STALE',
      409,
      'Khấu hao của tài sản đã thay đổi từ khi lập đề xuất thanh lý; hãy từ chối đề xuất này và lập lại',
      { assetId: asset.id },
    );
  }
  await ctx.trx
    .updateTable('ludy_finance.fixed_asset')
    .set({ ended_month: ended, end_reason: tag.reason, ended_by: tag.requestedBy })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', asset.id)
    .execute();
  return { assetId: asset.id, assetName: asset.name, requestedBy: tag.requestedBy };
}

// Runs inside finance.journal_voucher.record (within the same approval transaction, after postJournalVoucher) to
// record the append-only link in ludy_finance.fixed_asset_end_proposal (fixed_asset.ended_month is already set,
// satisfying fixed_asset_end_proposal_guard and the freeze trigger).
export async function recordFixedAssetDisposalLink(ctx: CommandContext, finalized: FinalizedFixedAssetEnd): Promise<void> {
  if (!ctx.proposalId) throw new DomainError('FORBIDDEN', 403, 'Lệnh này chỉ chạy qua đề xuất đã duyệt');
  await ctx.trx
    .insertInto('ludy_finance.fixed_asset_end_proposal')
    .values({
      org_id: ctx.orgId,
      asset_id: finalized.assetId,
      proposal_id: ctx.proposalId,
      created_by: ctx.actor.type === 'user' ? ctx.actor.userId : finalized.requestedBy,
    })
    .execute();
  await ctx.activity('finance.fixed_asset', finalized.assetId, 'fixed_asset.ended', `Dừng tài sản: ${finalized.assetName}`);
}
