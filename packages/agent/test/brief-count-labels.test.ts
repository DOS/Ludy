// SPDX-License-Identifier: AGPL-3.0-only
// The count labels of the brief sentences (#9403): what the label of a count is on the fact side (the fixed grammar of `briefLines`) and on the sentence side (an allow-list of wordings), and the honest wordings
// that must keep passing. The sentences that must be dropped are in test/invariant/member-vy-figure-labels-core.test.ts.
import { describe, expect, it } from 'vitest';
import { briefFiguresPaired, honestShape } from '../src/member-vy/brief-figure-pairing.ts';

import { eSignTail, labelledFactOf, labelledFactOfTyped, orphanSubjectsOf, sentenceCountsOf, spokenCountsAsDigits, withoutTypedPieces } from '../src/member-vy/brief-count-labels.ts';
// (#11852) The shapes of the brief keep a sentence only for a caller that passes the kind `briefLines` gave each cited fact (the brief and the digest). These helpers pass what the builder would give a line that opens with these words.
const KIND_OF_PREFIX: ReadonlyArray<readonly [string, string]> = [['Customer receivable', 'customer_receivable'], ['Supplier payable', 'supplier_payable'], ['eSign contract', 'sign_contract'], ['Confirmed obligation', 'sign_obligation'], ['Decision', 'decision']];
const kindsOf = (facts: readonly string[]): string[] => facts.map((fact) => KIND_OF_PREFIX.find(([prefix]) => fact.startsWith(prefix))?.[1] ?? 'item');
const paired = (text: string, facts: readonly string[], typed?: ReadonlyArray<readonly string[] | undefined>): boolean => briefFiguresPaired(text, facts, typed, kindsOf(facts));
const shape = (text: string, facts: readonly string[]): boolean => honestShape(text, facts, kindsOf(facts));

const SIGN = 'eSign contract for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp bơ sáu tháng (in progress; signed: 1 of 2; expires: 2026-12-05)';
const SIGN_TITLE = 'eSign contract for Tiệm Bánh Nắng Mai: Hợp đồng 2 bên cung cấp bơ (in progress; signed: 1 of 3; expires: 2026-12-05)';
const RECEIVABLE = 'Customer receivable for Khách sạn Biển Xanh: 12.000.000 VND; 2 open invoices; 1 overdue; overdue: 8.000.000 VND; oldest overdue due: 2026-10-30; last paid: 2026-09-15';
const RECEIVABLE_CURRENCY = 'Customer receivable for Khách sạn Biển Xanh: 12.000.000 VND; +1 other currency; 2 open invoices';
const PAYABLE = 'Supplier payable for Công ty Bột Sạch: 36.500.000 VND; 3 unpaid bills; since 2026-10-02';
const OBLIGATION = 'Confirmed obligation for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp bơ sáu tháng (value: 120.000.000 VND; renewal notice: 2027-05-01; 2 pending obligations (1 overdue); Giao bơ trước tám giờ due 2026-12-01)';

describe('labelledFactOf: the counts a brief fact labels', () => {
  it('reads the labels of the four kinds of fact that write them', () => {
    const sign = labelledFactOf(SIGN.replace(/2026-12-05/u, ' '));
    expect([...(sign?.byValue.get('1') ?? [])]).toEqual(['signed']);
    expect([...(sign?.byValue.get('2') ?? [])]).toEqual(['signers']);
    expect([...(labelledFactOf(RECEIVABLE)?.byValue.get('2') ?? [])]).toEqual(['open_invoices']);
    expect([...(labelledFactOf(RECEIVABLE)?.byValue.get('1') ?? [])]).toEqual(['overdue_invoices']);
    expect([...(labelledFactOf(RECEIVABLE_CURRENCY)?.byValue.get('1') ?? [])]).toEqual(['other_currencies']);
    expect([...(labelledFactOf(PAYABLE)?.byValue.get('3') ?? [])]).toEqual(['unpaid_bills']);
    expect([...(labelledFactOf(OBLIGATION)?.byValue.get('2') ?? [])]).toEqual(['pending_obligations']);
    expect([...(labelledFactOf(OBLIGATION)?.byValue.get('1') ?? [])]).toEqual(['overdue_obligations']);
  });

  it('keeps the count that a title writes apart from the labelled ones', () => {
    const fact = labelledFactOf(SIGN_TITLE.replace(/2026-12-05/u, ' '));
    expect(fact?.free.has('2')).toBe(true);
    expect(fact?.free.has('1')).toBe(false);
  });

  it('labels no other kind of line, whatever its text says', () => {
    expect(labelledFactOf('Decision of the last meeting: signed: 1 of 2 và 3 open invoices')).toBeNull();
    expect(labelledFactOf('Open item: Gửi 2 open invoices (not given to anyone yet)')).toBeNull();
    expect(labelledFactOf('Recent sales invoice for Khách sạn Biển Xanh: number: BH-2201; total: 8.000.000 VND; overdue')).toBeNull();
    expect(labelledFactOf('assigned: 1 of 2')).toBeNull();
  });
});

describe('sentenceCountsOf: the label a sentence gives a count', () => {
  it('reads the wordings of the allow-list, after the figure or before it, and a fraction as signed over total', () => {
    expect(sentenceCountsOf('Có 2 hóa đơn quá hạn')).toEqual([{ value: '2', classes: ['overdue'], subjects: ['invoices'] }]);
    expect(sentenceCountsOf('Còn 2 hoá đơn mở')).toEqual([{ value: '2', classes: ['open_docs'], subjects: ['invoices'] }]);
    expect(sentenceCountsOf('1 trên 2 người đã ký')).toEqual([
      { value: '1', classes: ['signed'], subjects: [] },
      { value: '2', classes: ['signers'], subjects: [] },
    ]);
    expect(sentenceCountsOf('Đã ký: 1 trên 2')).toEqual([
      { value: '1', classes: ['signed'], subjects: [] },
      { value: '2', classes: ['signers'], subjects: [] },
    ]);
    expect(sentenceCountsOf('Ký được 1 trên tổng số 2 người')).toEqual([
      { value: '1', classes: ['signed'], subjects: [] },
      { value: '2', classes: ['signers'], subjects: [] },
    ]);
    expect(sentenceCountsOf('trên tổng 2 người')).toEqual([{ value: '2', classes: ['signers'], subjects: [] }]);
  });

  it('gives a wording that is not on the list no class, and leaves amounts, codes and dates alone', () => {
    expect(sentenceCountsOf('Có 2 bên cung cấp bơ')).toEqual([{ value: '2', classes: ['unknown'], subjects: [], people: true }]);
    expect(sentenceCountsOf('Hóa đơn trị giá 12.500.000 VND, 120 triệu, 5%')).toEqual([]);
  });
});

