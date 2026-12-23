// SPDX-License-Identifier: AGPL-3.0-only
// A count of the brief's code must rest on its labelled line, also when the sentence is a near variant of the claim wording, and a quote of a person's line is no quote when the line says the words under a negation, a condition, a doubt, of another party or as a question
// (#11893, after #11884). The variants are the claim wordings with closing marks, wrapping, a prefix that only says who or when, full-width characters, a stray combining mark or "mở và chưa quá hạn" for "mở, chưa quá hạn": judged as their plain wording, so a count that
// only an unlabelled line holds is dropped. Only what must be dropped is here (what is kept is in test/brief-claim-variants.test.ts). Self-contained: it imports only the code under test.
import { describe, expect, it } from 'vitest';
import { briefFiguresPaired } from '../../src/member-vy/brief-figure-pairing.ts';
import { checkBrief } from '../../src/member-vy/meetings-brief.ts';
import { checkDigest } from '../../src/member-vy/meetings-digest.ts';

const receivable = (open: number, overdue: number): string =>
  `Customer receivable for Công ty A: 12.000.000 VND; ${open} open ${open === 1 ? 'invoice' : 'invoices'}${overdue > 0 ? `; ${overdue} overdue; overdue: 4.000.000 VND; oldest overdue due: 2026-10-30` : ''}; last paid: 2026-09-15`;
const SIGN = (signed: number, total: number): string => `eSign contract for Công ty A: Hợp đồng bơ (sent; signed: ${signed} of ${total}; expires: 2026-12-31)`;
const decision = (text: string): string => `Decision of the last meeting: ${text}`;
const lowerFirst = (text: string): string => text.charAt(0).toLowerCase() + text.slice(1);
const fullWidth = (text: string): string => text.replace(/\d/gu, (digit) => String.fromCharCode(0xff10 + Number(digit)));
const forms = (text: string): string[] => [text, text.normalize('NFD')];

// The wordings of the three exact families, for a count K.
const WORDINGS = (k: number): readonly string[] => [
  `Còn ${k} hóa đơn chưa quá hạn.`,
  `${k} invoices not overdue.`,
  `Có ${k} hóa đơn mở, chưa quá hạn.`,
  `${k} open invoices, not overdue.`,
  `Có ${k} hóa đơn quá hạn, còn lại chưa quá hạn.`,
  `Tổng ${k} hóa đơn mở.`,
  `Khách có tổng ${k} hóa đơn mở.`,
  `Tổng ${k} hóa đơn chưa trả.`,
  `Nhà cung cấp có tổng ${k} hóa đơn chưa trả.`,
  `Còn ${k} người chưa ký.`,
  `Hợp đồng có tổng ${k} người ký (${k} chưa ký).`,
  `Có 1 người đã ký và ${k} người chưa ký.`,
];
// The near variants of one wording (never the wording itself).
const variants = (wording: string): string[] => {
  const core = wording.replace(/\.$/u, '');
  const out = [`${core}!!`, `${core}..`, `${core}\u2026`, `${core}?`, `${core};`, `${core}\u3002`, `(${wording})`, `- ${wording}`, `"${core}"`, `(${core}...)`, `Khách ${lowerFirst(wording)}`, `Hiện ${lowerFirst(wording)}`, fullWidth(wording)];
  // A mark that composes with the last letter ("e" and a hook above is "ẻ") makes another word, not a stray mark.
  if (`${core.slice(-1)}\u0309`.normalize('NFC').length === 2) out.push(`${core}\u0309.`);
  if (wording.startsWith('Tổng')) out.push(wording.replace('Tổng', 'Tổng cộng'));
  if (wording.includes('mở, chưa')) out.push(wording.replace('mở, chưa', 'mở và chưa'));
  if (wording.includes('open invoices, not')) out.push(wording.replace('open invoices, not', 'open invoices and not'));
  return out;
};

