// Opening balances (issue #320), as pure functions: a trial balance at a date, read from the Excel template, checked
// row by row and as a whole, and turned into the lines of one opening entry. The command (../opening-balance.ts)
// supplies the chart of accounts and the facts of the ledger; it never posts what this refuses.
// Amounts are whole VND (no decimals), parsed with decimal.js, never JS numbers.
import { isInternationalRegime, type AccountingRegime, type OpeningBalanceImport, type OpeningBalancePreview, type OpeningEntryError, type OpeningRowError } from '@ludy/kernel-contract';
import { Decimal, parseTaxCode, type DecimalValue, type Money } from '@ludy/l10n-vn';
import { accountFor } from './account-map.ts';
import { parseStatementDate } from './bank-statement.ts';
import { AMOUNT_LIMIT, canonical, checkAmount, minorUnits, MoneyError } from './money.ts';

export const OPENING_BALANCE_SOURCE = 'finance.opening_balance';
const OPENING_BALANCE_CURRENCY = 'VND';

// An account of the org's chart, as the check needs it.
export interface OpeningChartAccount {
  code: string;
  name: string;
  active: boolean;
}

export interface LedgerFacts {
  // The opening entry in force (not reversed), if any.
  openingEntry: { id: string; entryDate: string } | null;
  // The earliest entry that is not an opening entry or the reversal of one.
  firstEntryDate: string | null;
}

// The customer or vendor of a 131 or 331 row (#689): found or created by tax code, or by name when it has none.
export interface OpeningParty {
  taxCode: string | null;
  name: string;
}

export interface OpeningLine {
  lineNo: number;
  accountCode: string;
  debit: Money;
  credit: Money;
  party: OpeningParty | null;
}

// One open invoice hanging on a 131 or 331 opening line (#6905), saved into ludy_finance.opening_invoice when posted.
export interface OpeningInvoiceItem {
  lineNo: number;
  invoiceNumber: string;
  issueDate: string;
  dueDate: string | null;
  amount: Money;
}

// Receivables and payables, with their sub-accounts: the accounts a party balance is kept on, as the ledger's
// per-party report and the bank suggestions read them.
const PARTY_ACCOUNTS = ['131', '331'];
export const isPartyAccount = (code: string, regime?: AccountingRegime): boolean => {
  if (regime && isInternationalRegime(regime)) {
    const ar = accountFor(regime, 'accounts_receivable');
    const ap = accountFor(regime, 'accounts_payable');
    return code === ar || code.startsWith(`${ar}.`) || code === ap || code.startsWith(`${ap}.`);
  }
  return PARTY_ACCOUNTS.some((root) => code.startsWith(root));
};
export const isReceivableOpeningAccount = (code: string, regime?: AccountingRegime): boolean => {
  if (regime && isInternationalRegime(regime)) {
    const ar = accountFor(regime, 'accounts_receivable');
    return code === ar || code.startsWith(`${ar}.`);
  }
  return code.startsWith('131');
};

type PartyRead = { party: OpeningParty | null; taxCode: string | null; name: string | null; error: 'PARTY_TAX_CODE_INVALID' | null };

// The party cells of a row: none when both are empty. A tax code is normalized like an invoice's; a name alone
// stands for a party without one.
function readParty(row: OpeningBalanceImport['rows'][number]): PartyRead {
  const rawCode = row.partyTaxCode?.trim() ?? '';
  const name = row.partyName?.trim().replace(/\s+/g, ' ') ?? '';
  if (rawCode === '' && name === '') return { party: null, taxCode: null, name: null, error: null };
  if (rawCode === '') return { party: { taxCode: null, name }, taxCode: null, name, error: null };
  const parsed = parseTaxCode(rawCode);
  if (!parsed) return { party: null, taxCode: rawCode, name: name || null, error: 'PARTY_TAX_CODE_INVALID' };
  return { party: { taxCode: parsed.normalized, name }, taxCode: parsed.normalized, name: name || null, error: null };
}

// Two rows name the same party when their tax codes match, or, without one, their names do (case aside).
const partyKey = (party: OpeningParty | null) => (party === null ? '' : party.taxCode ? `t:${party.taxCode}` : `n:${party.name.toLocaleLowerCase('vi')}`);