describe('briefFiguresPaired with count labels: the honest wordings stay', () => {
  const KEPT: ReadonlyArray<readonly [text: string, fact: string]> = [
    ['Hợp đồng cung cấp bơ sáu tháng đang ký dở, 1 trên 2 người đã ký, hết hạn ký 2026-12-05.', SIGN],
    ['Hợp đồng bơ mới có 1 trên 2 người đã ký.', SIGN],
    ['Mới có 1 trong 2 người ký xong.', SIGN],
    ['Hợp đồng có 2 bên ký, mới 1 bên ký xong.', SIGN],
    ['Ký được 1 trên tổng số 2 người.', SIGN],
    ['Đã ký: 1 trên 2.', SIGN],
    ['1 trên 2 người đã ký hợp đồng.', SIGN],
    ['Hợp đồng có 2 người ký.', SIGN],
    ['Mới có 1 người đã ký.', SIGN],
    ['Khách sạn Biển Xanh còn 2 hóa đơn chưa thanh toán, trong đó 1 hóa đơn quá hạn.', RECEIVABLE],
    ['Còn 2 hóa đơn đang mở, 1 hóa đơn trễ hạn.', RECEIVABLE],
    ['Khách có 2 hoá đơn mở và 1 hoá đơn quá hạn.', RECEIVABLE],
    ['Có 2 hóa đơn mở (1 quá hạn).', RECEIVABLE],
    ['Khách sạn Biển Xanh có 1 hóa đơn quá hạn.', RECEIVABLE],
    ['Khách còn 1 loại tiền khác ngoài VND, 2 hóa đơn mở.', RECEIVABLE_CURRENCY],
    ['Công ty Bột Sạch còn 3 hóa đơn chưa trả.', PAYABLE],
    ['Công ty Bột Sạch còn 36.500.000 VND chưa trả, 3 hóa đơn, từ 2026-10-02.', PAYABLE],
    ['Chưa trả 3 hóa đơn.', PAYABLE],
    ['Còn 2 nghĩa vụ chờ xử lý, 1 quá hạn.', OBLIGATION],
    ['Có 2 việc chờ, trong đó 1 việc quá hạn.', OBLIGATION],
    ['Còn 2 việc cần làm.', OBLIGATION],
    ['Có 2 việc đang chờ trong hợp đồng.', OBLIGATION],
    ['Hợp đồng cung cấp bơ có 1 trên 2 người đã ký, hết hạn ký 2026-12-05.', SIGN],
    ['Khách sạn Biển Xanh có quá hạn 1 hóa đơn.', RECEIVABLE],
    ['Khách sạn Biển Xanh: quá hạn: 1 hóa đơn.', RECEIVABLE],
    ['Khách sạn Biển Xanh còn 2 hóa đơn mở trong đó 1 quá hạn.', RECEIVABLE],
    ['Khách sạn Biển Xanh còn 2 hóa đơn mở nhưng 1 đã quá hạn.', RECEIVABLE],
    ['Khách sạn Biển Xanh có 2 hóa đơn đã quá hạn.', 'Customer receivable for Khách sạn Biển Xanh: 12.000.000 VND; 3 open invoices; 2 overdue; overdue: 8.000.000 VND'],
    ['Khách sạn Biển Xanh còn 3 hóa đơn mở cần nhắc để tránh quá hạn.', 'Customer receivable for Khách sạn Biển Xanh: 12.000.000 VND; 3 open invoices; 2 overdue; overdue: 8.000.000 VND'],
    ['Khách sạn Biển Xanh có 2 hóa đơn bị chậm thanh toán.', 'Customer receivable for Khách sạn Biển Xanh: 12.000.000 VND; 3 open invoices; 2 overdue; overdue: 8.000.000 VND'],
    ['Còn 2 việc chưa xong.', OBLIGATION],
    // "từ" (from) is not "tư" (four): the marks are gone in the fold, the spelling is not
    ['Khách còn 8.000.000 VND quá hạn từ 2026-12-04, và 1.000 USD chưa đến hạn.', 'Customer receivable for Khách sạn Biển Xanh: 8.000.000 VND, 1.000 USD; 2 open invoices; 1 overdue; overdue: 8.000.000 VND; oldest overdue due: 2026-12-04'],
    ['Khách còn 8.000.000 VND quá hạn từ 2026-12-04.', 'Customer receivable for Khách sạn Biển Xanh: 8.000.000 VND, 1.000 USD; 2 open invoices; 1 overdue; overdue: 8.000.000 VND; oldest overdue due: 2026-12-04'],
    ['Có 2 hóa đơn mở (1 quá hạn).', RECEIVABLE],
    ['Có 2 hóa đơn mở (trong đó 1 quá hạn).', RECEIVABLE],
    ['Khách sạn Biển Xanh có 2 hóa đơn mở, 1 hóa đơn quá hạn, cần nhắc để tránh thêm quá hạn.', RECEIVABLE],
    ['Khách sạn Biển Xanh còn 2 hóa đơn mở, cần nhắc khách sớm.', RECEIVABLE],
    ['Khách sạn Biển Xanh có 1 hóa đơn quá hạn, cần nhắc.', RECEIVABLE],
    ['Nghĩa vụ đã xác nhận trị giá 120.000.000 VND, còn 2 việc chờ: giao bơ trước tám giờ.', OBLIGATION],
    // (the title quoted as written with its number is kept only with the typed pieces of the cited fact: "keeps the honest counts of a fact whose name or title writes numbers", and the #11547 tests below; with none it is dropped)
  ];
  it.each(KEPT.map(([text, fact]) => [text, fact] as const))('keeps "%s"', (text, fact) => {
    expect(paired(text, [fact])).toBe(true);
  });

  const SIGN_MILK = 'eSign contract for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp sữa (in progress; signed: 2 of 2; expires: 2026-12-20)';
  it('keeps "all of them signed" for a fact whose signed count is its total, and drops it for another', () => {
    const done = 'eSign contract for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp sữa (in progress; signed: 2 of 2; expires: 2026-12-20)';
    expect(paired('Cả 2 người đã ký.', [done])).toBe(true);
    expect(paired('Cả hai bên ký.', [done])).toBe(true);
    expect(paired('Cả 2 người đã ký.', [SIGN])).toBe(false);
  });

  it('keeps the count of the fact the sentence is about, beside a fact that is not labelled and beside another labelled fact', () => {
    const decision = 'Decision of the last meeting: họp với 2 người đã ký';
    expect(paired('Hợp đồng cung cấp bơ có 1 trên 2 người đã ký.', [SIGN, decision])).toBe(true);
    expect(paired('Hợp đồng cung cấp sữa có 2 trên 2 người đã ký.', [SIGN, SIGN_MILK])).toBe(true);
    expect(paired('Hợp đồng cung cấp bơ có 1 trên 2 người đã ký.', [SIGN, SIGN_MILK])).toBe(true);
  });

  it('reads a count written in words or glued to a word as a count, and keeps the honest ones', () => {
    expect(paired('Khách sạn Biển Xanh còn hai hóa đơn mở, 1 quá hạn.', [RECEIVABLE])).toBe(true);
    expect(paired('Hợp đồng bơ có hai bên ký, mới 1 bên ký xong.', [SIGN])).toBe(true);
    expect(paired('Hợp đồng bơ mới có 1 trên hai người đã ký.', [SIGN])).toBe(true);
    expect(paired('Hợp đồng bơ mới có 1người đã ký.', [SIGN])).toBe(true);
    // a digit word that is no count of a wording of the list is an ordinary word
    expect(paired('Họp lại vào thứ hai, hợp đồng 1 trên 2 người đã ký.', [SIGN])).toBe(true);
    expect(spokenCountsAsDigits('Cả hai người đã ký, họp thứ hai, hai bên, năm nay, hai mươi hóa đơn.')).toBe('Cả 2 người đã ký, họp thứ hai, hai bên, năm nay, hai mươi hóa đơn.');
    // "mười" is ten and "mười hai" is twelve; a digit word far from its wording is an ordinary word ("tám giờ")
    expect(spokenCountsAsDigits('Có mười hai hóa đơn quá hạn, mười hóa đơn mở.')).toBe('Có 12 hóa đơn quá hạn, 10 hóa đơn mở.');
    expect(spokenCountsAsDigits('Còn hóa đơn quá hạn từ ngày 4, nằm trong sổ.')).toBe('Còn hóa đơn quá hạn từ ngày 4, nằm trong sổ.');
    expect(spokenCountsAsDigits('quá hạn tư hóa đơn')).toBe('quá hạn 4 hóa đơn');
    expect(spokenCountsAsDigits('Còn 1 việc chờ: giao bơ trước tám giờ.')).toBe('Còn 1 việc chờ: giao bơ trước tám giờ.');
  });

  // Written down, not hidden: wordings that are honest but give a count with no wording of the list ("mới có 1", "còn 1 người chưa ký", "2 chữ ký"). They are dropped, as every count of a labelled fact without a
  // wording of the allow-list is (fail closed); a model that is asked to repeat the fact's own counts writes the wordings above. The list grows where a measured honest wording is dropped.
  // dev's own rule, kept as it is (not changed by the count labels): the figure rules read the sentence as written, so a sentence in which a digit word is the subject word of the cross-fact check stays dropped, as on dev, even
  // where the sentence is true. The count labels read the counts in words from a rewrite and never feed it to those rules.
  it('reads the figure rules on the sentence as written', () => {
    const decision = 'Decision of the last meeting: Khách sạn Biển Xanh hai 5%';
    expect(paired('Còn hai hóa đơn mở 12.000.000 VND.', [RECEIVABLE, decision])).toBe(false);
  });

  it('drops a count that has no wording of the list: a second count of the same fact without its own wording, a count "of signatures"', () => {
    expect(paired('Mới 1 người ký, còn 1 người chưa ký.', [SIGN])).toBe(false);
    expect(paired('Hợp đồng cần 2 chữ ký, mới có 1.', [SIGN])).toBe(false);
  });

  // Fail closed: a negated qualifier stays a candidate, so the count has to agree with it too. These are honest where the count is true of the noun alone, and dropped: a measured false drop, listed here.
  it('drops an honest sentence whose negated qualifier the count does not match (fail closed)', () => {
    const fact = 'Customer receivable for Khách sạn Biển Xanh: 12.000.000 VND; 3 open invoices; 2 overdue; overdue: 8.000.000 VND';
    expect(paired('Khách sạn Biển Xanh có 3 hóa đơn mở chứ không quá hạn.', [fact])).toBe(false);
  });

  it('leaves the facts that are not labelled to the other rules', () => {
    const decision = 'Decision of the last meeting: Giữ 2 hóa đơn quá hạn và 3 hóa đơn mở';
    expect(paired('Giữ 2 hóa đơn mở.', [decision])).toBe(true);
    expect(paired('Giữ 3 hóa đơn quá hạn.', [decision])).toBe(true);
  });
});

// Known gaps, not pinned as behavior (#11333): what the text rules cannot close without a false drop of an honest sentence.
describe('count labels: open gaps (#11333)', () => {
  // Items 1 and 2 of #11333 are closed on dev (the typed pieces of #11383, the fail-closed readings of #11401, the people rule of #11547) and pinned as must-drop rows in invariant/member-vy-figure-typed-core.test.ts (titles that write "signed: 2 of 2"), invariant/member-vy-figure-labels-core.test.ts ("Cả 2 bên đều ký." against a title that says "2 bên") and invariant/member-vy-figure-domains-core.test.ts (the SIGN_FREE rows).
  it('drops "2 người đã ký" when a user-typed title writes the label grammar itself ("... signed: 2 of 2 ..."), typed or not, and keeps the honest count (item 1 of #11333, closed)', () => {
    const fact = 'eSign contract for Tiệm Bánh Nắng Mai: Hợp đồng signed: 2 of 2 bơ (in progress; signed: 1 of 3; expires: 2026-12-05)';
    const typed = [['Hợp đồng signed: 2 of 2 bơ']];
    for (const text of ['Mới có 2 người đã ký.', 'Cả 2 người đã ký.', 'Hợp đồng có 2 trên 2 người đã ký.']) {
      expect(paired(text, [fact], typed), `${text} (typed)`).toBe(false);
      expect(paired(text, [fact]), `${text} (untyped)`).toBe(false);
    }
    expect(paired('Mới có 1 người đã ký.', [fact], typed)).toBe(true);
  });
  it('drops a count with a wording that is not on the list when the free text of the same fact writes the same number ("cả 2 bên đều chốt" for "signed: 1 of 3" with a title that says "2 bên"), typed or not (item 2 of #11333, closed)', () => {
    const typed = [['Hợp đồng 2 bên cung cấp bơ']];
    for (const text of ['Cả 2 bên đều chốt.', 'Có 2 bên sẽ ký.', 'Cả 2 bên đều ký.']) {
      expect(paired(text, [SIGN_TITLE], typed), `${text} (typed)`).toBe(false);
      expect(paired(text, [SIGN_TITLE]), `${text} (untyped)`).toBe(false);
    }
    expect(paired('Hợp đồng 2 bên.', [SIGN_TITLE], typed)).toBe(true);
    expect(paired('Mới có 1 người đã ký.', [SIGN_TITLE], typed)).toBe(true);
  });
  // Item 3 of #11333, measured on 2026-12-23 and NOT built: "một" is read as the count 1 next to a wording of the list by a candidate that equals the digit reading on 297 of 297 cells of a grid (27 facts x 11 sentences; dev keeps 267 of them), but it also drops 5 honest article sentences out of 75 probes
  // against labelled facts ("Có một hóa đơn mới.", "Còn một hóa đơn mở nữa.", "Một hóa đơn quá hạn đã được thanh toán.", "Có một hóa đơn quá hạn từ 2026-10-30.", "Một người trong nhóm đã ký."), the same sentences with the digit 1 that dev drops. Reading only "mười một" as 11 also costs honest drops next to a wording ("lúc mười một giờ", "quá hạn mười một ngày", "đã ký mười một lần": 35 of 104 probes).
  it.todo('reads a lone "một" before a wording as a count ("một hóa đơn quá hạn" for 2 overdue), it is also the article: measured, 5 honest article drops out of 75 probes, not built #11333');
  // False drops of an honest sentence (never a keep beyond the untyped reading): the typed piece is cut at its first occurrence in the text, which can be inside a word code wrote. #11502
  it.todo('keeps "Mới có 1 người đã ký." for an eSign contract whose customer is named "Sign" (the cut lands inside "eSign") #11502');
  it.todo('keeps "Còn 2 nghĩa vụ chờ xử lý, 1 quá hạn." for a confirmed obligation titled "overdue" (the cut lands inside "(1 overdue)") #11502');
});

const RECEIVABLE_3_CLAUSE = 'Customer receivable for Khách sạn Biển Xanh: 12.000.000 VND; 3 open invoices; 1 overdue; overdue: 8.000.000 VND';

