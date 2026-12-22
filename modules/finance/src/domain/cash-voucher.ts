// Cash and bank vouchers (issue #327) as pure functions: the problems of a voucher and its TT133 journal entry.
//   phiếu thu   (cash_receipt): Dr 111x  total, Cr each line
//   phiếu chi   (cash_payment): Dr each line,   Cr 111x total
//   giấy báo Có (bank_credit):  Dr 112x  total, Cr each line
//   giấy báo Nợ (bank_debit):   Dr each line,   Cr 112x total
// A line settles a customer's debt (131), a vendor's (331), an expense (6422), an advance (141) and so on; lines on 131
// and 331 name the voucher's party, so receivables and payables per party (sổ chi tiết 131, 331) follow the payments.
import {
  cashRootOf,
  isInflow,
  isInternationalRegime,
  levelOneAccount,
  needsParty,
  type AccountingRegime,
  type CashVoucherProposal,
  type VoucherFxSettlement,
  type VoucherLine,
  type VoucherProposalLine,
  type VoucherType,
} from '@ludy/kernel-contract';
import { money, sum, toMoney, type JournalLineDraft } from '@ludy/l10n-vn';
import { accountFor } from './account-map.ts';
import { FX_GAIN_ACCOUNT } from './foreign-currency.ts';

export const isFxGainAccount = (account: string | null | undefined): boolean =>
  account === FX_GAIN_ACCOUNT || account === accountFor('us_gaap', 'fx_gain');

export const VOUCHER_SOURCE = 'finance.cash_voucher';

// The voucher's name in Vietnamese, for titles, memos and messages.
export const VOUCHER_LABELS: Record<VoucherType, string> = {
  cash_receipt: 'Phiếu thu',
  cash_payment: 'Phiếu chi',
  bank_credit: 'Giấy báo Có',
  bank_debit: 'Giấy báo Nợ',
};

export type VoucherProblem =
  // The cash or bank account is not 111 (cash vouchers) or 112 (bank vouchers), or under it.
  | 'CASH_ACCOUNT_TYPE'
  // A line posts to the voucher's own cash or bank account.
  | 'LINE_IS_CASH_ACCOUNT'
  // A line settles 131 or 331 and the voucher names no party.
  | 'PARTY_REQUIRED'
  // A foreign-currency settlement line must post to 131 (inflow) or 331 (outflow).
  | 'FX_SETTLEMENT_ACCOUNT'
  // The total does not fit the money columns.
  | 'TOTAL_TOO_LARGE';

// At most 15 integer digits, so the total fits numeric(20, 4) with room to spare.
const MAX_TOTAL = '999999999999999';

export function voucherTotal(lines: readonly Pick<VoucherLine, 'amount'>[]): string {
  return toMoney(sum(lines.map((l) => l.amount)));
}

// The problems of a voucher, in a fixed order, before any account is looked up.
export function voucherProblems(
  voucher: {
    type: VoucherType;
    cashAccount: string;
    partyId: string | null;
    lines: ReadonlyArray<VoucherLine & { fxSettlement?: unknown }>;
  },
  regime?: AccountingRegime,
): VoucherProblem[] {
  const problems: VoucherProblem[] = [];
  const intl = regime !== undefined && isInternationalRegime(regime);
  const expectedCash = cashRootOf(voucher.type, regime);
  const cashOk = intl
    ? voucher.cashAccount === expectedCash || voucher.cashAccount.startsWith(`${expectedCash}.`)
    : levelOneAccount(voucher.cashAccount) === expectedCash;
  if (!cashOk) problems.push('CASH_ACCOUNT_TYPE');
  if (voucher.lines.some((l) => l.account === voucher.cashAccount)) problems.push('LINE_IS_CASH_ACCOUNT');
  if (voucher.partyId === null && voucher.lines.some((l) => needsParty(l.account, regime))) problems.push('PARTY_REQUIRED');
  const expectedFxRoot = intl
    ? accountFor(regime, isInflow(voucher.type) ? 'accounts_receivable' : 'accounts_payable')
    : isInflow(voucher.type)
      ? '131'
      : '331';
  if (
    voucher.lines.some(
      (l) =>
        l.fxSettlement !== undefined &&
        (intl ? l.account !== expectedFxRoot : levelOneAccount(l.account) !== expectedFxRoot),
    )
  ) {
    problems.push('FX_SETTLEMENT_ACCOUNT');
  }
  if (money(voucherTotal(voucher.lines)).greaterThan(MAX_TOTAL)) problems.push('TOTAL_TOO_LARGE');
  return problems;
}

// The voucher's line memo: its own, or the voucher's reason.
function lineMemo(line: VoucherLine, description: string): string {
  return line.memo?.trim() || description;
}

function fxDiffMemo(fx: VoucherFxSettlement): string {
  const kind = isFxGainAccount(fx.fxDiffAccount) ? 'Lãi chênh lệch tỷ giá' : 'Lỗ chênh lệch tỷ giá';
  return `${kind} HĐ ${fx.invoiceSeries}/${fx.invoiceNumber} (${fx.currency} ${fx.foreignAmount}, tỷ giá ${fx.settlementRate} vs ${fx.bookRate})`.slice(0, 300);
}

export interface VoucherJournalEntryLine extends JournalLineDraft {
  isFxDiff?: boolean;
  isFeeLine?: boolean;
  voucherLineNo?: number;
}

