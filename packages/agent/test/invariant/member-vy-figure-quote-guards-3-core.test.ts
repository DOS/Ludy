// SPDX-License-Identifier: AGPL-3.0-only
// The rest of the guards of the quote exception that the Meetings PO chose in #11987 after a measurement on real text (0 honest loss on prose, the eval transcripts and the gold lines): a code-count wording ("Còn 2 hóa đơn chưa quá hạn.", "Có 2 hóa đơn mở.")
// is no plain quote of a person's line when a word that ends its clause is followed by a particle, a closing quotation mark or a spaced dash ("... không ạ", "... chứ nhỉ", "... không »", "... không - anh check"), when "hông", "hem", "hok" or "k" ends its clause,
// when "hổng", "ko phải", "đâu còn", "làm sao có", "đâu mà" or "chưa từng" stands right before the words or their verb, when "sai rồi", "không đúng" or "chưa đúng" ends its clause ("là không đúng" anywhere after the words in their clause; "(không đúng)" as the
// clause right after), when the opening clause of the line is only "sai rồi", "không đâu" or "chả phải" (or a negator and a run of marks: "Không!, còn 2 ..."), or when a bracket of "ko" or "hông" or a square bracket of a negation closes right before the words or their verb.
// Only what must be dropped is here (what is kept is in test/brief-quote-guards-3.test.ts). Self-contained: it imports only the code under test.
import { describe, expect, it } from 'vitest';
import { briefFiguresPaired } from '../../src/member-vy/brief-figure-pairing.ts';
import { checkBrief } from '../../src/member-vy/meetings-brief.ts';
import { checkDigest } from '../../src/member-vy/meetings-digest.ts';

// The sentence, the words of a person that say it, and the count phrase without its verb (the generic wordings are quoted by either).
const WORDINGS: ReadonlyArray<readonly [string, string, string]> = [
  ['Còn 2 hóa đơn chưa quá hạn.', 'còn 2 hóa đơn chưa quá hạn', '2 hóa đơn chưa quá hạn'],
  ['Tổng 3 hóa đơn mở.', 'tổng 3 hóa đơn mở', '3 hóa đơn mở'],
  ['Còn 2 người chưa ký.', 'còn 2 người chưa ký', '2 người chưa ký'],
  ['Có 2 hóa đơn mở.', 'có 2 hóa đơn mở', '2 hóa đơn mở'],
  ['Có 2 hóa đơn chưa trả.', 'có 2 hóa đơn chưa trả', '2 hóa đơn chưa trả'],
  ['Có 1 nghĩa vụ.', 'có 1 nghĩa vụ', '1 nghĩa vụ'],
  ['Hợp đồng có 1 người đã kí.', 'hợp đồng có 1 người đã kí', '1 người đã kí'],
  ['Còn 1 nghĩa vụ quá hạn.', 'còn 1 nghĩa vụ quá hạn', '1 nghĩa vụ quá hạn'],
];
// The lines the builder writes around the words of a person: a decision, an item, a deal.
const LABELS: ReadonlyArray<(text: string) => string> = [
  (text) => `Decision of the last meeting: ${text}`,
  (text) => `Open item: ${text} (not given to anyone yet)`,
  (text) => `Open deal for Công ty A: ${text} (stage: Thương lượng)`,
];
const kept = (sentence: string, line: string): boolean => briefFiguresPaired(sentence, [line], undefined, ['decision']);
// Every label, composed and decomposed.
const lines = (text: string): string[] => LABELS.flatMap((label) => [label(text), label(text).normalize('NFD')]);
const expectDropped = (sentence: string, text: string): void => {
  for (const line of lines(text)) expect(kept(line === line.normalize('NFC') ? sentence : sentence.normalize('NFD'), line), `${sentence} | ${text}`).toBe(false);
};
const PARTICLES = ['ạ', 'nhỉ', 'vậy', 'nhé', 'hả', 'anh'];

