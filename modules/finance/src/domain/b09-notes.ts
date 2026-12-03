// SPDX-License-Identifier: AGPL-3.0-only
// DRAFT: TT133 (Circular 133/2016/TT-BTC) B09-DNN Notes worksheet (Thuyet minh bao cao tai chinh), computed from
// posted journal balances and turnover for concrete ledger accounts:
// - Cash and bank (111, 112)
// - Receivables by party (131)
// - Inventories (152..156, plus 151/157 when non-zero)
// - Fixed assets (211 cost, 2141..2143 accumulated depreciation, and net book value)
// - Payables by party (331)
// - Owner's equity and retained earnings (411*, 421*, plus unclosed result on 5..9 when non-zero)
// Pending partner accountant confirmation (#61) on B09-DNN layout and narrative notes kept in HTKK (issue #967).
import { money, type DecimalValue, type Money } from '@ludy/l10n-vn';
import { canonical, parseDecimal } from './money.ts';

export interface B09RawRow {
  accountCode: string;
  partyId: string | null;
  debit: Money;
  credit: Money;
}

export interface B09PartyInfo {
  name: string;
  taxCode: string | null;
}

export interface B09AccountLine {
  accountCode: string;
  label: string;
  opening: Money;
  increase: Money;
  decrease: Money;
  closing: Money;
}

export interface B09PartyLine {
  partyId: string | null;
  partyName: string | null;
  partyTaxCode: string | null;
  openingDebit: Money;
  openingCredit: Money;
  debit: Money;
  credit: Money;
  closingDebit: Money;
  closingCredit: Money;
}

export interface B09FixedAssetSummary {
  cost: B09AccountLine;
  accumulatedDepreciation: B09AccountLine;
  netBookValue: { opening: Money; closing: Money };
}

export interface B09NotesReport {
  cash: {
    rows: B09AccountLine[];
    total: { opening: Money; increase: Money; decrease: Money; closing: Money };
  };
  receivables: {
    rows: B09PartyLine[];
    total: { openingDebit: Money; openingCredit: Money; debit: Money; credit: Money; closingDebit: Money; closingCredit: Money };
  };
  inventories: {
    rows: B09AccountLine[];
    total: { opening: Money; increase: Money; decrease: Money; closing: Money };
  };
  fixedAssets: B09FixedAssetSummary;
  payables: {
    rows: B09PartyLine[];
    total: { openingDebit: Money; openingCredit: Money; debit: Money; credit: Money; closingDebit: Money; closingCredit: Money };
  };
  equity: {
    rows: B09AccountLine[];
    total: { opening: Money; increase: Money; decrease: Money; closing: Money };
  };
}

interface Movement {
  openingDebit: DecimalValue;
  openingCredit: DecimalValue;
  debit: DecimalValue;
  credit: DecimalValue;
}

const emptyMovement = (): Movement => ({
  openingDebit: money(0),
  openingCredit: money(0),
  debit: money(0),
  credit: money(0),
});

function addMovement(map: Map<string, Movement>, key: string, openingDebit: DecimalValue, openingCredit: DecimalValue, debit: DecimalValue, credit: DecimalValue): void {
  const cur = map.get(key) ?? emptyMovement();
  cur.openingDebit = cur.openingDebit.plus(openingDebit);
  cur.openingCredit = cur.openingCredit.plus(openingCredit);
  cur.debit = cur.debit.plus(debit);
  cur.credit = cur.credit.plus(credit);
  map.set(key, cur);
}

function summarizeDebitAccount(code: string, label: string, m: Movement): B09AccountLine {
  const opening = m.openingDebit.minus(m.openingCredit);
  const closing = opening.plus(m.debit).minus(m.credit);
  return {
    accountCode: code,
    label,
    opening: canonical(opening),
    increase: canonical(m.debit),
    decrease: canonical(m.credit),
    closing: canonical(closing),
  };
}

function summarizeCreditAccount(code: string, label: string, m: Movement): B09AccountLine {
  const opening = m.openingCredit.minus(m.openingDebit);
  const closing = opening.plus(m.credit).minus(m.debit);
  return {
    accountCode: code,
    label,
    opening: canonical(opening),
    increase: canonical(m.credit),
    decrease: canonical(m.debit),
    closing: canonical(closing),
  };
}

function sumAccountLines(rows: ReadonlyArray<B09AccountLine>): { opening: Money; increase: Money; decrease: Money; closing: Money } {
  let opening = money(0);
  let increase = money(0);
  let decrease = money(0);
  let closing = money(0);
  for (const r of rows) {
    opening = opening.plus(parseDecimal(r.opening));
    increase = increase.plus(parseDecimal(r.increase));
    decrease = decrease.plus(parseDecimal(r.decrease));
    closing = closing.plus(parseDecimal(r.closing));
  }
  return {
    opening: canonical(opening),
    increase: canonical(increase),
    decrease: canonical(decrease),
    closing: canonical(closing),
  };
}