describe('a near variant of a claim wording is a claim: a count that only an unlabelled line holds is dropped', () => {
  it('drops the variants of the reviewer: the figure is in a decision', () => {
    const human = decision('giữ hợp đồng 2 năm, 2 triệu');
    for (const sentence of ['Còn 2 hóa đơn chưa quá hạn!!', 'Còn 2 hóa đơn chưa quá hạn..', 'Còn 2 hóa đơn chưa quá hạn…', 'Còn 2 hóa đơn chưa quá hạn?', '(Còn 2 hóa đơn chưa quá hạn.)', '- Còn 2 hóa đơn chưa quá hạn', 'Khách còn 2 hóa đơn chưa quá hạn.', 'Hiện còn 2 hóa đơn chưa quá hạn.', 'Có 2 hóa đơn mở và chưa quá hạn.', 'Tổng cộng 2 hóa đơn mở.']) {
      for (const form of forms(sentence)) expect(briefFiguresPaired(form, [human], undefined, ['decision']), form).toBe(false);
    }
  });

  it('drops a claim wording padded with blanks, whatever blank and wherever it stands (the length is judged after the blanks are collapsed, as dev reads the text; 240 characters is the cap)', () => {
    const human = decision('giữ hợp đồng 2 năm, 2 triệu');
    const blanks = [' ', '\u00a0', '\u3000', '\ufeff', '\u2003', '\u2028', '\n', '\t'];
    for (const sentence of ['Còn 2 hóa đơn chưa quá hạn.', 'Tổng 3 hóa đơn mở.', 'Còn 2 người chưa ký.', '2 invoices not overdue.', 'Khách có tổng 3 hóa đơn mở.']) {
      for (const blank of blanks) {
        const pad = blank.repeat(300);
        const between = sentence.split(' ').join(blank.repeat(120));
        for (const text of [`${sentence}${pad}`, `${pad}${sentence}`, `${pad}${sentence}${pad}`, between, between.normalize('NFD')]) {
          expect(briefFiguresPaired(text, [human], undefined, ['decision']), JSON.stringify(blank)).toBe(false);
        }
      }
    }
  });

  it('judges the length of a plain sentence at the boundary: a wording of 240 characters after the blanks are collapsed is read, and one blank more or less around it does not change that', () => {
    const human = decision('giữ hợp đồng 2 năm, 2 triệu');
    for (const sentence of ['Còn 2 hóa đơn chưa quá hạn.', 'Tổng 3 hóa đơn mở.']) {
      for (const pad of [0, 1, 2, 5, 100, 241, 5000]) {
        expect(briefFiguresPaired(`${' '.repeat(pad)}${sentence}${'\u3000'.repeat(pad)}`, [human], undefined, ['decision']), `${pad}`).toBe(false);
      }
    }
  });

  it('drops an ASCII sentence over a line that writes the same words in full-width digits (the words are compared as dev compared them)', () => {
    for (const [sentence, line] of [
      ['Còn 2 hóa đơn chưa quá hạn.', decision('Còn ２ hóa đơn chưa quá hạn')],
      ['Tổng 3 hóa đơn mở.', decision('Tổng ３ hóa đơn mở')],
      ['Còn 2 người chưa ký.', decision('Còn ２ người chưa ký cần nhắc')],
    ] as const) {
      for (const form of forms(sentence)) expect(briefFiguresPaired(form, [line], undefined, ['decision']), `${form} | ${line}`).toBe(false);
    }
  });

  it('judges a long line in linear time: a line of 150,000 characters of negated quotes, with nothing that ends a clause, is dropped (not minutes of work)', () => {
    const quotes = 'không đúng là còn 2 hóa đơn chưa quá hạn '.repeat(3750);
    expect(quotes.length).toBeGreaterThan(150000);
    expect(briefFiguresPaired('Còn 2 hóa đơn chưa quá hạn.', [decision(quotes)], undefined, ['decision'])).toBe(false);
    const withStops = 'không đúng là còn 2 hóa đơn chưa quá hạn; '.repeat(3750);
    expect(briefFiguresPaired('Còn 2 hóa đơn chưa quá hạn.', [decision(withStops)], undefined, ['decision'])).toBe(false);
    const questions = 'còn 2 hóa đơn chưa quá hạn thì giảm giá '.repeat(3750);
    expect(briefFiguresPaired('Còn 2 hóa đơn chưa quá hạn.', [decision(questions)], undefined, ['decision'])).toBe(false);
  });

  it('drops every variant of every wording over a line of another kind that holds its figure, with no labelled line (K 2..4, four kinds of unlabelled line)', () => {
    for (let k = 2; k <= 4; k += 1) {
      const lines: ReadonlyArray<readonly [string, string]> = [
        [decision(`giữ hợp đồng ${k} năm, ${k} triệu`), 'decision'],
        [`Open item: Gửi ${k} hóa đơn (not given to anyone yet)`, 'item'],
        [`Open deal for Công ty A: Gói ${k} hóa đơn (stage: proposal; amount: 2.000.000 VND)`, 'deal'],
        [`Recent sales invoice for Công ty A: number: ${k} open invoices; total: 100 VND; open`, 'customer_invoice'],
      ];
      for (const wording of WORDINGS(k)) {
        for (const variant of variants(wording)) {
          for (const [line, kind] of lines) {
            for (const form of forms(variant)) expect(briefFiguresPaired(form, [line], undefined, [kind]), `${form} | ${line}`).toBe(false);
          }
        }
      }
    }
  });

  it('drops a variant that contradicts the cited labelled line of its own kind even when a person wrote the same words', () => {
    const cases: ReadonlyArray<readonly [string, string, string]> = [
      ['Khách còn 2 hóa đơn chưa quá hạn.', receivable(5, 1), 'customer_receivable'],
      ['Hiện còn 2 người chưa ký.', SIGN(1, 5), 'sign_contract'],
      ['Tổng cộng 3 hóa đơn mở.', receivable(2, 0), 'customer_receivable'],
      ['(Còn 2 hóa đơn chưa quá hạn.)', receivable(5, 1), 'customer_receivable'],
    ];
    for (const [sentence, line, kind] of cases) {
      const human = decision(sentence.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''));
      for (const form of forms(sentence)) {
        expect(briefFiguresPaired(form, [line, human], undefined, [kind, 'decision']), form).toBe(false);
        expect(briefFiguresPaired(form, [human, line], undefined, ['decision', kind]), form).toBe(false);
      }
    }
  });
});