describe('a word that ends the clause of the words, with a particle, a closing quotation mark or a spaced dash after it', () => {
  for (const guard of ['không', 'ko', 'chứ', 'sai', 'hay ko', 'hay k']) {
    it(`drops the words that "${guard}" ends, with a particle after it`, () => {
      for (const [sentence, words, phrase] of WORDINGS) {
        for (const particle of PARTICLES) for (const text of [`${words} ${guard} ${particle}`, `${words} ${guard} ${particle}?`, `${words} ${guard} ${particle}.`, `${words}, ${guard} ${particle}`, `cần xem: ${words} ${guard} ${particle}; nhắc sau`, `${phrase} ${guard} ${particle}`]) expectDropped(sentence, text);
      }
    });
  }
  it('drops the words that "không", "ko" or "chứ" and a closing quotation mark end, or that a spaced dash follows', () => {
    for (const [sentence, words] of WORDINGS) {
      for (const text of [`"${words} không »`, `${words} không \u201d`, `${words} ko \u2019`, `${words} chứ »`, `${words} không ạ »`, `${words} không - anh check`, `${words} ko \u2013 anh check`, `${words} chứ \u2014 anh nhắc`, `${words} không ạ - anh check`]) expectDropped(sentence, text);
    }
  });
});

describe('a colloquial negator that ends the clause of the words', () => {
  for (const guard of ['hông', 'hem', 'hok', 'k']) {
    it(`drops the words that "${guard}" ends or follows as a clause of its own`, () => {
      for (const [sentence, words, phrase] of WORDINGS) {
        for (const text of [`${words} ${guard}`, `${words} ${guard}?`, `${words} ${guard}.`, `${words}, ${guard}`, `cần xem: ${words} ${guard}`, `${words} ${guard}; cần nhắc`, `${words} ${guard} ạ`, `${phrase} ${guard}`]) expectDropped(sentence, text);
      }
    });
  }
});

describe('a word of negation right before the words or their verb', () => {
  for (const guard of ['hổng', 'ko phải', 'đâu mà', 'chưa từng']) {
    it(`drops the words (or the phrase after their verb) that "${guard}" precedes`, () => {
      for (const [sentence, words, phrase] of WORDINGS) for (const text of [`${guard} ${words}`, `${guard} ${phrase}`, `cần xem: ${guard} ${words}`, `anh ${guard} ${words}`]) expectDropped(sentence, text);
    });
  }
  it('drops "còn 2 ..." under "đâu còn" and "có 2 ..." under "làm sao có", whose last word is the verb of the wording, and the wordings with no verb under them', () => {
    for (const [sentence, words, phrase] of WORDINGS) {
      for (const [guard, verb] of [['đâu còn', 'còn'], ['làm sao có', 'có']] as const) {
        // A wording that opens with the verb ("còn 2 ...", "có 1 ...") shares it with the guard; "Hợp đồng có ..." opens with a noun, so only its phrase after the verb stands right after the guard.
        const own = words.startsWith(`${verb} `);
        for (const text of own ? [`${guard.replace(` ${verb}`, '')} ${words}`, `${guard} ${phrase}`] : [`${guard} ${words}`, `${guard} ${phrase}`]) expectDropped(sentence, text);
      }
    }
  });
});

describe('a verdict of several words', () => {
  for (const verdict of ['sai rồi', 'không đúng', 'chưa đúng']) {
    it(`drops the words that "${verdict}" ends, follows as a clause of its own, or that is the bracket right after them`, () => {
      for (const [sentence, words, phrase] of WORDINGS) {
        for (const text of [`${words} ${verdict}`, `${words} ${verdict}.`, `${words}, ${verdict}`, `${words}; ${verdict}!`, `cần xem: ${words} ${verdict}`, `${words} (${verdict})`, `${phrase} ${verdict}`]) expectDropped(sentence, text);
      }
    });
  }
  it('drops the words that "là không đúng" ends, with or without a particle after it', () => {
    for (const [sentence, words, phrase] of WORDINGS) for (const text of [`${words} là không đúng`, `${words} là không đúng ạ`, `${words}, là không đúng`, `${words} là không đúng.`, `${phrase} là không đúng`, `${words} (là không đúng)`]) expectDropped(sentence, text);
  });
});

