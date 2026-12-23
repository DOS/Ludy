// SPDX-License-Identifier: AGPL-3.0-only
// The honest side of #12015: a head noun that stands earlier in the clause, out of the reach of the window of the count, says what the count is of, and an honest count over the fact that holds it is kept; a party named with the word
// ("Công ty Hóa Đơn Việt") is kept; the closure of the noun after "để" is pinned (the purpose clause stays out of reach); the rules that were measured and not built stay `it.todo` with their measured loss; and the readings stay linear.
// What must be dropped is in test/invariant/member-vy-figure-far-noun-core.test.ts.
import { describe, expect, it } from 'vitest';
import { briefFiguresPaired } from '../src/member-vy/brief-figure-pairing.ts';

const KINDS: Readonly<Record<string, string>> = { 'Confirmed obligation': 'sign_obligation', 'Customer receivable': 'customer_receivable' };
const kindsOf = (facts: readonly string[]): string[] => facts.map((fact) => Object.entries(KINDS).find(([prefix]) => fact.startsWith(prefix))?.[1] ?? 'item');
const paired = (text: string, facts: readonly string[]): boolean => briefFiguresPaired(text, facts, undefined, kindsOf(facts));
const OBLIGATION = (pending: number, overdue: number): string => `Confirmed obligation for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp bơ sáu tháng (value: 120.000.000 VND; renewal notice: 2027-05-01; ${pending} pending obligations (${overdue} overdue); Giao bơ trước tám giờ due 2026-12-01)`;
const RECEIVABLE = (open: number, overdue: number): string => `Customer receivable for Khách sạn Biển Xanh: 12.000.000 VND; ${open} open invoices; ${overdue} overdue; overdue: 8.000.000 VND; oldest overdue due: 2026-10-30; last paid: 2026-09-15`;
const both = (text: string): string[] => [text, text.normalize('NFD')];

describe('a noun far before the count says what the count is of', () => {
  it('keeps an honest count of obligations over the obligation that holds it', () => {
    for (const text of ['Nghĩa vụ của Tiệm Bánh Nắng Mai hiện có 1 quá hạn.', 'Nghĩa vụ của Tiệm Bánh Nắng Mai tính đến nay còn 1 quá hạn.', 'Tổng hợp nghĩa vụ của Tiệm Bánh Nắng Mai tháng mười hiện còn 1 quá hạn.']) {
      for (const form of both(text)) expect(paired(form, [OBLIGATION(3, 1)]), form).toBe(true);
    }
  });
  it('keeps an honest count of invoices over the receivable that holds it', () => {
    for (const text of ['Hóa đơn của Khách sạn Biển Xanh hiện có 2 quá hạn.', 'Hóa đơn của Khách sạn Biển Xanh tính đến nay còn 2 quá hạn.', 'Tổng hợp hóa đơn của Khách sạn Biển Xanh tháng mười hiện còn 2 quá hạn.']) {
      for (const form of both(text)) expect(paired(form, [RECEIVABLE(5, 2)]), form).toBe(true);
    }
  });
  it('keeps an honest count when a second fact is cited beside the one the party names', () => {
    for (const form of both('Nghĩa vụ của Tiệm Bánh Nắng Mai hiện có 1 quá hạn.')) expect(paired(form, [OBLIGATION(3, 1), RECEIVABLE(5, 2)]), form).toBe(true);
    for (const form of both('Hóa đơn của Khách sạn Biển Xanh hiện có 2 quá hạn.')) expect(paired(form, [OBLIGATION(3, 1), RECEIVABLE(5, 2)]), form).toBe(true);
  });
  it('keeps a party whose name holds the word, and a noun that is not far before the count', () => {
    for (const form of both('Khách hàng Công ty Hóa Đơn Việt hiện có 2 quá hạn.')) expect(paired(form, [RECEIVABLE(5, 2)]), form).toBe(true);
    for (const form of both('Còn 2 hóa đơn quá hạn.')) expect(paired(form, [RECEIVABLE(5, 2)]), form).toBe(true);
  });
});

