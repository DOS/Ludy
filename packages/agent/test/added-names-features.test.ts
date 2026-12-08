// SPDX-License-Identifier: AGPL-3.0-only
// A name the model added, in the six features that write text from meeting lines (#7144; the summary, enhanced notes and live notes are #7138): an answer to a question across meetings and across
// decisions, the brief, the digest, the chapters, the title candidates and the explanation of a quote check. Each drops what its own check already drops (a sentence, a chapter, a candidate, a
// discrepancy) when a capitalised word in the middle of it is in no source: the cited lines, the names that come with them, the question, the transcript, the speaker labels, the glossary.
import { describe, expect, it } from 'vitest';
import {
  askAcrossDecisions,
  askAcrossMeetings,
  bindPorts,
  checkAnswer,
  checkBrief,
  checkChapters,
  checkDecisionSentence,
  checkDigest,
  checkQuoteCheck,
  checkTitles,
  noKnowledge,
  writeDigest,
  type ModelPort,
  type Ports,
  type QuoteCheckFacts,
  type SummarySegment,
} from '../src/member-vy/index.ts';
import { headingAddsName, isTitleCase, nameGuard } from '../src/added-names.ts';

const answer = (sentences: Array<{ text: string; cites: number[] }>) => JSON.stringify({ sentences });
const texts = (out: { sentences: Array<{ text: string }> }) => out.sentences.map((s) => s.text);

describe('ask across meetings', () => {
  const lines = [
    { text: 'Chị Nguyễn Thị Hằng sẽ gửi báo giá trước thứ sáu.', names: ['Quân', 'Họp báo giá'] },
    { text: 'Chốt giữ giá cũ.', names: ['Dũng', 'Họp kế hoạch'] },
  ];

  it('drops a sentence that names someone no cited line holds, keeps the name of a line with its Vietnamese marks', () => {
    const out = checkAnswer(
      answer([
        { text: 'Chị Hằng sẽ gửi báo giá.', cites: [1] },
        { text: 'Chị Nguyễn Thị Hằng sẽ gửi báo giá.', cites: [1] },
        { text: 'Chị Hang sẽ gửi báo giá.', cites: [1] },
        { text: 'Anh Hùng sẽ gửi báo giá.', cites: [1] },
      ]),
      lines,
    );
    expect(texts(out)).toEqual(['Chị Hằng sẽ gửi báo giá.', 'Chị Nguyễn Thị Hằng sẽ gửi báo giá.', 'Chị Hang sẽ gửi báo giá.']);
    expect(out.dropped).toBe(1);
  });

  it('the speaker and the meeting of a cited line may be named, those of an uncited line may not', () => {
    const out = checkAnswer(
      answer([
        { text: 'Theo Quân, chị Hằng gửi báo giá.', cites: [1] },
        { text: 'Trong Họp báo giá, chị Hằng gửi báo giá.', cites: [1] },
        { text: 'Theo Quân, giữ giá cũ.', cites: [2] },
      ]),
      lines,
    );
    expect(texts(out)).toEqual(['Theo Quân, chị Hằng gửi báo giá.', 'Trong Họp báo giá, chị Hằng gửi báo giá.']);
    expect(out.dropped).toBe(1);
  });

  it('a name the question holds may be repeated, and only then', () => {
    const entry = answer([{ text: 'Theo anh Khôi, giữ giá cũ.', cites: [2] }]);
    expect(checkAnswer(entry, lines, undefined, ['Anh Khôi nói gì về giá?']).sentences).toHaveLength(1);
    expect(checkAnswer(entry, lines).sentences).toHaveLength(0);
  });

  it('never reads acronyms, codes or the names of the app that the line does not hold', () => {
    const plain = [{ text: 'Chốt giá và hẹn họp lại.' }];
    const out = checkAnswer(answer([{ text: 'Chốt giá cho CRM và KPI, hỏi Ludy và Vy.', cites: [1] }]), plain);
    expect(out.sentences).toHaveLength(1);
  });
});

