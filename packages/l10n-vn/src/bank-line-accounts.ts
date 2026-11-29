// SPDX-License-Identifier: AGPL-3.0-only
// The accounts a bank statement line with no party and no invoice may be booked to, and the built-in keyword list that points a line's words at one of them (#5421). Used by finance.bank.account_suggestion:
// the options are this list intersected with the chart the entity keeps its books under on the line's date, and a suggestion (the keyword's, or a model's pick from the options) is only ever one of them.
//
// The lists are a starting point, not a ruling: no accountant has confirmed them (the owner's decision of 2026-11-21 is to research the public rules and record what is uncertain, and #5421's design was approved on
// that footing). Each line below says what it rests on and which ones are not certain. A person approves every voucher; a suggestion only fills in the account of the form's one line, and the posting checks the
// account again (assertUsableAccounts, voucherProblems).
//
// What differs between the two charts (the repo's own note in accounting.ts, read from Circular 99/2025/TT-BTC, Appendix II): TT133's 6421 and 6422 are selling and administration expenses by FUNCTION; TT99
// splits 641 and 642 by NATURE (its 6421 and 6422 are staff and materials of administration), so the outside services of administration are 6427 and the other cash expenses 6428, and selling's outside services
// are 6417 and 6418. So the two regimes get two lists, and a TT133 code is never offered to a TT99 entity.
import { normalizeRuleText } from './accounting.ts';

export type BankLineDirection = 'in' | 'out';
export type BankLineRegime = 'tt133' | 'tt99';

// The most options one line is offered: the model's key list is A to L.
export const BANK_LINE_OPTIONS_MAX = 12;

// The account codes a line may be booked to, by regime and direction. Money out debits the account, money in credits it.
//  - 6422 / 6427 (administration, outside services), 6421 / 6417 and 6418 (selling), 6428 (other cash expenses): where a small business books bank fees, rent, utilities and services. [uncertain: whether bank fees
//    go to administration or to 635 is a firm's choice; both are offered]
//  - 635: financial expenses, loan interest paid. [fairly sure for interest; bank fees under 635 are uncertain]
//  - 811: other expenses (penalties, fines). [fairly sure]
//  - 242: prepaid expenses (rent or insurance paid ahead). [fairly sure]
//  - 3331 (TT133) and 33311 (TT99): VAT payable, a payment to the budget debits it. TT99 keeps output VAT in 33311, so the payment goes there. [uncertain: the chart intersection drops a code the chart lacks]
//  - 3334 and 3335: corporate and personal income tax payable, a payment debits it. [fairly sure, same in both charts]
//  - 515: financial income (deposit interest received) and 711: other income (a refund, a one-off receipt), money in. [fairly sure]
// Left out on purpose: 131 and 331 (a party's balance, so the invoice path), 111 and 112 (the cash side of the voucher), 334 and 338x (payroll and insurance have their own match), 511 and 3387 (revenue
// without an invoice is for a person to think about), anything an org added as a sub-account.
export const BANK_LINE_ACCOUNT_CODES: Readonly<Record<BankLineRegime, Readonly<Record<BankLineDirection, readonly string[]>>>> = {
  tt133: { out: ['6422', '6421', '635', '811', '242', '3331', '3334', '3335'], in: ['515', '711'] },
  tt99: { out: ['6427', '6428', '6417', '6418', '635', '811', '242', '33311', '3334', '3335'], in: ['515', '711'] },
};

export function bankLineAccountCodes(regime: BankLineRegime, direction: BankLineDirection): readonly string[] {
  return BANK_LINE_ACCOUNT_CODES[regime][direction].slice(0, BANK_LINE_OPTIONS_MAX);
}

interface KeywordRule {
  // A short name of the rule, for tests and logs; never shown.
  rule: string;
  direction: BankLineDirection;
  // Whole phrases of the line's normalized text (lower case, no marks, letters and digits only): a phrase matches only between word boundaries, so "lai vay" is not found in "dai lai vay".
  phrases: readonly string[];
  // The code per regime; the rule is skipped for a regime that has none.
  codes: Readonly<Partial<Record<BankLineRegime, string>>>;
}

// The built-in list, most specific first (the first rule that matches wins). A rule names a code only when its words are plain bank texts; "thue" alone is never a phrase (rent or tax).
const KEYWORD_RULES: readonly KeywordRule[] = [
  { rule: 'vat_paid', direction: 'out', phrases: ['nop thue gtgt', 'thue gtgt', 'nop thue vat'], codes: { tt133: '3331', tt99: '33311' } },
  { rule: 'cit_paid', direction: 'out', phrases: ['nop thue tndn', 'thue tndn'], codes: { tt133: '3334', tt99: '3334' } },
  { rule: 'pit_paid', direction: 'out', phrases: ['nop thue tncn', 'thue tncn'], codes: { tt133: '3335', tt99: '3335' } },
  { rule: 'loan_interest', direction: 'out', phrases: ['lai vay', 'tra lai vay', 'lai tien vay', 'tra lai tien vay'], codes: { tt133: '635', tt99: '635' } },
  {
    rule: 'bank_fee',
    direction: 'out',
    phrases: ['phi ngan hang', 'phi dich vu ngan hang', 'phi duy tri tai khoan', 'phi quan ly tai khoan', 'phi chuyen khoan', 'phi chuyen tien', 'phi sms', 'phi sms banking'],
    codes: { tt133: '6422', tt99: '6427' },
  },
  {
    rule: 'utilities',
    direction: 'out',
    phrases: ['tien dien', 'tien nuoc', 'cuoc internet', 'cuoc dien thoai', 'cuoc vien thong', 'tien thue van phong', 'tien thue mat bang', 'phi quan ly toa nha'],
    codes: { tt133: '6422', tt99: '6427' },
  },
  { rule: 'deposit_interest', direction: 'in', phrases: ['lai tien gui', 'tra lai tien gui', 'lai kkh', 'lai nhap goc'], codes: { tt133: '515', tt99: '515' } },
];

/** The account a line's words point at, or null: the first built-in rule of the direction whose phrase the line contains between word boundaries. The caller checks the code against the chart's options. */
export function bankLineKeywordAccount(description: string, direction: BankLineDirection, regime: BankLineRegime): { code: string; rule: string } | null {
  const text = ` ${normalizeRuleText(description)} `;
  for (const rule of KEYWORD_RULES) {
    if (rule.direction !== direction) continue;
    const code = rule.codes[regime];
    if (code === undefined) continue;
    if (rule.phrases.some((phrase) => text.includes(` ${phrase} `))) return { code, rule: rule.rule };
  }
  return null;
}