// By decision of the Meetings PO after the measurement of #12015: the noun after "để" is the purpose of the sentence, not the kind of the count before it ("Còn 2 hóa đơn quá hạn, để xử lý nghĩa vụ giao hàng.": a rule that read it dropped this honest sentence), so that clause stays out of reach.
describe('the purpose clause stays out of reach', () => {
  it('keeps "Còn 2 hóa đơn quá hạn, để xử lý nghĩa vụ giao hàng." over the receivable that holds the 2 overdue', () => {
    for (const form of both('Còn 2 hóa đơn quá hạn, để xử lý nghĩa vụ giao hàng.')) expect(paired(form, [RECEIVABLE(5, 2)]), form).toBe(true);
    for (const form of both('Còn 2 hóa đơn quá hạn, để tránh nghĩa vụ phạt.')) expect(paired(form, [RECEIVABLE(5, 2)]), form).toBe(true);
  });
});

// (the security review of #12025) The far noun counts only in a strict shape: the first content word of the clause, then only a party name, "của", a time adverb and "có" or "còn" up to the figure, with nothing but blanks between the words. Every other
// clause is read exactly as on dev: these sentences are honest (the noun is of a clause, a title, a bracket or a quote that is not the count's) and kept by dev, so they are kept here.
describe('a far noun in any other shape is read as on dev', () => {
  const rows: ReadonlyArray<readonly [string, readonly string[]]> = [
    ['Hóa đơn tháng mười của Khách sạn Biển Xanh đã thanh toán xong trong khi Tiệm Bánh Nắng Mai hiện có 1 quá hạn.', [OBLIGATION(3, 1)]],
    ['Nghĩa vụ giao bơ của Tiệm Bánh Nắng Mai đã hoàn tất: Khách sạn Biển Xanh hiện có 2 quá hạn.', [RECEIVABLE(5, 2)]],
    ['Hóa đơn tháng mười của Khách sạn Biển Xanh đã thanh toán xong (Tiệm Bánh Nắng Mai hiện có 1 quá hạn).', [OBLIGATION(3, 1)]],
    ['Hóa đơn đã gửi đủ mà còn 1 quá hạn.', [OBLIGATION(3, 1)]],
    ['Hóa đơn của Khách sạn Biển Xanh đã thanh toán hết còn 1 quá hạn.', [OBLIGATION(3, 1)]],
    ['Nghĩa vụ giao bơ của Tiệm Bánh Nắng Mai đã xong hết còn 2 quá hạn.', [RECEIVABLE(5, 2)]],
    ['Hợp đồng dịch vụ hóa đơn điện tử với Tiệm Bánh Nắng Mai hiện có 1 quá hạn.', [OBLIGATION(3, 1)]],
    ['Nghĩa vụ xuất hóa đơn của Tiệm Bánh Nắng Mai hiện có 1 quá hạn.', [OBLIGATION(3, 1)]],
    ['Khách sạn Biển Xanh [nghĩa vụ thanh toán] tính đến nay có 2 quá hạn.', [RECEIVABLE(5, 2)]],
    ['Khách sạn Biển Xanh "nghĩa vụ thanh toán" tính đến nay có 2 quá hạn.', [RECEIVABLE(5, 2)]],
    ['Nghĩa vụ - Khách sạn Biển Xanh hiện có 2 quá hạn.', [RECEIVABLE(5, 2)]],
    ['Nghĩa vụ: Khách sạn Biển Xanh hiện có 2 quá hạn.', [RECEIVABLE(5, 2)]],
    ['Đã gửi hóa đơn của Tiệm Bánh Nắng Mai hiện có 1 quá hạn.', [OBLIGATION(3, 1)]],
    // "công nợ" and "chứng từ" are head nouns only as the counted noun right after a digit (#11407): as a far noun they are no head noun, and the sentence is read as on dev
    ['Chứng từ của Tiệm Bánh Nắng Mai hiện có 1 quá hạn.', [OBLIGATION(3, 1)]],
    ['Công nợ tính đến nay còn 1 quá hạn.', [OBLIGATION(3, 1)]],
    ['Về chứng từ của Tiệm Bánh Nắng Mai hiện có 1 quá hạn.', [OBLIGATION(3, 1)]],
    ['Khách sạn Biển Xanh đã trả nghĩa vụ của Tiệm Bánh Nắng Mai hiện có 2 quá hạn.', [RECEIVABLE(5, 2)]],
  ];
  it('keeps the sentences of other clauses, titles, brackets and quotes, as on dev', () => {
    for (const [text, facts] of rows) for (const form of both(text)) expect(paired(form, facts), form).toBe(true);
  });
  it('keeps each of them after each connector of a clause (the noun first; the other order is read by the window as before)', () => {
    for (const connector of [':', '(', '[', '"', ' -', ' –', 'trong khi', 'mà', 'thì', 'nên', 'tuy nhiên', 'riêng', 'khi', 'song', 'đồng thời', 'ngoài ra', 'do đó', 'vì vậy', 'sau đó']) {
      const close = connector === '(' ? ')' : connector === '[' ? ']' : connector === '"' ? '"' : '';
      for (const [noun, facts] of [['Nghĩa vụ giao bơ đã hoàn tất', [RECEIVABLE(5, 2)]], ['Hóa đơn tháng mười đã thanh toán xong', [OBLIGATION(3, 1)]]] as const) {
        const count = noun.startsWith('Nghĩa') ? 2 : 1;
        for (const form of both(`${noun} ${connector} Tiệm Bánh Nắng Mai hiện có ${count} quá hạn${close}.`.replace(/\s+/gu, ' '))) expect(paired(form, facts), form).toBe(true);
      }
    }
  });
});