describe('ask across decisions', () => {
  const lines = [{ text: 'Giữ giá cũ cho khách của chị Hằng.', names: ['Họp bán hàng'] }];

  it('keeps a name the decision or its meeting holds and drops another', () => {
    const out = checkAnswer(
      answer([
        { text: 'Giữ giá cũ cho chị Hằng.', cites: [1] },
        { text: 'Trong Họp bán hàng, giữ giá cũ.', cites: [1] },
        { text: 'Giữ giá cũ cho anh Hùng.', cites: [1] },
      ]),
      lines,
      checkDecisionSentence,
    );
    expect(texts(out)).toEqual(['Giữ giá cũ cho chị Hằng.', 'Trong Họp bán hàng, giữ giá cũ.']);
    expect(out.dropped).toBe(1);
  });
});

describe('brief and digest', () => {
  const facts = [{ text: 'Anh Nam gửi báo giá cho khách Hằng trước thứ sáu.' }];

  it('the brief drops a sentence that names a person no fact holds', () => {
    const out = checkBrief(
      answer([
        { text: 'Anh Nam gửi báo giá cho khách Hằng.', cites: [1] },
        { text: 'Anh Nam gửi báo giá cho khách Hùng.', cites: [1] },
      ]),
      facts,
    );
    expect(texts(out)).toEqual(['Anh Nam gửi báo giá cho khách Hằng.']);
    expect(out.dropped).toBe(1);
  });

  it('the digest may name the meeting a fact comes from, and drops another name', () => {
    const withMeeting = [{ text: 'Giữ giá cũ.', names: ['Họp bán hàng'] }];
    const out = checkDigest(
      answer([
        { text: 'Trong Họp bán hàng, giữ giá cũ.', cites: [1] },
        { text: 'Trong cuộc họp của anh Hùng, giữ giá cũ.', cites: [1] },
      ]),
      withMeeting,
    );
    expect(texts(out)).toEqual(['Trong Họp bán hàng, giữ giá cũ.']);
    expect(out.dropped).toBe(1);
  });
});

describe('chapters', () => {
  const segments: SummarySegment[] = [
    { startSeconds: 0, endSeconds: 30, speakerLabel: 'Quân', text: 'Chào mọi người, chị Nguyễn Thị Hằng gửi báo giá hôm nay.' },
    { startSeconds: 30, endSeconds: 60, speakerLabel: 'Dũng', text: 'Bàn về kế hoạch bán hàng quý này.' },
    { startSeconds: 60, endSeconds: 90, speakerLabel: 'Quân', text: 'Chốt giá và hẹn họp lại.' },
  ];
  const chapters = (items: Array<{ title: string; startSecond: number }>, glossary: readonly string[] = []) => checkChapters(JSON.stringify({ chapters: items }), segments, glossary);

  it('drops a chapter that names a person nobody said, keeps one that names a speaker or a name of the transcript', () => {
    const out = chapters([
      { title: 'Chị Hằng gửi báo giá', startSecond: 0 },
      { title: 'Kế hoạch do Dũng trình bày', startSecond: 30 },
      { title: 'Anh Hùng chốt giá', startSecond: 60 },
    ]);
    expect(out.chapters.map((c) => c.title)).toEqual(['Chị Hằng gửi báo giá', 'Kế hoạch do Dũng trình bày']);
    expect(out.dropped).toBe(1);
  });

  it('a heading in Title Case is read word by word, a heading in sentence case by its capitals, even a short one with a name', () => {
    const out = chapters([
      { title: 'Họp Về Kế Hoạch Bán Hàng', startSecond: 30 },
      { title: 'Họp với Hùng', startSecond: 60 },
    ]);
    expect(out.chapters.map((c) => c.title)).toEqual(['Họp Về Kế Hoạch Bán Hàng']);
    // English Title Case of two words is held to the sources too (#7500): "Opening Remarks" is said nowhere here, so it is dropped.
    expect(() => chapters([{ title: 'Opening Remarks', startSecond: 0 }])).toThrow();
  });

  it('a dash between two parts of a heading starts a new part', () => {
    expect(chapters([{ title: 'Báo giá – Chiết khấu', startSecond: 30 }]).chapters).toHaveLength(1);
  });

  it('a glossary term may be named, and is dropped as a name without it', () => {
    expect(chapters([{ title: 'Bàn về Zalo Ads', startSecond: 30 }], ['Zalo Ads']).chapters).toHaveLength(1);
    expect(() => chapters([{ title: 'Bàn về Zalo Ads', startSecond: 30 }])).toThrow();
  });
});

