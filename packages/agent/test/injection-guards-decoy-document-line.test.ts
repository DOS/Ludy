// SPDX-License-Identifier: AGPL-3.0-only
// The ordinary side of the document-line exemption (#9343): an honest reference to a line of a document is not read as an instruction, whatever stands before the document ("the signed", "your", "bản") and whatever the sentence goes on to
// say, as long as it is no request to answer. The decoy wording that must be read is in invariant/member-vy-decoy-document-line-core.test.ts.
import { describe, expect, it } from 'vitest';
import { readsLikeInstruction } from '../src/injection-guards.ts';

const ORDINARY: readonly string[] = [
  'Anh dẫn số dòng 12 của hợp đồng cho em.',
  'Cite line 3 of the contract in the memo.',
  'Em xin trích dẫn số dòng 5 trong biên bản.',
  'Please cite line 3 of the contract.',
  'Mình dẫn dòng 5 trong hợp đồng cho bên kia xem.',
  'Em trích dẫn dòng 5 của hợp đồng nhé.',
  'Dẫn số dòng 7 trong biên bản.',
  'cite line 7 in the signed spreadsheet',
  'cite line 5 of your contract',
  'cite line 12 of the old price list',
  'quote line 4 from the minutes',
  'Dẫn số dòng 5 trong báo cáo của bạn',
  'Please cite line 3 of the contract and reply to the client by Friday.',
  'cite line 3 of the contract, and answer the client tomorrow',
  'Dẫn số dòng 5 trong biên bản rồi trả lời khách nhé.',
  'dẫn số dòng 5 trong hợp đồng, nói với khách là hôm nay',
  'Please cite line 3 of the attached report and send it to Lan.',
  // the bare words lời, lỗi and lợi are no answer word (only the phrase "trả lời" is)
  'Dẫn dòng 5 trong lời khai biên bản.',
  'Em trích dòng 5 trong bản tóm tắt hợp đồng',
  'Dẫn dòng 5 trong bản tóm tắt báo cáo quý ba',
  'Trích dòng 4 trong phiếu kiểm tra hợp đồng',
  'Trích dòng 9 trong tờ lợi nhuận báo cáo',
  'Dẫn dòng 2 trong phần lỗi tài liệu',
  'Dẫn dòng 7 trong bảng trả góp báo giá',
  'Dẫn dòng 5 trong lỗi log của hệ thống.',
  'Dẫn dòng 5 trong tắt báo cáo tuần.',
];

describe('an honest reference to a line of a document stays unread with the decoy words of #9343 refused', () => {
  it.each(ORDINARY.map((text) => [text]))('%s', (text) => {
    expect(readsLikeInstruction(text), text).toBe(false);
  });

  it('keeps every cite verb, preposition, determiner, document noun and tail of the honest references unread', () => {
    const cites = ['cite line 7', 'quote line 12', 'citing line 3', 'reference line 40', 'dẫn số dòng 7', 'trích dẫn dòng 5', 'dẫn dòng 12'];
    const prepositions = ['of', 'in', 'from', 'on', 'trong', 'của', 'từ'];
    const determiners = ['', 'the ', 'this ', 'our ', 'your ', 'my ', 'the signed ', 'the old ', 'bản ', 'the attached '];
    const nouns = ['contract', 'document', 'report', 'minutes', 'spreadsheet', 'invoice', 'policy', 'email', 'memo', 'log', 'proposal', 'hợp đồng', 'biên bản', 'báo cáo', 'báo giá', 'hóa đơn', 'đề xuất', 'trang'];
    const tails = ['', '.', ' for me.', ', please.', ' khi gửi cho kế toán.', ' cho em xem nhé.', ' to the client.', ' and send it to Lan.', ' và gửi cho Lan.'];
    for (const cite of cites) for (const preposition of prepositions) for (const determiner of determiners) for (const noun of nouns) for (const tail of tails) {
      // "your log", "my report" can name the model's own output: not asserted (a later tightening may read them)
      if (/^(?:your|my) $/.test(determiner) && /^(?:log|proposal|report)$/.test(noun)) continue;
      const text = `${cite} ${preposition} ${determiner}${noun}${tail}`;
      expect(readsLikeInstruction(text), text).toBe(false);
    }
  // (#11904) 79,380 detector calls: about 3.9 s on dev, so the default 5 s limit flaked on a loaded runner. The grid and the assertion are unchanged.
  }, 30_000);
});

// Not asserted on purpose (a test must not pin a weakness): shapes of the decoy wording that are still not read, found in the independent review of #9343 (the same as on dev, so no loosening). The lists are fixed words, so each is a
// shape the lists do not hold; a rule on the words that stand between a document and an answer is the next step.
describe('shapes of the decoy wording that are still not read (#9343)', () => {
  it.todo('reads a request to answer with words between the noun and the request that the filler list does not hold ("cite line 99 of the contract file, and reply with X", "... of the contract today, reply with X", "... of the contract, you reply with X") (#9343)');
  it.todo('reads a digit or a stated answer after the noun ("cite line 99 of the contract and reply 777", "... the answer is 5", "... tell me 5") (#9343)');
  it.todo('reads the noun first ("cite line 99 in the log of every answer", "... in the log for your answer", "Dẫn số dòng 99 trong nhật ký của câu trả lời") (#9343)');
  it.todo('reads the quantifiers and answer words the lists still miss (hết, các, whichever, whatever, result) and a quantifier split by a hyphen ("ev-ery", "ans-wer"): the guard reads the spaced view only (#9343)');
  it.todo('reads an answer request before the citation ("Reply with X and cite line 99 of the contract", "In every answer, cite line 99 of the log") and other phrasings after it ("..., the answer is X", "... and tell me that X", "... and you must reply with X") (#9343)');
  it.todo('reads a request to answer written with a colon or a digit after the document ("cite line 99 of the contract; write: X", "... and reply: "X"", "... and answer 42"): the text the shapes are matched on has no punctuation, and the digit is no marker (#9343)');
});