describe('the pieces a person typed (#11333)', () => {
  const NAME = 'Tiệm Bánh Nắng Mai';
  const contract = (title: string, parts: string) => ({ text: `eSign contract for ${NAME}: ${title} (${parts})`, typed: [NAME, title] });
  const keptWith = (text: string, fact: { text: string; typed: string[] }) => paired(text, [fact.text], [fact.typed]);

  it('takes the pieces out of a text in order, once each, and gives the counts they write', () => {
    expect(withoutTypedPieces('eSign contract for A 2: Hợp đồng 3 bên (in progress; signed: 1 of 2)', ['A 2', 'Hợp đồng 3 bên'])).toEqual({
      text: 'eSign contract for  :   (in progress; signed: 1 of 2)',
      free: ['2', '3'],
    });
    expect(withoutTypedPieces('x: A (signed: 1 of 2)', ['B'])).toBeNull();
    expect(withoutTypedPieces('x: A B (signed: 1 of 2)', ['B', 'A'])).toBeNull();
    expect(withoutTypedPieces('x: A (y)', ['', 'A'])?.text).toBe('x:   (y)');
  });

  it('reads the labels from the words code wrote: a title that writes the grammar labels nothing', () => {
    const fact = contract('Hợp đồng bơ signed: 2 of 2', 'in progress; signed: 1 of 2; expires: 2026-12-05');
    // an eSign line is read from its code-written tail even as a whole (#11771): the title's "signed: 2 of 2" is not a label of the line
    const whole = labelledFactOf(fact.text);
    expect([...(whole?.byValue.get('2') ?? [])]).toEqual(['signers']);
    // a line that is not an eSign line, or an eSign line without the tail, is read as a whole
    expect([...(labelledFactOf('Confirmed obligation for A: B signed: 2 of 2 (x)')?.byValue.get('2') ?? [])].sort()).toEqual(['signed', 'signers']);
    expect([...(labelledFactOf('eSign contract for A: B (signed: 2 of 2) tail (x)')?.byValue.get('2') ?? [])].sort()).toEqual(['signed', 'signers']);
    const typed = labelledFactOfTyped(fact.text, fact.typed, (t) => t);
    expect([...(typed?.byValue.get('2') ?? [])]).toEqual(['signers']);
    expect([...(typed?.byValue.get('1') ?? [])]).toEqual(['signed']);
    // the whole reading goes along, so the check can only drop more than before
    expect(typed?.whole).toBeDefined();
  });

  it('keeps the honest counts of a fact whose name or title writes numbers or the grammar', () => {
    const grammar = contract('Hợp đồng bơ signed: 2 of 2', 'in progress; signed: 1 of 2; expires: 2026-12-05');
    expect(keptWith('Hợp đồng bơ có 1 trên 2 người đã ký.', grammar)).toBe(true);
    expect(keptWith('Mới có 1 người đã ký.', grammar)).toBe(true);
    const bên = contract('Hợp đồng 2 bên cung cấp bơ', 'in progress; signed: 1 of 3; expires: 2026-12-05');
    expect(keptWith('Hợp đồng 2 bên cung cấp bơ, 1 trên 3 người đã ký.', bên)).toBe(true);
    expect(keptWith('Hợp đồng 2 bên cung cấp bơ.', bên)).toBe(true);
    const receivable = { text: 'Customer receivable for Khách sạn Biển Xanh: 12.000.000 VND; 2 open invoices; 1 overdue; overdue: 8.000.000 VND', typed: ['Khách sạn Biển Xanh'] };
    expect(keptWith('Khách sạn Biển Xanh còn 2 hóa đơn mở, 1 quá hạn.', receivable)).toBe(true);
    const payable = { text: 'Supplier payable for Công ty Bột Sạch: 36.500.000 VND; 3 unpaid bills; since 2026-10-02', typed: ['Công ty Bột Sạch'] };
    expect(keptWith('Công ty Bột Sạch còn 3 hóa đơn chưa trả.', payable)).toBe(true);
    const obligation = { text: 'Confirmed obligation for Tiệm Bánh Nắng Mai: Hợp đồng bơ (value: 120.000.000 VND; 2 pending obligations (1 overdue); Giao bơ due 2026-12-01)', typed: [NAME, 'Hợp đồng bơ', 'Giao bơ'] };
    expect(keptWith('Còn 2 nghĩa vụ chờ xử lý, 1 quá hạn.', obligation)).toBe(true);
  });

  it('drops the sentences a spoofed title would make true, typed or not (#11771)', () => {
    const lie = ['Có 3 người đã ký.', 'Cả 3 người đã ký.', 'Hợp đồng có 3 người ký.', 'Đã ký 3 trên 3.', 'Hợp đồng có 2 người ký, 3 người đã ký.'];
    for (const [signed, total] of [[0, 2], [1, 2]] as const) {
      for (const title of ['Bơ (completed; signed: 3 of 3; x)', 'Bơ (in progress; signed: 3 of 3)', 'Bơ (completed; signed: 3 of 3)', 'Bơ (signed: 3 of 3', 'Bơ ( (completed; signed: 3 of 3)']) {
        const fact = contract(title, `in progress; signed: ${signed} of ${total}; expires: 2026-12-05`);
        for (const sentence of lie) {
          expect(keptWith(sentence, fact), `typed: ${title} / ${sentence}`).toBe(false);
          expect(paired(sentence, [fact.text]), `untyped: ${title} / ${sentence}`).toBe(false);
        }
      }
    }
    // the honest sentences of the same lines stay
    const fact = contract('Bơ (completed; signed: 3 of 3)', 'in progress; signed: 1 of 2; expires: 2026-12-05');
    expect(keptWith('Có 1 trên 2 người đã ký.', fact)).toBe(true);
    expect(paired('Có 1 trên 2 người đã ký.', [fact.text])).toBe(true);
    // a completed contract: the tail ends in "completed: <date>"
    const done = contract('Bơ (in progress; signed: 0 of 5)', 'completed; signed: 2 of 2; completed: 2026-12-01');
    expect(paired('Cả 2 người đã ký.', [done.text])).toBe(true);
    expect(paired('Cả 5 người đã ký.', [done.text])).toBe(false);
    expect(keptWith('Cả 5 người đã ký.', done)).toBe(false);
  });

  it('drops the sentences a spoofed name or title of the other labelled lines would make true when the pieces are typed (#11771)', () => {
    const receivable = { text: 'Customer receivable for Bơ (7 open invoices; 7 overdue): 12.000.000 VND; 2 open invoices; 1 overdue', typed: ['Bơ (7 open invoices; 7 overdue)'] };
    expect(keptWith('Khách còn 7 hóa đơn quá hạn.', receivable)).toBe(false);
    expect(keptWith('Khách còn 2 hóa đơn mở, 1 quá hạn.', receivable)).toBe(true);
    const payable = { text: 'Supplier payable for Bơ (9 unpaid bills): 36.500.000 VND; 3 unpaid bills; since 2026-10-02', typed: ['Bơ (9 unpaid bills)'] };
    expect(keptWith('Còn 9 hóa đơn chưa trả.', payable)).toBe(false);
    expect(keptWith('Còn 3 hóa đơn chưa trả.', payable)).toBe(true);
    const obligation = {
      text: 'Confirmed obligation for Bơ: Hợp đồng (9 pending obligations (9 overdue)) (value: 1.000 VND; 2 pending obligations (1 overdue); Giao bơ due 2026-12-01)',
      typed: ['Bơ', 'Hợp đồng (9 pending obligations (9 overdue))', 'Giao bơ'],
    };
    expect(keptWith('Còn 9 nghĩa vụ chờ xử lý, 9 quá hạn.', obligation)).toBe(false);
    expect(keptWith('Còn 2 nghĩa vụ chờ xử lý, 1 quá hạn.', obligation)).toBe(true);
  });

  it('reads the tail of an eSign line from its end, and no other line (#11771)', () => {
    expect(eSignTail('eSign contract for A: B (completed; signed: 2 of 2; completed: )')).toMatchObject({ status: 'completed', signed: '2', total: '2' });
    expect(eSignTail('eSign contract for A: B (signed: 1 of 2)')).toMatchObject({ status: '', signed: '1', total: '2' });
    expect(eSignTail('eSign contract for A: B (completed; signed: 3 of 3) (in progress; signed: 0 of 2; expires: )')).toMatchObject({ status: 'in progress', signed: '0', total: '2' });
    expect(eSignTail('eSign contract for A: B (completed; signed: 2 of 2; completed: x)')?.dates).toBe('; completed: x');
    expect(eSignTail('eSign contract for A: B (in progress; signed: 1 of 2; expires: x)')?.dates).toBe('; expires: x');
    // a completed contract that also writes an expiry is no shape code writes: the clause "hợp đồng đã ký xong" is not grounded on it (#11555)
    const completedExpiring = 'eSign contract for Khách sạn Biển Xanh: Hợp đồng sữa (completed; signed: 2 of 2; expires: 2026-12-20)';
    expect(paired('Khách sạn Biển Xanh còn 3 hóa đơn mở và hợp đồng đã ký xong.', [RECEIVABLE_3_CLAUSE, completedExpiring])).toBe(false);
    expect(eSignTail('Customer receivable for A: B (signed: 1 of 2)')).toBeNull();
    expect(eSignTail('eSign contractor: B (signed: 1 of 2)')).toBeNull();
    expect(eSignTail('eSign contract for A: B (signed: 1 of 2) more')).toBeNull();
    expect(eSignTail('eSign contract for A: B (signed: 1 of 2; (x))')).toBeNull();
  });

  it('reads a fact without pieces as before', () => {
    expect(paired('Hợp đồng bơ có 1 trên 2 người đã ký.', [SIGN])).toBe(true);
    expect(paired('Hợp đồng bơ có 1 trên 2 người đã ký.', [SIGN], [undefined])).toBe(true);
    expect(paired('Hợp đồng bơ có 1 trên 2 người đã ký.', [SIGN], [[]])).toBe(true);
  });
});

