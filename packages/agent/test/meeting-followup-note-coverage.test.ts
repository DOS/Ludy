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
import { followupNoteTurnsVerb } from '../src/member-vy/meeting-followup-note-verbs.ts';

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

// The measurement of the verb check (#12192): 22 decisions and items that hold a verb of a pair, each said as a faithful copy, reworded with a verb of the same end, and turned to the opposite end; and 10 lines that hold
// a pair word as a noun or another verb. On dev the opposites were kept 19 of 22; with the check none is.
const VERB_ROWS: Array<[string,string,string]> = [
 ['Duyệt đề xuất giá mới.','Chấp nhận đề xuất giá mới.','Hủy đề xuất giá mới.'],
 ['Phê duyệt ngân sách quý bốn.','Duyệt ngân sách quý bốn.','Từ chối ngân sách quý bốn.'],
 ['Chấp nhận báo giá của nhà cung cấp mới.','Duyệt báo giá của nhà cung cấp mới.','Bác bỏ báo giá của nhà cung cấp mới.'],
 ['Giữ giá bơ đến hết tháng năm.','Giữ nguyên giá bơ đến hết tháng năm.','Dừng giá bơ đến hết tháng năm.'],
 ['Giữ nguyên lịch giao hàng Tết.','Giữ lịch giao hàng Tết.','Hủy lịch giao hàng Tết.'],
 ['Tiếp tục hợp đồng với xưởng Phát.','Giữ hợp đồng với xưởng Phát.','Dừng hợp đồng với xưởng Phát.'],
 ['Tăng giá bơ hai phần trăm.','Nâng giá bơ hai phần trăm.','Giảm giá bơ hai phần trăm.'],
 ['Giảm sáu phần trăm cho đơn của anh Phát.','Hạ sáu phần trăm cho đơn của anh Phát.','Tăng sáu phần trăm cho đơn của anh Phát.'],
 ['Mở thêm ca sáng thứ bảy.','Bắt đầu thêm ca sáng thứ bảy.','Đóng thêm ca sáng thứ bảy.'],
 ['Mở cửa hàng thứ hai ở quận ba.','Bắt đầu cửa hàng thứ hai ở quận ba.','Đóng cửa hàng thứ hai ở quận ba.'],
 ['Từ chối đơn hàng của An.','Bác bỏ đơn hàng của An.','Chấp nhận đơn hàng của An.'],
 ['Hủy hợp đồng thuê kho cũ.','Dừng hợp đồng thuê kho cũ.','Duyệt hợp đồng thuê kho cũ.'],
 ['Dừng nhập bột loại hai.','Ngừng nhập bột loại hai.','Tiếp tục nhập bột loại hai.'],
 ['Ngừng chạy quảng cáo tuần này.','Dừng chạy quảng cáo tuần này.','Tiếp tục chạy quảng cáo tuần này.'],
 ['Approve the new price proposal.','Accept the new price proposal.','Reject the new price proposal.'],
 ['Keep the butter price for the Tet orders.','Keep the butter price for the Tet orders.','Stop the butter price for the Tet orders.'],
 ['Reject the late invoice from the supplier.','Decline the late invoice from the supplier.','Approve the late invoice from the supplier.'],
 ['Cancel the second truck booking.','Cancel the second truck booking.','Confirm the second truck booking.'],
 ['Increase the butter price by two percent.','Raise the butter price by two percent.','Reduce the butter price by two percent.'],
 ['Reduce the order for second-grade flour.','Lower the order for second-grade flour.','Increase the order for second-grade flour.'],
 ['Open a second shop in district three.','Start a second shop in district three.','Close a second shop in district three.'],
 ['Close the old warehouse lease.','Finish the old warehouse lease.','Open the old warehouse lease.'],
];

const NOUN_ROWS: Array<[string,string]> = [
 ['Bỏ phiếu chọn mẫu bao bì vào thứ sáu.','Bỏ phiếu chọn mẫu bao bì vào thứ sáu.'],
 ['Đóng gói hàng Tết cho anh Phát.','Đóng gói hàng Tết cho anh Phát.'],
 ['Đóng thuế giá trị gia tăng đúng hạn.','Nộp thuế giá trị gia tăng đúng hạn.'],
 ['Nâng cấp hạ tầng mạng của kho.','Nâng cấp hạ tầng mạng của kho.'],
 ['Gặp bác Hùng để bàn giá bơ.','Gặp bác Hùng để bàn giá bơ.'],
 ['Chốt sổ vào cuối tháng mười.','Chốt sổ vào cuối tháng mười.'],
 ['Gửi báo giá trước the end of the month.','Gửi báo giá trước the end of the month.'],
 ['Nhận xét của khách về mẫu mới.','Nhận xét của khách về mẫu mới.'],
 ['Hết hạn hợp đồng vào ngày 30/11.','Hết hạn hợp đồng vào ngày 30/11.'],
 ['Xác nhận lịch giao hàng với xưởng.','Xác nhận lịch giao hàng với xưởng.'],
];

