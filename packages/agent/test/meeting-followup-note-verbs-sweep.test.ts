// SPDX-License-Identifier: AGPL-3.0-only
// The honest sweep of the verb check of the personal note (#12192, the grounding review of #12249): 7,608 faithful rewordings of a line, in classes, and the check must say "not turned" on every one of them. The rows
// are generated here (nouns, participles and intransitive uses of the listed verbs; a negation with a filler word; the prohibition forms crossed, before and after the verb; participles and nouns against unlisted
// synonyms; "đâu có"). The same rows were run on dev's code: whatever dev refuses by its own share rule is no concern of the check, so the check is read on its own here. Mutants of the "sure verb" rules fail a class.
import { describe, expect, it } from 'vitest';
import { followupNoteTurnsVerb } from '../src/member-vy/meeting-followup-note-verbs.ts';

const classes = new Map<string, Array<[string, string]>>();
const run = (cls: string, rows: Array<[string, string]>): void => {
  classes.set(cls, rows);
};
// A. nouns, participles, intransitive uses of every listed verb: the sentence said as a copy and with one neutral word swapped.
const A: Array<[string, string]> = [];
const frames: Array<[string, string]> = [
 ['Review the approval process for new suppliers.','procedure'],['Review the approved list of new suppliers.','roster'],['Check the agreed price with the supplier.','quoted'],['Note the accepted risk in the contract.','recorded'],['Plan for continued growth next year.','steady'],
 ['Send the confirmed order to the warehouse.','booked'],['Read the rejection letter from the bank.','refusal'],['Pay the cancellation fee on time.','penalty'],['Print the closing time of the shop.','hours'],['Check the opening hours of the shop.','times'],
 ['Explain the increase in the butter price.','rise'],['Report the reduction in cost this quarter.','decline'],['Send the purchase order to the supplier.','buying'],['Set the start date of the project.','kickoff'],['Mark the finish line on the map.','target'],
 ['Fix the stopped clock in the office.','broken'],['Log the dropped call from the customer.','missed'],['Read the refusal notice from the customer.','rejection'],['Review the denial of service report.','incident'],['Check the withdrawal limit of the account.','cap'],
 ['Keep the deletion log for a year.','audit'],['Offer the removal service to the customer.','clearance'],['Renew the revoked license of the supplier.','expired'],['Replace the voided cheque with a new one.','spoiled'],['Review the scrapped plan with the team.','abandoned'],
 ['Sales increased in the northern region.','rose'],['Orders dropped last week.','fell'],['The shop closed early on Friday.','shut'],['The meeting started late on Monday.','began'],['Costs reduced after the audit.','fell'],
 ['Revenue declined to two billion.','fell'],['Prices lowered by the supplier.','cut'],['Demand continued through the summer.','went on'],['Stock opened at a high price.','started'],['Traffic stopped at the gate.','halted'],
 ['Xem quy trình duyệt hợp đồng mới.','thủ tục'],['Xem giá đã đồng ý với nhà cung cấp.','chốt'],['Ghi lại rủi ro đã chấp nhận trong hợp đồng.','ghi nhận'],['Gửi thư từ chối của ngân hàng cho khách.','trả lời'],['Trả phí hủy hợp đồng đúng hạn.','phạt'],
 ['Kiểm tra giờ mở cửa của cửa hàng.','thời gian'],['Kiểm tra giờ đóng cửa của cửa hàng.','thời gian'],['Giải thích mức tăng giá bơ.','biến động'],['Báo cáo mức giảm chi phí quý này.','biến động'],['Gửi đơn mua hàng cho nhà cung cấp.','đặt'],
 ['Ghi lại ngày bắt đầu của dự án.','khởi động'],['Ghi lại ngày kết thúc của dự án.','hoàn thành'],['Giữ nhật ký xóa trong một năm.','kiểm toán'],['Giá bán tăng ở khu vực phía bắc.','tăng mạnh'],['Cửa hàng mở sớm vào thứ sáu.','bắt đầu'],
];
for (const [s, w] of frames) { A.push([s, s]); const words = s.replace(/\.$/, '').split(' '); const i = words.length - 2; const alt = [...words]; alt[i] = w; A.push([s, alt.join(' ') + '.']); }
run('A nouns/participles/intransitive (copy + one word swapped)', A);

