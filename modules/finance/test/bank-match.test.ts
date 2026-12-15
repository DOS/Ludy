// Who a bank statement line paid or was paid by (#326, stage 2a): the reasons in order (tax code, invoice number with
// the amount, name without its legal form, open balance), a tie leaving the choice to the user, and the text helpers.
import { describe, expect, it } from 'vitest';
import {
  INTERNAL_TRANSFER_MAX_DAYS,
  SUM_MAX,
  SUM_POOL,
  detectCashBankTransfer,
  detectInternalTransferPairs,
  hasInvoiceSum,
  matchLine,
  nameKey,
  numbersIn,
  prepareMatchParties,
  taxCodesIn,
  type InternalTransferLine,
  type MatchBalance,
  type MatchInvoice,
  type MatchParty,
} from '../src/index.ts';

const P1 = '00000000-0000-7000-8000-000000000001';
const P2 = '00000000-0000-7000-8000-000000000002';
const P3 = '00000000-0000-7000-8000-000000000003';

const parties: MatchParty[] = [
  { id: P1, name: 'Công ty TNHH Thương mại Hòa Bình', taxCode: '0101234564' },
  { id: P2, name: 'CÔNG TY CỔ PHẦN AN PHÚ', taxCode: '0309876546' },
  { id: P3, name: 'Công ty TNHH Thành Công', taxCode: null },
];

const line = (description: string, amount = '1500000') => ({ description, amount });

