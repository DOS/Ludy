// SPDX-License-Identifier: AGPL-3.0-only
// The reviewer's fifth sweep of #12249 (772 faithful rewordings, both directions): synonyms of one verb in five frames in English and Vietnamese, a contrast ("Do not close, but shorten" and "Shorten instead of
// closing"), lists reordered around "and", ";" and "," ("Open the new branch and close the old one" against "Close the old one and open the new branch"), quoted speech, and the same decision said through the opposite verb of
// another thing ("Reduce the waiting time" and "Increase the speed of service"). The verb check must say "not turned" on every row: a flip needs two opposite verbs that act on the same word. The rows are generated, not listed.
import { describe, expect, it } from 'vitest';
import { followupNoteTurnsVerb } from '../src/member-vy/meeting-followup-note-verbs.ts';

const rows: Array<[string, string, string]> = [];
const add = (cat: string, a: string, b: string): void => { rows.push([cat, a, b]); rows.push([cat, b, a]); };
const cap = (s: string): string => (s[0] as string).toUpperCase() + s.slice(1);
const enSyn: Record<string, string[]> = { approve: ['sign off on', 'endorse', 'okay', 'confirm', 'accept'], reject: ['turn down', 'decline', 'refuse', 'deny', 'say no to'], open: ['start', 'launch', 'begin', 'set up'], close: ['shut down', 'finish', 'wind up', 'end'], raise: ['increase', 'lift', 'put up'], lower: ['reduce', 'cut', 'bring down', 'decrease', 'drop'], keep: ['continue', 'hold', 'maintain', 'retain'], stop: ['halt', 'end', 'drop', 'discontinue', 'cease'], accept: ['approve', 'agree to', 'take up', 'confirm'], refuse: ['reject', 'decline', 'turn down'] };
const enObj: Record<string, string> = { approve: 'the budget for the Tet campaign', reject: 'the quote from the flour supplier', open: 'the new branch in district three', close: 'the old branch in district three', raise: 'the price of the Tet cake box', lower: 'the price of the Tet cake box', keep: 'the night shift at the bakery', stop: 'the night shift at the bakery', accept: 'the offer from the packaging supplier', refuse: 'the offer from the packaging supplier' };
const enFrames = [(v: string, o: string): string => `${cap(v)} ${o}.`, (v: string, o: string): string => `We will ${v} ${o}.`, (v: string, o: string): string => `The team agreed to ${v} ${o}.`, (v: string, o: string): string => `Please ${v} ${o} this week.`, (v: string, o: string): string => `Lan will ${v} ${o} on Friday.`];
for (const [v, syns] of Object.entries(enSyn)) for (const s of syns) for (const f of enFrames) add('en-syn', f(v, enObj[v] as string), f(s, enObj[v] as string));
const viSyn: Record<string, string[]> = { 'duyệt': ['phê duyệt', 'thông qua', 'chấp thuận', 'đồng ý'], 'từ chối': ['bác bỏ', 'khước từ', 'không chấp nhận', 'không duyệt'], 'mở': ['khai trương', 'bắt đầu', 'mở cửa'], 'đóng': ['đóng cửa', 'kết thúc', 'dừng hoạt động'], 'tăng': ['nâng', 'đẩy'], 'giảm': ['hạ', 'cắt giảm', 'giảm bớt'], 'giữ': ['giữ nguyên', 'duy trì', 'tiếp tục'], 'dừng': ['ngừng', 'tạm dừng', 'thôi', 'không tiếp tục'], 'chấp nhận': ['đồng ý', 'nhận', 'chấp thuận'] };
const viObj: Record<string, string> = { 'duyệt': 'ngân sách chiến dịch Tết', 'từ chối': 'báo giá của nhà cung cấp bột', 'mở': 'chi nhánh mới ở quận ba', 'đóng': 'chi nhánh cũ ở quận ba', 'tăng': 'giá hộp bánh Tết', 'giảm': 'giá hộp bánh Tết', 'giữ': 'ca đêm ở xưởng bánh', 'dừng': 'ca đêm ở xưởng bánh', 'chấp nhận': 'đề nghị của nhà cung cấp bao bì' };
const viFrames = [(v: string, o: string): string => `${cap(v)} ${o}.`, (v: string, o: string): string => `Chúng tôi sẽ ${v} ${o}.`, (v: string, o: string): string => `Hãy ${v} ${o} trong tuần này.`, (v: string, o: string): string => `Thống nhất ${v} ${o}.`, (v: string, o: string): string => `Chị Lan sẽ ${v} ${o} vào thứ sáu.`];
for (const [v, syns] of Object.entries(viSyn)) for (const s of syns) for (const f of viFrames) add('vi-syn', f(v, viObj[v] as string), f(s, viObj[v] as string));
const C: Array<[string, string]> = [
 ['Do not close the shop on Sunday, but shorten the opening hours.', 'Shorten the opening hours on Sunday instead of closing the shop.'],
 ['Do not raise the price of the cake box, but keep it for Tet.', 'Keep the price of the cake box for Tet rather than raise it.'],
 ['Not reject the quote from the flour supplier, but ask for a lower price.', 'Ask the flour supplier for a lower price instead of rejecting the quote.'],
 ['Do not stop the night shift, only reduce it to four people.', 'Reduce the night shift to four people instead of stopping it.'],
 ['Không đóng cửa hàng vào chủ nhật mà rút ngắn giờ mở cửa.', 'Rút ngắn giờ mở cửa vào chủ nhật thay vì đóng cửa hàng.'],
 ['Không tăng giá hộp bánh mà giữ nguyên cho dịp Tết.', 'Giữ nguyên giá hộp bánh cho dịp Tết thay vì tăng.'],
 ['Không từ chối báo giá của nhà cung cấp bột mà đề nghị giảm giá.', 'Đề nghị nhà cung cấp bột giảm giá thay vì từ chối báo giá.'],
 ['Không dừng ca đêm, chỉ giảm xuống bốn người.', 'Giảm ca đêm xuống bốn người thay vì dừng hẳn.'],
 ['Keep the night shift, not stop it.', 'Do not stop the night shift; keep it.'],
 ['Approve the budget, not reject it.', 'Do not reject the budget; approve it.'],
];
for (const [a, b] of C) add('contrast', a, b);
const L: Array<[string, string]> = [
 ['Approve the budget for the Tet campaign, reject the quote from the flour supplier.', 'Reject the quote from the flour supplier, approve the budget for the Tet campaign.'],
 ['Open the new branch in district three and close the old branch in district one.', 'Close the old branch in district one and open the new branch in district three.'],
 ['Raise the price of the cake box; lower the price of the bread roll.', 'Lower the price of the bread roll; raise the price of the cake box.'],
 ['Keep the morning shift and stop the night shift at the bakery.', 'Stop the night shift and keep the morning shift at the bakery.'],
 ['Duyệt ngân sách chiến dịch Tết, từ chối báo giá của nhà cung cấp bột.', 'Từ chối báo giá của nhà cung cấp bột, duyệt ngân sách chiến dịch Tết.'],
 ['Mở chi nhánh mới ở quận ba và đóng chi nhánh cũ ở quận một.', 'Đóng chi nhánh cũ ở quận một và mở chi nhánh mới ở quận ba.'],
 ['Tăng giá hộp bánh Tết; giảm giá bánh mì ổ.', 'Giảm giá bánh mì ổ; tăng giá hộp bánh Tết.'],
 ['Giữ ca sáng và dừng ca đêm ở xưởng bánh.', 'Dừng ca đêm và giữ ca sáng ở xưởng bánh.'],
 ['Accept the offer from the packaging supplier, refuse the offer from the printer.', 'Refuse the offer from the printer, accept the offer from the packaging supplier.'],
];
for (const [a, b] of L) add('list', a, b);
const Q: Array<[string, string]> = [
 ['Approve the budget for the Tet campaign.', 'Lan said: "Approve the budget for the Tet campaign."'],
 ['Approve the budget for the Tet campaign.', '"Approve the budget for the Tet campaign," Lan said.'],
 ['Reject the quote from the flour supplier.', 'Lan said: "We reject the quote from the flour supplier."'],
 ['Close the old branch in district three.', 'Lan: "close the old branch in district three".'],
 ['Duyệt ngân sách chiến dịch Tết.', 'Chị Lan nói: "Duyệt ngân sách chiến dịch Tết."'],
 ['Từ chối báo giá của nhà cung cấp bột.', 'Chị Lan nói: "Chúng ta từ chối báo giá của nhà cung cấp bột."'],
 ['Giữ ca đêm ở xưởng bánh.', '"Giữ ca đêm ở xưởng bánh", chị Lan nói.'],
 ['Keep the night shift at the bakery.', 'Lan said "keep the night shift at the bakery".'],
];
for (const [a, b] of Q) add('quote', a, b);
const A: Array<[string, string]> = [
 ['Reduce the waiting time for customers at the bakery counter every morning.', 'Increase the speed of service for customers at the bakery counter every morning.'],
 ['Stop late deliveries to the stores in district three this month.', 'Keep deliveries on time to the stores in district three this month.'],
 ['Giảm thời gian chờ của khách ở quầy bánh mỗi buổi sáng.', 'Tăng tốc độ phục vụ khách ở quầy bánh mỗi buổi sáng.'],
 ['Lower the error rate of the packing line in the Tet season.', 'Raise the accuracy of the packing line in the Tet season.'],
];
for (const [a, b] of A) add('antonym-paraphrase', a, b);

const byClass = new Map<string, Array<[string, string]>>();
for (const [cat, source, note] of rows) byClass.set(cat, [...(byClass.get(cat) ?? []), [source, note]]);

describe('the verb check on the reviewer\'s fifth sweep (#12249)', () => {
  it('has the rows of the sweep', () => {
    expect(rows).toHaveLength(772);
  });
  for (const [cat, list] of byClass) {
    it(`says "not turned" on every row of ${cat} (${list.length})`, () => {
      expect(list.filter(([source, note]) => followupNoteTurnsVerb(source, note)).map(([source, note]) => `${source} | ${note}`)).toEqual([]);
    });
  }
});
