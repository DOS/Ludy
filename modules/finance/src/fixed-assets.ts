// The register of fixed assets and prepaid costs, and their monthly depreciation and allocation (issue #919).
// - finance.fixed_asset.create (R1, audited): an entry, by hand or from an approved purchase line.
// - finance.fixed_asset.end (R2, owners and admins, audited): stops a schedule early (disposed of, written off); the month named still counts. A fixed asset ended as disposed or written off also gets a disposal voucher proposal
//   (#6711): Dr 214x what was posted, Dr 811 what is left, Cr 211x or 213x at cost, through kernel.proposal.request; a person approves it, nothing posts here.
// - finance.fixed_assets.list: the register with what was posted and what is left.
// - finance.fixed_assets.opening_check (fixed-asset-opening-check.ts): the brought-forward depreciation against account 214 of the opening entry (#6792).
// - finance.fixed_assets.unregistered: the purchase lines in force booked to 211, 213 or 242 that no register entry names (#6641; the lines of a replacement that an earlier entry covers are not asked for, and the lines of an adjustment invoice are marked, #6654), so a person can enter them; a read, nothing is created.
// - finance.depreciation.prepare: a user names a month through kernel.proposal.request; this reads the register and
//   builds one general journal voucher dated the month's last day, Dr expense / Cr 214x (fixed assets) or 242
//   (prepaid costs), grouped by account, with each asset's amount. It writes nothing; it refuses a locked month and a
//   month already posted.
// - finance.depreciation.record: runs only through kernel.proposal.approve (R3, P10 four-eyes, P11 fresh MFA, P12). It
//   builds the month again from the register and refuses a proposal that no longer matches, then posts the voucher
//   like any NVK (journal-voucher.ts) and writes one depreciation line per asset.
// A month posted by mistake is undone by reversing its entry; its depreciation line stays (append-only) and no longer counts (#6860), and the month can be posted again as the next generation of the line
// (#6715), except for an asset that has ended: its disposal voucher takes those months into 811.
import { sql } from 'kysely';
import { z } from 'zod';
import {
  DEPRECIATION_COMMAND,
  JOURNAL_VOUCHER_COMMAND,
  JOURNAL_VOUCHER_KIND,
  zDepreciationProposal,
  zDepreciationRequest,
  zFixedAssetCreate,
  zFixedAssetEnd,
  zId,
  UNREGISTERED_ASSET_LINES_MAX,
  type DepreciationProposal,
  type FixedAsset,
  type FixedAssetDisposal,
  type FixedAssetDisposalState,
  type JournalVoucherRequest,
  type UnregisteredAssets,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { money } from '@ludy/l10n-vn';
import { stampBooks } from './books-stamp.ts';
import { assertUsableAccounts } from './accounts.ts';
import { booksOn, dayAfter, lockBooks, type BooksOn } from './books.ts';
import { addMonths, firstScheduledMonth, lastMonth, monthAmount, monthsBetween, remainingValue } from './domain/depreciation.ts';
import { journalVoucherTitle, journalVoucherTotal } from './domain/journal-voucher.ts';
import { canonical } from './domain/money.ts';
import { liveDepreciationLine } from './depreciation-live.ts';
import { postJournalVoucher } from './journal-voucher.ts';
import { fixedAssetOpeningCheckQuery } from './fixed-asset-opening-check.ts';
import { openingEntryDate } from './opening-balance.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { dateLabel, periodLockedThrough } from './period-lock.ts';
import { chartChangeRefused } from './purchase-regime.ts';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const REQUESTERS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const MANAGERS: readonly MemberRole[] = ['owner', 'admin'];

// The loss on the disposal of a fixed asset (the book value left): 811, other expenses, in the charts of both regimes.
const DISPOSAL_LOSS_ACCOUNT = '811';

const monthOf = (date: string) => date.slice(0, 7);
const firstDay = (month: string) => `${month}-01`;
function lastDay(month: string): string {
  const [y, m] = month.split('-').map(Number) as [number, number];
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}
const monthLabel = (month: string) => `${month.slice(5, 7)}/${month.slice(0, 4)}`;

interface AssetRow {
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
function assetRows(ctx: QueryContext, legalEntityId?: string) {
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

const scheduled = (a: AssetRow) => ({
  cost: a.cost,
  startMonth: a.start_month,
  months: a.months,
  endedMonth: a.ended_month,
  broughtForwardAmount: a.brought_forward_amount,
  broughtForwardMonths: a.brought_forward_months,
});

// What the opening entry carries for an asset registered with it (#6763), checked against the books. The months of use must run exactly to the books' start: a month that is neither brought forward nor postable
// (an entry dated on or before the opening entry is refused) would hold the month-close and year-end depreciation items open for ever, and a month counted twice would be depreciated twice. The first month Ludy
// posts is the one whose last day is after the opening date, the month of the day after it. Fixed assets only: a prepaid cost is registered at what is left (cost and months left), as 242 carries it.
async function checkBroughtForward(ctx: QueryContext, legalEntityId: string, input: { cost: string; startMonth: string; months: number }, bf: { amount: string; months: number }, fixed: boolean): Promise<void> {
  if (!fixed) {
    throw new DomainError('ASSET_BROUGHT_FORWARD', 422, 'Chi phí trả trước ghi theo phần còn lại (giá trị còn lại và số tháng còn lại); không có khấu hao lũy kế mang sang');
  }
  // An amount above 0 (the database holds both fields or neither): a zero would reach its CHECK as an unmapped error.
  if (!money(bf.amount).greaterThan(0) || bf.months > input.months || money(bf.amount).greaterThan(money(input.cost))) {
    throw new DomainError('ASSET_BROUGHT_FORWARD', 422, 'Số tháng đã dùng không được quá số tháng khấu hao, khấu hao lũy kế phải lớn hơn 0 và không được quá nguyên giá');
  }
  // Fully used exactly when fully depreciated: otherwise the schedule would be left with months and nothing to spread, or an amount and no month to carry it.
  if ((bf.months === input.months) !== money(bf.amount).equals(money(input.cost))) {
    throw new DomainError('ASSET_BROUGHT_FORWARD', 422, 'Khấu hao lũy kế chỉ bằng nguyên giá khi tài sản đã dùng hết số tháng khấu hao');
  }
  const asOf = await openingEntryDate(ctx, legalEntityId);
  if (asOf === null) {
    throw new DomainError('ASSET_NO_OPENING', 422, 'Hãy ghi số dư đầu kỳ trước: tài sản mang sang chỉ đăng ký được sau khi bút toán số dư đầu kỳ đã ghi (khấu hao lũy kế mang sang là số trong bút toán đó, tài khoản 214)');
  }
  const firstMonth = firstDay(monthOf(dayAfter(asOf)));
  const expected = monthsBetween(firstDay(input.startMonth), firstMonth);
  if (expected !== bf.months) {
    throw new DomainError(
      'ASSET_BROUGHT_FORWARD_MONTHS',
      422,
      expected < 1
        ? `Tài sản bắt đầu từ tháng ${monthLabel(input.startMonth)}, không trước tháng đầu tiên của sổ (${monthLabel(monthOf(firstMonth))}), nên không có khấu hao mang sang; hãy ghi như tài sản mua sau ngày bắt đầu sổ`
        : `Số tháng đã dùng phải chạy đúng đến ngày bắt đầu sổ: từ tháng ${monthLabel(input.startMonth)} đến hết tháng ${monthLabel(monthOf(addMonths(firstMonth, -1)))} là ${expected} tháng`,
      { expectedMonths: expected, firstMonth: monthOf(firstMonth) },
    );
  }
}

export const createFixedAsset = defineCommand({
  name: 'finance.fixed_asset.create',
  input: zFixedAssetCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: REQUESTERS,
  handler: async (ctx, input) => {
    const fixed = input.kind === 'fixed_asset';
    const accumulated = input.accumulatedAccount ?? null;
    const prefix = (code: string, ...p: string[]) => p.some((x) => code.startsWith(x));
    if (fixed ? !prefix(input.assetAccount, '211', '213') || accumulated === null || !prefix(accumulated, '214') : !prefix(input.assetAccount, '242') || accumulated !== null) {
      throw new DomainError(
        'ASSET_ACCOUNTS',
        422,
        fixed ? 'Tài sản cố định ghi trên tài khoản 211 hoặc 213, khấu hao lũy kế trên tài khoản 214' : 'Chi phí trả trước ghi trên tài khoản 242 và không có tài khoản hao mòn',
      );
    }
    if (!prefix(input.expenseAccount, '6', '8', '154')) {
      throw new DomainError('ASSET_ACCOUNTS', 422, 'Tài khoản chi phí phải là 154, tài khoản loại 6 hoặc loại 8');
    }
    // The register of one legal entity (#1280); an entry from a purchase line must be of the document's entity.
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    // The books are read under the entity's lock: a switch of regime cannot commit between this check and the asset's own commit.
    await lockBooks(ctx, legalEntityId);
    // In the chart of the entity's books in the month the asset starts (#1403): its first monthly entry is dated that month's last day.
    await assertUsableAccounts(ctx, [input.assetAccount, input.expenseAccount, ...(accumulated ? [accumulated] : [])], { legalEntityId, date: firstDay(input.startMonth) });
    // The books those accounts were checked under are kept with the entry: depreciation judges a later month against them, whatever books are added afterwards.
    const registeredUnder = await booksOn(ctx, legalEntityId, firstDay(input.startMonth));
    const broughtForward = input.broughtForward ?? null;
    // A purchase line is an asset bought in the books' own time, so it has nothing carried in with the opening balances.
    if (broughtForward && input.source) throw new DomainError('ASSET_BROUGHT_FORWARD', 422, 'Tài sản nhập từ dòng hóa đơn mua vào không có khấu hao mang sang từ số dư đầu kỳ');
    if (broughtForward) await checkBroughtForward(ctx, legalEntityId, input, broughtForward, fixed);
    const source = input.source ?? null;
    if (source) {
      // A live purchase of the org and entity whose line was posted to this asset account, for this cost.
      const line = await ctx.trx
        .selectFrom('ludy_finance.purchase_line as l')
        .innerJoin('ludy_finance.purchase_document as d', (join) => join.onRef('d.org_id', '=', 'l.org_id').onRef('d.id', '=', 'l.document_id'))
        .select(['l.amount', 'l.debit_account', 'd.direction'])
        .where('l.org_id', '=', ctx.orgId)
        .where('d.legal_entity_id', '=', legalEntityId)
        .where('l.document_id', '=', source.documentId)
        .where('l.line_no', '=', source.lineNo)
        .where(({ not, exists, selectFrom }) =>
          not(exists(selectFrom('ludy_finance.purchase_document_void as v').select('v.document_id').whereRef('v.org_id', '=', 'd.org_id').whereRef('v.document_id', '=', 'd.id'))),
        )
        .executeTakeFirst();
      if (!line || line.direction !== 'purchase') throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy dòng hóa đơn mua vào này');
      if (line.debit_account !== input.assetAccount || !money(line.amount).equals(money(input.cost))) {
        throw new DomainError('SOURCE_MISMATCH', 422, `Dòng hóa đơn ghi ${money(line.amount).toFixed()} đ vào tài khoản ${line.debit_account}; tài sản phải cùng tài khoản và nguyên giá`);
      }
    }
    const row = await ctx.trx
      .insertInto('ludy_finance.fixed_asset')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: legalEntityId,
        kind: input.kind,
        name: input.name,
        cost: input.cost,
        asset_account: input.assetAccount,
        accumulated_account: accumulated,
        expense_account: input.expenseAccount,
        start_month: firstDay(input.startMonth),
        months: input.months,
        source_document_id: source?.documentId ?? null,
        source_line_no: source?.lineNo ?? null,
        regime: registeredUnder.regime,
        chart_version: registeredUnder.version,
        brought_forward_amount: broughtForward?.amount ?? '0',
        brought_forward_months: broughtForward?.months ?? 0,
        created_by: ctx.actor.type === 'user' ? ctx.actor.userId : null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
      .catch((error: { code?: string }) => {
        if (error?.code === '23505') throw new DomainError('ASSET_EXISTS', 409, 'Dòng hóa đơn này đã có trong sổ tài sản');
        throw error;
      });
    ctx.audit({
      asset_id: row.id,
      kind: input.kind,
      cost: input.cost,
      months: input.months,
      ...(broughtForward ? { brought_forward_amount: broughtForward.amount, brought_forward_months: broughtForward.months } : {}),
      legal_entity_id: legalEntityId,
    });
    await ctx.activity('finance.fixed_asset', row.id, 'fixed_asset.created', `Ghi sổ tài sản: ${input.name}`);
    return { assetId: row.id };
  },
});

// The disposal voucher of a fixed asset (#6711), as the request of finance.journal_voucher.record: Dr 214x what was posted, Dr 811 what is left in the books (no line when it is 0), Cr the asset's account at cost,
// dated the last day of the month the asset still counts. Prepaid costs have no such entry. The depreciation of every month the schedule still counts must be posted first: the voucher expenses only what is
// left, so a month posted after it would be expensed twice. Amounts come from the register and the posted lines, never from the client.
async function disposalVoucherRequest(ctx: QueryContext, asset: AssetRow, ended: string, disposal: FixedAssetDisposal, postedTotal: string, postedMonths: number): Promise<JournalVoucherRequest> {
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
  const memo = `${label} ${asset.name}`.slice(0, 300);
  const lines: JournalVoucherRequest['lines'] = [];
  if (money(accumulated).greaterThan(0)) lines.push({ account: asset.accumulated_account, debit: accumulated, credit: '0', memo });
  if (money(remaining).greaterThan(0)) lines.push({ account: DISPOSAL_LOSS_ACCOUNT, debit: remaining, credit: '0', memo });
  lines.push({ account: asset.asset_account, debit: '0', credit: canonical(money(asset.cost)), memo });
  return { date, description: memo, lines, legalEntityId: asset.legal_entity_id };
}

// The live link of an asset's end: its latest row of fixed_asset_end_proposal (#6715), or null when it has none, which is an end made before the table (nothing says whether a voucher was asked for it).
async function endLink(ctx: QueryContext, assetId: string): Promise<{ proposalId: string | null } | null> {
  const row = await ctx.trx
    .selectFrom('ludy_finance.fixed_asset_end_proposal')
    .select('proposal_id')
    .where('org_id', '=', ctx.orgId)
    .where('asset_id', '=', assetId)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst();
  return row ? { proposalId: row.proposal_id } : null;
}

// An asset that already ended is asked for its disposal voucher again (#6715): only to propose one (a plain second end stays refused), only for an end that has a link (an end before the table has none, so Ludy
// cannot tell whether a voucher waits or posted), only for the month the end already holds, and only while no proposal of it waits or stands. An asset ended as something else, or whose proposal was rejected,
// failed or expired, gets another. A posted voucher that was reversed is not handled here. The ended row itself is never touched: the new proposal is a new row of fixed_asset_end_proposal.
async function refuseSecondEnd(ctx: QueryContext, asset: AssetRow, input: z.infer<typeof zFixedAssetEnd>): Promise<void> {
  const link = input.disposal ? await endLink(ctx, asset.id) : null;
  if (!link) throw new DomainError('ASSET_ENDED', 409, 'Tài sản này đã dừng');
  const endedMonth = monthOf(asset.ended_month as string);
  if (endedMonth !== input.month) {
    throw new DomainError('ASSET_END_MONTH_SET', 422, `Tài sản đã dừng từ tháng ${monthLabel(endedMonth)}; chứng từ thanh lý chỉ lập lại cho tháng đó`, { endedMonth });
  }
  if (!link.proposalId) return;
  const proposal = await ctx.trx.selectFrom('ludy_kernel.proposal').select('status').where('org_id', '=', ctx.orgId).where('id', '=', link.proposalId).executeTakeFirst();
  if (proposal && ['pending', 'approved', 'executed'].includes(proposal.status)) {
    throw new DomainError('ASSET_DISPOSAL_PROPOSED', 409, 'Tài sản này đã có chứng từ thanh lý đang chờ duyệt hoặc đã ghi sổ', { proposalId: link.proposalId, status: proposal.status });
  }
}

export const endFixedAsset = defineCommand({
  name: 'finance.fixed_asset.end',
  input: zFixedAssetEnd,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  target: (input) => ({ type: 'finance.fixed_asset', id: input.assetId }),
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới dừng được tài sản');
    const asset = await assetRows(ctx).where('id', '=', input.assetId).forUpdate().executeTakeFirst();
    if (!asset) throw new DomainError('NOT_FOUND', 404, 'Không tìm thấy tài sản');
    // An ended asset can be ended again only to get its disposal voucher proposed again (#6715): the end itself stays as it was, set once.
    const resume = asset.ended_month !== null;
    if (asset.ended_month) await refuseSecondEnd(ctx, asset, input);
    const ended = asset.ended_month ?? firstDay(input.month);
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
    // A month already posted still counts: the schedule cannot end before it. The amounts and the last month read only the lines whose entry still stands (#6715): a month whose entry was reversed is not in the books,
    // so it is not in the disposal voucher's 214 either, and its depreciation goes into the loss line. Its line still holds the month (the table keeps one per asset and month and cannot post it again), so the
    // months count reads every line up to the stop month: such an asset can be disposed of, instead of being stuck behind a month nobody can post.
    const lineMonths = await ctx.trx
      .selectFrom('ludy_finance.depreciation_line')
      .select(sql<string>`pg_catalog.count(DISTINCT month)`.as('months'))
      .where('org_id', '=', ctx.orgId)
      .where('asset_id', '=', asset.id)
      .where('month', '<=', ended)
      .executeTakeFirst();
    const posted = await ctx.trx
      .selectFrom('ludy_finance.depreciation_line')
      .select(sql<string | null>`pg_catalog.to_char(pg_catalog.max(month), 'YYYY-MM-DD')`.as('last'))
      .select((eb) => eb.fn.sum<string | null>('amount').as('total'))
      .where('org_id', '=', ctx.orgId)
      .where('asset_id', '=', asset.id)
      .where(liveDepreciationLine('depreciation_line'))
      .executeTakeFirst();
    if (posted?.last && posted.last > ended) {
      throw new DomainError('ASSET_END_BEFORE_POSTED', 409, `Tài sản đã khấu hao đến tháng ${monthLabel(monthOf(posted.last))}; hãy chọn tháng dừng từ tháng đó`);
    }
    // Disposed of or written off: the voucher is built from what the books hold now, before the asset is stopped, so a refusal leaves the asset as it was.
    const disposal = input.disposal ? await disposalVoucherRequest(ctx, asset, ended, input.disposal, posted?.total ?? '0', Number(lineMonths?.months ?? 0)) : null;
    if (!resume) {
      await ctx.trx
        .updateTable('ludy_finance.fixed_asset')
        .set({ ended_month: ended, end_reason: input.reason, ended_by: ctx.actor.userId })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', asset.id)
        .execute();
    }
    // A person approves the voucher like any posting (R3, four-eyes, fresh MFA); nothing posts here. One waits or stands per asset: another is asked for only after the first was rejected, failed or expired.
    const proposal = disposal ? await ctx.run<{ proposalId: string }>('kernel.proposal.request', { command: JOURNAL_VOUCHER_COMMAND, input: disposal }) : null;
    const proposalId = proposal?.proposalId ?? null;
    // The link: a row for every end made now (the proposal is null when none was asked for, so a later disposal is allowed) and for every later proposal; the latest row is the live one.
    await ctx.trx
      .insertInto('ludy_finance.fixed_asset_end_proposal')
      .values({ org_id: ctx.orgId, asset_id: asset.id, proposal_id: proposalId, created_by: ctx.actor.userId })
      .execute();
    ctx.audit({ asset_id: asset.id, ended_month: monthOf(ended), ...(resume ? { again: true } : {}), ...(input.disposal ? { disposal: input.disposal, proposal_id: proposalId } : {}) });
    await ctx.activity('finance.fixed_asset', asset.id, 'fixed_asset.ended', `${resume ? 'Lập lại chứng từ thanh lý' : 'Dừng tài sản'}: ${asset.name}`);
    return { assetId: asset.id, proposalId };
  },
});

function disposalState(asset: AssetRow, link: { proposal_id: string | null; proposal_status: string | null } | undefined): FixedAssetDisposalState {
  if (asset.kind !== 'fixed_asset' || asset.ended_month === null) return 'none';
  if (!link) return 'not_tracked';
  if (link.proposal_status === 'pending' || link.proposal_status === 'approved') return 'waiting';
  if (link.proposal_status === 'executed') return 'done';
  return 'can_propose';
}

export const fixedAssetsQuery = defineQuery({
  name: 'finance.fixed_assets.list',
  input: z.object({ legalEntityId: zId.optional() }),
  access: ALL,
  handler: async (ctx, input): Promise<FixedAsset[]> => {
    // The register of one legal entity (#1280).
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const assets = await assetRows(ctx, legalEntityId).orderBy('start_month').orderBy('created_at').orderBy('id').limit(5000).execute();
    if (assets.length === 0) return [];
    const posted = await ctx.trx
      .selectFrom('ludy_finance.depreciation_line')
      .select(['asset_id'])
      .select((eb) => [eb.fn.sum<string>('amount').as('posted'), eb.fn.countAll<string>().as('months'), sql<string>`pg_catalog.to_char(pg_catalog.max(month), 'YYYY-MM-DD')`.as('last')])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', legalEntityId)
      .where(liveDepreciationLine('depreciation_line'))
      .groupBy('asset_id')
      .execute();
    const byAsset = new Map(posted.map((p) => [p.asset_id, p]));
    // Latest disposal proposal link per ended fixed asset in one bounded batch query (#6902).
    const endedFixedIds = assets.filter((a) => a.kind === 'fixed_asset' && a.ended_month !== null).map((a) => a.id);
    const endLinks =
      endedFixedIds.length === 0
        ? []
        : await ctx.trx
            .selectFrom('ludy_finance.fixed_asset_end_proposal as e')
            .leftJoin('ludy_kernel.proposal as p', (join) => join.onRef('p.org_id', '=', 'e.org_id').onRef('p.id', '=', 'e.proposal_id'))
            .distinctOn('e.asset_id')
            .select(['e.asset_id', 'e.proposal_id', 'p.status as proposal_status'])
            .where('e.org_id', '=', ctx.orgId)
            .where('e.legal_entity_id', '=', legalEntityId)
            .where('e.asset_id', 'in', endedFixedIds)
            .orderBy('e.asset_id')
            .orderBy('e.created_at', 'desc')
            .orderBy('e.id', 'desc')
            .execute();
    const linkByAsset = new Map(endLinks.map((l) => [l.asset_id, l]));
    return assets.map((a) => {
      const p = byAsset.get(a.id);
      const total = p ? canonical(money(p.posted)) : '0';
      return {
        id: a.id,
        kind: a.kind,
        name: a.name,
        cost: canonical(money(a.cost)),
        assetAccount: a.asset_account,
        accumulatedAccount: a.accumulated_account,
        expenseAccount: a.expense_account,
        startMonth: monthOf(a.start_month),
        months: a.months,
        broughtForward: a.brought_forward_months > 0 ? { amount: canonical(money(a.brought_forward_amount)), months: a.brought_forward_months } : null,
        lastMonth: monthOf(lastMonth(scheduled(a))),
        ended: a.ended_month && a.end_reason ? { month: monthOf(a.ended_month), reason: a.end_reason } : null,
        source: a.source_document_id && a.source_line_no !== null ? { documentId: a.source_document_id, lineNo: a.source_line_no } : null,
        posted: total,
        postedMonths: p ? Number(p.months) : 0,
        remaining: remainingValue(a.cost, [a.brought_forward_amount, total]),
        lastPostedMonth: p?.last ? monthOf(p.last) : null,
        disposal: disposalState(a, linkByAsset.get(a.id)),
      };
    });
  },
});

// Whether the document `d` stands in for an earlier one that a register entry names (#6654): `d` replaces a voided document, either the same supplier invoice recorded again (replaces_document_id) or a replacement invoice
// of the supplier (correction_kind 'replacement', corrects_document_id), and an entry of the register names that voided document or one before it in the chain (a replacement that was itself replaced). The replacement's
// cost is then in the register through that entry, so its lines are not asked for again: entering them would make a second asset. An adjustment invoice is no replacement (its original stays in force) and is not here.
// The chain stops at 10 links; the recursive term reads the org from the CTE's own columns and not from the outer query (a recursive term must not hold an outer reference). The entry keeps its source: nothing is re-pointed.
const COVERED_BY_EARLIER_ENTRY = sql<boolean>`(
  (d.replaces_document_id IS NOT NULL OR d.correction_kind = 'replacement')
  AND EXISTS (
    WITH RECURSIVE earlier(id, org_id, depth) AS (
      SELECT p.id, p.org_id, 1
      FROM ludy_finance.purchase_document p
      WHERE p.org_id = d.org_id AND (p.id = d.replaces_document_id OR (d.correction_kind = 'replacement' AND p.id = d.corrects_document_id))
      UNION ALL
      SELECT p.id, e.org_id, e.depth + 1
      FROM earlier e
      JOIN ludy_finance.purchase_document cur ON cur.org_id = e.org_id AND cur.id = e.id
      JOIN ludy_finance.purchase_document p ON p.org_id = e.org_id AND (p.id = cur.replaces_document_id OR (cur.correction_kind = 'replacement' AND p.id = cur.corrects_document_id))
      WHERE e.depth < 10
    )
    SELECT 1
    FROM earlier e
    JOIN ludy_finance.purchase_document_void v ON v.org_id = e.org_id AND v.document_id = e.id
    JOIN ludy_finance.fixed_asset f ON f.org_id = e.org_id AND f.source_document_id = e.id
  )
)`;

// The purchase lines of one legal entity that belong in the register and are not in it (#6641): a line of a live purchase (not voided) booked to a fixed asset account (211, 213) or to 242, of a positive amount, that no
// register entry names as its source (an entry that was stopped early still names it). `until` keeps the invoices dated on or before that day (the year-end check). Nothing is created: the person decides, and
// finance.fixed_asset.create takes the line as `source`. The lines of a replacement that an earlier entry already covers (COVERED_BY_EARLIER_ENTRY, #6654) are left out, or only they are (`coverage` 'covered'), to be counted.
const ASSET_ACCOUNT_PREFIXES = ['211', '213', '242'] as const;
function unregisteredLines(ctx: QueryContext, legalEntityId: string, until?: string, coverage: 'uncovered' | 'covered' = 'uncovered') {
  const lines = ctx.trx
    .selectFrom('ludy_finance.purchase_line as l')
    .innerJoin('ludy_finance.purchase_document as d', (join) => join.onRef('d.org_id', '=', 'l.org_id').onRef('d.id', '=', 'l.document_id'))
    .where('l.org_id', '=', ctx.orgId)
    .where('d.legal_entity_id', '=', legalEntityId)
    .where('d.direction', '=', 'purchase')
    .where('l.amount', '>', '0')
    .where((eb) => eb.or(ASSET_ACCOUNT_PREFIXES.map((prefix) => eb('l.debit_account', 'like', `${prefix}%`))))
    .where(({ not, exists, selectFrom }) =>
      not(exists(selectFrom('ludy_finance.purchase_document_void as v').select('v.document_id').whereRef('v.org_id', '=', 'd.org_id').whereRef('v.document_id', '=', 'd.id'))),
    )
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom('ludy_finance.fixed_asset as f')
            .select('f.id')
            .whereRef('f.org_id', '=', 'l.org_id')
            .whereRef('f.source_document_id', '=', 'l.document_id')
            .whereRef('f.source_line_no', '=', 'l.line_no'),
        ),
      ),
    )
    .where(coverage === 'covered' ? COVERED_BY_EARLIER_ENTRY : sql<boolean>`NOT ${COVERED_BY_EARLIER_ENTRY}`);
  return until === undefined ? lines : lines.where('d.invoice_date', '<=', until);
}

