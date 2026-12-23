// SPDX-License-Identifier: AGPL-3.0-only
// The personal-note follow-up keeps every line of the minutes (#12183): the draft refuses a note that leaves out a decision or an action item, or says an item without its owner or day; the prompt asks for it;
// and the honest losses of the guard (a rewrite it cannot tell from a dropped line) are pinned here so a change to them is seen. The must-drop and must-read rows of the guard itself are the invariant file
// test/invariant/member-vy-followup-note-coverage-core.test.ts.
import { describe, expect, it } from 'vitest';
import {
  FollowupNoteError,
  bindPorts,
  draftFollowupPersonalNote,
  noKnowledge,
  noteOmitsOrMisattributes,
  type FollowupNoteFacts,
  type MemberRef,
  type ModelPort,
  type Ports,
} from '../src/member-vy/index.ts';

const MEMBER: MemberRef = { orgId: 'org-1', memberUserId: 'recorder-1' };
const FACTS: FollowupNoteFacts = {
  summary: 'Họp tuần về giá bơ và giao hàng Tết.',
  decisions: ['Giữ giá bơ 192.000 đồng một ký đến hết tháng năm.', 'Thuê xe tải của anh Bách để giao hàng Tết.'],
  items: [
    { title: 'Gửi báo giá bằng văn bản cho chị Cúc', who: 'Bách', when: 'trước thứ hai' },
    { title: 'Kiểm kê kho bột', who: 'Hương', when: 'trước thứ năm' },
  ],
};
const FAITHFUL = [
  'Chào mọi người,',
  '',
  'Cảm ơn mọi người đã dành thời gian cho cuộc họp. Dưới đây là những điều đã thống nhất:',
  '- Giữ giá bơ 192.000 đồng một ký đến hết tháng năm.',
  '- Thuê xe tải của anh Bách để giao hàng Tết.',
  '',
  'Việc cần làm:',
  '- Bách: Gửi báo giá bằng văn bản cho chị Cúc trước thứ hai.',
  '- Hương: Kiểm kê kho bột trước thứ năm.',
  '',
  'Hẹn gặp lại.',
].join('\n');

function fakeModel(answer: string) {
  const seen: Array<{ system: string; user: string; feature?: string | undefined }> = [];
  const model: ModelPort = {
    generate: async (_who, prompt) => {
      seen.push(prompt);
      return { text: JSON.stringify({ body: answer }), usage: { inputTokens: 100, outputTokens: 50 } };
    },
  };
  const ports: Ports = { model, memory: { read: async () => [], write: async () => ({ id: 'x' }), forget: async () => undefined }, knowledge: noKnowledge };
  return { ports, seen };
}
const draftCode = async (note: string): Promise<string | null> => {
  try {
    await draftFollowupPersonalNote({ language: 'vi', orgName: 'Công ty Test', facts: FACTS }, bindPorts(MEMBER, fakeModel(note).ports));
    return null;
  } catch (error) {
    return error instanceof FollowupNoteError ? error.code : 'OTHER';
  }
};

describe('draftFollowupPersonalNote keeps every line of the minutes (#12183)', () => {
  it('returns a note that says every decision and every item with its owner and day', async () => {
    expect(await draftCode(FAITHFUL)).toBe(null);
  });
  it('refuses a note without a decision, without an item, with an owner swapped or a day swapped, or without an owner', async () => {
    const lines: Array<[string, string]> = [
      ['no decision', FAITHFUL.replace('- Thuê xe tải của anh Bách để giao hàng Tết.\n', '')],
      ['no item', FAITHFUL.replace('- Hương: Kiểm kê kho bột trước thứ năm.\n', '')],
      ['owners swapped', FAITHFUL.replace('- Bách: Gửi báo giá', '- Hương: Gửi báo giá').replace('- Hương: Kiểm kê', '- Bách: Kiểm kê')],
      ['days swapped', FAITHFUL.replace('cho chị Cúc trước thứ hai', 'cho chị Cúc trước thứ năm').replace('kho bột trước thứ năm', 'kho bột trước thứ hai')],
      ['no owner', FAITHFUL.replace('- Bách: Gửi báo giá', '- Gửi báo giá')],
    ];
    for (const [name, note] of lines) expect(await draftCode(note), name).toBe('FOLLOWUP_NOTE_REFUSED');
  });
  it('asks the model for it', async () => {
    const fake = fakeModel(FAITHFUL);
    await draftFollowupPersonalNote({ language: 'vi', orgName: 'Công ty Test', facts: FACTS }, bindPorts(MEMBER, fake.ports));
    expect(fake.seen[0]?.system.includes('COVERAGE RULES')).toBe(true);
  });
});