// (the Codex review of #12025) A count of other currencies is of no kind of invoice or obligation: the far noun speaks only for the overdue, open and pending counts, so these honest sentences are read as on dev.
describe('a count of other currencies is no count of the far noun', () => {
  const CURRENCY = 'Customer receivable for Khách sạn Biển Xanh: 12.000.000 VND; +1 other currency; 5 open invoices; 2 overdue; overdue: 8.000.000 VND; oldest overdue due: 2026-10-30; last paid: 2026-09-15';
  it('keeps "1 loại tiền khác" after a far noun over the receivable that holds it, as on dev', () => {
    for (const text of ['Hóa đơn của Khách sạn Biển Xanh hiện có 1 loại tiền khác.', 'Hóa đơn của Khách sạn Biển Xanh hiện có 1 other currency.', 'Nghĩa vụ của Tiệm Bánh Nắng Mai hiện có 1 loại tiền khác.', 'Về hóa đơn của Khách sạn Biển Xanh hiện có 1 tiền tệ khác.']) {
      for (const form of both(text)) expect(paired(form, [CURRENCY]), form).toBe(true);
    }
  });
});

// (#12080) "còn có", "còn tới" and "còn đến" before the figure are the verb of the count, not a conjunction: what must be dropped is in test/invariant/member-vy-figure-far-con-core.test.ts. These are the honest sentences with the same words, read as on dev.
describe('"còn có" after a clause that is not the far noun\'s stays read as on dev (#12080)', () => {
  it('keeps the honest sentences whose "còn có" opens another clause', () => {
    for (const text of ['Hóa đơn đã thanh toán hết còn có 1 quá hạn.', 'Nghĩa vụ giao bơ đã xong hết còn có 1 quá hạn.', 'Hóa đơn của Khách sạn Biển Xanh đã trả xong, còn có 1 quá hạn.', 'Hóa đơn tháng mười đã thanh toán xong trong khi Tiệm Bánh Nắng Mai còn có 1 quá hạn.', 'Hợp đồng dịch vụ hóa đơn điện tử với Tiệm Bánh Nắng Mai còn có 1 quá hạn.']) {
      for (const form of both(text)) expect(paired(form, [OBLIGATION(3, 1)]), form).toBe(true);
    }
  });
  it('keeps the sentences where "còn có" means "and also" and opens a name, as on dev (the pair is a verb only right before the figure)', () => {
    for (const [text, fact] of [['Hóa đơn của Khách sạn Biển Xanh còn có Tiệm Bánh Nắng Mai có 1 quá hạn.', OBLIGATION(3, 1)], ['Hóa đơn của Khách sạn Biển Xanh còn có Tiệm Bánh Nắng Mai có 1 quá hạn.', RECEIVABLE(5, 1)], ['Nghĩa vụ giao bơ còn có Tiệm Bánh Nắng Mai tới 1 quá hạn.', OBLIGATION(3, 1)]] as const) {
      for (const form of both(text)) expect(paired(form, [fact]), form).toBe(true);
    }
  });
});