describe('matchLine', () => {
  it('names the party of a payment reminder whose transfer note the text holds, before any other reason (#6709)', () => {
    // P2's tax code is written too, but the reminder's note is the strongest reason, and a party keeps the first reason it is found by.
    const match = matchLine(line('LNABCD2345 MST 0309876546'), parties, [], [], [], [], undefined, [P1]);
    expect(match.suggested).toEqual({ partyId: P1, reason: 'reminder' });
    expect(match.candidates).toEqual([
      { partyId: P1, reason: 'reminder' },
      { partyId: P2, reason: 'tax_code' },
    ]);
    // The same party also named by its tax code is listed once, with the reminder reason.
    expect(matchLine(line('LNABCD2345 0101234564'), parties, [], [], [], [], undefined, [P1]).candidates).toEqual([{ partyId: P1, reason: 'reminder' }]);
    // Two reminders' notes on one line, for two parties, choose nobody and list both.
    const both = matchLine(line('LNABCD2345 LNEFGH6789'), parties, [], [], [], [], undefined, [P1, P2]);
    expect(both.suggested).toBeNull();
    expect(both.candidates.map((c) => [c.partyId, c.reason])).toEqual([[P1, 'reminder'], [P2, 'reminder']]);
    // A party the org does not have is not named, and without a reminder the text is read as before.
    expect(matchLine(line('LNABCD2345'), parties, [], [], [], [], undefined, ['00000000-0000-7000-8000-0000000000ff']).suggested).toBeNull();
    expect(matchLine(line('CK MST 0309876546'), parties, [], []).suggested).toEqual({ partyId: P2, reason: 'tax_code' });
  });

  it('takes the tax code written in the description first', () => {
    const match = matchLine(line('CK MST 0309876546 THUONG MAI HOA BINH'), parties, [], []);
    expect(match.suggested).toEqual({ partyId: P2, reason: 'tax_code' });
    // The name is a weaker reason: listed, not chosen.
    expect(match.candidates).toEqual([
      { partyId: P2, reason: 'tax_code' },
      { partyId: P1, reason: 'name' },
    ]);
  });

  it('reads a branch tax code and ignores digits that only contain a tax code', () => {
    expect(taxCodesIn('MST 0101234564-001; ref 20101234564 and 0309876546')).toEqual(['0101234564-001', '0309876546']);
    // A dash and other than three digits make a reference, not a tax code.
    expect(taxCodesIn('ma GD 0101234564-12, 0309876546-1234')).toEqual([]);
    const branch: MatchParty[] = [{ id: P1, name: 'Chi nhánh Hòa Bình', taxCode: '0101234564-001' }];
    expect(matchLine(line('TT MST 0101234564 - 001'), branch, [], []).suggested).toEqual({ partyId: P1, reason: 'tax_code' });
    expect(matchLine(line('ref 20101234564'), parties, [], []).suggested).toBeNull();
  });

  it('finds an invoice of the amount by its number, with or without leading zeros', () => {
    const invoices: MatchInvoice[] = [
      { partyId: P3, series: 'C26TAA', number: '00000123', total: '1500000' },
      { partyId: P2, series: 'C26TBB', number: '124', total: '1500000' },
    ];
    expect(numbersIn('TT HD so 0000123, HĐ124')).toEqual(new Set(['123', '124']));
    const match = matchLine(line('THANH TOAN HD 123'), parties, invoices, []);
    expect(match.suggested).toEqual({ partyId: P3, reason: 'invoice', invoice: { series: 'C26TAA', number: '00000123' } });
    // The number alone is not enough: the invoice must be for the line's amount.
    expect(matchLine(line('THANH TOAN HD 123', '1400000'), parties, invoices, []).suggested).toBeNull();
  });

  it('finds a name without its legal form, written apart or run together, and never a name of legal words only', () => {
    expect(nameKey('Công ty TNHH Thương mại Hòa Bình')).toEqual(['thuong', 'mai', 'hoa', 'binh']);
    expect(nameKey('CÔNG TY CỔ PHẦN AN PHÚ')).toEqual(['an', 'phu']);
    expect(nameKey('Công ty TNHH Thành Công')).toEqual(['thanh', 'cong']);
    expect(nameKey('Công ty TNHH')).toBeNull();
    expect(nameKey('ABC Trading Co., Ltd')).toEqual(['abc', 'trading']);
    expect(matchLine(line('CONG TY TNHH THUONG MAI HOA BINH CHUYEN TIEN'), parties, [], []).suggested).toEqual({ partyId: P1, reason: 'name' });
    expect(matchLine(line('THUONGMAIHOABINH chuyen khoan'), parties, [], []).suggested).toEqual({ partyId: P1, reason: 'name' });
    // "AN PHU" needs to stand as words: run together it is too short to count.
    expect(matchLine(line('ANPHU TT'), parties, [], []).suggested).toBeNull();
    expect(matchLine(line('KHACH HANG AN PHU TT'), parties, [], []).suggested).toEqual({ partyId: P2, reason: 'name' });
    // A word of another name does not count: "THANH" alone is not "Thành Công".
    expect(matchLine(line('NGUYEN VAN THANH chuyen tien'), parties, [], []).suggested).toBeNull();
  });

  it('falls back to a party whose open balance equals the amount', () => {
    const balances: MatchBalance[] = [
      { partyId: P1, balance: '1500000.00' },
      { partyId: P2, balance: '900000' },
    ];
    expect(matchLine(line('CK den tu TK 1234567890'), parties, [], balances).suggested).toEqual({ partyId: P1, reason: 'balance' });
    // The sign of the line does not matter: the module passes the balances of the line's side.
    expect(matchLine(line('CK', '-1500000'), parties, [], balances).suggested).toEqual({ partyId: P1, reason: 'balance' });
  });

  it('chooses nobody when two parties share the strongest reason, and lists them', () => {
    const balances: MatchBalance[] = [
      { partyId: P1, balance: '1500000' },
      { partyId: P2, balance: '1500000' },
    ];
    const match = matchLine(line('CK'), parties, [], balances);
    expect(match.suggested).toBeNull();
    expect(match.candidates.map((c) => c.partyId)).toEqual([P1, P2]);
    // A stronger reason for one of them decides.
    expect(matchLine(line('CK THUONG MAI HOA BINH'), parties, [], balances).suggested).toEqual({ partyId: P1, reason: 'name' });
  });

  it('adds the parties a learned rule points at, between the invoice and the name, and leaves two on one key without a suggestion (#2402)', () => {
    // Only the rule points at P3: nothing in the text names it.
    expect(matchLine(line('CK NGUYEN VAN LAN'), parties, [], [], [P3])).toEqual({
      suggested: { partyId: P3, reason: 'learned' },
      candidates: [{ partyId: P3, reason: 'learned' }],
      confidenceTier: 'medium',
      confidenceScore: '0.78',
      confidenceReasons: ['bank_match_learned'],
    });
    // A tax code in the text is stronger than a rule; a name is weaker.
    expect(matchLine(line('CK MST 0309876546 NGUYEN VAN LAN'), parties, [], [], [P3]).suggested).toEqual({ partyId: P2, reason: 'tax_code' });
    expect(matchLine(line('CK THUONG MAI HOA BINH'), parties, [], [], [P3]).suggested).toEqual({ partyId: P3, reason: 'learned' });
    // Two parties on one key: both are listed, none is chosen. A party a rule names that the org does not have is ignored.
    const two = matchLine(line('CK NGUYEN VAN LAN'), parties, [], [], [P1, P3, '00000000-0000-7000-8000-000000000009']);
    expect(two.suggested).toBeNull();
    expect(two.candidates.map((c) => [c.partyId, c.reason])).toEqual([[P1, 'learned'], [P3, 'learned']]);
  });

  it('adds the party a counterparty account rule points at, below the tax code and the invoice and above the learned words, when one party holds it (#2402)', () => {
    expect(matchLine(line('CK KHONG RO'), parties, [], [], [], [P3])).toEqual({
      suggested: { partyId: P3, reason: 'account' },
      candidates: [{ partyId: P3, reason: 'account' }],
      confidenceTier: 'medium',
      confidenceScore: '0.79',
      confidenceReasons: ['bank_match_learned'],
    });
    // A tax code in the text is stronger; the learned words are weaker.
    expect(matchLine(line('CK MST 0309876546'), parties, [], [], [P1], [P3]).suggested).toEqual({ partyId: P2, reason: 'tax_code' });
    // The invoice the text names stays the party's reason, whatever the account rule says: the line keeps its clean path.
    const invoices: MatchInvoice[] = [{ partyId: P3, series: 'C26', number: '123', total: '1500000' }];
    expect(matchLine(line('TT HD 0000123'), parties, invoices, [], [], [P3]).candidates).toEqual([{ partyId: P3, reason: 'invoice', invoice: { series: 'C26', number: '123' } }]);
    // An account rule pointing at another party never outranks the invoice named in the text.
    expect(matchLine(line('TT HD 0000123'), parties, invoices, [], [], [P1]).suggested).toEqual({ partyId: P3, reason: 'invoice', invoice: { series: 'C26', number: '123' } });
    const both = matchLine(line('CK NGUYEN VAN LAN'), parties, [], [], [P1], [P3]);
    expect(both.suggested).toEqual({ partyId: P3, reason: 'account' });
    expect(both.candidates.map((c) => [c.partyId, c.reason])).toEqual([[P3, 'account'], [P1, 'learned']]);
    // Two parties on one account (a settlement account): it points at none of them, and a tax code line keeps its single candidate.
    expect(matchLine(line('CK'), parties, [], [], [], [P1, P3])).toEqual({
      suggested: null,
      candidates: [],
      confidenceTier: 'low',
      confidenceScore: '0.00',
      confidenceReasons: ['bank_match_none'],
    });
    expect(matchLine(line('CK MST 0309876546'), parties, [], [], [], [P1, P3]).candidates).toEqual([{ partyId: P2, reason: 'tax_code' }]);
  });

  describe('the two weakest reasons (#6649)', () => {
    const inv = (partyId: string, number: string, total: string): MatchInvoice => ({ partyId, series: 'C26', number, total });
    // Customer P1 has three open invoices of 2.2, 3.3 and 5.5 million, oldest first.
    const open = (invoices: MatchInvoice[], complete = true) => ({ invoices, complete });
    const P1_OPEN = [inv(P1, '1', '2200000'), inv(P1, '2', '3300000'), inv(P1, '3', '5500000')];

    // Which invoices are open (the balance laid over the invoices newest first, whole invoices only) is decided by the database read; apps/kernel/test/finance-bank-match-amount.db.test.ts covers it.

    it('finds two to four of the oldest invoices that add up to the amount, and nothing from one invoice', () => {
      const amount = (n: string) => n;
      expect(hasInvoiceSum(['2200000', '3300000', '5500000'], amount('5500000'))).toBe(true);
      expect(hasInvoiceSum(['2200000', '3300000'], amount('5500000'))).toBe(true);
      // One invoice of the amount is the other reason; a sum needs at least two.
      expect(hasInvoiceSum(['5500000'], amount('5500000'))).toBe(false);
      expect(hasInvoiceSum(['2200000', '3300000'], amount('4400000'))).toBe(false);
      // Four may add up, five may not.
      expect(hasInvoiceSum(['1', '2', '3', '4'], amount('10'))).toBe(true);
      expect(SUM_MAX).toBe(4);
      expect(hasInvoiceSum(['1', '1', '1', '1', '1'], amount('5'))).toBe(false);
      // Only the first SUM_POOL are tried.
      const long = [...Array.from({ length: SUM_POOL }, () => '7'), '3', '4'];
      expect(hasInvoiceSum(long, amount('7'))).toBe(false);
      expect(hasInvoiceSum(long, amount('14'))).toBe(true);
      // Amounts with decimals add exactly.
      expect(hasInvoiceSum(['0.1', '0.2'], amount('0.3'))).toBe(true);
    });

    it('suggests the party of the one open invoice of the amount, though no number is written', () => {
      const match = matchLine(line('A chuyen tien', '5500000'), parties, [], [], [], [], open([inv(P1, '3', '5500000'), inv(P2, '9', '1000000')]));
      expect(match.suggested).toEqual({ partyId: P1, reason: 'invoice_amount', invoice: { series: 'C26', number: '3' } });
      // Two open invoices of the amount (of two parties, or of one) leave no such suggestion.
      const two = matchLine(line('CK', '5500000'), parties, [], [], [], [], open([inv(P1, '3', '5500000'), inv(P2, '9', '5500000')]));
      expect(two.suggested).toBeNull();
      expect(two.candidates).toEqual([]);
      expect(matchLine(line('CK', '5500000'), parties, [], [], [], [], open([inv(P1, '3', '5500000'), inv(P1, '4', '5500000')])).suggested).toBeNull();
      // An invoice of another amount does not count.
      expect(matchLine(line('CK', '5400000'), parties, [], [], [], [], open([inv(P1, '3', '5500000')])).suggested).toBeNull();
    });

    it('suggests the party whose oldest open invoices add up to the amount, and not one whose invoices cannot', () => {
      const match = matchLine(line('A chuyen tien', '5500000'), parties, [], [], [], [], open([...P1_OPEN.slice(0, 2), inv(P2, '9', '1000000')]));
      expect(match.suggested).toEqual({ partyId: P1, reason: 'invoices_sum' });
      expect(match.candidates).toEqual([{ partyId: P1, reason: 'invoices_sum' }]);
      expect(matchLine(line('CK', '6000000'), parties, [], [], [], [], open(P1_OPEN)).suggested).toBeNull();
      // Two parties that both add up: both are listed, none is chosen.
      const shared = matchLine(line('CK', '5500000'), parties, [], [], [], [], open([...P1_OPEN.slice(0, 2), inv(P2, '7', '2500000'), inv(P2, '8', '3000000')]));
      expect(shared.suggested).toBeNull();
      expect(shared.candidates.map((c) => [c.partyId, c.reason])).toEqual([[P1, 'invoices_sum'], [P2, 'invoices_sum']]);
    });

    it('ranks them below every other reason, and gives nothing when the read is incomplete or was not made', () => {
      const pool = open([inv(P1, '3', '5500000')]);
      // The balance, a name or the invoice the text names is stronger.
      expect(matchLine(line('CK', '5500000'), parties, [], [{ partyId: P2, balance: '5500000' }], [], [], pool).suggested).toEqual({ partyId: P2, reason: 'balance' });
      expect(matchLine(line('CK AN PHU', '5500000'), parties, [], [], [], [], pool).suggested).toEqual({ partyId: P2, reason: 'name' });
      expect(matchLine(line('TT HD 3', '5500000'), parties, [inv(P1, '3', '5500000')], [], [], [], pool).suggested).toEqual({ partyId: P1, reason: 'invoice', invoice: { series: 'C26', number: '3' } });
      // A party appears once, under its strongest reason.
      expect(matchLine(line('CK', '5500000'), parties, [], [{ partyId: P1, balance: '5500000' }], [], [], pool).candidates).toEqual([{ partyId: P1, reason: 'balance' }]);
      // A bound hit by the read means another party might hold an invoice too: nothing is suggested from it.
      expect(matchLine(line('CK', '5500000'), parties, [], [], [], [], open([inv(P1, '3', '5500000')], false))).toEqual({
        suggested: null,
        candidates: [],
        confidenceTier: 'low',
        confidenceScore: '0.00',
        confidenceReasons: ['bank_match_none'],
      });
      expect(matchLine(line('CK', '5500000'), parties, [], [], [], [], undefined)).toEqual({
        suggested: null,
        candidates: [],
        confidenceTier: 'low',
        confidenceScore: '0.00',
        confidenceReasons: ['bank_match_none'],
      });
    });
  });

  it('lists each party once, under its strongest reason, and ignores parties it was not given', () => {
    const invoices: MatchInvoice[] = [{ partyId: '00000000-0000-7000-8000-000000000009', series: 'X', number: '7', total: '1500000' }];
    const match = matchLine(line('MST 0101234564 HOA BINH HD 7'), parties, invoices, [{ partyId: P1, balance: '1500000' }]);
    expect(match.candidates).toEqual([{ partyId: P1, reason: 'tax_code' }]);
  });

  it('produces identical results when using precomputed prepareMatchParties across fixtures (#8170)', () => {
    const fixtureParties: MatchParty[] = [
      ...parties,
      { id: '00000000-0000-7000-8000-000000000004', name: 'Chi nhánh Hòa Bình', taxCode: '0101234564-001' },
      { id: '00000000-0000-7000-8000-000000000005', name: 'ABC Trading Co., Ltd', taxCode: ' 0309876546 ' },
    ];
    const prepared = prepareMatchParties(fixtureParties);
    const invoices: MatchInvoice[] = [
      { partyId: P3, series: 'C26TAA', number: '00000123', total: '1500000' },
      { partyId: P2, series: 'C26TBB', number: '124', total: '2500000' },
    ];
    const balances: MatchBalance[] = [
      { partyId: P1, balance: '1500000' },
      { partyId: P2, balance: '2500000' },
    ];
    const open = { invoices: [{ partyId: P1, series: 'C26', number: '3', total: '5500000' }], complete: true };
    const cases: Array<{
      line: { description: string; amount: string };
      invoices: MatchInvoice[];
      balances: MatchBalance[];
      learned?: string[];
      accounts?: string[];
      open?: typeof open;
      reminded?: string[];
    }> = [
      { line: line('LNABCD2345 MST 0309876546'), invoices: [], balances: [], reminded: [P1] },
      { line: line('CK MST 0101234564 va 0309876546'), invoices: [], balances: [] },
      { line: line('TT MST 0101234564 - 001'), invoices: [], balances: [] },
      { line: line('THANH TOAN HD 123'), invoices, balances: [] },
      { line: line('THUONGMAIHOABINH chuyen khoan'), invoices: [], balances: [] },
      { line: line('KHACH HANG AN PHU TT'), invoices: [], balances: [] },
      { line: line('ABC TRADING chuyen tien'), invoices: [], balances: [] },
      { line: line('CK KHONG RO'), invoices: [], balances: [], learned: [P3], accounts: [P1] },
      { line: line('CK', '1500000'), invoices: [], balances },
      { line: line('A chuyen tien', '5500000'), invoices: [], balances: [], open },
    ];
    for (const c of cases) {
      const legacy = matchLine(c.line, fixtureParties, c.invoices, c.balances, c.learned, c.accounts, c.open, c.reminded);
      const precomputed = matchLine(c.line, prepared, c.invoices, c.balances, c.learned, c.accounts, c.open, c.reminded);
      expect(precomputed).toEqual(legacy);
    }
  });

  it('attaches deterministic 3-tier confidence scores and reasons (#8838)', () => {
    const invoices: MatchInvoice[] = [{ partyId: P3, series: 'C26TAA', number: '00000123', total: '1500000' }];

    // Unique exact tax_code / invoice / reminder matches under 20M VND -> high.
    const byTaxCode = matchLine(line('CK MST 0309876546'), parties, [], []);
    expect(byTaxCode.confidenceTier).toBe('high');
    expect(byTaxCode.confidenceScore).toBe('0.94');
    expect(byTaxCode.confidenceReasons).toEqual(['bank_match_strong']);

    const byInvoice = matchLine(line('THANH TOAN HD 123'), parties, invoices, []);
    expect(byInvoice.confidenceTier).toBe('high');
    expect(byInvoice.confidenceScore).toBe('0.94');
    expect(byInvoice.confidenceReasons).toEqual(['bank_match_strong']);

    // Heuristic / learned reasons (account, learned, name, balance) -> medium.
    expect(matchLine(line('CK KHONG RO'), parties, [], [], [], [P3]).confidenceTier).toBe('medium');
    expect(matchLine(line('CK KHONG RO'), parties, [], [], [P3], []).confidenceTier).toBe('medium');
    expect(matchLine(line('KHACH HANG AN PHU TT'), parties, [], []).confidenceTier).toBe('medium');
    expect(matchLine(line('CK'), parties, [], [{ partyId: P1, balance: '1500000' }]).confidenceTier).toBe('medium');

    // Ambiguous line flag or tied candidates -> low.
    const flaggedAmbiguous = matchLine({ description: 'CK MST 0309876546', amount: '1500000', ambiguous: true }, parties, [], []);
    expect(flaggedAmbiguous.confidenceTier).toBe('low');
    expect(flaggedAmbiguous.confidenceReasons).toContain('bank_match_ambiguous');

    const tiedTaxCodes = matchLine(line('CK MST 0101234564 va 0309876546'), parties, [], []);
    expect(tiedTaxCodes.suggested).toBeNull();
    expect(tiedTaxCodes.confidenceTier).toBe('low');
    expect(tiedTaxCodes.confidenceReasons).toContain('bank_match_ambiguous');
    expect(tiedTaxCodes.confidenceReasons).not.toContain('bank_match_strong');

    // High value (>= 20M VND) caps strong matches to medium.
    const highValue = matchLine(line('CK MST 0309876546', '20000000'), parties, [], []);
    expect(highValue.confidenceTier).toBe('medium');
    expect(highValue.confidenceReasons).toContain('high_value_amount');
  });
});