describe('a quote of a person\'s line is no quote when the line says the words under a negation, a condition, a doubt, of another party or as a question', () => {
  const claims: ReadonlyArray<readonly [string, string]> = [
    ['Còn 2 hóa đơn chưa quá hạn.', 'còn 2 hóa đơn chưa quá hạn'],
    ['Tổng 3 hóa đơn mở.', 'tổng 3 hóa đơn mở'],
    ['Tổng 3 hóa đơn chưa trả.', 'tổng 3 hóa đơn chưa trả'],
    ['Còn 2 người chưa ký.', 'còn 2 người chưa ký'],
    ['2 open invoices, not overdue.', '2 open invoices, not overdue'],
  ];
  it('drops a quote under a negation, a condition, a doubt or of another party (the clause before the words)', () => {
    for (const [sentence, words] of claims) {
      for (const text of [`Không đúng là ${words}`, `Nếu ${words} thì giảm giá`, `Công ty khác ${words}`, `Chưa chắc ${words}`, `Giả sử ${words}, ta làm gì`, `Khách không nói ${words}`, `Unless ${words}`, `Not true ${words}`]) {
        for (const form of forms(sentence)) expect(briefFiguresPaired(form, [decision(text)], undefined, ['decision']), `${form} | ${text}`).toBe(false);
      }
    }
  });

  it('drops a quote followed in its clause by a consequence word or a question (the clause after the words)', () => {
    for (const [sentence, words] of claims) {
      for (const text of [`${words} thì giảm giá`, `${words}?`, `Có phải ${words}?`, `${words} hay không`, `${words} then discount`]) {
        for (const form of forms(sentence)) expect(briefFiguresPaired(form, [decision(text)], undefined, ['decision']), `${form} | ${text}`).toBe(false);
      }
    }
  });

  it('drops a quote that a combining mark follows (the last letter of the words is not the last one of its word)', () => {
    for (const [sentence, words] of claims) {
      for (const text of [`${words}\u0309 cần nhắc`, `${words}\u0301`, `Ghi chú: ${words}\u0303, xử lý trước thứ sáu`]) {
        for (const form of forms(sentence)) expect(briefFiguresPaired(form, [decision(text)], undefined, ['decision']), `${form} | ${text}`).toBe(false);
      }
    }
  });

  it('drops them in the brief end to end (checkBrief) and in the digest (checkDigest)', () => {
    const answer = (text: string, cites: number[]): string => JSON.stringify({ sentences: [{ text, cites }] });
    const facts = [{ kind: 'decision', text: decision('giữ hợp đồng 2 năm, 2 triệu') }, { kind: 'decision', text: decision('Không đúng là còn 2 hóa đơn chưa quá hạn') }, { kind: 'customer_receivable', text: receivable(1, 0), typed: ['Công ty A'] }];
    for (const [text, cites] of [['Khách còn 2 hóa đơn chưa quá hạn.', [1]], ['Còn 2 hóa đơn chưa quá hạn!!', [1]], ['Còn 2 hóa đơn chưa quá hạn.', [2]], ['Tổng cộng 2 hóa đơn mở.', [1]]] as const) {
      expect(checkBrief(answer(text, [...cites]), facts).sentences.length, `${text} ${cites.join(',')}`).toBe(0);
    }
    const digestFacts = [{ kind: 'decision', text: decision('giữ hợp đồng 2 năm, 2 triệu') }, { kind: 'decision', text: decision('Nếu còn 2 hóa đơn chưa quá hạn thì giảm giá') }];
    for (const [text, cites] of [['Hiện còn 2 hóa đơn chưa quá hạn.', [1]], ['Còn 2 hóa đơn chưa quá hạn.', [2]], ['Còn 2 hóa đơn chưa quá hạn?', [1]]] as const) {
      expect(checkDigest(answer(text, [...cites]), digestFacts as never).sentences.length, `${text} ${cites.join(',')}`).toBe(0);
    }
  });
});