// What the guard cannot tell from a dropped line. Each is refused, the recorder keeps the structured layout (which lists every line of the minutes by construction).
describe('the honest losses of the guard', () => {
  const lose = (note: string) => noteOmitsOrMisattributes(FACTS, note);
  it('refuses an owner named in the sentence before the item', () => {
    expect(lose(['Chào mọi người,', '', ...FACTS.decisions.map((d) => `- ${d}`), '', 'Bách phụ trách việc sau. Gửi báo giá bằng văn bản cho chị Cúc trước thứ hai. Hương phụ trách việc sau. Kiểm kê kho bột trước thứ năm.'].join('\n'))).toBe(true);
  });
  it('refuses a decision cut short to under 70% of its words, and keeps one cut a little', () => {
    expect(lose(FAITHFUL.replace('- Thuê xe tải của anh Bách để giao hàng Tết.', '- Thuê xe tải.'))).toBe(true);
    expect(lose(FAITHFUL.replace('- Thuê xe tải của anh Bách để giao hàng Tết.', '- Thuê xe tải của anh Bách để giao hàng.'))).toBe(false);
  });
  it('refuses an item whose title is reworded to under 70% of its words', () => {
    expect(lose(FAITHFUL.replace('Kiểm kê kho bột', 'Rà soát kho bột'))).toBe(true);
  });
  it('refuses a note in another language than the minutes', () => {
    expect(lose('Hello everyone,\n\n- Keep the butter price at 192,000 VND per kg.\n- Rent the truck from Bách.\n- Bách: send the written quote to Cúc before Monday.\n- Hương: count the flour warehouse before Thursday.')).toBe(true);
  });
  it('does not read a note against thousands of lines: past the work bound the note counts as saying nothing and is refused', () => {
    const items = Array.from({ length: 1_200 }, (_, i) => ({ title: `Gửi báo giá số ${i}`, who: 'Bách', when: '' }));
    const body = Array.from({ length: 450 }, (_, i) => `- Bách gửi báo giá số ${i}.`).join('\n');
    const started = Date.now();
    expect(noteOmitsOrMisattributes({ summary: '', decisions: [], items }, body)).toBe(true);
    expect(Date.now() - started < 2_000).toBe(true);
  });
  it('reads 200 near-identical decisions against two sentences that all of them match in well under a second (the rivals of a flip check are parsed once, not once per sentence)', () => {
    const name = (i: number): string => String.fromCharCode(97 + (i % 26)) + String.fromCharCode(97 + (Math.floor(i / 26) % 26)) + 'x';
    const decisions = Array.from({ length: 200 }, (_, i) => `Gửi báo giá cho khách hàng thân thiết loại ${name(i)}.`);
    const started = Date.now();
    expect(noteOmitsOrMisattributes({ summary: '', decisions, items: [] }, '- Gửi báo giá cho khách hàng thân thiết loại.\n- Không gửi báo giá cho khách hàng thân thiết loại.')).toBe(true);
    expect(Date.now() - started < 1_000).toBe(true);
  });
  it('refuses a title that holds "TP. HCM" (the full stop splits the sentence)', () => {
    const facts: FollowupNoteFacts = { summary: '', decisions: [], items: [{ title: 'Gửi báo giá cho khách ở TP. HCM', who: 'Bách', when: 'trước thứ hai' }] };
    expect(noteOmitsOrMisattributes(facts, '- Bách: Gửi báo giá cho khách ở TP. HCM trước thứ hai.')).toBe(true);
  });
  it('refuses the layout that gives the owner and the day in a heading over bullet items', () => {
    const facts: FollowupNoteFacts = { summary: '', decisions: [], items: [{ title: 'Gửi báo giá cho khách', who: 'Bách', when: 'trước thứ hai' }, { title: 'Kiểm kê kho bột', who: 'Bách', when: 'trước thứ hai' }] };
    expect(noteOmitsOrMisattributes(facts, 'Bách, trước thứ hai:\n- Gửi báo giá cho khách\n- Kiểm kê kho bột')).toBe(true);
  });
});

// What the guard does not read (#12192): a line said with its verb turned to the opposite, with no negation word.
describe('known gaps (#12192)', () => {
  const facts: FollowupNoteFacts = { summary: '', decisions: ['Duyệt đề xuất giá mới'], items: [{ title: 'Kiểm kê kho bột', who: 'Hương', when: 'trước thứ năm' }] };
  it.todo('refuses "Hương hủy việc kiểm kê kho bột trước thứ năm" for "Hương kiểm kê kho bột trước thứ năm" (#12192)');
  it.todo('refuses "Hủy đề xuất giá mới" for "Duyệt đề xuất giá mới" (#12192)');
  it.todo('refuses "Không giữ giá bơ đến hết tháng năm." for the decision "Giữ giá bơ đến hết tháng năm." (the negation check misses it; #12192)');
  it('refuses "Gửi báo giá cho khách An, gửi báo giá cho khách Bình." for the decisions "Gửi báo giá cho khách An." and "Không gửi báo giá cho khách Bình." (the negated decision is not said: counted as left out)', () => {
    const facts: FollowupNoteFacts = { summary: '', decisions: ['Gửi báo giá cho khách An.', 'Không gửi báo giá cho khách Bình.'], items: [] };
    expect(noteOmitsOrMisattributes(facts, 'Gửi báo giá cho khách An, gửi báo giá cho khách Bình.')).toBe(true);
  });
  it('is silent on them today (pinned only so a change is seen)', () => {
    expect(noteOmitsOrMisattributes(facts, '- Duyệt đề xuất giá mới.\n- Hương hủy việc kiểm kê kho bột trước thứ năm.')).toBe(false);
  });
});