function hasAnyMovement(m: Movement): boolean {
  return !m.openingDebit.isZero() || !m.openingCredit.isZero() || !m.debit.isZero() || !m.credit.isZero();
}

function collectByPrefix(
  opening: ReadonlyArray<B09RawRow>,
  movements: ReadonlyArray<B09RawRow>,
  prefixes: ReadonlyArray<string>,
  exclude: ReadonlyArray<string> = [],
): Movement {
  const result = emptyMovement();
  const matches = (code: string) => prefixes.some((p) => code.startsWith(p)) && !exclude.some((p) => code.startsWith(p));
  for (const r of opening) {
    if (!matches(r.accountCode)) continue;
    result.openingDebit = result.openingDebit.plus(parseDecimal(r.debit));
    result.openingCredit = result.openingCredit.plus(parseDecimal(r.credit));
  }
  for (const r of movements) {
    if (!matches(r.accountCode)) continue;
    result.debit = result.debit.plus(parseDecimal(r.debit));
    result.credit = result.credit.plus(parseDecimal(r.credit));
  }
  return result;
}

function buildPartySection(
  prefix: string,
  opening: ReadonlyArray<B09RawRow>,
  movements: ReadonlyArray<B09RawRow>,
  parties: ReadonlyMap<string, B09PartyInfo>,
): { rows: B09PartyLine[]; total: { openingDebit: Money; openingCredit: Money; debit: Money; credit: Money; closingDebit: Money; closingCredit: Money } } {
  const byParty = new Map<string, Movement>();
  const keyOf = (partyId: string | null) => partyId ?? '';
  for (const r of opening) {
    if (!r.accountCode.startsWith(prefix)) continue;
    addMovement(byParty, keyOf(r.partyId), parseDecimal(r.debit), parseDecimal(r.credit), money(0), money(0));
  }
  for (const r of movements) {
    if (!r.accountCode.startsWith(prefix)) continue;
    addMovement(byParty, keyOf(r.partyId), money(0), money(0), parseDecimal(r.debit), parseDecimal(r.credit));
  }

  const rows: B09PartyLine[] = [];
  let totOpenD = money(0);
  let totOpenC = money(0);
  let totD = money(0);
  let totC = money(0);
  let totCloseD = money(0);
  let totCloseC = money(0);

  for (const [key, m] of byParty) {
    const openNet = m.openingDebit.minus(m.openingCredit);
    const openD = openNet.greaterThan(0) ? openNet : money(0);
    const openC = openNet.lessThan(0) ? openNet.negated() : money(0);
    const closeNet = openNet.plus(m.debit).minus(m.credit);
    const closeD = closeNet.greaterThan(0) ? closeNet : money(0);
    const closeC = closeNet.lessThan(0) ? closeNet.negated() : money(0);
    if (openD.isZero() && openC.isZero() && m.debit.isZero() && m.credit.isZero()) continue;
    const partyId = key === '' ? null : key;
    const info = partyId ? parties.get(partyId) : undefined;
    rows.push({
      partyId,
      partyName: info?.name ?? null,
      partyTaxCode: info?.taxCode ?? null,
      openingDebit: canonical(openD),
      openingCredit: canonical(openC),
      debit: canonical(m.debit),
      credit: canonical(m.credit),
      closingDebit: canonical(closeD),
      closingCredit: canonical(closeC),
    });
    totOpenD = totOpenD.plus(openD);
    totOpenC = totOpenC.plus(openC);
    totD = totD.plus(m.debit);
    totC = totC.plus(m.credit);
    totCloseD = totCloseD.plus(closeD);
    totCloseC = totCloseC.plus(closeC);
  }

  rows.sort((a, b) => (a.partyName ?? '').localeCompare(b.partyName ?? ''));
  return {
    rows,
    total: {
      openingDebit: canonical(totOpenD),
      openingCredit: canonical(totOpenC),
      debit: canonical(totD),
      credit: canonical(totC),
      closingDebit: canonical(totCloseD),
      closingCredit: canonical(totCloseC),
    },
  };
}

const INVENTORY_STANDARD: ReadonlyArray<readonly [string, string, boolean]> = [
  ['151', 'Hàng mua đang đi trên đường', false],
  ['152', 'Nguyên liệu, vật liệu', true],
  ['153', 'Công cụ, dụng cụ', true],
  ['154', 'Chi phí sản xuất, kinh doanh dở dang', true],
  ['155', 'Thành phẩm', true],
  ['156', 'Hàng hóa', true],
  ['157', 'Hàng gửi đi bán', false],
];