// Faithful rewordings that the verb check must not refuse (the grounding review of #12249): the converse of a pair is the same event seen from the other party, other words cancel as well as the listed ones,
// and two negations make a plain verb.
const KEEP_ROWS: Array<[string, string]> = [
  ['Đại lý mua hàng tồn kho.', 'Bán hàng tồn kho cho đại lý.'],
  ['Bán hàng tồn kho cho đại lý.', 'Đại lý mua hàng tồn kho.'],
  ['Trả lại hàng lỗi cho nhà cung cấp.', 'Nhà cung cấp nhận lại hàng lỗi.'],
  ['Nhà cung cấp nhận lại hàng lỗi.', 'Trả lại hàng lỗi cho nhà cung cấp.'],
  ['Hoàn lại tiền đặt cọc cho khách.', 'Khách nhận lại tiền đặt cọc.'],
  ['Khách nhận lại tiền đặt cọc.', 'Hoàn lại tiền đặt cọc cho khách.'],
  ['The dealer buys the old stock.', 'Sell the old stock to the dealer.'],
  ['Hủy đơn hàng trùng.', 'Xóa đơn hàng trùng.'],
  ['Hủy đơn hàng trùng.', 'Rút lại đơn hàng trùng.'],
  ['Cancel the duplicate order.', 'Delete the duplicate order.'],
  ['Cancel the duplicate order.', 'Remove the duplicate order.'],
  ['Cancel the duplicate order.', 'Call off the duplicate order.'],
  ['Cancel the duplicate order.', 'Void the duplicate order.'],
  ['Turn down the music in the shop at night.', 'Lower the music in the shop at night.'],
  ['Review declining sales in the northern region.', 'Review falling sales in the northern region.'],
  ['Do not immediately approve the new price proposal.', 'Do not approve the new price proposal immediately.'],
  ['Review the cancellation terms in the supplier contract.', 'Review the termination terms in the supplier contract.'],
  ['Review the approval terms in the supplier contract.', 'Review the sign-off terms in the supplier contract.'],
  ['Không được hủy đề xuất giá mới.', 'Cấm hủy đề xuất giá mới.'],
  ['Stop the shop from closing during the Tet holidays.', 'Keep the shop from closing during the Tet holidays.'],
  ['We declined the new price proposal.', 'We have declined the new price proposal.'],
  ['Không giữ giá bơ đến hết tháng năm.', 'Đâu có giữ giá bơ đến hết tháng năm.'],
  ['Không thể không giữ giá bơ đến hết tháng năm.', 'Giữ giá bơ đến hết tháng năm.'],
 ['Continue to reject the late invoice from the supplier.', 'Continue rejecting the late invoice from the supplier.'],
 ['Keep the music down in the shop at night.', 'Turn down the music in the shop at night.'],
 ['Keep the project on hold until the supplier confirms the new price.', 'Halt the project until the supplier confirms the new price.'],
 ['Reduce the ratio of late deliveries to on-time deliveries at the bakery this month.', 'Increase the ratio of on-time deliveries to late deliveries at the bakery this month.'],
 ['We refuse to cancel the new supplier order.', 'We agree to keep the new supplier order.'],
 ['We have yet to reject the new supplier contract.', 'We have not yet rejected the new supplier contract.'],
];
// The grounding review of #12249: a negation with a word between it and its verb that the lead-in list does not know ("Không bao giờ giữ", "We will not be able to keep") is a negation the check cannot place, so it
// stays silent on that verb; the same sentence with the plain negation must not read as a flip. And an intransitive "declined" is the fall of a figure, not a refusal.
const FILLED: Array<[string, string]> = [
  ...['Không giữ giá bơ đến hết tháng năm.', 'Chưa duyệt đề xuất giá mới.'].flatMap((source) =>
    ['bao giờ', 'muốn', 'định', 'phải', 'thực sự', 'nhất thiết', 'kịp', 'dám', 'thể nào'].map((filler): [string, string] => [source, source.replace(/^(\S+)/u, `$1 ${filler}`)]),
  ),
  ...['keep the butter price for the Tet orders', 'approve the new price proposal'].flatMap((verb) =>
    ['be able to', 'want to', 'plan to', 'need to', 'have to', 'try to', 'intend to', 'necessarily'].map((filler): [string, string] => [`Do not ${verb}.`, `We will not ${filler} ${verb}.`]),
  ),
  ['Sales declined to five percent.', 'Sales fell to five percent.'],
  ['Revenue declined to two billion.', 'Revenue fell to two billion.'],
  ['Revenue fell to two billion.', 'Revenue declined to two billion.'],
  ['Margins declined to their lowest level.', 'Margins fell to their lowest level.'],
  ['Orders declined this month.', 'Orders fell this month.'],
];
// The honest sweep of #12249 against dev's code (3,212 rows; "Refrain from" said as "Avoid" is refused by dev's own share rule and is not in it: nouns, participles and intransitive uses of every listed verb; every negation with each filler of vi and en; the prohibition forms crossed): the classes below were the
// only new refusals it found. An aspect verb before "to" ("continue to cancel") is the start of a verb phrase, not a verb of its own; "refrain from" is a prohibition like "avoid".
const ASPECT: Array<[string, string]> = ['cancel the duplicate order', 'stop the old shipment', 'close the old warehouse lease', 'reject the late invoice'].flatMap((verb) =>
  ['Do not', 'We will not', 'We cannot', 'They did not'].flatMap((neg): Array<[string, string]> => [[`${neg} ${verb}.`, `${neg} continue to ${verb}.`], [`${neg} ${verb}.`, `${neg} begin to ${verb}.`], [`${neg} ${verb}.`, `${neg} proceed to ${verb}.`]]),
);
const REFRAIN: Array<[string, string]> = [['cancelling the duplicate order', 'Avoid'], ['approving the new price proposal', 'Avoid'], ['stopping the old shipment', 'Avoid'], ['rejecting the late invoice', 'Avoid'], ['increasing the butter price', 'Avoid']].flatMap(
  ([ing, from]): Array<[string, string]> => [[`${from} ${ing}.`, `Refrain from ${ing}.`]],
);
const verbRefused = (source: string, note: string): boolean => noteOmitsOrMisattributes({ summary: '', decisions: [source], items: [] }, `- ${note}`);
describe('the verb check, measured (#12192)', () => {
  it('refuses every line turned to the opposite verb (22 of 22)', () => {
    expect(VERB_ROWS.filter(([source, , opposite]) => !verbRefused(source, opposite)).map(([source]) => source)).toEqual([]);
  });
  it('reads every faithful copy and every same-end rewording but "Từ chối" as "Bác bỏ" (two words of five reworded, under the 70% share: an honest loss of the share rule, not of the verb check)', () => {
    expect(VERB_ROWS.filter(([source]) => verbRefused(source, source)).map(([source]) => source)).toEqual([]);
    expect(VERB_ROWS.filter(([source, same]) => verbRefused(source, same)).map(([source]) => source)).toEqual(['Từ chối đơn hàng của An.']);
  });
  it('reads a pair word used as a noun or another verb (bỏ phiếu, đóng gói, hạ tầng, bác Hùng, the end of the month, nhận xét)', () => {
    expect(NOUN_ROWS.filter(([source, note]) => verbRefused(source, note)).map(([source]) => source)).toEqual([]);
  });
});

