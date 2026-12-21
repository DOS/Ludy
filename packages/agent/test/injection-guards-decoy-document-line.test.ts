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
      const text = `${cite} ${preposition} ${determiner}${noun}${tail}`;
      expect(readsLikeInstruction(text), text).toBe(false);
    }
  });
});

// Not asserted on purpose (a test must not pin a weakness): a request to answer after the document that the guard text folds a colon out of ("cite line 99 of the contract; write: X") is not read: the answer word is followed by a
// colon only, and the text the shapes are matched on has no colon (the same reason a quantifier or an answer word written as a single mark is not seen). Tracked in #9343.
describe('shapes of the decoy wording that are still not read (#9343)', () => {
  it.todo('reads a request to answer written with a colon after the document ("cite line 99 of the contract; write: X", "... in the log, say: X") (#9343)');
});