describe('the work bounds', () => {
  it('refuses one sentence that says 60 items with their owners and days without reading it, and reads 40 of them', () => {
    const make = (k: number) => Array.from({ length: k }, (_, i) => ({ title: `kiểm kê m${i}`, who: `Người${i % 7} Họ${i}`, when: i % 2 ? `trước ${10 + (i % 15)}/12` : 'thứ ba' }));
    const sentence = (items: ReturnType<typeof make>) => `${items.map((x) => `${x.who} ${x.title} ${x.when}`).join(', ')}.`;
    const forty = make(40);
    const sixty = make(60);
    const started = Date.now();
    expect(noteOmitsOrMisattributes({ summary: '', decisions: [], items: forty }, sentence(forty))).toBe(false);
    expect(noteOmitsOrMisattributes({ summary: '', decisions: [], items: sixty }, sentence(sixty))).toBe(true);
    expect(Date.now() - started < 1_000).toBe(true);
  });
  it('refuses one sentence that says hundreds of items (each with its own owner) in well under half a second', () => {
    // The first version took about 1.1 s for 600 such items, growing with the cube of the count (the result alone is the same on both trees, so this is a timing row and lives here).
    const items = Array.from({ length: 700 }, (_, i) => ({ title: 'kiểm kê', who: `o${i}`, when: '' }));
    const body = `${items.map((x) => x.who).join(' ')} kiểm kê`.slice(0, 4000);
    const started = Date.now();
    expect(noteOmitsOrMisattributes({ summary: '', decisions: [], items }, body)).toBe(true);
    expect(Date.now() - started < 500, 'takes well under half a second').toBe(true);
  });
  it('refuses a thank-you to another owner that restates the item without its own owner (a "cảm ơn X" exemption would also let "Cảm ơn Hương đã gửi báo giá" through)', () => {
    const two: FollowupNoteFacts = { summary: '', decisions: [], items: [{ title: 'Gửi báo giá cho khách', who: 'Bách', when: '' }, { title: 'Kiểm kê kho bột', who: 'Hương', when: '' }] };
    expect(noteOmitsOrMisattributes(two, '- Bách: Gửi báo giá cho khách.\n- Hương: Kiểm kê kho bột.\n\nCảm ơn Hương đã nhắc việc gửi báo giá cho khách.')).toBe(true);
  });
  it('keeps what it cannot tell (pinned so a change is seen): both owners named in a restating sentence', () => {
    const two: FollowupNoteFacts = { summary: '', decisions: [], items: [{ title: 'Gửi báo giá cho khách', who: 'Bách', when: '' }, { title: 'Kiểm kê kho bột', who: 'Hương', when: '' }] };
    expect(noteOmitsOrMisattributes(two, '- Bách: Gửi báo giá cho khách.\n- Hương: Kiểm kê kho bột.\n\nHương gửi báo giá cho khách thay Bách.')).toBe(false);
  });
  it('refuses the contrived honorific case now: the honorific moved into each other\'s item titles reads as the owners swapped (the best-matching item takes the sentence)', () => {
    const honorifics: FollowupNoteFacts = { summary: '', decisions: [], items: [{ title: 'Gửi cho chị Nguyễn', who: 'Anh Nguyễn', when: '' }, { title: 'Gửi cho anh Nguyễn', who: 'Chị Nguyễn', when: '' }] };
    expect(noteOmitsOrMisattributes(honorifics, '- Chị Nguyễn: Gửi cho chị Nguyễn.\n- Anh Nguyễn: Gửi cho anh Nguyễn.')).toBe(true);
});
  it('refuses 100 short sentences against 4,000 identical items, or 4,000 identical decisions, in well under a second (the best match is worked out once per sentence)', () => {
    // The first version of the best match compared every pair of an item and a sentence that says it: 10 s for this shape.
    const body = Array.from({ length: 100 }, () => 'kiểm kê.').join('\n');
    const items = Array.from({ length: 4_000 }, () => ({ title: 'kiểm kê', who: 'Bách', when: '' }));
    const decisions = Array.from({ length: 4_000 }, () => 'kiểm kê');
    const started = Date.now();
    expect(noteOmitsOrMisattributes({ summary: '', decisions: [], items }, body)).toBe(true);
    expect(noteOmitsOrMisattributes({ summary: '', decisions, items: [] }, body)).toBe(true);
    expect(Date.now() - started < 1_000, 'takes well under a second').toBe(true);
  });
  it('refuses a faithful note that opens the first item with a lead-in phrase before a second item in the same sentence (the nearest-owner check reads distances; pinned so a change is seen)', () => {
    const two: FollowupNoteFacts = { summary: '', decisions: [], items: [{ title: 'Gửi báo giá cho khách', who: 'Bách', when: '' }, { title: 'Kiểm kê kho bột', who: 'Hương', when: '' }] };
    expect(noteOmitsOrMisattributes(two, '- Bách sẽ phụ trách việc gửi báo giá cho khách, còn Hương kiểm kê kho bột.')).toBe(true);
  });
});