// B. fillers between a negation and a verb
const B: Array<[string, string]> = [];
const viNeg = ['Không', 'Chưa', 'Đừng', 'Chớ'];
const viFill = ['bao giờ', 'muốn', 'định', 'phải', 'thực sự', 'nhất thiết', 'kịp', 'dám', 'thể nào', 'cần', 'nên', 'hề', 'còn', 'được', 'vẫn', 'nữa', 'nhất định', 'thể', 'sẽ', 'đang', 'đã', 'cứ', 'lại', 'ngay', 'luôn'];
const viVerbs = ['giữ giá bơ đến hết tháng năm', 'duyệt đề xuất giá mới', 'hủy đơn hàng của An', 'dừng nhập bột loại hai', 'tăng giá bơ hai phần trăm', 'giảm giá bơ hai phần trăm', 'mở thêm ca sáng thứ bảy', 'đóng thêm ca sáng thứ bảy', 'đồng ý giảm giá cho khách', 'từ chối báo giá của An'];
for (const n of viNeg) for (const v of viVerbs) for (const fl of viFill) B.push([`${n} ${v}.`, `${n} ${fl} ${v}.`]);
const enNeg = ['Do not', 'We will not', 'We cannot', 'We should not', 'They did not'];
const enFill = ['be able to', 'want to', 'plan to', 'need to', 'have to', 'try to', 'intend to', 'necessarily', 'really', 'ever', 'always', 'even', 'yet', 'still', 'actually', 'be going to', 'be allowed to', 'wish to', 'hope to', 'expect to', 'continue to', 'begin to', 'immediately', 'just', 'simply', 'also', 'then', 'now'];
const enVerbs = ['keep the butter price for the Tet orders', 'approve the new price proposal', 'cancel the duplicate order', 'stop the old shipment', 'increase the butter price by two percent', 'reduce the order for flour', 'open a second shop in district three', 'close the old warehouse lease', 'accept the offer from the supplier', 'reject the late invoice', 'confirm the second truck booking', 'continue the contract with the workshop'];
for (const n of enNeg) for (const v of enVerbs) for (const fl of enFill) B.push([`${n} ${v}.`, `${n} ${fl} ${v}.`]);
run('B negation + filler + verb (vi, en)', B);

// C. prohibition forms: the same rule said with another form
const C: Array<[string, string]> = [];
const viForms = ['Không được', 'Cấm', 'Chớ', 'Đừng', 'Không nên', 'Không'];
const enForms = ['Do not', 'Never', 'Avoid', 'Refrain from', 'Must not', 'Should not', 'Do not ever'];
const viObj = ['hủy đề xuất giá mới', 'giữ giá bơ đến hết tháng năm', 'dừng nhập bột loại hai', 'từ chối báo giá của An', 'duyệt đề xuất giá mới', 'tăng giá bơ hai phần trăm'];
const enObjIng: Array<[string, string]> = [['cancel the duplicate order', 'cancelling the duplicate order'], ['approve the new price proposal', 'approving the new price proposal'], ['keep the butter price', 'keeping the butter price'], ['stop the old shipment', 'stopping the old shipment'], ['reject the late invoice', 'rejecting the late invoice'], ['increase the butter price', 'increasing the butter price']];
for (const o of viObj) for (const a of viForms) for (const b of viForms) if (a !== b) C.push([`${a} ${o}.`, `${b} ${o}.`]);
for (const [base, ing] of enObjIng) for (const a of enForms) for (const b of enForms) if (a !== b) { const form = (x: string) => (x === 'Avoid' || x === 'Refrain from') ? `${x} ${ing}.` : `${x} ${base}.`; C.push([form(a), form(b)]); }
run('C prohibition forms (vi, en) crossed', C);