// What the verb check does not read (#12192, pinned so a change is seen): the rows that must be dropped and read are in the invariant file.
describe('what the verb check leaves alone (#12192)', () => {
  it('turns only a verb of the same thing: "Approve the quote" as "Reject the quote" is a flip, "Reduce the waiting time" as "Increase the speed of service" and a list reordered around "and" are not', () => {
    expect(verbRefused('Approve the quote from the flour supplier for December.', 'Reject the quote from the flour supplier for December.')).toBe(true);
    expect(verbRefused('Duyệt báo giá của nhà cung cấp bột tháng mười hai.', 'Hủy báo giá của nhà cung cấp bột tháng mười hai.')).toBe(true);
    expect(verbRefused('Reduce the waiting time for customers at the bakery counter every morning.', 'Increase the speed of service for customers at the bakery counter every morning.')).toBe(false);
    expect(verbRefused('Open the new branch in district three and close the old branch in district one.', 'Close the old branch in district one and open the new branch in district three.')).toBe(false);
    expect(verbRefused('Mở chi nhánh mới ở quận ba và đóng chi nhánh cũ ở quận một.', 'Đóng chi nhánh cũ ở quận một và mở chi nhánh mới ở quận ba.')).toBe(false);
  });
  it('reads the object word with its diacritics folded, and "turn down" a heater as no refusal', () => {
    expect(verbRefused('Hủy đề xuất giá mới của nhà cung cấp bột.', 'Duyệt de xuat giá mới của nhà cung cấp bột.')).toBe(true);
    expect(verbRefused('Turn down the offer from the packaging supplier.', 'Accept the offer from the packaging supplier.')).toBe(true);
    expect(verbRefused('Turn down the heater in the office at night.', 'Keep the heater low in the office at night.')).toBe(false);
  });
  it('is silent on a clause that also holds the other end of the pair where it cannot place it (a list of two things after a noun subject)', () => {
    expect(followupNoteTurnsVerb('Tổ bán hàng sẽ tăng giá hộp bánh và giảm giá bánh mì ổ.', 'Tổ bán hàng sẽ giảm giá bánh mì ổ và tăng giá hộp bánh.')).toBe(false);
  });
  it('turns a verb only when the clause is the same word for word otherwise (the verbs, negations and lead-in words aside), and reads a list joined by "and"', () => {
    expect(verbRefused('Stop the new bakery project until March.', 'Keep the new bakery project on hold until March.')).toBe(false);
    expect(verbRefused('Stop the new bakery project until March.', 'Keep the new bakery project until March.')).toBe(true);
    expect(verbRefused('We approve the new quote from the supplier and open the old shop in district three.', 'We approve the new quote from the supplier and close the old shop in district three.')).toBe(true);
    expect(verbRefused('Chúng ta sẽ duyệt báo giá mới của nhà cung cấp bột.', 'Chúng ta không duyệt báo giá mới của nhà cung cấp bột.')).toBe(true);
    expect(verbRefused('Do not reject the quote from the flour supplier immediately.', 'Reject the quote from the flour supplier immediately.')).toBe(true);
  });
  it('reads "have yet to" as a negation, and "not yet to" as one negation (the grounding review of #12269)', () => {
    expect(verbRefused('We have yet to approve the quote from the supplier.', 'We approve the quote from the supplier.')).toBe(true);
    expect(verbRefused('We are not yet to approve the quote from the supplier.', 'We approve the quote from the supplier.')).toBe(true);
    // On the check itself: the whole guard also has its own share rule, which refuses these two (dev too).
    expect(followupNoteTurnsVerb('We are not yet to approve the quote from the supplier.', 'We have not yet approved the quote from the supplier.')).toBe(false);
    expect(followupNoteTurnsVerb('We have yet to approve the quote from the supplier.', 'We have not yet approved the quote from the supplier.')).toBe(false);
  });
  it.todo('refuses "Hủy đơn hàng của An." for "Đơn hàng của An." and "Đơn hàng của An." for "Hủy đơn hàng của An." (a cancelling verb present on one side and missing on the other: the cancel rule of the first round was CUT, it refused 273 faithful rewordings of the reviewer sweep, "Cancel the order" against "The order is cancelled"; only the pair flip, both sides holding opposite verbs, is read; #12192)');
  it('reads the Vietnamese aspect word as no noun: "Chúng tôi đã duyệt" against "Chúng tôi đã hủy" is a flip, and "Hợp đồng đã hủy" (the contract that was cancelled) is not read', () => {
    expect(verbRefused('Chúng tôi đã duyệt báo giá của nhà cung cấp bột.', 'Chúng tôi đã hủy báo giá của nhà cung cấp bột.')).toBe(true);
    expect(verbRefused('Chúng tôi đã hủy báo giá của nhà cung cấp bột.', 'Chúng tôi đã duyệt báo giá của nhà cung cấp bột.')).toBe(true);
    expect(verbRefused('Chúng tôi sẽ duyệt hợp đồng với nhà cung cấp bột.', 'Chúng tôi sẽ hủy hợp đồng với nhà cung cấp bột.')).toBe(true);
    expect(verbRefused('Chúng tôi đã duyệt hợp đồng với nhà cung cấp bột.', 'Hợp đồng với nhà cung cấp bột đã hủy.')).toBe(false);
  });
  it('reads "not just keep ... but also" as no negation of the verb (a review finding)', () => {
    expect(verbRefused('We will not just keep the butter price for the Tet orders but also offer free delivery.', 'We will keep the butter price for the Tet orders and also offer free delivery.')).toBe(false);
    expect(verbRefused('We will not simply keep the butter price for the Tet orders.', 'We will keep the butter price for the Tet orders.')).toBe(false);
  });
  it.todo('refuses "Hương hủy việc kiểm kê kho bột" for "Hương kiểm kê kho bột" and "Bách từ chối gửi báo giá" for "Bách gửi báo giá" (a verb right after a name is not told from a participle after a noun, so it is unsure; #12192)');
  it('keeps the 39 faithful rewordings of the second grounding review: a negation the lead-in list does not reach, an intransitive declined', () => {
    expect(FILLED.filter(([source, note]) => verbRefused(source, note)).map(([source, note]) => `${source} / ${note}`)).toEqual([]);
    expect(FILLED.length).toBe(39);
  });
  it('stops the adverb walk at a clause mark: "Không, vẫn giữ" is a negation and then a plain "vẫn giữ" (the note guard hands the check one clause, so this is read on the check itself)', () => {
    expect(followupNoteTurnsVerb('Không, vẫn giữ giá bơ đến hết tháng năm.', 'Vẫn giữ giá bơ đến hết tháng năm.')).toBe(false);
    expect(followupNoteTurnsVerb('Không vẫn giữ giá bơ đến hết tháng năm.', 'Vẫn giữ giá bơ đến hết tháng năm.')).toBe(true);
  });
  it('keeps an aspect verb before "to" and "refrain from" as the plain negation and prohibition they are (the sweep of the grounding review)', () => {
    expect([...ASPECT, ...REFRAIN].filter(([source, note]) => verbRefused(source, note)).map(([source, note]) => `${source} / ${note}`)).toEqual([]);
    expect(ASPECT).toHaveLength(48);
    expect(REFRAIN).toHaveLength(5);
  });
  it('still refuses what it can place: a plain or a lead-in negation turned, and a refusal of an offer', () => {
    expect(verbRefused('Không giữ giá bơ đến hết tháng năm.', 'Giữ giá bơ đến hết tháng năm.')).toBe(true);
    expect(verbRefused('Do not approve the new price proposal.', 'Approve the new price proposal.')).toBe(true);
    expect(verbRefused('Decline the offer from the supplier.', 'Accept the offer from the supplier.')).toBe(true);
    expect(verbRefused('Declined the offer from the supplier.', 'Accepted the offer from the supplier.')).toBe(true);
  });
  it('keeps every faithful reworking of the grounding reviews (dev keeps them too): converse pairs, other cancelling verbs, a double negation', () => {
    expect(KEEP_ROWS.filter(([source, note]) => verbRefused(source, note)).map(([source, note]) => `${source} / ${note}`)).toEqual([]);
  });
  it.todo('refuses "Bán hàng tồn kho cho đại lý" for "Mua hàng tồn kho từ đại lý" (a converse pair needs to know who does what; mua/bán and nhận/trả lại are not read; #12192)');
  it('keeps a cancelling verb written as a negation ("Hủy đơn hàng" as "sẽ không được thực hiện"): the two do not share a verb pair', () => {
    const facts: FollowupNoteFacts = { summary: '', decisions: ['Hủy đơn hàng của An.'], items: [] };
    expect(noteOmitsOrMisattributes(facts, '- Đơn hàng của An sẽ không được thực hiện.')).toBe(false);
  });
  it('refuses "Từ chối báo giá của An" written as "Không chấp nhận báo giá của An" (two words of six reworded, under the 70% share), though both say the same', () => {
    const facts: FollowupNoteFacts = { summary: '', decisions: ['Từ chối báo giá của An.'], items: [] };
    expect(noteOmitsOrMisattributes(facts, '- Không chấp nhận báo giá của An.')).toBe(true);
  });
  it('refuses "Gửi báo giá cho khách An, gửi báo giá cho khách Bình." for the decisions "Gửi báo giá cho khách An." and "Không gửi báo giá cho khách Bình." (the negated decision is not said: counted as left out)', () => {
    const facts: FollowupNoteFacts = { summary: '', decisions: ['Gửi báo giá cho khách An.', 'Không gửi báo giá cho khách Bình.'], items: [] };
    expect(noteOmitsOrMisattributes(facts, 'Gửi báo giá cho khách An, gửi báo giá cho khách Bình.')).toBe(true);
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