// How many such lines the entity has (the year-end checklist counts them, by the invoices up to the year's last day).
export async function countUnregisteredAssetLines(ctx: QueryContext, legalEntityId: string, until?: string): Promise<number> {
  const row = await unregisteredLines(ctx, legalEntityId, until)
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .executeTakeFirst();
  return Number(row?.n ?? 0);
}

// How many lines of a replacement the list leaves out because an earlier entry covers them (#6654), for the note on the screen.
async function countCoveredAssetLines(ctx: QueryContext, legalEntityId: string): Promise<number> {
  const row = await unregisteredLines(ctx, legalEntityId, undefined, 'covered')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .executeTakeFirst();
  return Number(row?.n ?? 0);
}

export const unregisteredAssetsQuery = defineQuery({
  name: 'finance.fixed_assets.unregistered',
  input: z.object({ legalEntityId: zId.optional() }),
  access: ALL,
  handler: async (ctx, input): Promise<UnregisteredAssets> => {
    // The register of one legal entity (#1280).
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    const total = await countUnregisteredAssetLines(ctx, legalEntityId);
    const covered = await countCoveredAssetLines(ctx, legalEntityId);
    if (total === 0) return { lines: [], total: 0, covered };
    const rows = await unregisteredLines(ctx, legalEntityId)
      .select(['l.document_id', 'l.line_no', 'l.description', 'l.amount', 'l.debit_account', 'd.invoice_date', 'd.correction_kind'])
      .orderBy('d.invoice_date')
      .orderBy('l.document_id')
      .orderBy('l.line_no')
      .limit(UNREGISTERED_ASSET_LINES_MAX)
      .execute();
    return {
      total,
      covered,
      lines: rows.map((r) => ({
        documentId: r.document_id,
        lineNo: r.line_no,
        description: r.description,
        invoiceDate: r.invoice_date,
        account: r.debit_account ?? '',
        amount: canonical(money(r.amount)),
        kind: r.debit_account?.startsWith('242') ? ('prepaid_cost' as const) : ('fixed_asset' as const),
        // An adjustment invoice changes the cost of an asset that is already there: the screen says so and offers no new entry (#6654). It is still listed and counted at year end.
        adjustment: r.correction_kind === 'adjustment',
      })),
    };
  },
});