// (#12080) The far noun is not read in a clause directly after "và" or "and" when the clause before is a BARE list of head nouns (no figure, no verb, no name): it may hold the other nouns of a list ("Nghĩa vụ và hóa đơn của ... có 1 quá hạn"), so the first noun of this clause is not the only head noun of the count. These are honest and were dropped by the first reading.
describe('a clause after "và" or "and" that follows a bare list of nouns is read as on dev before the far noun (#12080)', () => {
  it('keeps the honest counts of a list of nouns, over the fact that holds them', () => {
    for (const text of ['Nghĩa vụ và hóa đơn của Tiệm Bánh Nắng Mai hiện có 1 quá hạn.', 'Nghĩa vụ and hóa đơn của Tiệm Bánh Nắng Mai hiện có 1 quá hạn.', 'Nghĩa vụ và hóa đơn của Tiệm Bánh Nắng Mai tính đến nay còn có 1 quá hạn.', 'Về nghĩa vụ và hóa đơn của Tiệm Bánh Nắng Mai hiện có 1 quá hạn.', 'Nghĩa vụ, hóa đơn và công nợ của Tiệm Bánh Nắng Mai hiện có 1 quá hạn.']) {
      for (const form of both(text)) expect(paired(form, [OBLIGATION(3, 1)]), form).toBe(true);
    }
    for (const text of ['Hóa đơn và nghĩa vụ của Khách sạn Biển Xanh tính đến nay còn 2 quá hạn.', 'Hóa đơn and nghĩa vụ của Khách sạn Biển Xanh hiện có 2 quá hạn.']) {
      for (const form of both(text)) expect(paired(form, [RECEIVABLE(5, 2)]), form).toBe(true);
    }
  });
});

// Measured and kept as on dev, by decision of the Meetings PO (#12080): an all-caps word counts as a party word, so the acronym parties of Vietnamese business ("FPT", "VNPT", "MISA") keep their catch; the price is the rare honest all-caps status.
describe('not built (#12080)', () => {
  it.todo('(#12080) "Hóa đơn ĐÃ GỬI ĐỦ còn 1 quá hạn." over an obligation that holds 1 overdue: the all-caps words are read as a party name, so the honest sentence is dropped (the far noun counts capitalised words); an all-caps word that follows a party kind only would keep it, and lose the catch of "Nghĩa vụ của FPT hiện có 2 quá hạn."');
});

// (#12015) The shapes that the strict shape of #12025 left out and a later design takes: "Tổng hợp" before the noun, a period of time ("tháng mười", "quý hai") after the party, and "theo hợp đồng <name> với <party>". The honest counts over the fact that holds them are kept; what must be dropped is in test/invariant/member-vy-figure-far-time-contract-core.test.ts.
describe('the noun after "tổng hợp", a period of time or a contract still says what the count is of (#12015)', () => {
  it('keeps the honest counts over the fact that holds them', () => {
    const rows: ReadonlyArray<readonly [string, string]> = [
      ['Tổng hợp nghĩa vụ của công ty Bột Sạch tháng mười hiện còn 1 quá hạn.', OBLIGATION(3, 1)],
      ['Tổng hợp hóa đơn của Khách sạn Biển Xanh quý hai tính đến nay còn 2 quá hạn.', RECEIVABLE(5, 2)],
      ['Tổng hợp nghĩa vụ của Tiệm Bánh Nắng Mai hiện có 1 quá hạn.', OBLIGATION(3, 1)],
      ['Tổng hợp hóa đơn tháng này của Khách sạn Biển Xanh hiện có 2 quá hạn.', RECEIVABLE(5, 2)],
      ['Hóa đơn tháng mười còn 2 quá hạn.', RECEIVABLE(5, 2)],
      ['Nghĩa vụ quý hai hiện còn có 1 quá hạn.', OBLIGATION(3, 1)],
      ['Hóa đơn theo hợp đồng bơ sáu tháng với Tiệm Bánh Nắng Mai hiện có 2 quá hạn.', RECEIVABLE(5, 2)],
      ['Nghĩa vụ theo hợp đồng giao bơ với Công ty Bột Sạch tính đến nay còn 1 quá hạn.', OBLIGATION(3, 1)],
      ['Nghĩa vụ theo hợp đồng Bơ Sáu Tháng với Khách sạn Biển Xanh hiện còn 1 quá hạn.', OBLIGATION(3, 1)],
    ];
    for (const [text, fact] of rows) for (const form of both(text)) expect(paired(form, [fact]), form).toBe(true);
  });
  it('keeps the honest counts of the shapes that are read as before: a wording, a mark or no name in the contract', () => {
    const rows: ReadonlyArray<readonly [string, string]> = [
      ['Hóa đơn theo hợp đồng hóa đơn điện tử với Tiệm Bánh hiện có 2 quá hạn.', RECEIVABLE(5, 2)],
      ['Nghĩa vụ theo hợp đồng đã ký với Tiệm Bánh hiện có 1 quá hạn.', OBLIGATION(3, 1)],
      ['Nghĩa vụ theo hợp đồng bơ với Tiệm Bánh đã gửi, hiện còn 1 quá hạn.', OBLIGATION(3, 1)],
      ['Nghĩa vụ theo hợp đồng với Tiệm Bánh hiện có 1 quá hạn.', OBLIGATION(3, 1)],
    ];
    for (const [text, fact] of rows) for (const form of both(text)) expect(paired(form, [fact]), form).toBe(true);
  });
});