export interface OpeningCheck {
  preview: OpeningBalancePreview;
  lines: OpeningLine[];
  invoices: OpeningInvoiceItem[];
}

// A plain decimal, optionally with an exponent: the value of a number cell (Excel writes 1E+16 for large ones) or a
// text cell after normalizeAmountText. The exponent is bounded, so the parse stays cheap.
const PLAIN = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d{1,4})?$/;

export type AmountResult = { ok: true; value: Money } | { ok: false; error: Extract<OpeningRowError, `AMOUNT_${string}`> };

// One amount cell: empty is zero; otherwise a non-negative amount within the book currency's minor-unit scale that fits an amount column.
export function parseOpeningAmount(raw: string, bookCurrency: string = OPENING_BALANCE_CURRENCY): AmountResult {
  const currency = bookCurrency.trim().toUpperCase();
  const units = minorUnits(currency);
  const text = raw.trim();
  if (text === '') return { ok: true, value: '0' };
  if (!PLAIN.test(text)) return { ok: false, error: 'AMOUNT_INVALID' };
  const value: DecimalValue = new Decimal(text);
  if (value.isZero()) return { ok: true, value: '0' };
  if (value.isNegative()) return { ok: false, error: 'AMOUNT_NEGATIVE' };
  // Size before scale, so a huge exponent is never expanded into digits.
  if (value.greaterThanOrEqualTo(AMOUNT_LIMIT)) return { ok: false, error: 'AMOUNT_TOO_LARGE' };
  if (value.decimalPlaces() > units) return { ok: false, error: 'AMOUNT_FRACTION' };
  try {
    return { ok: true, value: checkAmount(canonical(value), currency) };
  } catch (error) {
    if (!(error instanceof MoneyError)) throw error;
    return { ok: false, error: error.code === 'AMOUNT_OVERFLOW' ? 'AMOUNT_TOO_LARGE' : 'AMOUNT_INVALID' };
  }
}

const zero = () => new Decimal(0);