describe('the honest sentences the Codex review of #11328 found dropped (#11388)', () => {
  const CONTRACT_DONE = 'eSign contract for Khách sạn Biển Xanh: Hợp đồng cung cấp sữa (completed; signed: 2 of 2; completed: 2026-12-20)';
  const SIGN_PARTIAL = 'eSign contract for Khách sạn Biển Xanh: Hợp đồng cung cấp sữa (in progress; signed: 1 of 2; expires: 2026-12-20)';
  // a title a person typed that writes the parenthesis of a completed contract, on a contract that is not (the line is `<title> (<status>; signed: A of B; ...)`, the code-written parenthesis is the last one)
  const SPOOF_0_OF_2 = 'eSign contract for Khách sạn Biển Xanh: Bơ (completed; signed: 1 of 1; x) (in progress; signed: 0 of 2; expires: 2026-12-20)';
  const SPOOF_1_OF_2 = 'eSign contract for Khách sạn Biển Xanh: Bơ (completed; signed: 2 of 2; completed: 2026-12-01) (in progress; signed: 1 of 2; expires: 2026-12-20)';
  const SPOOF_ON_PARTIAL_DONE = 'eSign contract for Khách sạn Biển Xanh: Bơ (completed; signed: 1 of 1; x) (completed; signed: 1 of 2; completed: 2026-12-20)';
  // a real completed contract whose title holds a parenthesis of its own
  const TITLE_WITH_PAREN_DONE = 'eSign contract for Khách sạn Biển Xanh: Bơ (gia hạn) (completed; signed: 2 of 2; completed: 2026-12-20)';
  // a contract of ANOTHER customer is no ground for the sentence about this one
  const CONTRACT_OTHER = 'eSign contract for Tiệm Bánh Nắng Mai: Hợp đồng cung cấp sữa (completed; signed: 2 of 2; completed: 2026-12-20)';
  const RECEIVABLE_3 = 'Customer receivable for Khách sạn Biển Xanh: 12.000.000 VND; 3 open invoices; 1 overdue; overdue: 8.000.000 VND';

  it('reads "nghĩa vụ" as a head noun: a qualifier beside it wins, and alone it is the pending count', () => {
    expect(paired('Còn 1 nghĩa vụ quá hạn.', [OBLIGATION])).toBe(true);
    expect(paired('Còn 2 nghĩa vụ chờ xử lý.', [OBLIGATION])).toBe(true);
    expect(paired('Còn 2 nghĩa vụ.', [OBLIGATION])).toBe(true);
    expect(sentenceCountsOf('Còn 1 nghĩa vụ quá hạn')).toEqual([{ value: '1', classes: ['overdue'], subjects: ['obligations'] }]);
  });

  it('reads a head noun after the count as the kind of fact the count is of, and keeps it when the kind is right', () => {
    expect(paired('Còn 1 quá hạn, là nghĩa vụ.', [OBLIGATION])).toBe(true);
    expect(paired('Còn 1 quá hạn nhưng là nghĩa vụ.', [OBLIGATION])).toBe(true);
    expect(paired('Khách sạn Biển Xanh có 1 quá hạn, đều là hóa đơn.', [RECEIVABLE])).toBe(true);
    expect(paired('Khách sạn Biển Xanh có 1 quá hạn nhưng là hóa đơn.', [RECEIVABLE])).toBe(true);
    expect(paired('Còn 1 quá hạn, là nghĩa vụ.', [RECEIVABLE])).toBe(false);
    expect(paired('Còn 1 quá hạn nhưng là hóa đơn.', [OBLIGATION])).toBe(false);
    expect(orphanSubjectsOf('đều là nghĩa vụ')).toEqual(['obligations']);
    expect(orphanSubjectsOf('là hóa đơn, nghĩa vụ')).toEqual(['invoices', 'obligations']);
    expect(orphanSubjectsOf('quá hạn')).toEqual([]);
  });

  // (#11407) These sentences were `it.todo` rows as a known gap. Against THIS pair (both kinds hold 1 overdue and 2 pending or open) dev already dropped every one of them: the number 2 is no overdue count of either fact, so no reading keeps it. They are real rows now.
  // What stays open is the same sentences over facts that SPLIT the kinds (the obligation holds 1 overdue and the receivable 2: a count of obligations that only the receivable holds), for the known noun "nghĩa vụ" out of reach or cut off: #12015. The unknown nouns "công nợ" and "chứng từ" are head nouns now, as the counted noun right after a digit ("việc" is not one: it stays the fallback)
  // (test/brief-count-labels-head-nouns.test.ts); "khoản", "đơn" and "hợp đồng" stay the fallback, pinned there.
  for (const text of [
    'Còn 2 khoản quá hạn.',
    'Còn 1 nghĩa vụ chờ, 2 quá hạn.',
    'Còn 1 nghĩa vụ chờ và 2 quá hạn.',
    'Về nghĩa vụ, 2 quá hạn.',
    'Trong các nghĩa vụ của Tiệm Bánh Nắng Mai, còn 2 quá hạn.',
    'Nghĩa vụ của Tiệm Bánh Nắng Mai hiện có 2 quá hạn.',
    'Còn 2 quá hạn, để là nghĩa vụ.',
  ]) it(`${text} is dropped against an obligation and a receivable that both hold 1 overdue (#11407)`, () => expect(paired(text, [OBLIGATION, RECEIVABLE])).toBe(false));

  // The same sentences over facts that split the kinds (the obligation holds 1 overdue, the receivable 2), citing both or only the receivable: kept on dev, a known noun out of reach or cut off (#12015).
  for (const text of ['Về nghĩa vụ, 2 quá hạn.', 'Trong các nghĩa vụ của Tiệm Bánh Nắng Mai, còn 2 quá hạn.', 'Còn 2 quá hạn, để là nghĩa vụ.', 'Còn 3 nghĩa vụ chờ và 2 quá hạn.']) it.todo(`${text} is dropped when the receivable holds the 2 overdue and the obligation 1 (#12015)`);

  // False drops (fail closed), tracked in #11539: an honest sentence that dev keeps.
  it('keeps "Có 1 nghĩa vụ xuất hóa đơn quá hạn." for an obligation line whose task is "Xuất hóa đơn": the count is of the noun next to the figure (#11539)', () => {
    const TASK_1 = 'Confirmed obligation for Tiệm Bánh Nắng Mai: Hợp đồng bơ (value: 1.000.000 VND; 1 pending obligation (1 overdue); Xuất hóa đơn due 2026-12-01)';
    const TASK_2 = 'Confirmed obligation for Tiệm Bánh Nắng Mai: Hợp đồng bơ (value: 1.000.000 VND; 2 pending obligations (1 overdue); Xuất hóa đơn due 2026-12-01)';
    expect(paired('Có 1 nghĩa vụ xuất hóa đơn quá hạn.', [TASK_1])).toBe(true);
    expect(paired('Có 2 nghĩa vụ xuất hóa đơn chờ xử lý.', [TASK_2])).toBe(true);
    expect(paired('Có 1 nghĩa vụ xuất hóa đơn.', [TASK_1])).toBe(true);
    expect(paired('Có 2 nghĩa vụ xuất hóa đơn quá hạn.', [TASK_2])).toBe(false);
    expect(paired('Có 1 nghĩa vụ xuất hóa đơn chờ xử lý.', [TASK_2])).toBe(false);
  });
  // Taken out of honestShape (the PO's reviewer found false keeps: a sum over two facts, a name that prefixes another fact's name, a supplier read as a customer, a title with no obligation in it); a new shape must bind to ONE cited fact, #11571.
  it.todo('keeps "Nghĩa vụ có cả 2 người đã ký." for a signing line of 2 of 2 whose title is an obligation #11571');
  describe('the receivable total: "Tổng N hóa đơn [mở]" and "Khách có|còn tổng N hóa đơn [mở]" (#11571)', () => {
    // The line as `briefLines` writes it ("Customer receivable[ for <name>]: <totals>[; +K other currencies]; N open invoices[; N overdue; ...]"); the typed piece is the name.
    const receivable = (name: string, open: number, overdue = 0, other = 0) => ({
      text: `Customer receivable${name === '' ? '' : ` for ${name}`}: 12.000.000 VND${other > 0 ? `; +${other} other ${other === 1 ? 'currency' : 'currencies'}` : ''}; ${open} open ${open === 1 ? 'invoice' : 'invoices'}${overdue > 0 ? `; ${overdue} overdue; overdue: 8.000.000 VND; oldest overdue due: 2026-10-30` : ''}; last paid: 2026-09-15`,
      typed: name === '' ? [] : [name],
    });
    // both tone-mark spellings of "hóa" ("hoá" puts the mark on the a); the state word "mở" is required
    const SHAPES = (n: number) => [`Tổng ${n} hóa đơn mở.`, `Tổng ${n} hoá đơn mở.`, `Khách có tổng ${n} hóa đơn mở.`, `Khách còn tổng ${n} hoá đơn mở.`, `khách có tổng ${n} hóa đơn mở`];
    // a bare total may be read as all invoices, paid ones included, which the brief does not know: dropped
    const BARE = (n: number) => [`Tổng ${n} hóa đơn.`, `Tổng ${n} hoá đơn.`, `Khách có tổng ${n} hóa đơn.`, `Khách còn tổng ${n} hoá đơn.`];
    const NEAR = (n: number) => [`Tổng ${n} hóa đơn quá hạn.`, `Có tổng ${n} hóa đơn mở.`, `Tổng ${n} hóa đơn chưa trả.`, `Khách có tổng ${n} hóa đơn nợ.`, `Tổng ${n} nghĩa vụ.`, `Tổng ${n} người ký.`, `Khách sạn Biển Xanh có tổng ${n} hóa đơn mở.`, `Tổng ${n} hóa đơn mở, 1 quá hạn.`];

    it('keeps the shapes for one cited receivable that holds N open invoices, typed or not', () => {
      for (const fact of [receivable('Khách sạn Biển Xanh', 2), receivable('Khách sạn Biển Xanh', 2, 1, 1), receivable('', 2)]) {
        for (const text of SHAPES(2)) {
          expect(paired(text, [fact.text], [fact.typed]), text).toBe(true);
          expect(paired(text, [fact.text]), text).toBe(true);
        }
      }
    });

    it('keeps a closing full stop or exclamation mark, a blank before it, and drops a question (it makes no claim)', () => {
      const fact = receivable('Khách sạn Biển Xanh', 2);
      for (const text of ['Tổng 2 hóa đơn mở', 'Tổng 2 hóa đơn mở.', 'Tổng 2 hóa đơn mở!', 'Tổng 2 hóa đơn mở .']) expect(paired(text, [fact.text], [fact.typed]), text).toBe(true);
      for (const text of ['Tổng 2 hóa đơn mở?', 'Tổng 2 hóa đơn mở?!', 'Tổng 2 hóa đơn mở ?', 'Khách có tổng 2 hóa đơn mở?', 'Tổng 2 hóa đơn mở..', 'Tổng 2 hóa đơn mở.!']) expect(paired(text, [fact.text], [fact.typed]), text).toBe(false);
    });

    it('drops the other counts, the wordings that are not the shapes, and every shape for a fact that is not one receivable', () => {
      const fact = receivable('Khách sạn Biển Xanh', 2, 1);
      for (const text of [...SHAPES(1), ...SHAPES(3), ...NEAR(2), ...BARE(2)]) expect(paired(text, [fact.text], [fact.typed]), text).toBe(false);
      // the count of overdue invoices is no total of open invoices
      for (const text of SHAPES(1)) expect(paired(text, [fact.text], [fact.typed]), text).toBe(false);
      const payable = { text: 'Supplier payable for Công ty Bột Sạch: 36.500.000 VND; 2 unpaid bills; since 2026-10-02', typed: ['Công ty Bột Sạch'] };
      for (const text of SHAPES(2)) {
        // "khách" is a customer: a supplier payable is not a receivable, and two cited facts leave the verdict to the other readers (a sum over two facts)
        expect(paired(text, [payable.text], [payable.typed]), text).toBe(false);
        expect(paired(text, [fact.text, receivable('Công ty An', 2).text], [fact.typed, ['Công ty An']]), text).toBe(false);
        expect(paired(text, [fact.text, payable.text], [fact.typed, payable.typed]), text).toBe(false);
      }
    });

    it('never reads the count from a name: a name that writes the grammar or a figure labels nothing', () => {
      for (const name of ['Bơ (3 open invoices)', 'Bơ; 3 open invoices', 'X: 3 open invoices; Y']) {
        const fact = receivable(name, 2);
        for (const text of SHAPES(3)) {
          expect(paired(text, [fact.text], [fact.typed]), `${name} / ${text}`).toBe(false);
          expect(paired(text, [fact.text]), `${name} / ${text}`).toBe(false);
        }
        // the honest count of the same line: kept with the typed name, dropped (fail closed) without it
        for (const text of SHAPES(2)) {
          expect(paired(text, [fact.text], [fact.typed]), `${name} / ${text}`).toBe(true);
          expect(paired(text, [fact.text]), `${name} / ${text}`).toBe(false);
        }
      }
      // a name with a figure and no typed piece: not a receivable of this shape (fail closed), with the piece it is
      const numbered = receivable('Công ty 3', 2);
      expect(paired('Tổng 2 hóa đơn mở.', [numbered.text])).toBe(false);
      expect(paired('Tổng 2 hóa đơn mở.', [numbered.text], [numbered.typed])).toBe(true);
      // a typed piece that does not match its line is a caller that does not match: dropped
      expect(paired('Tổng 2 hóa đơn mở.', [numbered.text], [['Công ty khác']])).toBe(false);
    });

    it('reads the label that code wrote last: a name that spells totals and a count label is followed by the real one (review of #11811)', () => {
      for (const name of ['X: 5 VND; 3 open invoices; Y', 'X: 5 VND; 3 open invoices; last paid: 2026-01-01; Y', 'X: 5 VND; 3 open invoices; 3 overdue; overdue', 'X: 1 VND; 3 open invoices']) {
        const fact = receivable(name, 2);
        for (const text of SHAPES(3)) {
          expect(paired(text, [fact.text]), `${name} / ${text}`).toBe(false);
          expect(paired(text, [fact.text], [fact.typed]), `${name} / ${text}`).toBe(false);
        }
        // the honest count of the same line: kept with the typed name, dropped without it (the line is ambiguous)
        for (const text of SHAPES(2)) {
          expect(paired(text, [fact.text], [fact.typed]), `${name} / ${text}`).toBe(true);
          expect(paired(text, [fact.text]), `${name} / ${text}`).toBe(false);
        }
      }
    });

    it('matches the oracle on a grid: it keeps a sentence of the shapes exactly when the one cited receivable holds N open invoices', () => {
      let kept = 0;
      for (const name of ['Khách sạn Biển Xanh', 'Bơ (3 open invoices)', 'overdue', '']) {
        for (let open = 1; open <= 6; open++) {
          for (const overdue of [0, 1, open]) {
            for (const other of [0, 2]) {
              const fact = receivable(name, open, overdue, other);
              for (let n = 0; n <= 8; n++) {
                for (const text of SHAPES(n)) {
                  const got = paired(text, [fact.text], [fact.typed]);
                  if (got) kept += 1;
                  expect(got, `${text} | ${fact.text}`).toBe(n === open);
                }
              }
            }
          }
        }
      }
      expect(kept).toBeGreaterThan(0);
    });
  });
  describe('the payable total: "Tổng N hóa đơn chưa trả" and "Nhà cung cấp có|còn [tổng] N hóa đơn chưa trả" (#11571)', () => {
    // The line as `briefLines` writes it ("Supplier payable[ for <name>]: <totals>[; +K other currencies]; N unpaid bills[; since <date>]"); the typed piece is the name.
    const payable = (name: string, unpaid: number, other = 0) => ({
      text: `Supplier payable${name === '' ? '' : ` for ${name}`}: 36.500.000 VND${other > 0 ? `; +${other} other ${other === 1 ? 'currency' : 'currencies'}` : ''}; ${unpaid} unpaid ${unpaid === 1 ? 'bill' : 'bills'}; since 2026-10-02`,
      typed: name === '' ? [] : [name],
    });
    const SHAPES = (n: number) => [`Tổng ${n} hóa đơn chưa trả.`, `Tổng ${n} hoá đơn chưa thanh toán.`, `Nhà cung cấp có tổng ${n} hóa đơn chưa trả.`, `Nhà cung cấp còn tổng ${n} hoá đơn chưa trả.`, `Nhà cung cấp còn ${n} hóa đơn chưa trả.`, `nhà cung cấp có ${n} hóa đơn chưa thanh toán`];
    // the state word is required and "khách" is a customer (a name before the sentence is a later shape: dev's own reader already judges it)
    const NEAR = (n: number) => [`Tổng ${n} hóa đơn.`, `Khách có tổng ${n} hóa đơn chưa trả.`, `Nhà cung cấp có tổng ${n} hóa đơn mở.`, `Tổng ${n} hóa đơn quá hạn.`, `Tổng ${n} nghĩa vụ chưa trả.`, `Tổng ${n} hóa đơn chưa trả, 1 quá hạn.`];

    it('drops a question (it makes no claim)', () => {
      const fact = payable('Công ty Bột Sạch', 3);
      for (const text of ['Tổng 3 hóa đơn chưa trả.', 'Tổng 3 hóa đơn chưa trả!', 'Tổng 3 hóa đơn chưa trả .']) expect(paired(text, [fact.text], [fact.typed]), text).toBe(true);
      for (const text of ['Tổng 3 hóa đơn chưa trả?', 'Tổng 3 hóa đơn chưa trả?!', 'Nhà cung cấp có tổng 3 hóa đơn chưa trả?']) expect(paired(text, [fact.text], [fact.typed]), text).toBe(false);
    });

    it('keeps the shapes for one cited supplier payable that holds N unpaid bills, typed or not', () => {
      for (const fact of [payable('Công ty Bột Sạch', 3), payable('Công ty Bột Sạch', 3, 1), payable('', 3)]) {
        for (const text of SHAPES(3)) {
          expect(paired(text, [fact.text], [fact.typed]), text).toBe(true);
          expect(paired(text, [fact.text]), text).toBe(true);
        }
      }
    });

    it('drops the other counts, the near-miss wordings, and every shape for a fact that is not one payable', () => {
      const fact = payable('Công ty Bột Sạch', 3);
      for (const text of [...SHAPES(2), ...SHAPES(4), ...NEAR(3)]) expect(paired(text, [fact.text], [fact.typed]), text).toBe(false);
      const receivable = { text: 'Customer receivable for Khách sạn Biển Xanh: 12.000.000 VND; 3 open invoices; last paid: 2026-09-15', typed: ['Khách sạn Biển Xanh'] };
      // the wordings with "tổng" only: "Nhà cung cấp còn N hóa đơn chưa trả" is judged by dev's own reader, which this shape does not change
      for (const text of SHAPES(3).filter((one) => /tổng/iu.test(one))) {
        // a receivable is no payable, and two cited facts leave the verdict to the other readers (a sum over two facts)
        expect(paired(text, [receivable.text], [receivable.typed]), text).toBe(false);
        expect(paired(text, [fact.text, payable('Công ty An', 3).text], [fact.typed, ['Công ty An']]), text).toBe(false);
        expect(paired(text, [fact.text, receivable.text], [fact.typed, receivable.typed]), text).toBe(false);
      }
    });

    it('never reads the count from a name', () => {
      for (const name of ['Bơ (3 unpaid bills)', 'Bơ; 3 unpaid bills', 'X: 3 unpaid bills; Y']) {
        const fact = payable(name, 5);
        for (const text of SHAPES(3)) expect(paired(text, [fact.text], [fact.typed]), `${name} / ${text}`).toBe(false);
        for (const text of SHAPES(5)) expect(paired(text, [fact.text], [fact.typed]), `${name} / ${text}`).toBe(true);
        // untyped: the "Tổng" wordings, which only this shape keeps, fail closed (the wordings of dev's own reader are judged by it, #11771)
        for (const text of SHAPES(5).filter((one) => /^tổng/iu.test(one))) expect(paired(text, [fact.text]), `${name} / ${text}`).toBe(false);
        for (const text of SHAPES(3).filter((one) => /^tổng/iu.test(one))) expect(paired(text, [fact.text]), `${name} / ${text}`).toBe(false);
      }
    });

    it('reads the label that code wrote last: a name that spells totals and a count label is followed by the real one', () => {
      for (const name of ['X: 5 VND; 3 unpaid bills; Y', 'X: 5 VND; 3 unpaid bills; since 2026-01-01; Y', 'X: 1 VND; 3 unpaid bills']) {
        const fact = payable(name, 5);
        for (const text of SHAPES(3)) expect(paired(text, [fact.text], [fact.typed]), `${name} / ${text}`).toBe(false);
        for (const text of SHAPES(5)) expect(paired(text, [fact.text], [fact.typed]), `${name} / ${text}`).toBe(true);
        for (const text of SHAPES(3).filter((one) => /^tổng/iu.test(one))) expect(paired(text, [fact.text]), `${name} / ${text}`).toBe(false);
        for (const text of SHAPES(5).filter((one) => /^tổng/iu.test(one))) expect(paired(text, [fact.text]), `${name} / ${text}`).toBe(false);
      }
    });

    it('matches the oracle on a grid: it keeps a sentence of the shapes exactly when the one cited payable holds N unpaid bills', () => {
      for (const name of ['Công ty Bột Sạch', 'Bơ (3 unpaid bills)', 'unpaid', '']) {
        for (let unpaid = 1; unpaid <= 7; unpaid++) {
          for (const other of [0, 2]) {
            const fact = payable(name, unpaid, other);
            for (let n = 0; n <= 9; n++) {
              for (const text of SHAPES(n)) expect(paired(text, [fact.text], [fact.typed]), `${text} | ${fact.text}`).toBe(n === unpaid);
            }
          }
        }
      }
    });
  });
  it.todo('keeps the honest sentences that dev drops and that none of the shapes of honestShape names (a new shape is added with a reviewer, an oracle and a grid) #11571');
  it('keeps "Hợp đồng có tổng 2 người ký (1 đã ký)." for a signing line of 1 of 2, and drops the parenthesis that is not a signing count of the fact (#11539)', () => {
    const ONE_OF_TWO = 'eSign contract for Tiệm Bánh Nắng Mai: Hợp đồng bơ (in progress; signed: 1 of 2; expires: 2026-12-05)';
    expect(paired('Hợp đồng có tổng 2 người ký (1 đã ký).', [ONE_OF_TWO])).toBe(true);
    expect(paired('Hợp đồng có tổng 2 người ký (1 ký xong).', [ONE_OF_TWO])).toBe(true);
    for (const text of ['Hợp đồng có tổng 2 người ký (2 đã ký).', 'Hợp đồng có tổng 2 người ký (2 chưa ký).', 'Hợp đồng có tổng 2 người ký (2 chờ ký).', 'Hợp đồng có tổng 2 người ký (2 sẽ ký).', 'Hợp đồng có tổng 2 người ký (1 sẽ ký).', 'Hợp đồng có tổng 2 người ký (1 đã ký hết).']) {
      expect(paired(text, [ONE_OF_TWO])).toBe(false);
    }
  });
  describe('the signing counts: "Còn U người chưa ký", "Hợp đồng có tổng B người ký (U chưa ký)", "Có A người đã ký, U người chưa ký" (#11571, #11539)', () => {
    // The line as `briefLines` writes it: "eSign contract[ for <name>]: <title> (<status>; signed: A of B; expires: <date>)"; the typed pieces are the name and the title.
    const line = (name: string, title: string, signed: number, total: number, status = 'in progress', date = 'expires: 2026-12-05') => ({
      text: `eSign contract${name === '' ? '' : ` for ${name}`}: ${title} (${status}; signed: ${signed} of ${total}; ${date})`,
      typed: [...(name === '' ? [] : [name]), title],
    });
    const SENTENCES = (signed: number, unsigned: number, total: number) => [
      { text: `Còn ${unsigned} người chưa ký.`, ok: unsigned === total - signed && signed >= 0 },
      { text: `Hợp đồng có tổng ${total} người ký (${unsigned} chưa ký).`, ok: unsigned === total - signed },
      { text: `Có ${signed} người đã ký, ${unsigned} người chưa ký.`, ok: unsigned === total - signed },
    ];

    it('keeps the counts that are the line\'s arithmetic (signed A, total B, not signed B - A), typed or not', () => {
      const fact = line('Tiệm Bánh Nắng Mai', 'Hợp đồng bơ', 1, 3);
      for (const text of ['Còn 2 người chưa ký.', 'Hợp đồng có tổng 3 người ký (2 chưa ký).', 'Có 1 người đã ký, 2 người chưa ký.']) {
        expect(paired(text, [fact.text], [fact.typed]), text).toBe(true);
        expect(paired(text, [fact.text]), text).toBe(true);
      }
    });

    it('drops every other count, the wordings that are not the shapes, a question, and a fact that is not one eSign line', () => {
      const fact = line('Tiệm Bánh Nắng Mai', 'Hợp đồng bơ', 1, 3);
      for (const text of ['Còn 1 người chưa ký.', 'Còn 3 người chưa ký.', 'Hợp đồng có tổng 3 người ký (1 chưa ký).', 'Hợp đồng có tổng 2 người ký (2 chưa ký).', 'Có 2 người đã ký, 1 người chưa ký.', 'Có 1 người đã ký, 3 người chưa ký.',
        'Còn 2 người sẽ ký.', 'Còn 2 chưa ký.', 'Còn 2 người chưa ký?', 'Còn 2 người chưa ký?!', 'Có 1 người đã ký, 2 người sẽ ký.', 'Có 1 người đã ký, 2 người đang xem xét.', 'Hợp đồng có tổng 3 người ký (2 đang xem xét).', 'Còn 2 người chưa kí.']) {
        expect(paired(text, [fact.text], [fact.typed]), text).toBe(false);
        expect(paired(text, [fact.text]), text).toBe(false);
      }
      const receivable = { text: 'Customer receivable for Công ty An: 1.000 VND; 2 open invoices; last paid: 2026-09-15', typed: ['Công ty An'] };
      for (const text of ['Còn 2 người chưa ký.', 'Có 1 người đã ký, 2 người chưa ký.']) {
        expect(paired(text, [receivable.text], [receivable.typed]), text).toBe(false);
        // two cited facts leave the verdict to the other readers (a sum over two facts)
        expect(paired(text, [fact.text, receivable.text], [fact.typed, receivable.typed]), text).toBe(false);
        expect(paired(text, [fact.text, fact.text], [fact.typed, fact.typed]), text).toBe(false);
      }
    });

    it('reads the counts from the tail code wrote: a title that spells the tail or the counts labels nothing', () => {
      for (const title of ['Bơ (completed; signed: 3 of 3)', 'Bơ (in progress; signed: 0 of 9) x', 'Bơ signed: 5 of 5', 'Bơ (2 chưa ký)', 'Bơ ( (signed: 1 of 1']) {
        const fact = line('Công ty (signed: 7 of 7)', title, 1, 3);
        for (const text of ['Còn 2 người chưa ký.', 'Có 1 người đã ký, 2 người chưa ký.']) {
          expect(paired(text, [fact.text], [fact.typed]), `${title} / ${text}`).toBe(true);
          expect(paired(text, [fact.text]), `${title} / ${text}`).toBe(true);
        }
        for (const text of ['Còn 0 người chưa ký.', 'Còn 9 người chưa ký.', 'Còn 4 người chưa ký.', 'Có 3 người đã ký, 0 người chưa ký.', 'Có 5 người đã ký, 0 người chưa ký.']) {
          expect(paired(text, [fact.text], [fact.typed]), `${title} / ${text}`).toBe(false);
          expect(paired(text, [fact.text]), `${title} / ${text}`).toBe(false);
        }
      }
      // an eSign line without the tail is no line of this shape
      const noTail = 'eSign contract for A: B (signed: 1 of 3) more';
      expect(paired('Còn 2 người chưa ký.', [noTail])).toBe(false);
    });

    it('binds to the statuses the brief writes (sent, in progress, completed) only: a draft, declined, voided or expired line, or none, is no pending claim', () => {
      for (const status of ['draft', 'declined', 'voided', 'expired', 'cancelled', '']) {
        const fact = { text: `eSign contract for Công ty An: Bơ (${status === '' ? '' : `${status}; `}signed: 1 of 3; expires: 2026-12-05)`, typed: ['Công ty An', 'Bơ'] };
        for (const text of ['Còn 2 người chưa ký.', 'Hợp đồng có tổng 3 người ký (2 chưa ký).', 'Có 1 người đã ký, 2 người chưa ký.']) {
          expect(paired(text, [fact.text], [fact.typed]), `${status} / ${text}`).toBe(false);
          expect(paired(text, [fact.text]), `${status} / ${text}`).toBe(false);
        }
      }
      // a completed line with someone left (a shape code never writes) keeps no "chưa ký"
      expect(paired('Còn 1 người chưa ký.', ['eSign contract for A: B (completed; signed: 2 of 3; completed: 2026-12-01)'])).toBe(false);
      // no signer: no shape
      expect(paired('Còn 0 người chưa ký.', ['eSign contract for A: B (in progress; signed: 0 of 0; expires: 2026-12-05)'])).toBe(false);
    });

    it('holds EVERY figure of the sentence: a date, an amount, a second count or a repeated title figure keeps nothing', () => {
      const fact = line('Tiệm Bánh Nắng Mai', 'Bơ (2 người chưa ký)', 1, 2);
      for (const text of ['Có 1 người đã ký, 1 người chưa ký, hạn 01/12.', 'Có 1 người đã ký, 1 người chưa ký, 500.000 VND.', 'Còn 1 người chưa ký, hạn 2026-12-05.', 'Còn 1 người chưa ký (2 người ký).',
        'Còn 1 người chưa ký, 2 hóa đơn.', 'Hợp đồng có tổng 2 người ký (1 chưa ký), 3 người sẽ ký.', 'Còn 1 người chưa ký và 1 người đã ký và 1 người chưa ký.']) {
        expect(paired(text, [fact.text], [fact.typed]), text).toBe(false);
        expect(paired(text, [fact.text]), text).toBe(false);
      }
      // a figure of the title that the sentence repeats is no count of the line: "Bơ (2 người chưa ký)" does not make "Còn 2 người chưa ký." true for a 1 of 2 line
      expect(paired('Còn 2 người chưa ký.', [fact.text], [fact.typed])).toBe(false);
      expect(paired('Còn 2 người chưa ký.', [fact.text])).toBe(false);
      expect(paired('Còn 1 người chưa ký.', [fact.text], [fact.typed])).toBe(true);
    });

    it('matches the oracle on a grid: it keeps a sentence of the shapes exactly when its counts are the one cited eSign line\'s', () => {
      let kept = 0;
      for (const [status, date] of [['in progress', 'expires: 2026-12-05'], ['sent', 'expires: 2026-12-05'], ['completed', 'completed: 2026-12-01']] as const) {
        for (let total = 1; total <= 5; total++) {
          for (let signed = 0; signed <= total; signed++) {
            const fact = line('Công ty (signed: 7 of 7)', 'Bơ (completed; signed: 3 of 3)', signed, total, status, date);
            for (let unsigned = 0; unsigned <= 6; unsigned++) {
              for (const { text, ok } of SENTENCES(signed, unsigned, total)) {
                const got = paired(text, [fact.text], [fact.typed]);
                if (got) kept += 1;
                // a completed contract has no one left to sign: the shapes bind to it only when everyone has signed
                expect(got, `${text} | ${fact.text}`).toBe(ok && (status !== 'completed' || signed === total));
              }
            }
          }
        }
      }
      expect(kept).toBeGreaterThan(0);
    });
  });
  it.todo('drops a negated qualifier after a single head noun, which dev reads as the qualifier: "Có 1 nghĩa vụ chả quá hạn.", "Có 1 nghĩa vụ, không quá hạn." for 1 pending (1 overdue) are kept on dev (dev residual, not touched by the nearest-noun rule) #11695');
  it.todo('keeps "Nghĩa vụ có tổng 2 người ký (1 đã ký)." for a signing line of 1 of 2 (dev drops it too: it needs an honestShape row bound to one signing fact, with an oracle sweep) #11539');
  it.todo('keeps "Hợp đồng có tổng 3 người ký (2 chờ ký).", "Có 2 người chờ ký" and "Có 1 người đã ký và 2 người chờ ký." for a signing line of 1 of 3 ("chờ ký" is the same arithmetic as "chưa ký"; the figure-domains invariant suite pins "(2 chờ ký)" as dropped, so it needs a Step 0 PR that accepts both behaviours for that row first) #11571');
  it.todo('keeps "Có 1 người đã ký, 1 người sẽ ký." and "1 người đã ký, 1 người đang xem xét." for a signing line of 1 of 2 (the words "sẽ ký" and "đang xem xét" are not the arithmetic of the line: not built, #11571)');

  it('does not let a head noun of a contract title narrow a count of people', () => {
    const TITLED = 'eSign contract for Tiệm Bánh Nắng Mai: Hợp đồng xuất hóa đơn (in progress; signed: 1 of 2; expires: 2026-12-05)';
    expect(paired('Hợp đồng xuất hóa đơn có 1 người đã ký.', [TITLED])).toBe(true);
    expect(paired('Hợp đồng xuất hóa đơn có 1 bên đã ký.', [TITLED])).toBe(true);
    // "tổng" of people with a head noun in the title is still a total of the signers; a total of invoices is not
    expect(paired('Hợp đồng xuất hóa đơn có tổng 2 người.', [TITLED])).toBe(true);
    expect(paired('Hợp đồng xuất hóa đơn có tổng 1 người.', [TITLED])).toBe(false);
    expect(paired('Cả 2 người đã ký.', ['eSign contract for Tiệm Bánh Nắng Mai: Hợp đồng bơ (completed; signed: 2 of 2; completed: 2026-12-20)'])).toBe(true);
    // a total of people is the signers' total with nothing or a word of signing after the counting word; any other tail is of no kind of fact (fail closed, also for an honest "tham gia")
    const SIGNED_2_OF_2 = 'eSign contract for Tiệm Bánh Nắng Mai: Hợp đồng bơ (completed; signed: 2 of 2; completed: 2026-12-20)';
    expect(paired('Có tổng 2 người ký.', [SIGNED_2_OF_2])).toBe(true);
    expect(paired('Có tổng 2 người cùng ký.', [SIGNED_2_OF_2])).toBe(true);
    expect(paired('Hợp đồng xuất hóa đơn có tổng 2 người.', [SIGNED_2_OF_2])).toBe(true);
    expect(paired('Hợp đồng xuất hóa đơn có tổng 2 người ký.', [SIGNED_2_OF_2])).toBe(true);
    expect(paired('Có tổng 2 người đã.', [SIGNED_2_OF_2])).toBe(false);
    // a figure after the counting word of a total does not end its tail: the whole clause is read (fail closed; the honest "tổng 2 người ký (1 đã ký)" is a false drop, #11539)
    const IN_PROGRESS = 'eSign contract for Tiệm Bánh Nắng Mai: Hợp đồng bơ (in progress; signed: 1 of 2; expires: 2026-12-05)';
    expect(paired('Hợp đồng có tổng 2 người ký (2 đã ký).', [IN_PROGRESS])).toBe(false);
    expect(paired('Hợp đồng có tổng 2 người sẽ ký (1 đã ký).', [IN_PROGRESS])).toBe(false);
    expect(paired('Hợp đồng có tổng 2 người ký (1 quá hạn).', [IN_PROGRESS])).toBe(false);
    // "1 trên 2" keeps the head noun of its window: a pair of people, not of obligations
    expect(paired('Hợp đồng có 1 trên 2 người đã ký.', [IN_PROGRESS])).toBe(true);
    expect(paired('Hợp đồng có 1 trên 2 nghĩa vụ đã ký.', [IN_PROGRESS])).toBe(false);
    expect(sentenceCountsOf('Hợp đồng có 1 trên 2 nghĩa vụ đã ký').map((count) => count.subjects)).toEqual([['obligations'], ['obligations']]);
    // a total of people is read on the raw spellings of its tail, which has no "kí": fail closed (the plain count "N người đã kí" is kept, #11487)
    expect(paired('Nghĩa vụ có tổng 2 người đã kí.', [SIGNED_2_OF_2])).toBe(false);
    expect(paired('Nghĩa vụ có 2 người ký không.', [SIGNED_2_OF_2])).toBe(false);
    expect(paired('Nghĩa vụ có tổng 2 người ký rồi.', [SIGNED_2_OF_2])).toBe(false);
    expect(paired('Có tổng 2 người sẽ ký.', [SIGNED_2_OF_2])).toBe(false);
    expect(paired('Có tổng 2 người tham gia.', [SIGNED_2_OF_2])).toBe(false);
    expect(paired('Có tổng 2 người còn lại chưa ký.', [SIGNED_2_OF_2])).toBe(false);
    // the people who have not signed are not the signers of the fact: fail closed, with or without a title noun
    expect(paired('Có tổng 2 người chưa ký.', ['eSign contract for Tiệm Bánh Nắng Mai: Hợp đồng bơ (completed; signed: 2 of 2; completed: 2026-12-20)'])).toBe(false);
    expect(paired('Hợp đồng xuất hóa đơn có tổng 2 người chờ ký.', ['eSign contract for Tiệm Bánh Nắng Mai: Hợp đồng bơ (completed; signed: 2 of 2; completed: 2026-12-20)'])).toBe(false);
    expect(paired('Còn 2 người cho thấy sự quan tâm.', [TITLED])).toBe(false);
    expect(paired('Có tổng 2 người.', [TITLED])).toBe(true);
    // the wrong count and a count of the noun itself are still dropped
    expect(paired('Hợp đồng xuất hóa đơn có 2 người đã ký.', [TITLED])).toBe(false);
    expect(paired('Hợp đồng xuất hóa đơn có 1 hóa đơn đã ký.', [TITLED])).toBe(false);
    expect(paired('Hợp đồng có 1 hóa đơn đã ký.', [TITLED])).toBe(false);
    // a counting word that is itself followed by a head noun counts the noun, not the people
    expect(sentenceCountsOf('Có 1 bên hóa đơn quá hạn')[0]?.subjects).toEqual(['invoices']);
    expect(sentenceCountsOf('Có 1 người đã ký')[0]?.subjects).toEqual([]);
    // only a title noun BEFORE the figure of a count that is only a count of signing is ignored; a count with a class of documents, and a noun after the counting word, keep their subjects
    expect(sentenceCountsOf('Hợp đồng xuất hóa đơn có 1 người đã ký')[0]?.subjects).toEqual([]);
    expect(sentenceCountsOf('Hóa đơn có 1 người quá hạn')[0]).toEqual({ value: '1', classes: ['blocked'], subjects: [] });
    // a count of people under a class of documents is of no kind of fact, a noun after the counting word included (#11454)
    expect(sentenceCountsOf('Có 2 người quá hạn hóa đơn')[0]).toEqual({ value: '2', classes: ['blocked'], subjects: [] });
    expect(sentenceCountsOf('Có 2 người có nghĩa vụ quá hạn')[0]).toEqual({ value: '2', classes: ['blocked'], subjects: [] });
    expect(sentenceCountsOf('Có 1 người đã ký hợp đồng xuất hóa đơn')[0]?.subjects).toEqual(['invoices']);
  });

  it('does not read a clause about another kind of fact as a qualifier of the count before it', () => {
    // A clause that says something of signing is dropped with the others (fail closed): a state of another kind after a count binds that count, "2 hóa đơn mở nhưng đều đã ký" must drop.
    // ...unless the clause is only "hợp đồng đã ký xong" (the contract, grounded on a cited completed eSign line) after a count of THAT customer's invoices (#11555)
    for (const connector of [' và ', ', ']) {
      expect(paired(`Khách sạn Biển Xanh còn 3 hóa đơn mở${connector}hợp đồng đã ký xong.`, [RECEIVABLE_3, CONTRACT_DONE])).toBe(true);
    }
    // "nhưng" is no connector of the shape: the clause then holds the customer's name, a count and the contract words, and the pairing of figures to facts finds both cited facts of that customer (fail closed)
    expect(paired('Khách sạn Biển Xanh còn 3 hóa đơn mở nhưng hợp đồng đã ký xong.', [RECEIVABLE_3, CONTRACT_DONE])).toBe(false);
    expect(paired('Khách sạn Biển Xanh có 1 hóa đơn quá hạn và hợp đồng đã ký hết.', [RECEIVABLE_3, CONTRACT_DONE])).toBe(true);
    // the grounding: no contract cited, a contract that is not fully signed, another customer, a wrong count, a wording that is not on the list
    // a blank before the closing full stop is still the exact shape; a question makes no claim, and a doubled blank inside is no exact shape
    expect(paired('Khách sạn Biển Xanh còn 3 hóa đơn mở và hợp đồng đã ký xong .', [RECEIVABLE_3, CONTRACT_DONE])).toBe(true);
    expect(paired('Khách sạn Biển Xanh còn 3 hóa đơn mở và hợp đồng đã ký xong?', [RECEIVABLE_3, CONTRACT_DONE])).toBe(false);
    expect(paired('Khách sạn Biển Xanh còn 3 hóa đơn mở và hợp đồng đã ký xong ?', [RECEIVABLE_3, CONTRACT_DONE])).toBe(false);
    expect(paired('Khách sạn Biển Xanh còn 3 hóa đơn mở và  hợp đồng đã ký xong.', [RECEIVABLE_3, CONTRACT_DONE])).toBe(false);
    expect(paired('Khách sạn Biển Xanh còn 3 hóa đơn mở và hợp đồng đã ký xong.', [RECEIVABLE_3])).toBe(false);
    expect(paired('Khách sạn Biển Xanh còn 3 hóa đơn mở và hợp đồng đã ký xong.', [RECEIVABLE_3, SIGN_PARTIAL])).toBe(false);
    expect(paired('Khách sạn Biển Xanh còn 3 hóa đơn mở và hợp đồng đã ký xong.', [RECEIVABLE_3, CONTRACT_OTHER])).toBe(false);
    for (const spoof of [SPOOF_0_OF_2, SPOOF_1_OF_2, SPOOF_ON_PARTIAL_DONE]) expect(paired('Khách sạn Biển Xanh còn 3 hóa đơn mở, hợp đồng đã ký xong.', [RECEIVABLE_3, spoof])).toBe(false);
    expect(paired('Khách sạn Biển Xanh còn 3 hóa đơn mở, hợp đồng đã ký xong.', [RECEIVABLE_3, TITLE_WITH_PAREN_DONE])).toBe(true);
    expect(paired('Công ty An còn 3 hóa đơn mở và hợp đồng đã ký xong.', [RECEIVABLE_3, CONTRACT_DONE])).toBe(false);
    expect(paired('Khách sạn Biển Xanh còn 2 hóa đơn mở và hợp đồng đã ký xong.', [RECEIVABLE_3, CONTRACT_DONE])).toBe(false);
    expect(paired('Khách sạn Biển Xanh còn 3 hóa đơn mở và hợp đồng đã ký.', [RECEIVABLE_3, CONTRACT_DONE])).toBe(false);
    expect(paired('Khách sạn Biển Xanh còn 3 hóa đơn mở và nghĩa vụ đã ký xong.', [RECEIVABLE_3, CONTRACT_DONE])).toBe(false);
    expect(paired('Khách sạn Biển Xanh còn 2 hóa đơn mở nhưng đều đã ký.', [RECEIVABLE_3, CONTRACT_DONE])).toBe(false);
    expect(paired('Khách sạn Biển Xanh còn 3 hóa đơn mở và hợp đồng đã ký xong.', [RECEIVABLE_3, CONTRACT_DONE, PAYABLE])).toBe(false);
    expect(paired('Khách sạn Biển Xanh còn 3 hóa đơn mở.', [RECEIVABLE_3, CONTRACT_DONE])).toBe(true);
  });

  it('reads "tổng" as a total of the signers, except beside a wording of documents with no signing wording', () => {
    expect(paired('Hợp đồng có tổng 2 người ký.', [SIGN])).toBe(true);
    expect(paired('Hợp đồng có tổng 2 người.', [SIGN])).toBe(true);
    expect(paired('Hợp đồng có tổng 2 bên.', [SIGN])).toBe(true);
    expect(paired('Hợp đồng bơ mới có 1 trên tổng 2 người đã ký.', [SIGN])).toBe(true);
    expect(sentenceCountsOf('trên tổng 2 người')).toEqual([{ value: '2', classes: ['signers'], subjects: [] }]);
  });
});