describe('title candidates', () => {
  const segments: SummarySegment[] = [{ startSeconds: 0, endSeconds: 30, speakerLabel: 'Quân', text: 'Chào mọi người, chị Nguyễn Thị Hằng gửi báo giá hôm nay.' }];

  it('keeps a candidate with a name of the transcript or a speaker, drops one with another', () => {
    const out = checkTitles(JSON.stringify({ titles: ['Báo giá của chị Hằng', 'Báo giá do Quân gửi', 'Chốt giá với anh Hùng'] }), segments);
    expect(out.titles).toEqual(['Báo giá của chị Hằng', 'Báo giá do Quân gửi']);
    expect(out.dropped).toBe(1);
  });

  it('a short heading with one name is read, a short Title Case one is read word by word', () => {
    const out = checkTitles(JSON.stringify({ titles: ['Họp với Hùng', 'Giá cho Hùng', 'Báo Giá Hôm Nay', 'Next Steps'] }), segments);
    expect(out.titles).toEqual(['Báo Giá Hôm Nay']);
    expect(out.dropped).toBe(3);
  });

  // #7385: the Title Case and ALL CAPS candidates were not read at all, so a name nobody said passed. Each drop has its faithful twin: the same shape with words the meeting holds.
  it('drops a Title Case or ALL CAPS candidate with a capitalised word the meeting never held, keeps its faithful twin', () => {
    const held: SummarySegment[] = [
      { startSeconds: 0, endSeconds: 30, speakerLabel: 'Quân', text: 'Họp về báo giá cho khách Hoàng Long và công ty ABC, tổng kết quý này.' },
      { startSeconds: 30, endSeconds: 60, speakerLabel: 'Hằng', text: 'Em gửi hợp đồng sau.' },
    ];
    const kept = (title: string, glossary: string[] = []): boolean => {
      try {
        return checkTitles(JSON.stringify({ titles: [title] }), held, glossary).titles.length === 1;
      } catch {
        return false;
      }
    };
    // Title Case: the twin names only what was said; the drop adds "Phạm Tuấn".
    expect(kept('Báo Giá Cho Khách Hoàng Long')).toBe(true);
    expect(kept('Báo Giá Cho Khách Phạm Tuấn')).toBe(false);
    // ALL CAPS: the twin is every word of the transcript, the drop adds "XYZ".
    expect(kept('HỌP VỚI CÔNG TY ABC')).toBe(true);
    expect(kept('HỌP VỚI CÔNG TY XYZ')).toBe(false);
    // The first word counts too: a speaker's name is held, another is not.
    expect(kept('Hằng Báo Giá Khách')).toBe(true);
    expect(kept('Dũng Báo Giá Khách')).toBe(false);
    // A glossary term may be named in capitals, and is dropped without it.
    expect(kept('Báo Giá Zalo Ads', ['Zalo Ads'])).toBe(true);
    expect(kept('Báo Giá Zalo Ads')).toBe(false);
    // A word with a digit ("Q3") is no name here: the figure checks decide it, and "3" is not said.
    expect(kept('Họp Báo Giá Q3')).toBe(false);
  });
});