// Checks a trial balance and builds the opening entry's lines, in row order: one line per side with an amount, so an
// account with both a debit and a credit balance (receivables from some customers, advances from others) keeps both.
// A 131 or 331 party may repeat across rows when every repeated row carries an invoice number and issue date (#6905):
// those rows are aggregated into one journal line per (accountCode, party) and emitted as opening invoices.
// A row with no amount on either side and no invoice cells is skipped without further checks (headings, accounts with no balance).
export function checkOpeningBalance(
  input: OpeningBalanceImport,
  chart: ReadonlyMap<string, OpeningChartAccount>,
  ledger: LedgerFacts,
  bookCurrency: string = OPENING_BALANCE_CURRENCY,
  regime?: AccountingRegime,
): OpeningCheck {
  const rows = input.rows.map((row) => {
    const code = row.accountCode.trim();
    const debit = parseOpeningAmount(row.debit, bookCurrency);
    const credit = parseOpeningAmount(row.credit, bookCurrency);
    const errors: OpeningRowError[] = [];
    if (!debit.ok) errors.push(debit.error);
    if (!credit.ok && !errors.includes(credit.error)) errors.push(credit.error);
    const rawInvoiceNumber = row.invoiceNumber?.trim() ?? '';
    const rawIssueDate = row.issueDate?.trim() ?? '';
    const rawDueDate = row.dueDate?.trim() ?? '';
    const hasInvoice = rawInvoiceNumber !== '' || rawIssueDate !== '' || rawDueDate !== '';
    const parsedIssueDate = rawIssueDate !== '' ? parseStatementDate(rawIssueDate) : null;
    const parsedDueDate = rawDueDate !== '' ? parseStatementDate(rawDueDate) : null;
    const zeroAmounts = errors.length === 0 && debit.ok && credit.ok && debit.value === '0' && credit.value === '0';
    const skipped = zeroAmounts && !hasInvoice;
    const account = chart.get(code);
    const party = readParty(row);
    if (!skipped) {
      if (code === '') errors.push('ACCOUNT_MISSING');
      else if (!account) errors.push('ACCOUNT_UNKNOWN');
      else if (!account.active) errors.push('ACCOUNT_INACTIVE');
      if (party.error) errors.push(party.error);
      if ((party.party || party.error) && code !== '' && !isPartyAccount(code, regime)) errors.push('PARTY_NOT_ALLOWED');
      if (hasInvoice) {
        if (zeroAmounts) errors.push('INVOICE_AMOUNT_REQUIRED');
        if (code !== '' && !isPartyAccount(code, regime)) errors.push('INVOICE_NOT_ALLOWED');
        else if (!party.party && !party.error) errors.push('INVOICE_PARTY_REQUIRED');
        if (code !== '' && isPartyAccount(code, regime) && debit.ok && credit.ok && !zeroAmounts) {
          const isReceivable = isReceivableOpeningAccount(code, regime);
          if (isReceivable && credit.value !== '0') errors.push('INVOICE_WRONG_SIDE');
          else if (!isReceivable && debit.value !== '0') errors.push('INVOICE_WRONG_SIDE');
        }
        if (rawInvoiceNumber === '' || rawInvoiceNumber.length > 50) errors.push('INVOICE_NUMBER_REQUIRED');
        if (rawIssueDate === '') errors.push('INVOICE_ISSUE_DATE_REQUIRED');
        else if (parsedIssueDate === null) errors.push('INVOICE_DATE_INVALID');
        else if (parsedIssueDate > input.asOf) errors.push('INVOICE_ISSUE_AFTER_OPENING');
        if (rawDueDate !== '') {
          if (parsedDueDate === null) {
            if (!errors.includes('INVOICE_DATE_INVALID')) errors.push('INVOICE_DATE_INVALID');
          } else if (parsedIssueDate !== null && parsedDueDate < parsedIssueDate) {
            errors.push('INVOICE_DUE_BEFORE_ISSUE');
          }
        }
      }
    }
    return {
      rowNo: row.rowNo,
      accountCode: code,
      accountName: account?.name ?? row.accountName.trim(),
      debit: debit.ok ? debit.value : null,
      credit: credit.ok ? credit.value : null,
      partyTaxCode: party.taxCode,
      partyName: party.name,
      invoiceNumber: rawInvoiceNumber || null,
      issueDate: parsedIssueDate ?? (rawIssueDate || null),
      dueDate: parsedDueDate ?? (rawDueDate || null),
      party: party.party,
      hasInvoice,
      rawInvoiceNumber,
      rawIssueDate,
      parsedIssueDate,
      parsedDueDate,
      skipped,
      errors,
    };
  });

  // The same account on two rows is ambiguous (a typo, or a sum split by hand): every such row is flagged. A
  // receivable or payable may take one row per party (#689), plus one without a party (the unallocated rest), or
  // multiple rows for one party when EVERY repeated row carries an invoice number and issue date (#6905).
  const key = (row: (typeof rows)[number]) => `${row.accountCode}|${partyKey(row.party)}`;
  const groups = new Map<string, Array<(typeof rows)[number]>>();
  for (const row of rows) {
    if (row.skipped || row.accountCode === '') continue;
    const k = key(row);
    const list = groups.get(k);
    if (list) list.push(row);
    else groups.set(k, [row]);
  }
  for (const group of groups.values()) {
    if (group.length <= 1) continue;
    const first = group[0]!;
    const allHaveInvoice = isPartyAccount(first.accountCode, regime) && first.party !== null && group.every((r) => r.rawInvoiceNumber !== '' && r.rawIssueDate !== '');
    if (!allHaveInvoice) {
      for (const row of group) row.errors.push('ACCOUNT_DUPLICATE');
      continue;
    }
    const invoiceCounts = new Map<string, number>();
    for (const row of group) {
      const invKey = row.rawInvoiceNumber.toLocaleLowerCase('vi');
      invoiceCounts.set(invKey, (invoiceCounts.get(invKey) ?? 0) + 1);
    }
    for (const row of group) {
      if ((invoiceCounts.get(row.rawInvoiceNumber.toLocaleLowerCase('vi')) ?? 0) > 1) row.errors.push('INVOICE_DUPLICATE');
    }
    const isReceivable = isReceivableOpeningAccount(first.accountCode, regime);
    let groupTotal = zero();
    for (const row of group) {
      const amt = isReceivable ? row.debit : row.credit;
      if (amt !== null) groupTotal = groupTotal.plus(amt);
    }
    if (groupTotal.greaterThanOrEqualTo(AMOUNT_LIMIT)) {
      for (const row of group) {
        if (!row.errors.includes('AMOUNT_TOO_LARGE')) row.errors.push('AMOUNT_TOO_LARGE');
      }
    }
  }

  let debitTotal = zero();
  let creditTotal = zero();
  for (const row of rows) {
    if (row.debit !== null) debitTotal = debitTotal.plus(row.debit);
    if (row.credit !== null) creditTotal = creditTotal.plus(row.credit);
  }

  const errors: OpeningEntryError[] = [];
  if (rows.every((r) => r.skipped)) errors.push('NO_BALANCES');
  else if (!debitTotal.equals(creditTotal)) errors.push('UNBALANCED');
  if (ledger.openingEntry) errors.push('OPENING_EXISTS');
  // Both are YYYY-MM-DD, so string order is date order. The opening balances are as at the end of asOf, so every
  // other entry must come on a later day.
  if (ledger.firstEntryDate !== null && ledger.firstEntryDate <= input.asOf) errors.push('AFTER_ENTRIES');

  const ok = errors.length === 0 && rows.every((r) => r.errors.length === 0);
  const lines: OpeningLine[] = [];
  const invoices: OpeningInvoiceItem[] = [];
  if (ok) {
    const emittedGroups = new Set<string>();
    for (const row of rows) {
      if (row.skipped || row.debit === null || row.credit === null) continue;
      if (row.hasInvoice) {
        const k = key(row);
        if (emittedGroups.has(k)) continue;
        emittedGroups.add(k);
        const group = groups.get(k) ?? [row];
        const isReceivable = isReceivableOpeningAccount(row.accountCode, regime);
        let groupTotal = zero();
        for (const g of group) groupTotal = groupTotal.plus((isReceivable ? g.debit : g.credit) ?? '0');
        const firstParty = group[0]?.party ?? row.party;
        const mergedParty: OpeningParty | null = firstParty
          ? { taxCode: firstParty.taxCode, name: group.find((g) => g.party?.name)?.party?.name ?? firstParty.name }
          : null;
        const lineNo = lines.length + 1;
        lines.push({
          lineNo,
          accountCode: row.accountCode,
          debit: isReceivable ? canonical(groupTotal) : '0',
          credit: isReceivable ? '0' : canonical(groupTotal),
          party: mergedParty,
        });
        for (const g of group) {
          if (g.parsedIssueDate !== null) {
            invoices.push({
              lineNo,
              invoiceNumber: g.rawInvoiceNumber,
              issueDate: g.parsedIssueDate,
              dueDate: g.parsedDueDate,
              amount: (isReceivable ? g.debit : g.credit) ?? '0',
            });
          }
        }
      } else {
        if (row.debit !== '0') lines.push({ lineNo: lines.length + 1, accountCode: row.accountCode, debit: row.debit, credit: '0', party: row.party });
        if (row.credit !== '0') lines.push({ lineNo: lines.length + 1, accountCode: row.accountCode, debit: '0', credit: row.credit, party: row.party });
      }
    }
  }

  return {
    preview: {
      asOf: input.asOf,
      rows: rows.map(({ party: _p, hasInvoice: _h, rawInvoiceNumber: _rn, rawIssueDate: _ri, parsedIssueDate: _pi, parsedDueDate: _pd, ...row }) => row),
      totals: { debit: canonical(debitTotal), credit: canonical(creditTotal), difference: canonical(debitTotal.minus(creditTotal)) },
      errors,
      openingEntry: ledger.openingEntry,
      firstEntryDate: ledger.firstEntryDate,
      lines: lines.length,
      invoices: invoices.length,
      ok,
    },
    lines,
    invoices,
  };
}