const EQUITY_SPECS: ReadonlyArray<readonly [string, string, readonly string[], readonly string[], boolean]> = [
  ['4111', 'Vốn góp của chủ sở hữu', ['4111'], [], true],
  ['4112', 'Thặng dư vốn cổ phần', ['4112'], [], false],
  ['4118', 'Vốn khác của chủ sở hữu', ['4118'], [], false],
  ['411', 'Vốn đầu tư của chủ sở hữu (khác)', ['411'], ['4111', '4112', '4118'], false],
  ['4211', 'Lợi nhuận sau thuế chưa phân phối năm trước', ['4211'], [], true],
  ['4212', 'Lợi nhuận sau thuế chưa phân phối năm nay', ['4212'], [], true],
  ['421', 'Lợi nhuận chưa phân phối (khác)', ['421'], ['4211', '4212'], false],
];

/**
 * Builds the DRAFT TT133 B09-DNN Notes worksheet from opening (< from) and period ([from, to]) ledger rows.
 */
export function buildB09Notes(input: {
  opening: ReadonlyArray<B09RawRow>;
  movements: ReadonlyArray<B09RawRow>;
  parties: ReadonlyMap<string, B09PartyInfo>;
}): B09NotesReport {
  const { opening, movements, parties } = input;

  const cashRows: B09AccountLine[] = [
    summarizeDebitAccount('111', 'Tiền mặt', collectByPrefix(opening, movements, ['111'])),
    summarizeDebitAccount('112', 'Tiền gửi ngân hàng', collectByPrefix(opening, movements, ['112'])),
  ];

  const invRows: B09AccountLine[] = [];
  for (const [code, label, always] of INVENTORY_STANDARD) {
    const m = collectByPrefix(opening, movements, [code]);
    if (always || hasAnyMovement(m)) {
      invRows.push(summarizeDebitAccount(code, label, m));
    }
  }

  const faCost = summarizeDebitAccount('211', 'Nguyên giá tài sản cố định', collectByPrefix(opening, movements, ['211']));
  // Include top-level 214 (some assets post depreciation directly to 214) as well as 2141..2143, excluding 2147 (investment property).
  const faAccum = summarizeCreditAccount('214', 'Giá trị hao mòn lũy kế TSCĐ', collectByPrefix(opening, movements, ['214'], ['2147']));
  const faOpenNbv = parseDecimal(faCost.opening).minus(parseDecimal(faAccum.opening));
  const faCloseNbv = parseDecimal(faCost.closing).minus(parseDecimal(faAccum.closing));

  const eqRows: B09AccountLine[] = [];
  for (const [code, label, prefixes, exclude, always] of EQUITY_SPECS) {
    const m = collectByPrefix(opening, movements, prefixes, exclude);
    if (always || hasAnyMovement(m)) {
      eqRows.push(summarizeCreditAccount(code, label, m));
    }
  }
  // Net unclosed P&L (5..9): compute net opening/closing balances rather than raw turnover so year-end closing
  // transfers through 911 into 4212 never double-count equity increase/decrease.
  const unclosedOpen = collectByPrefix(opening, [], ['5', '6', '7', '8', '911']);
  const unclosedAct = collectByPrefix([], movements, ['5', '6', '7', '8', '911']);
  const unclosedOpenNet = unclosedOpen.openingCredit.minus(unclosedOpen.openingDebit);
  const unclosedCloseNet = unclosedOpenNet.plus(unclosedAct.credit).minus(unclosedAct.debit);
  if (!unclosedOpenNet.isZero() || !unclosedCloseNet.isZero()) {
    const delta = unclosedCloseNet.minus(unclosedOpenNet);
    eqRows.push({
      accountCode: '5-9',
      label: 'Kết quả hoạt động kinh doanh chưa kết chuyển (TK 5 đến 9)',
      opening: canonical(unclosedOpenNet),
      increase: delta.greaterThan(0) ? canonical(delta) : '0',
      decrease: delta.lessThan(0) ? canonical(delta.negated()) : '0',
      closing: canonical(unclosedCloseNet),
    });
  }

  return {
    cash: { rows: cashRows, total: sumAccountLines(cashRows) },
    receivables: buildPartySection('131', opening, movements, parties),
    inventories: { rows: invRows, total: sumAccountLines(invRows) },
    fixedAssets: {
      cost: faCost,
      accumulatedDepreciation: faAccum,
      netBookValue: { opening: canonical(faOpenNbv), closing: canonical(faCloseNbv) },
    },
    payables: buildPartySection('331', opening, movements, parties),
    equity: { rows: eqRows, total: sumAccountLines(eqRows) },
  };
}