// The month's voucher from the register of one legal entity (#1280) as it reads now. Refuses a locked month, a month
// with nothing to post, and a month already posted.
async function buildDepreciation(ctx: QueryContext, month: string, legalEntityId: string): Promise<DepreciationProposal> {
  const date = lastDay(month);
  // The books are read under the entity's lock, so a switch of regime cannot commit between this read and the posting (commands only).
  await lockBooks(ctx, legalEntityId);
  const lockedThrough = await periodLockedThrough(ctx, legalEntityId);
  if (lockedThrough && date <= lockedThrough) {
    throw new DomainError('PERIOD_LOCKED', 409, `Sổ đã khóa đến hết ngày ${dateLabel(lockedThrough)}, nên không ghi được bút toán ngày ${dateLabel(date)}`, {
      lockedThrough,
      entryDate: date,
    });
  }
  const assets = await assetRows(ctx, legalEntityId).where('start_month', '<=', firstDay(month)).orderBy('id').execute();
  const due = assets.map((a) => ({ asset: a, amount: monthAmount(scheduled(a), firstDay(month)) })).filter((d) => !money(d.amount).isZero());
  if (due.length === 0) throw new DomainError('DEPRECIATION_EMPTY', 422, `Tháng ${monthLabel(month)} không có tài sản nào cần khấu hao hay phân bổ`);
  const done = await ctx.trx
    .selectFrom('ludy_finance.depreciation_line')
    .select(['asset_id', liveDepreciationLine('depreciation_line').as('live')])
    .where('org_id', '=', ctx.orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('month', '=', firstDay(month))
    .execute();
  // A month stands while a line of it has its entry (liveDepreciationLine); when every line of it was reversed (#6715) the month is open again and is posted as the next generation of the line (the table keeps
  // one live line per asset and month). Except for an asset that has ended: its disposal voucher (when it has one) takes the depreciation of the months it still counts into 811, and nothing here tells whether
  // it has one, so a reversed month of an ended asset is not depreciated again.
  const standing = new Set(done.filter((d) => d.live).map((d) => d.asset_id));
  const reversedOf = new Set(done.filter((d) => !standing.has(d.asset_id)).map((d) => d.asset_id));
  const heldBackRows = due.filter((d) => reversedOf.has(d.asset.id) && d.asset.ended_month !== null);
  const heldBackIds = new Set(heldBackRows.map((d) => d.asset.id));
  const open = due.filter((d) => !standing.has(d.asset.id) && !heldBackIds.has(d.asset.id));
  if (open.length === 0) {
    if (heldBackRows.length > 0) {
      throw new DomainError(
        'DEPRECIATION_REVERSED',
        409,
        `Bút toán khấu hao tháng ${monthLabel(month)} của ${heldBackRows.length} tài sản đã bị đảo, nhưng tài sản đã dừng nên chưa khấu hao lại được tháng này; nếu tài sản đã có chứng từ thanh lý thì tháng này đã nằm trong đó, nếu không hãy ghi bút toán khấu hao tay hoặc nhờ người quản trị`,
        { month, assets: heldBackRows.map((d) => ({ id: d.asset.id, name: d.asset.name })) },
      );
    }
    throw new DomainError('DEPRECIATION_DONE', 409, `Tháng ${monthLabel(month)} đã khấu hao và phân bổ rồi`);
  }
  // An asset's accounts were checked under the books in force in its start month when it was registered, and those are kept with it. Where the books of this month are another chart and one of its accounts is one the
  // two circulars use for different things (211, 3386, 6421, 6422), its entry would post that account under the new meaning: the month is not posted, and the message names the assets, so the accountant decides what they become.
  const monthBooks = await booksOn(ctx, legalEntityId, date);
  const moved: Array<{ id: string; name: string }> = [];
  for (const { asset } of open) {
    const from: BooksOn = { regime: asset.regime, version: asset.chart_version };
    const accounts = [asset.asset_account, asset.expense_account, ...(asset.accumulated_account ? [asset.accumulated_account] : [])];
    if (chartChangeRefused({ from, to: monthBooks, accounts })) moved.push({ id: asset.id, name: asset.name });
  }
  if (moved.length > 0) {
    throw new DomainError(
      'DEPRECIATION_BOOKS_CHANGED',
      409,
      `Chế độ kế toán của sổ đã đổi từ khi đăng ký ${moved.length} tài sản; tài khoản của chúng được hiểu khác nhau giữa hai thông tư nên chưa khấu hao tháng ${monthLabel(month)} được: ${moved.map((m) => m.name).join(', ')}. Hãy nhờ kế toán xác nhận tài khoản của các tài sản này theo chế độ mới`,
      { month, assets: moved },
    );
  }
  // Amounts are whole dong (zJournalAmount): a cost with a fraction of a dong is refused below.
  const debit = new Map<string, ReturnType<typeof money>>();
  const credit = new Map<string, ReturnType<typeof money>>();
  for (const { asset, amount } of open) {
    debit.set(asset.expense_account, (debit.get(asset.expense_account) ?? money(0)).plus(money(amount)));
    const against = asset.accumulated_account ?? asset.asset_account;
    credit.set(against, (credit.get(against) ?? money(0)).plus(money(amount)));
  }
  const sorted = (m: Map<string, ReturnType<typeof money>>) => [...m.entries()].sort(([a], [b]) => a.localeCompare(b));
  const lines = [
    ...sorted(debit).map(([account, v]) => ({ account, party: null, debit: canonical(v), credit: '0' })),
    ...sorted(credit).map(([account, v]) => ({ account, party: null, debit: '0', credit: canonical(v) })),
  ];
  const heldBack = heldBackRows.map((d) => ({ assetId: d.asset.id, name: d.asset.name, month }));
  const built = {
    date,
    description: `Khấu hao TSCĐ và phân bổ chi phí trả trước tháng ${monthLabel(month)}`,
    lines,
    total: journalVoucherTotal(lines),
    depreciationMonth: month,
    assets: open.map((d) => ({ assetId: d.asset.id, amount: d.amount })),
    ...(heldBack.length > 0 ? { heldBack } : {}),
    legalEntityId,
  };
  const parsed = zDepreciationProposal.safeParse(built);
  if (!parsed.success) {
    throw new DomainError('DEPRECIATION_UNSUPPORTED', 422, `Không lập được bút toán khấu hao tháng ${monthLabel(month)}: quá nhiều tài khoản hoặc có số tiền lẻ dưới 1 đồng`, {
      fields: [...new Set(parsed.error.issues.map((i) => i.path.join('.')))],
    });
  }
  return parsed.data;
}

export const prepareDepreciation = defineCommand({
  name: 'finance.depreciation.prepare',
  input: zDepreciationRequest,
  risk: 'R1',
  sideEffect: 'internal',
  access: REQUESTERS,
  handler: async (ctx, { month, legalEntityId: requested }) => {
    // The legal entity whose register is depreciated (#1280), stored with the proposal so the approver posts it there.
    const payload = await buildDepreciation(ctx, month, await resolveLegalEntity(ctx, requested));
    return { kind: JOURNAL_VOUCHER_KIND, command: DEPRECIATION_COMMAND, title: journalVoucherTitle(payload), payload: await stampBooks(ctx, payload) };
  },
});

const sameProposal = (a: DepreciationProposal, b: DepreciationProposal) =>
  a.date === b.date &&
  a.description === b.description &&
  a.total === b.total &&
  JSON.stringify(a.lines) === JSON.stringify(b.lines.map((l) => ({ account: l.account, party: l.party, debit: l.debit, credit: l.credit }))) &&
  JSON.stringify(a.assets) === JSON.stringify(b.assets);

export const recordDepreciation = defineCommand({
  name: DEPRECIATION_COMMAND,
  input: z.object({ payload: zDepreciationProposal, acceptFailedChecks: z.boolean().default(false) }),
  risk: 'R3',
  sideEffect: 'financial',
  access: 'proposal',
  proposalKind: JOURNAL_VOUCHER_KIND,
  handler: async (ctx, { payload }) => {
    if (!ctx.proposalId) throw new DomainError('FORBIDDEN', 403, 'Lệnh này chỉ chạy qua đề xuất đã duyệt');
    const month = payload.depreciationMonth;
    const legalEntityId = await resolveLegalEntity(ctx, payload.legalEntityId);
    // One depreciation of the org and entity at a time: a second approval waits here, then finds the month posted.
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`ludy_finance.depreciation:${ctx.orgId}:${legalEntityId}`}, 0))`.execute(ctx.trx);
    // The month is built again from the register; an entry added, changed or ended since makes the proposal stale.
    const current = await buildDepreciation(ctx, month, legalEntityId);
    if (!sameProposal(current, payload)) {
      throw new DomainError('DEPRECIATION_STALE', 409, `Sổ tài sản đã thay đổi từ khi lập đề xuất khấu hao tháng ${monthLabel(month)}; hãy từ chối đề xuất này và lập lại`);
    }
    const result = await postJournalVoucher(ctx, { ...payload, legalEntityId });
    // The next generation of each asset's line for the month: 1 for a month never posted, one more for a month whose earlier entry was reversed (the database lets it in only then).
    const earlier = await ctx.trx
      .selectFrom('ludy_finance.depreciation_line')
      .select(['asset_id', (eb) => eb.fn.max('generation').as('generation')])
      .where('org_id', '=', ctx.orgId)
      .where('month', '=', firstDay(month))
      .where('asset_id', 'in', payload.assets.map((a) => a.assetId))
      .groupBy('asset_id')
      .execute();
    const generations = new Map(earlier.map((e) => [e.asset_id, Number(e.generation)]));
    await ctx.trx
      .insertInto('ludy_finance.depreciation_line')
      .values(
        payload.assets.map((a) => ({
          org_id: ctx.orgId,
          asset_id: a.assetId,
          month: firstDay(month),
          amount: a.amount,
          entry_id: result.journalEntryId,
          generation: (generations.get(a.assetId) ?? 0) + 1,
        })),
      )
      .execute();
    return result;
  },
});

// Records one Excel export of the register after the workbook is built. It changes nothing: its audit row (the number
// of entries) is the record of who took the register out, and a failure stops the download.
export const exportFixedAssets = defineCommand({
  name: 'finance.fixed_asset.export',
  input: z.object({ assets: z.number().int().min(0), legalEntityId: zId.optional() }),
  risk: 'R0',
  sideEffect: 'none',
  access: ALL,
  handler: async (ctx, input) => {
    const legalEntityId = await resolveLegalEntity(ctx, input.legalEntityId);
    ctx.audit({ assets: input.assets, legal_entity_id: legalEntityId });
    return { ok: true as const };
  },
});

export const fixedAssetCommands = [createFixedAsset, endFixedAsset, prepareDepreciation, recordDepreciation, exportFixedAssets];
export const fixedAssetQueries = [fixedAssetsQuery, unregisteredAssetsQuery, fixedAssetOpeningCheckQuery];