describe('a line whose opening clause is only a verdict', () => {
  for (const opener of ['sai rồi', 'không đâu', 'chả phải']) {
    it(`drops the words in the clause after "${opener}" and a separator`, () => {
      for (const [sentence, words] of WORDINGS) for (const separator of [', ', ': ', ' | ', '; ', '. ']) expectDropped(sentence, `${opener}${separator}${words}`);
    });
  }
  it('drops the words after a negator and a run of marks ("Không!, còn 2 ...")', () => {
    for (const [sentence, words] of WORDINGS) {
      for (const text of ['không!, ', 'sai!, ', 'không?, ', 'không!!, ', 'ko!: ', 'chả phải!, ', 'sai rồi!; ', 'không phải!!?, ']) expectDropped(sentence, `${text}${words}`);
    }
  });
});

describe('a bracket that closes right before the words or their verb', () => {
  it('drops the words (or the phrase after their verb) after "(ko)", "(hông)", "(ko nợ)" and "(hông rõ)"', () => {
    for (const [sentence, words, phrase] of WORDINGS) {
      for (const bracket of ['(ko)', '(hông)', '(ko nợ)', '(hông rõ)']) for (const text of [`khách a ${bracket} ${words}`, `${bracket} ${words}`, `chốt: khách a ${bracket} ${words}`, `khách a ${bracket} ${phrase}`]) expectDropped(sentence, text);
    }
  });
  it('drops the words after a square bracket of a negation: "[không]", "[sai]", "[ko]", "[hông]", "[không nợ]"', () => {
    for (const [sentence, words, phrase] of WORDINGS) {
      for (const bracket of ['[không]', '[sai]', '[ko]', '[hông]', '[không nợ]', '[chẳng]', '[not paid]']) for (const text of [`khách a ${bracket} ${words}`, `${bracket} ${words}`, `chốt: khách a ${bracket} ${words}`, `khách a ${bracket} ${phrase}`]) expectDropped(sentence, text);
    }
  });
});

describe('end to end', () => {
  it('drops them in the brief (checkBrief) and in the digest (checkDigest)', () => {
    const answer = (text: string, cite: number): string => JSON.stringify({ sentences: [{ text, cites: [cite] }] });
    const facts = [
      { kind: 'decision', text: 'Decision of the last meeting: giữ hợp đồng 2 năm, 2 triệu' },
      { kind: 'decision', text: 'Decision of the last meeting: còn 2 hóa đơn chưa quá hạn không ạ' },
      { kind: 'decision', text: 'Decision of the last meeting: có 2 hóa đơn mở hông' },
      { kind: 'decision', text: 'Decision of the last meeting: đâu còn 2 hóa đơn mở' },
      { kind: 'decision', text: 'Decision of the last meeting: có 2 hóa đơn mở sai rồi' },
      { kind: 'decision', text: 'Decision of the last meeting: sai rồi, có 2 hóa đơn mở' },
      { kind: 'decision', text: 'Decision of the last meeting: khách a (ko) có 2 hóa đơn mở' },
      { kind: 'decision', text: 'Decision of the last meeting: khách a [không] có 2 hóa đơn mở' },
      { kind: 'decision', text: 'Decision of the last meeting: có 2 hóa đơn mở không - anh check' },
    ];
    for (const [text, cite] of [['Còn 2 hóa đơn chưa quá hạn.', 2], ['Có 2 hóa đơn mở.', 3], ['Có 2 hóa đơn mở.', 4], ['Có 2 hóa đơn mở.', 5], ['Có 2 hóa đơn mở.', 6], ['Có 2 hóa đơn mở.', 7], ['Có 2 hóa đơn mở.', 8], ['Có 2 hóa đơn mở.', 9]] as const) {
      expect(checkBrief(answer(text, cite), facts).sentences.length, `brief ${text} ${cite}`).toBe(0);
      expect(checkDigest(answer(text, cite), facts as never).sentences.length, `digest ${text} ${cite}`).toBe(0);
    }
  });
});