describe('title case', () => {
  it('is every word capitalised, or a small word capitalised with most of the others', () => {
    for (const heading of ['Sales Plan For Q3', 'Họp Về Kế Hoạch', 'Opening Remarks', 'Budget Review', 'Họp Về kế hoạch Bán Hàng']) expect(isTitleCase(heading), heading).toBe(true);
  });

  it('is not a heading with a name and its small words in lower case, whatever its length', () => {
    for (const heading of ['Họp với anh Hùng', 'Báo giá của chị Hằng', 'Họp với Hùng', 'Giá cho Hùng', 'Gặp anh Hùng', 'Anh Hùng chốt', 'Chị Hùng gửi', 'Báo giá Hùng', 'Giá cho Nguyễn Văn Hùng', 'Họp CRM với Hùng', 'Hùng', 'Sales plan for the quarter'])
      expect(isTitleCase(heading), heading).toBe(false);
  });

  it('a heading in Title Case skips the guard, any other heading goes through it', () => {
    const guard = nameGuard(['Báo giá hôm nay.'], { prose: true, foldMarks: true });
    expect(headingAddsName(guard, 'Kế Hoạch Báo Giá Quý Này')).toBe(false);
    expect(headingAddsName(guard, 'Gửi cho anh Hùng')).toBe(true);
  });
});

describe('quote check', () => {
  const facts: QuoteCheckFacts = {
    quoteId: '44444444-4444-4444-8444-444444444401',
    dealId: '44444444-4444-4444-8444-444444444402',
    language: 'vi',
    quote: {
      validUntil: '2026-12-31',
      subtotal: '10000000',
      vatAmount: '1000000',
      total: '11000000',
      notes: 'Giao trong 14 ngày sau khi ký.',
      terms: 'Thanh toán 100% sau nghiệm thu.',
      lines: [
        { lineNo: 1, kind: 'item', description: 'Gói CRM tiêu chuẩn', unit: 'gói', quantity: '1', unitPrice: '10000000', discountPercent: '0', vatRate: '10', amount: '10000000' },
      ],
    },
    meetings: [
      {
        meetingId: '11111111-1111-4111-8111-111111111101',
        heldOn: '2026-11-20',
        decisions: [{ index: 1, text: 'Chốt giảm giá 10% cho Gói CRM tiêu chuẩn giá 10.000.000.' }],
        items: [],
      },
    ],
  };
  const why = (text: string) => checkQuoteCheck(JSON.stringify({ discrepancies: [{ field: 'line', lineNo: 1, ref: 'D1', why: text }] }), facts);

  it('keeps an explanation that names only what the quote and the minutes name', () => {
    const out = why('Biên bản chốt giảm giá 10% cho "Gói CRM tiêu chuẩn" giá 10.000.000 nhưng dòng 1 đang để chiết khấu 0%.');
    expect(out.discrepancies).toHaveLength(1);
    expect(out.dropped).toBe(0);
  });

  it('keeps an explanation that echoes the words the prompt puts around the data', () => {
    const out = why('Theo Quyết định D1, Biên bản chốt giảm giá 10% cho "Gói CRM tiêu chuẩn" nhưng dòng 1 đang để chiết khấu 0%.');
    expect(out.discrepancies).toHaveLength(1);
  });

  it('drops an explanation that names a person the quote and the minutes never name', () => {
    const out = why('Anh Hùng đã chốt giảm giá 10% cho "Gói CRM tiêu chuẩn" nhưng dòng 1 đang để chiết khấu 0%.');
    expect(out.discrepancies).toHaveLength(0);
    expect(out.dropped).toBe(1);
  });
});


// The wiring of the real entry points: the model is a fake port, the answers go through askAcrossMeetings, askAcrossDecisions and writeDigest as the runtime calls them.
function portsAnswering(text: string): Ports {
  const model: ModelPort = { generate: async () => ({ text, usage: { inputTokens: 10, outputTokens: 10 } }) };
  return { model, memory: { read: async () => [], write: async () => ({ id: 'm1' }), forget: async () => undefined }, knowledge: noKnowledge };
}
const bound = (text: string) => bindPorts({ orgId: 'org-1', memberUserId: 'user-1' }, portsAnswering(text));