describe('internal bank transfers and cash deposit/withdrawal (#6764)', () => {
  const ENT_A = '00000000-0000-7000-8000-0000000000a1';
  const ENT_B = '00000000-0000-7000-8000-0000000000b2';
  const L1 = '00000000-0000-7000-8000-000000000101';
  const L2 = '00000000-0000-7000-8000-000000000102';
  const L3 = '00000000-0000-7000-8000-000000000103';
  const L4 = '00000000-0000-7000-8000-000000000104';

  const tx = (
    id: string,
    bankAccount: string,
    date: string,
    amount: string,
    legalEntityId = ENT_A,
    description = 'Chuyen khoan noi bo',
  ): InternalTransferLine => ({
    id,
    bankAccount,
    legalEntityId,
    date,
    description,
    amount,
  });

  it('detects exact-amount opposite-sign pairs across different bank accounts of the same entity within 2 days', () => {
    expect(INTERNAL_TRANSFER_MAX_DAYS).toBe(2);
    const outVcb = tx(L1, '1121.VCB', '2026-10-05', '-50000000');
    const inTcbSameDay = tx(L2, '1121.TCB', '2026-10-05', '50000000.00');
    const inAcbTwoDays = tx(L3, '1121.ACB', '2026-10-07', '50000000');
    const inBidvThreeDays = tx(L4, '1121.BIDV', '2026-10-08', '50000000');

    const pairs = detectInternalTransferPairs(outVcb, [outVcb, inBidvThreeDays, inAcbTwoDays, inTcbSameDay]);
    expect(pairs.map((p) => [p.counterLineId, p.counterBankAccount, p.daysApart, p.amount])).toEqual([
      [L2, '1121.TCB', 0, '50000000'],
      [L3, '1121.ACB', 2, '50000000'],
    ]);
  });

  it('excludes same bank account, same sign, different amount, zero amount, and different legal entity', () => {
    const outVcb = tx(L1, '1121.VCB', '2026-10-05', '-50000000', ENT_A);
    const sameAccount = tx(L2, '1121.VCB', '2026-10-05', '50000000', ENT_A);
    const sameSign = tx(L3, '1121.TCB', '2026-10-05', '-50000000', ENT_A);
    const diffAmount = tx(L4, '1121.TCB', '2026-10-05', '50000001', ENT_A);
    const otherEntity = tx('00000000-0000-7000-8000-000000000105', '1121.TCB', '2026-10-05', '50000000', ENT_B);

    expect(detectInternalTransferPairs(outVcb, [sameAccount, sameSign, diffAmount, otherEntity])).toEqual([]);
    expect(detectInternalTransferPairs(tx(L1, '1121.VCB', '2026-10-05', '0'), [tx(L2, '1121.TCB', '2026-10-05', '0')])).toEqual([]);
  });

  it('detects cash deposit (111 -> 112) and cash withdrawal (112 -> 111) on single lines', () => {
    expect(detectCashBankTransfer({ description: 'Nộp tiền mặt vào tài khoản công ty', amount: '15000000' })).toEqual({
      kind: 'cash_deposit',
      counterAccountRoot: '111',
    });
    expect(detectCashBankTransfer({ description: 'Rút tiền mặt về quỹ tiền mặt', amount: '-8000000' })).toEqual({
      kind: 'cash_withdrawal',
      counterAccountRoot: '111',
    });
    expect(detectCashBankTransfer({ description: 'RUT ATM 5000000', amount: '-5000000' })).toEqual({
      kind: 'cash_withdrawal',
      counterAccountRoot: '111',
    });
    // Wrong direction or unrelated description returns null.
    expect(detectCashBankTransfer({ description: 'Nộp tiền mặt', amount: '-15000000' })).toBeNull();
    expect(detectCashBankTransfer({ description: 'Rút tiền mặt', amount: '8000000' })).toBeNull();
    expect(detectCashBankTransfer({ description: 'Thanh toán tiền điện tháng 10', amount: '-1200000' })).toBeNull();
  });
});