// The journal of a voucher, keeping track of auto-generated 515/635 FX difference lines and net-of-fee bank
// settlement expense lines so party_id stays null on P&L lines.
export function buildVoucherJournalEntries(
  voucher: Pick<CashVoucherProposal, 'type' | 'cashAccount' | 'lines' | 'description' | 'feeSettlement'>,
): VoucherJournalEntryLine[] {
  const total = voucherTotal(voucher.lines);
  const cash = { accountCode: voucher.cashAccount, memo: voucher.description };
  const inflow = isInflow(voucher.type);
  if (voucher.feeSettlement && voucher.lines.length === 1) {
    const fee = voucher.feeSettlement;
    const only = voucher.lines[0]!;
    const feeMemo = `Phí ngân hàng / cổng thanh toán`.slice(0, 300);
    const controlMemo = lineMemo(only, voucher.description);
    const lines: Array<Omit<VoucherJournalEntryLine, 'lineNo'>> = inflow
      ? [
          { ...cash, debit: total, credit: '0' },
          { accountCode: fee.feeAccount, debit: toMoney(money(fee.feeAmount)), credit: '0', memo: feeMemo, isFeeLine: true, voucherLineNo: 1 },
          { accountCode: only.account, debit: '0', credit: toMoney(money(fee.invoiceOpenAmount)), memo: controlMemo, voucherLineNo: 1 },
        ]
      : [
          { accountCode: only.account, debit: toMoney(money(fee.invoiceOpenAmount)), credit: '0', memo: controlMemo, voucherLineNo: 1 },
          { accountCode: fee.feeAccount, debit: toMoney(money(fee.feeAmount)), credit: '0', memo: feeMemo, isFeeLine: true, voucherLineNo: 1 },
          { ...cash, debit: '0', credit: total },
        ];
    return lines.map((l, i) => ({ lineNo: i + 1, ...l }));
  }
  const lineEntries = (line: VoucherProposalLine, idx: number): Array<Omit<VoucherJournalEntryLine, 'lineNo'>> => {
    const voucherLineNo = idx + 1;
    const fx = line.fxSettlement;
    if (!fx) {
      const amount = toMoney(money(line.amount));
      return [{ accountCode: line.account, debit: inflow ? '0' : amount, credit: inflow ? amount : '0', memo: lineMemo(line, voucher.description), voucherLineNo }];
    }
    const out: Array<Omit<VoucherJournalEntryLine, 'lineNo'>> = [
      {
        accountCode: line.account,
        debit: inflow ? '0' : fx.bookVnd,
        credit: inflow ? fx.bookVnd : '0',
        memo: lineMemo(line, voucher.description),
        voucherLineNo,
      },
    ];
    if (fx.fxDiffAccount && money(fx.fxDiffVnd).greaterThan(0)) {
      const isGain = isFxGainAccount(fx.fxDiffAccount);
      out.push({
        accountCode: fx.fxDiffAccount,
        debit: isGain ? '0' : fx.fxDiffVnd,
        credit: isGain ? fx.fxDiffVnd : '0',
        memo: fxDiffMemo(fx),
        isFxDiff: true,
        voucherLineNo,
      });
    }
    return out;
  };
  const lines: Array<Omit<VoucherJournalEntryLine, 'lineNo'>> = inflow
    ? [{ ...cash, debit: total, credit: '0' }, ...voucher.lines.flatMap(lineEntries)]
    : [...voucher.lines.flatMap(lineEntries), { ...cash, debit: '0', credit: total }];
  return lines.map((l, i) => ({ lineNo: i + 1, ...l }));
}

// The journal of a voucher. The cash or bank line carries the total; each voucher line is its own journal line, in the
// order entered, so a voucher settling two invoices of one vendor shows both. Money in is written debit first (the
// cash line), money out debit first too (the lines, then the cash line), as accountants write them.
export function buildVoucherJournal(voucher: Pick<CashVoucherProposal, 'type' | 'cashAccount' | 'lines' | 'description' | 'feeSettlement'>): JournalLineDraft[] {
  return buildVoucherJournalEntries(voucher).map(({ isFxDiff: _isFxDiff, isFeeLine: _isFeeLine, voucherLineNo: _voucherLineNo, ...line }) => line);
}

// The journal entry's description: the voucher's code and reason, and the party when there is one.
export function voucherEntryDescription(code: string, voucher: { description: string; party: { name: string } | null }): string {
  const party = voucher.party ? ` (${voucher.party.name})` : '';
  return `${code} ${voucher.description}${party}`.slice(0, 500);
}

// The proposal title the Inbox shows: "Phiếu chi 1.500.000 đ: Trả tiền hàng (Công ty ABC)". For VND, the integer part is
// grouped by dots; for non-VND currencies, thousands use commas and decimals use dots (so "1,234 KWD" and "1.234 KWD" stay distinct).
export function voucherTitle(
  voucher: Pick<CashVoucherProposal, 'type' | 'total' | 'description'> & { party: { name: string } | null },
  bookCurrency = 'VND',
): string {
  const currency = bookCurrency.trim().toUpperCase();
  const [intPart = '0', decPart] = voucher.total.split('.');
  const thousandsSep = currency === 'VND' ? '.' : ',';
  const groupedInt = intPart.replace(/\B(?=(\d{3})+(?!\d))/g, thousandsSep);
  const amount = decPart !== undefined ? `${groupedInt}.${decPart}` : groupedInt;
  const unit = currency === 'VND' ? 'đ' : currency;
  const party = voucher.party ? ` (${voucher.party.name})` : '';
  return `${VOUCHER_LABELS[voucher.type]} ${amount} ${unit}: ${voucher.description}${party}`.slice(0, 300);
}