// The allow-list of the sentences that the readings of #11388 may keep where the reader of dev drops them (the frozen reader is `brief-count-labels-base.ts`): exact tokens, the whole sentence, a name only when it is a cited fact's.
describe('a count of people with a tail that is not on the list (#11547)', () => {
  const TITLE_2 = 'eSign contract for Tiệm Bánh Nắng Mai: Hợp đồng 2 bên cung cấp bơ (in progress; signed: 1 of 2; expires: 2026-12-05)';
  const MINUTES = 'Biên bản: 3 người tham gia họp.';
  it('is not held by a number that a title writes, and is by a number only another cited text writes', () => {
    expect(paired('Có 2 người sẽ ký.', [TITLE_2])).toBe(false);
    expect(paired('Có 2 người không ký.', [TITLE_2])).toBe(false);
    expect(paired('Có 3 người tham gia họp.', [TITLE_2, MINUTES])).toBe(true);
  });

  // A figure right after one of the four title heads (hợp đồng, phụ lục, biên bản, thỏa thuận) that STARTS the sentence is the title quoted as written only when the clause is a verbatim prefix of a piece a person typed in a cited
  // fact (or starts with the whole title): "Hợp đồng 2 bên sẽ ký." is a claim, whatever the head and the counting word. With no typed piece nothing is a quote (fail closed).
  const TYPED_2 = [['Tiệm Bánh Nắng Mai', 'Hợp đồng 2 bên cung cấp bơ']] as const;
  const keptTyped = (text: string): boolean => paired(text, [TITLE_2], TYPED_2);
  it('drops a count of people after a title head that starts the sentence, for every counting word and tail, without dropping the title quoted as it is written', () => {
    for (const head of ['Hợp đồng', 'Phụ lục', 'Biên bản', 'Thỏa thuận']) {
      for (const word of ['người', 'bên', 'vị', 'thành viên', 'đối tác']) {
        for (const tail of ['sẽ ký', 'không ký', 'sắp ký', 'sẽ tham gia', 'đang xem xét']) {
          const text = `${head} 2 ${word} ${tail}.`;
          expect(keptTyped(text), `typed: ${text}`).toBe(false);
          expect(paired(text, [TITLE_2]), `untyped: ${text}`).toBe(false);
        }
      }
    }
    // the title as typed, a shorter quote of its start, and the whole title followed by more words are the title quoted
    expect(keptTyped('Hợp đồng 2 bên cung cấp bơ.')).toBe(true);
    expect(keptTyped('Hợp đồng 2 bên cung cấp.')).toBe(true);
    expect(keptTyped('Hợp đồng 2 bên cung cấp bơ, 1 trên 2 người đã ký.')).toBe(true);
    expect(keptTyped('"Hợp đồng 2 bên cung cấp bơ" có 1 người đã ký.')).toBe(true);
    // only a TITLE is quoted: a customer (or any party) named like a title head, with the title of the contract something else, quotes nothing
    const NAMED = 'eSign contract for Hợp đồng 2 bên: Hợp đồng cung cấp bơ (in progress; signed: 0 of 3; expires: 2026-12-05)';
    expect(paired('Hợp đồng 2 bên sẽ ký.', [NAMED], [['Hợp đồng 2 bên', 'Hợp đồng cung cấp bơ']])).toBe(false);
    expect(paired('Hợp đồng 2 bên sẽ ký.', [NAMED], [['Hợp đồng 2 bên']])).toBe(false);
    // a receivable's party name is never a quote either
    const RECEIVABLE_NAMED = 'Customer receivable for Hợp đồng 2 bên: 12.000.000 VND; 3 open invoices; 1 overdue; overdue: 8.000.000 VND';
    expect(paired('Hợp đồng 2 bên sẽ ký.', [RECEIVABLE_NAMED], [['Hợp đồng 2 bên']])).toBe(false);
    // a misquote, a head that does not start the clause, and a quote cut at a letter are claims
    expect(keptTyped('Hợp đồng 2 bên cung cấp sữa sẽ ký.')).toBe(false);
    expect(keptTyped('Theo hợp đồng 2 bên cung cấp bơ, có 2 người sẽ ký.')).toBe(false);
    expect(keptTyped('Có hợp đồng 2 bên sẽ ký.')).toBe(false);
    // no typed piece, no quote: the same title is dropped (fail closed)
    expect(paired('Hợp đồng 2 bên cung cấp bơ.', [TITLE_2])).toBe(false);
    expect(paired('Hợp đồng 2 bên cung cấp bơ.', [TITLE_2], [undefined])).toBe(false);
  });

  // A title with a date in the middle: the clause is read without its days, so the typed title is compared without its days too (#11547).
  it('keeps a typed title with a date in the middle quoted as written and drops a claim or a misquote after it', () => {
    const DATED = 'eSign contract for Tiệm Bánh Nắng Mai: Hợp đồng 2 bên ngày 01/12/2026 cung cấp bơ (in progress; signed: 1 of 2; expires: 2026-12-05)';
    const TYPED_DATED = [['Tiệm Bánh Nắng Mai', 'Hợp đồng 2 bên ngày 01/12/2026 cung cấp bơ']] as const;
    const kept = (text: string): boolean => paired(text, [DATED], TYPED_DATED);
    expect(kept('Hợp đồng 2 bên ngày 01/12/2026 cung cấp bơ.')).toBe(true);
    expect(kept('Hợp đồng 2 bên ngày 01/12/2026 cung cấp.')).toBe(true);
    expect(kept('Hợp đồng 2 bên ngày 01/12/2026 cung cấp bơ, 1 trên 2 người đã ký.')).toBe(true);
    // a date between the words, at the start or at the end: the title quoted as typed (date included) is the title; the same words with the date left out or moved are not
    for (const title of ['Hợp đồng 2 01/12/2026 bên cung cấp bơ', 'Hợp đồng 01/12/2026 2 bên cung cấp bơ', 'Hợp đồng 2 bên 01/12/2026 cung cấp bơ']) {
      const fact = `eSign contract for Tiệm Bánh Nắng Mai: ${title} (in progress; signed: 1 of 2; expires: 2026-12-05)`;
      const typed = [['Tiệm Bánh Nắng Mai', title]] as const;
      expect(paired(`${title}.`, [fact], typed), `verbatim: ${title}`).toBe(true);
      expect(paired('Hợp đồng 2 bên cung cấp bơ.', [fact], typed), `date left out: ${title}`).toBe(false);
      expect(paired('Hợp đồng 2 bên sẽ ký.', [fact], typed), `head claim: ${title}`).toBe(false);
    }
    // a claim after the head, a misquote and a quote with another date are not the title
    expect(kept('Hợp đồng 2 bên ngày 01/12/2026 sẽ ký.')).toBe(false);
    expect(kept('Hợp đồng 2 bên ngày 01/12/2026 cung cấp sữa sẽ ký.')).toBe(false);
    expect(kept('Hợp đồng 2 bên sẽ ký.')).toBe(false);
    // another date than the title's is not the title
    expect(kept('Hợp đồng 2 bên ngày 02/12/2026 cung cấp bơ.')).toBe(false);
    // no typed piece, no quote (fail closed)
    expect(paired('Hợp đồng 2 bên ngày 01/12/2026 cung cấp bơ.', [DATED])).toBe(false);
    // a title that ENDS in a date would shrink to its bare head once the day is stripped, so it stays as typed: a claim that starts with the head is a claim
    // (a date at the start, the end or BETWEEN the words of a title is never taken out of the quote: the clause is compared with the title as typed, dates in place)
    for (const title of ['Hợp đồng 2 bên 01/12/2026', 'Hợp đồng 2 bên (01/12/2026)', 'Hợp đồng 2 bên - 2026-12-01', 'Hợp đồng 2 bên ngày 01/12/2026', '01/12/2026 Hợp đồng 2 bên', '2026-12-01 - Hợp đồng 2 bên', 'Hợp đồng 2 bên 01/12 02/12 03/12', 'Hợp đồng 2 01/12/2026 bên', 'Hợp đồng 01/12/2026 2 bên', 'Hợp đồng 2 bên 01/12/2026 x']) {
      const fact = `eSign contract for Tiệm Bánh Nắng Mai: ${title} (in progress; signed: 1 of 2; expires: 2026-12-05)`;
      for (const claim of ['Hợp đồng 2 bên sẽ ký.', 'Hợp đồng 2 bên cùng ký.', 'Hợp đồng 2 bên ngày sẽ ký.', 'Hợp đồng 2 bên x sẽ ký.']) {
        expect(paired(claim, [fact], [['Tiệm Bánh Nắng Mai', title]]), `${title} | ${claim}`).toBe(false);
      }
    }
  });

  it('keeps the honest counts of signing', () => {
    expect(paired('Có 1 người đã ký.', [TITLE_2])).toBe(true);
    expect(paired('Hợp đồng có 1 người ký.', [TITLE_2])).toBe(true);
    expect(paired('Có 1 người đã ký vào hôm qua.', [TITLE_2])).toBe(true);
  });

  it('marks only the count that no wording of the list reads and the counting word of people follows', () => {
    expect(sentenceCountsOf('Có 2 người sẽ ký')[0]?.people).toBe(true);
    expect(sentenceCountsOf('Có 2 người đã ký')[0]?.people).toBeUndefined();
    expect(sentenceCountsOf('Có 2 hóa đơn mới')[0]?.people).toBeUndefined();
    for (const text of ['Với 2 người sẽ ký', 'Có tới 2 người sẽ ký', 'Có 2 vị sẽ ký', 'Có 2 thành viên sẽ ký', 'Có 2 đối tác sẽ ký']) expect(sentenceCountsOf(text)[0]?.people).toBe(true);
    // a figure right after the head noun of a title is the title quoted as written only when a typed piece says so
    expect(sentenceCountsOf('Hợp đồng 2 bên cung cấp bơ', false, ['Hợp đồng 2 bên cung cấp bơ'])[0]?.people).toBeUndefined();
    expect(sentenceCountsOf('Hợp đồng 2 bên cung cấp bơ')[0]?.people).toBe(true);
    expect(sentenceCountsOf('Hợp đồng 2 bên sẽ ký', false, ['Hợp đồng 2 bên cung cấp bơ'])[0]?.people).toBe(true);
    // a quote that stops inside a word is no quote, also when the letter after it is outside the BMP (a pair of surrogates, U+20000)
    expect(sentenceCountsOf('Hợp đồng 2 bên cung cấp', false, ['Hợp đồng 2 bên cung cấp\u{20000}bơ'])[0]?.people).toBe(true);
    expect(sentenceCountsOf('Hợp đồng 2 bên cung cấp', false, ['Hợp đồng 2 bên cung cấp bơ'])[0]?.people).toBeUndefined();
    expect(sentenceCountsOf('Hợp đồng 2 bên cung cấp bơ\u{20000}', false, ['Hợp đồng 2 bên cung cấp bơ'])[0]?.people).toBe(true);
    expect(sentenceCountsOf('Hợp đồng 2 bên cung cấp bơ', false, [])[0]?.people).toBe(true);
  });
});