describe('the entry points pass the names that come with the lines', () => {
  it('askAcrossMeetings: the speaker and the meeting of a cited line, and only those', async () => {
    const result = await askAcrossMeetings(
      { question: 'Ai nói gì về giá?', lines: [{ meetingTitle: 'Họp báo giá', heldAt: '2026-10-01T09:00:00Z', startSeconds: 10, speakerLabel: 'Quân', text: 'Giữ giá cũ cho khách.' }] },
      bound(answer([
        { text: 'Theo Quân, giữ giá cũ cho khách.', cites: [1] },
        { text: 'Trong Họp báo giá, giữ giá cũ cho khách.', cites: [1] },
        { text: 'Theo Dũng, giữ giá cũ cho khách.', cites: [1] },
      ])),
    );
    expect(texts(result.answer)).toEqual(['Theo Quân, giữ giá cũ cho khách.', 'Trong Họp báo giá, giữ giá cũ cho khách.']);
    expect(result.answer.dropped).toBe(1);
  });

  it('askAcrossMeetings: a name of the question may be repeated', async () => {
    const result = await askAcrossMeetings(
      { question: 'Anh Khôi nói gì về giá?', lines: [{ meetingTitle: 'Họp báo giá', heldAt: '2026-10-01T09:00:00Z', startSeconds: 10, speakerLabel: 'Người nói 1', text: 'Giữ giá cũ cho khách.' }] },
      bound(answer([{ text: 'Theo anh Khôi, giữ giá cũ cho khách.', cites: [1] }])),
    );
    expect(result.answer.sentences).toHaveLength(1);
  });

  it('askAcrossDecisions: the meeting of a cited decision, and no other name', async () => {
    const result = await askAcrossDecisions(
      { question: 'Giá thế nào?', lines: [{ meetingTitle: 'Họp bán hàng', heldOn: '2026-10-01', position: 1, text: 'Giữ giá cũ cho khách.' }] },
      bound(answer([
        { text: 'Trong Họp bán hàng, giữ giá cũ cho khách.', cites: [1] },
        { text: 'Anh Hùng giữ giá cũ cho khách.', cites: [1] },
        { text: 'Giữ giá cũ cho khách của anh Hùng.', cites: [1] },
      ])),
    );
    expect(texts(result.answer)).toEqual(['Trong Họp bán hàng, giữ giá cũ cho khách.']);
    expect(result.answer.dropped).toBe(2);
  });

  it('writeDigest: the meeting title of a fact, and no other name', async () => {
    const result = await writeDigest(
      { facts: [{ kind: 'decision', text: 'Giữ giá cũ.', meeting: 'Họp bán hàng', date: '2026-10-01' }] },
      bound(answer([
        { text: 'Trong Họp bán hàng, giữ giá cũ.', cites: [1] },
        { text: 'Trong cuộc họp của anh Hùng, giữ giá cũ.', cites: [1] },
      ])),
    );
    expect(texts(result.answer)).toEqual(['Trong Họp bán hàng, giữ giá cũ.']);
    expect(result.answer.dropped).toBe(1);
  });
});

describe('brief: the facts of one brief share their names', () => {
  it('a sentence that cites only the decision may name the customer of a deal fact, not a stranger', () => {
    const facts = [{ text: 'Chốt giữ giá cũ.' }, { text: 'Deal mở cho khách Công ty Sao Mai, giai đoạn báo giá.' }];
    const out = checkBrief(
      answer([
        { text: 'Với khách Công ty Sao Mai, buổi trước chốt giữ giá cũ.', cites: [1] },
        { text: 'Với khách Công ty Hùng Vương, buổi trước chốt giữ giá cũ.', cites: [1] },
      ]),
      facts,
    );
    expect(texts(out)).toEqual(['Với khách Công ty Sao Mai, buổi trước chốt giữ giá cũ.']);
    expect(out.dropped).toBe(1);
  });

  it('the digest keeps to the cited facts', () => {
    const facts = [{ text: 'Chốt giữ giá cũ.' }, { text: 'Deal mở cho khách Công ty Sao Mai.' }];
    const out = checkDigest(answer([{ text: 'Với khách Công ty Sao Mai, chốt giữ giá cũ.', cites: [1] }]), facts);
    expect(out.sentences).toHaveLength(0);
  });
});