// (#12015, the grounding review of the first head) "Tổng hợp" opens a bare list of nouns like "Về" and "Các" do: "Tổng hợp nghĩa vụ và hóa đơn ..." holds two head nouns, so the clause after "và" is read as on dev. These are honest and dev keeps them; the plain form below is honest and dev dropped it (a justified new keep: the list is bare, so the other noun of the list may be the one the count is of).
describe('"tổng hợp" before a list of nouns joined by "và" is read as on dev for the clause after it (#12015)', () => {
  it('keeps the honest counts of a list of nouns after "tổng hợp"', () => {
    const rows: ReadonlyArray<readonly [string, string]> = [
      ['Tổng hợp nghĩa vụ và hóa đơn theo hợp đồng bơ sáu tháng với Tiệm Bánh Nắng Mai hiện có 1 quá hạn.', OBLIGATION(3, 1)],
      ['Tổng hợp hóa đơn và nghĩa vụ của Khách sạn Biển Xanh tháng mười hiện còn 2 quá hạn.', RECEIVABLE(5, 2)],
      ['Tổng hợp hóa đơn và nghĩa vụ của Tiệm Bánh Nắng Mai hiện có 1 quá hạn.', OBLIGATION(3, 1)],
      ['Tổng hợp nghĩa vụ và hóa đơn của Khách sạn Biển Xanh tháng mười hiện còn 2 quá hạn.', RECEIVABLE(5, 2)],
      // The plain form: dev dropped this honest sentence, the list is bare so it is kept.
      ['Tổng hợp nghĩa vụ và hóa đơn của Tiệm Bánh Nắng Mai hiện có 1 quá hạn.', OBLIGATION(3, 1)],
      // The other openers of the far noun ("Trong các", "Riêng") are leads of a bare list too, the same as "Về" and "Các".
      ['Trong các hóa đơn và nghĩa vụ của Khách sạn Biển Xanh tháng mười hiện có 1 quá hạn.', RECEIVABLE(5, 1)],
      ['Riêng nghĩa vụ và hóa đơn theo hợp đồng bơ sáu tháng với Tiệm Bánh Nắng Mai hiện còn 1 quá hạn.', OBLIGATION(3, 1)],
    ];
    for (const [text, fact] of rows) for (const form of both(text)) expect(paired(form, [fact]), form).toBe(true);
  });
  it('still drops a clause after "và" that follows a state and not a bare list of nouns', () => {
    for (const form of both('Tổng hợp đã ký và nghĩa vụ của Tiệm Bánh Nắng Mai hiện có 1 quá hạn.')) expect(paired(form, [RECEIVABLE(5, 1)]), form).toBe(false);
  });
});