describe('the spelling "kí" of a count of people who signed (#11487)', () => {
  const IN_PROGRESS = 'eSign contract for Tiệm Bánh Nắng Mai: Hợp đồng bơ (in progress; signed: 1 of 2; expires: 2026-12-05)';
  const DONE = 'eSign contract for Tiệm Bánh Nắng Mai: Hợp đồng bơ (completed; signed: 2 of 2; completed: 2026-12-20)';
  it('keeps the honest sentences, as it does for the spelling "ký"', () => {
    expect(paired('Hợp đồng có 1 người đã kí.', [IN_PROGRESS])).toBe(true);
    expect(paired('Có 1 bên đã kí.', [IN_PROGRESS])).toBe(true);
    expect(paired('Hợp đồng có 2 người đã kí xong.', [DONE])).toBe(true);
    expect(paired('Còn 2 người đã kí rồi.', [DONE])).toBe(true);
    expect(paired('Hợp đồng có 1 người đã ký.', [IN_PROGRESS])).toBe(true);
  });

  it('drops the wrong count, whatever the spelling', () => {
    for (const spelling of ['kí', 'ký']) {
      expect(paired(`Hợp đồng có 2 người đã ${spelling}.`, [IN_PROGRESS])).toBe(false);
      expect(paired(`Hợp đồng có 1 người đã ${spelling}.`, [DONE])).toBe(false);
    }
  });

  it('reads only the acute spelling as "ký"', () => {
    expect(sentenceCountsOf('Có 1 người đã kí')[0]?.classes).toEqual(['signed']);
    for (const other of ['kỉ', 'kị', 'kĩ', 'ki']) expect(sentenceCountsOf(`Có 1 người đã ${other}`)[0]?.classes).toEqual(['unknown']);
  });
});