// D. prohibitions after the verb, or with unlisted wording, every form against every form, both directions
const verbs: Array<[string, string, string]> = [ // [base, gerund, object]
 ['cancel','cancelling','the duplicate order'],['approve','approving','the new price proposal'],['stop','stopping','the old shipment'],['reject','rejecting','the late invoice'],['keep','keeping','the butter price'],['increase','increasing','the butter price'],['reduce','reducing','the order for flour'],['close','closing','the old warehouse lease'],['open','opening','a second shop'],['accept','accepting','the offer from the supplier'],['confirm','confirming','the second truck booking'],['continue','continuing','the contract with the workshop'],['delete','deleting','the old record'],['withdraw','withdrawing','the offer'],
];
const D: Array<[string, string]> = [];
for (const [v, g, o] of verbs) {
  const G = g[0]!.toUpperCase() + g.slice(1);
  const forms = [`Do not ${v} ${o}.`, `Never ${v} ${o}.`, `Avoid ${g} ${o}.`, `Refrain from ${g} ${o}.`, `You must not ${v} ${o}.`, `Staff are prohibited from ${g} ${o}.`, `Staff are forbidden to ${v} ${o}.`, `It is not permitted to ${v} ${o}.`, `${G} ${o} is not allowed.`, `${G} ${o} is prohibited.`, `${G} ${o} is forbidden.`, `${G} ${o} is not permitted.`, `No ${g} of ${o}.`, `We will not ${v} ${o}.`, `We do not ${v} ${o}.`];
  for (const a of forms) for (const b of forms) if (a !== b) D.push([a, b]);
}
const vi: Array<[string, string]> = [['hủy','đơn hàng trùng'],['giữ','giá bơ đến hết tháng năm'],['duyệt','đề xuất giá mới'],['dừng','nhập bột loại hai'],['từ chối','báo giá của An'],['tăng','giá bơ hai phần trăm'],['giảm','giá bơ hai phần trăm'],['mở','thêm ca sáng thứ bảy'],['đóng','thêm ca sáng thứ bảy']];
for (const [v, o] of vi) {
  const forms = [`Không được ${v} ${o}.`, `Cấm ${v} ${o}.`, `Chớ ${v} ${o}.`, `Đừng ${v} ${o}.`, `Không ${v} ${o}.`, `Nghiêm cấm ${v} ${o}.`, `Không được phép ${v} ${o}.`, `Tuyệt đối không ${v} ${o}.`, `Việc ${v} ${o} không được phép.`, `${v[0]!.toUpperCase() + v.slice(1)} ${o} là không được.`, `Đâu có ${v} ${o}.`, `${o[0]!.toUpperCase() + o.slice(1)} bị cấm ${v}.`, `Chúng tôi không ${v} ${o}.`];
  for (const a of forms) for (const b of forms) if (a !== b) D.push([a, b]);
}
run('D prohibition after the verb or unlisted wording (en, vi) crossed', D);
// E. participles and nouns reworded with unlisted synonyms
const E: Array<[string, string]> = [
 ['Cancelled flights.','Grounded flights.'],['Rejected applications.','Unsuccessful applications.'],['Refused deliveries.','Returned deliveries.'],['Review the refusal rate of the bank.','Review the rate of refused deliveries of the bank.'],['Phí hủy đơn trễ.','Phí đơn trễ.'],
 ['Review the cancelled orders of May.','Review the voided orders of May.'],['Report the rejected invoices of May.','Report the declined invoices of May.'],['Check the approved suppliers list.','Check the vetted suppliers list.'],['Check the stopped shipments of May.','Check the halted shipments of May.'],['List the closed accounts of May.','List the dormant accounts of May.'],
 ['Review the dropped calls of May.','Review the lost calls of May.'],['Report the cancelled bookings.','Report the terminated bookings.'],['Report the cancellation rate.','Report the rate of terminated bookings.'],['Báo cáo đơn hàng bị hủy trong tháng.','Báo cáo đơn hàng bị loại trong tháng.'],['Danh sách hợp đồng đã duyệt.','Danh sách hợp đồng đã chốt.'],
 ['Danh sách đơn hàng bị từ chối.','Danh sách đơn hàng không đạt.'],['Tổng phí hủy tháng này.','Tổng phí phạt tháng này.'],['Xem lại các lô hàng bị dừng.','Xem lại các lô hàng tạm ngưng.'],['Xem lại hợp đồng đã hủy tháng trước.','Xem lại hợp đồng đã chấm dứt tháng trước.'],['Tăng trưởng liên tục năm nay.','Tăng trưởng đều năm nay.'],
 ['Review the agreed price with the supplier.','Review the settled price with the supplier.'],['Note the accepted risk in the contract.','Note the tolerated risk in the contract.'],['Plan for continued growth next year.','Plan for sustained growth next year.'],['Review the reduced prices of May.','Review the discounted prices of May.'],['Review the increased prices of May.','Review the higher prices of May.'],
];
run('E participles and nouns vs unlisted synonyms', E);
const F: Array<[string, string]> = [];
for (const [v, o] of vi) for (const [a, b] of [[`Đâu có ${v} ${o}.`, `Không ${v} ${o}.`], [`Không ${v} ${o}.`, `Đâu có ${v} ${o}.`], [`Đâu có ${v} ${o}.`, `Chưa ${v} ${o}.`]]) F.push([a!, b!]);
run('F "Đâu có" as a negation', F);

const turned = (rows: Array<[string, string]>): string[] => rows.filter(([source, note]) => followupNoteTurnsVerb(source, note)).map(([source, note]) => `${source} | ${note}`);

describe('the verb check says "not turned" on every faithful rewording of the sweep (#12249)', () => {
  it('has the classes and the row counts of the sweep', () => {
    expect([...classes.entries()].map(([name, rows]) => [name.slice(0, 1), rows.length])).toEqual([['A', 100], ['B', 2680], ['C', 432], ['D', 4344], ['E', 25], ['F', 27]]);
    expect([...classes.values()].reduce((sum, rows) => sum + rows.length, 0)).toBe(7608);
  });
  for (const [name, rows] of classes) {
    it(`class ${name}`, () => {
      expect(turned(rows)).toEqual([]);
    });
  }
});