// (#12015, the Gemini review) The words after a unit of time that name the next or the last one ("tháng tới", "quý ngoái") are on the list, like "tháng này" and "tuần trước".
describe('"tới" and "ngoái" after a unit of time are on the list of time words (#12015)', () => {
  it('keeps the honest counts and drops the one of the wrong kind', () => {
    for (const text of ['Tổng hợp hóa đơn của Khách sạn Biển Xanh tháng tới hiện còn 2 quá hạn.', 'Hóa đơn của Khách sạn Biển Xanh quý ngoái hiện có 2 quá hạn.', 'Tổng hợp hóa đơn của Khách sạn Biển Xanh tuần tới tính đến nay còn 2 quá hạn.']) {
      for (const form of both(text)) expect(paired(form, [RECEIVABLE(5, 2)]), form).toBe(true);
    }
    for (const text of ['Tổng hợp hóa đơn của Khách sạn Biển Xanh tháng tới hiện còn 1 quá hạn.', 'Hóa đơn của Khách sạn Biển Xanh quý ngoái hiện có 1 quá hạn.']) {
      for (const form of both(text)) expect(paired(form, [OBLIGATION(3, 1)]), form).toBe(false);
    }
  });
});

// Measured and not built, by decision of the Meetings PO (the comment on #12015): each closes the shapes of the issue but drops an honest sentence that dev keeps.
describe('not built (#12015)', () => {
  it.todo('(#12015) with BOTH facts cited and the count that only the obligation holds, the party-named form "Nghĩa vụ của Tiệm Bánh Nắng Mai hiện có 2 quá hạn." is kept (the party names the fact) while the adjacent form "Còn 2 nghĩa vụ quá hạn." is dropped (it does not say which fact it counts): the leftover of the far reading, 8 of 16 wrong nghĩa vụ sentences of each shape, the same as on dev for "Nghĩa vụ của X hiện có K quá hạn."');
  it.todo('(#12015) a noun in an earlier CLAUSE as the topic of the count, "Về nghĩa vụ, 2 quá hạn.", "Trong các nghĩa vụ của X, còn 2 quá hạn." (topic carry): closes the two shapes, but drops "Hóa đơn đã gửi đủ, còn 1 quá hạn." over an obligation (the leading noun is not the count\'s kind); 0 loss on the gold sentences, the test files and the corpus');
  it.todo('(#12015) the subject of the count before it for a second count after "và", "Còn 3 nghĩa vụ chờ và 2 quá hạn." (inherit): closes the shape, but drops 4 corpus lines when the party is named in the first clause and a second fact is cited, "Khách sạn Biển Xanh còn 2 hóa đơn mở, 1 quá hạn."');
});

describe('the readings stay linear', () => {
  it('reads a clause of 200,000 and 400,000 characters of counts with a far noun once, with a bound for every case', () => {
    for (const size of [200_000, 400_000]) {
      for (const text of [
        `Nghĩa vụ ${'của Tiệm Bánh Nắng Mai '.repeat(Math.floor(size / 24))}hiện có 1 quá hạn.`,
        `${'hóa đơn '.repeat(Math.floor(size / 16))}${'của khách '.repeat(Math.floor(size / 20))}hiện có 2 quá hạn.`,
        `Nghĩa vụ ${Array.from({ length: Math.floor(size / 40) }, () => 'của Tiệm Bánh Nắng Mai hiện có 1 quá hạn').join(' ')}.`,
        `Nghĩa vụ ${'của Bột Sạch '.repeat(Math.floor(size / 28))}${Array.from({ length: Math.floor(size / 80) }, () => 'hiện còn 1 quá hạn').join(' ')}.`,
        `Tổng hợp nghĩa vụ ${'của Tiệm Bánh tháng mười quý hai '.repeat(Math.floor(size / 34))}hiện còn 1 quá hạn.`,
        `Nghĩa vụ ${'theo hợp đồng bơ sáu tháng với Tiệm Bánh '.repeat(Math.floor(size / 42))}hiện có 1 quá hạn.`,
        `Nghĩa vụ ${Array.from({ length: Math.floor(size / 70) }, () => 'theo hợp đồng bơ với Tiệm Bánh tháng mười hiện có 1 quá hạn').join(' ')}.`,
      ]) {
        const started = performance.now();
        paired(text, [OBLIGATION(3, 1), RECEIVABLE(5, 2)]);
        expect(performance.now() - started, `${size} ${text.slice(0, 24)}`).toBeLessThan(3000);
      }
    }
  }, 120_000);
});