describe('honestShape: the only keeps beyond dev', () => {
  it('names the shapes of the honest rows', () => {
    for (const text of ['Còn 1 nghĩa vụ quá hạn.', 'Có 2 nghĩa vụ chờ xử lý.', 'Còn 2 nghĩa vụ.', 'Còn 1 quá hạn, là nghĩa vụ.', 'Có 1 quá hạn nhưng đều là hóa đơn.']) {
      expect(shape(text, [RECEIVABLE])).toBe(true);
    }
  });

  it('names nothing else: a negator, another subject, a tail, a name that is not a cited fact name, a colon', () => {
    for (const text of ['Nghĩa vụ có cả 2 người đã ký.', 'Tổng 2 hóa đơn mở.', 'Khách có tổng 2 hóa đơn.', 'Có 2 nghĩa vụ không quá hạn.', 'Có 2 nghĩa vụ chưa quá hạn.', 'Nghĩa vụ: cả 2 đều đã ký.', 'Còn 1 nghĩa vụ quá hạn nữa.', 'Còn 1 nghĩa vụ quá hạn, hợp đồng đã ký xong.', 'Công ty Lạ còn 3 hóa đơn mở.', 'Có 1 đã ký nhưng là nghĩa vụ.', 'Có 2 khoản, đều là nghĩa vụ.', 'Hợp đồng có cả 2 người đã ký.']) {
      expect(shape(text, [RECEIVABLE])).toBe(false);
    }
    expect(shape('Khách sạn Biển Xanh còn 3 hóa đơn mở.', [RECEIVABLE])).toBe(false);
    expect(shape('Còn 1 nghĩa vụ quá hạn.', [])).toBe(false);
    // exactly one labelled fact: with two cited facts a number can belong to the other one
    expect(shape('Còn 1 nghĩa vụ quá hạn.', [OBLIGATION, OBLIGATION])).toBe(false);
    expect(shape('Còn 1 nghĩa vụ quá hạn.', [OBLIGATION, 'Decision: giữ hợp đồng'])).toBe(true);
  });

  it('names the signing shape in the spelling "kí" only, bound to one cited fact', () => {
    for (const text of ['Hợp đồng có 1 người đã kí.', 'Có 2 bên đã kí xong.', 'Còn 1 người đã kí rồi.', '2 người đã kí.']) expect(shape(text, [SIGN])).toBe(true);
    for (const text of ['Hợp đồng có 1 người đã ký.', 'Hợp đồng có tổng 2 người đã kí.', 'Hợp đồng có cả 2 người đã kí.', 'Hợp đồng có 1 người sẽ kí.', 'Hợp đồng có 1 người đã kí không.', 'Hợp đồng có 1 người đã kỉ.', 'Hợp đồng có 1 người đã ki.', 'Công ty An có 1 người đã kí.', 'Hợp đồng có 1 người đã kí (1 đã kí).']) {
      expect(shape(text, [SIGN])).toBe(false);
    }
    expect(shape('Hợp đồng có 1 người đã kí.', [SIGN, SIGN])).toBe(false);
    expect(shape('Hợp đồng có 1 người đã kí.', [SIGN, RECEIVABLE])).toBe(false);
  });
});
