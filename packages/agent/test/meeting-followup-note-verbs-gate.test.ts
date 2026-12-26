// SPDX-License-Identifier: AGPL-3.0-only
// The reviewer's gate of #12249 (3,712 faithful rewordings in 8 classes, both directions, as the grounding review generated them): the verb check of the personal note must say "not turned" on every one of them.
// Dev's code refuses 706 of them by its own share rule, which is no concern of the check; the check is read on its own here, and the whole note guard was run on the same rows: it refuses the same 706 as dev and
// not one more. The rows are generated, not listed.
import { describe, expect, it } from 'vitest';
import { followupNoteTurnsVerb } from '../src/member-vy/meeting-followup-note-verbs.ts';

const rows: Array<[string, string, string]> = [];
const add = (cat: string, a: string, b: string, both = true): void => { rows.push([cat, a, b]); if (both) rows.push([cat, b, a]); };
// S1 nouns, participles, adjectives, intransitive uses (en)
const S1en: Array<[string, string]> = [
 ['The approval process for new suppliers takes two weeks.', 'The sign-up process for new suppliers takes two weeks.'],
 ['Continued growth is expected in the northern stores this quarter.', 'Further growth is expected in the northern stores this quarter.'],
 ['Use the agreed price for all Tet orders from the bakery.', 'Use the settled price for all Tet orders from the bakery.'],
 ['The accepted risk is a late delivery from the flour supplier.', 'The known risk is a late delivery from the flour supplier.'],
 ['Cancelled flights were refunded to the travelling staff last week.', 'Grounded flights were refunded to the travelling staff last week.'],
 ['A stopped project still needs a final report for the board.', 'A paused project still needs a final report for the board.'],
 ['Opening hours of the new branch are eight to six on weekdays.', 'Business hours of the new branch are eight to six on weekdays.'],
 ['The closing balance must match the bank statement for October.', 'The end balance must match the bank statement for October.'],
 ['Rejected applications get a short reply from Lan by Friday.', 'Unsuccessful applications get a short reply from Lan by Friday.'],
 ['Send the approved budget to the board before the Friday meeting.', 'Send the final budget to the board before the Friday meeting.'],
 ['Refused deliveries go back to the supplier on the next truck.', 'Returned deliveries go back to the supplier on the next truck.'],
 ['Keep the dropped items list for the stock count on Monday.', 'Keep the removed items list for the stock count on Monday.'],
 ['Sales declined in the northern stores during October.', 'Sales fell in the northern stores during October.'],
 ['Revenue declined to two billion in the third quarter.', 'Revenue fell to two billion in the third quarter.'],
 ['The confirmed orders ship from the main warehouse on Monday.', 'The firm orders ship from the main warehouse on Monday.'],
 ['Increased costs of butter hit the margin of the cake line.', 'Higher costs of butter hit the margin of the cake line.'],
 ['Reduced hours for the night shift start in November.', 'Shorter hours for the night shift start in November.'],
 ['The opening price of the new cake is fifty thousand.', 'The launch price of the new cake is fifty thousand.'],
 ['Finished goods stay in the cold room until the truck arrives.', 'Ready goods stay in the cold room until the truck arrives.'],
 ['The closed branch hands its stock to the main store this week.', 'The shut branch hands its stock to the main store this week.'],
 ['Raised concerns about the oven go to the maintenance team.', 'Reported concerns about the oven go to the maintenance team.'],
 ['Lowered prices for the old stock apply until the end of month.', 'Cut prices for the old stock apply until the end of month.'],
 ['The starting salary for the new bakers stays as it is.', 'The entry salary for the new bakers stays as it is.'],
 ['Kept samples go to the quality team on Thursday.', 'Retained samples go to the quality team on Thursday.'],
 ['A denied claim can be appealed within thirty days.', 'A refused claim can be appealed within thirty days.'],
 ['The cancellation fee for late orders is waived this month.', 'The late order fee is waived this month.'],
 ['Price increases for flour take effect in December.', 'Price rises for flour take effect in December.'],
 ['The stopping point for the delivery route is the north gate.', 'The last stop for the delivery route is the north gate.'],
 ['Declining orders from the north need a closer look by Lan.', 'Falling orders from the north need a closer look by Lan.'],
 ['Rejected cakes are logged by the quality team every evening.', 'Faulty cakes are logged by the quality team every evening.'],
 ['Cancelled orders are listed in the weekly report for Lan.', 'Voided orders are listed in the weekly report for Lan.'],
 ['Approved leave for December is posted on the staff board.', 'Granted leave for December is posted on the staff board.'],
 ['The refusal rate of deliveries fell to two percent.', 'The rate of refused deliveries fell to two percent.'],
 ['Opening stock for the new month is counted on the first day.', 'Starting stock for the new month is counted on the first day.'],
];
for (const [a, b] of S1en) add('S1en', a, b);
// S1 vi
const S1vi: Array<[string, string]> = [
 ['Quy trình phê duyệt nhà cung cấp mới mất hai tuần.', 'Quy trình xét duyệt nhà cung cấp mới mất hai tuần.'],
 ['Giá đã đồng ý áp dụng cho mọi đơn Tết của tiệm bánh.', 'Giá đã thống nhất áp dụng cho mọi đơn Tết của tiệm bánh.'],
 ['Các chuyến bay bị hủy đã được hoàn tiền cho nhân viên.', 'Các chuyến bay không bay đã được hoàn tiền cho nhân viên.'],
 ['Giờ mở cửa của chi nhánh mới là tám giờ đến sáu giờ.', 'Giờ làm việc của chi nhánh mới là tám giờ đến sáu giờ.'],
 ['Số dư cuối kỳ phải khớp sao kê ngân hàng tháng mười.', 'Số dư khi đóng sổ phải khớp sao kê ngân hàng tháng mười.'],
 ['Doanh số giảm ở các cửa hàng phía bắc trong tháng mười.', 'Doanh số đi xuống ở các cửa hàng phía bắc trong tháng mười.'],
 ['Đơn bị từ chối được ghi vào báo cáo tuần cho chị Lan.', 'Đơn không được nhận được ghi vào báo cáo tuần cho chị Lan.'],
 ['Hàng bị trả lại được đưa về kho chính vào thứ hai.', 'Hàng hoàn được đưa về kho chính vào thứ hai.'],
 ['Dự án đã dừng vẫn cần báo cáo cuối cho ban giám đốc.', 'Dự án tạm ngưng vẫn cần báo cáo cuối cho ban giám đốc.'],
 ['Chi phí tăng của bơ làm giảm lãi của dòng bánh kem.', 'Chi phí bơ cao hơn làm giảm lãi của dòng bánh kem.'],
 ['Lễ khai trương chi nhánh mới vào thứ bảy tuần sau.', 'Lễ mở cửa chi nhánh mới vào thứ bảy tuần sau.'],
 ['Phí hủy đơn trễ được miễn trong tháng này.', 'Phí đơn trễ được miễn trong tháng này.'],
 ['Hàng tồn đã giảm giá bán đến hết tháng.', 'Hàng tồn đã hạ giá bán đến hết tháng.'],
 ['Biên bản kết thúc dự án gửi ban giám đốc trước thứ sáu.', 'Biên bản đóng dự án gửi ban giám đốc trước thứ sáu.'],
 ['Mẫu đã giữ lại chuyển cho tổ chất lượng vào thứ năm.', 'Mẫu lưu chuyển cho tổ chất lượng vào thứ năm.'],
 ['Ngân sách đã duyệt gửi ban giám đốc trước cuộc họp thứ sáu.', 'Ngân sách chính thức gửi ban giám đốc trước cuộc họp thứ sáu.'],
];
for (const [a, b] of S1vi) add('S1vi', a, b);
// S2 fillers between negation and verb
const objVi = 'đề xuất giá mới của nhà cung cấp bột';
const verbsVi = ['duyệt', 'giữ', 'hủy', 'tăng', 'mở', 'đóng', 'từ chối', 'tiếp tục', 'chấp nhận', 'dừng'];
const fillVi = ['bao giờ', 'muốn', 'định', 'phải', 'thực sự', 'nhất thiết', 'kịp', 'dám', 'thể nào', 'hề', 'còn', 'nên', 'cần', 'được', 'có', 'hẳn', 'thật sự', 'tính', 'chịu', 'vội', 'cần phải', 'nên vội', 'được phép', 'có ý định', 'có kế hoạch', 'tiếp tục', 'bắt đầu'];
for (const v of verbsVi) for (const f of fillVi) for (const n of ['Không', 'Chưa']) add('S2vi', `${n} ${v} ${objVi}.`, `${n} ${f} ${v} ${objVi}.`);
const objEn = 'the new price proposal from the flour supplier';
const verbsEn = ['approve', 'keep', 'cancel', 'raise', 'open', 'close', 'reject', 'continue', 'accept', 'stop', 'confirm', 'reduce', 'start', 'refuse'];
const fillEn = ['be able to', 'want to', 'plan to', 'need to', 'have to', 'try to', 'intend to', 'ever', 'necessarily', 'currently', 'yet', 'expect to', 'seem to', 'wish to', 'hope to', 'mean to', 'get to', 'choose to', 'be allowed to', 'be required to', 'rush to', 'continue to', 'begin to', 'start to', 'proceed to', 'immediately', 'really', 'formally', 'officially', 'fully'];
for (const v of verbsEn) for (const f of fillEn) add('S2en', `Do not ${v} ${objEn}.`, `We will not ${f} ${v} ${objEn}.`);
for (const v of verbsEn) for (const f of ['formally', 'officially', 'fully', 'quickly', 'yet', 'already']) add('S2en-adv', `We do not ${v} ${objEn}.`, `We do not ${f} ${v} ${objEn}.`);
// S3 prohibition forms
for (const v of ['hủy', 'giữ', 'duyệt', 'mở', 'đóng', 'tăng', 'dừng']) {
  const forms = [`Không được ${v} ${objVi}.`, `Cấm ${v} ${objVi}.`, `Đừng ${v} ${objVi}.`, `Chớ ${v} ${objVi}.`, `Không ${v} ${objVi}.`, `Tuyệt đối không ${v} ${objVi}.`, `Nghiêm cấm ${v} ${objVi}.`];
  for (let i = 0; i < forms.length; i++) for (let j = i + 1; j < forms.length; j++) add('S3vi', forms[i] as string, forms[j] as string);
}
const ing: Record<string, string> = { approve: 'approving', keep: 'keeping', cancel: 'cancelling', raise: 'raising', open: 'opening', close: 'closing', reject: 'rejecting', continue: 'continuing', accept: 'accepting', stop: 'stopping', confirm: 'confirming' };
for (const [v, g] of Object.entries(ing)) {
  const forms = [`Do not ${v} ${objEn}.`, `Never ${v} ${objEn}.`, `Avoid ${g} ${objEn}.`, `Refrain from ${g} ${objEn}.`, `Abstain from ${g} ${objEn}.`, `Do not ever ${v} ${objEn}.`, `It is forbidden to ${v} ${objEn}.`, `We must not ${v} ${objEn}.`, `${g.charAt(0).toUpperCase() + g.slice(1)} ${objEn} is not allowed.`, `${g.charAt(0).toUpperCase() + g.slice(1)} ${objEn} is prohibited.`, `Staff are prohibited from ${g} ${objEn}.`];
  for (let i = 0; i < forms.length; i++) for (let j = i + 1; j < forms.length; j++) add('S3en', forms[i] as string, forms[j] as string);
}
// S5 subject-first faithful rewordings
for (const [v, w] of [['approve', 'approve'], ['reject', 'reject'], ['keep', 'keep'], ['cancel', 'cancel'], ['decline', 'decline']]) {
  add('S5en', `We ${v} ${objEn}.`, `The team will ${w} ${objEn}.`); add('S5en', `We ${v} ${objEn}.`, `We ${w} ${objEn} this week.`);
}

const byClass = new Map<string, Array<[string, string]>>();
for (const [cat, source, note] of rows) byClass.set(cat, [...(byClass.get(cat) ?? []), [source, note]]);

describe('the verb check on the reviewer\'s gate (#12249)', () => {
  it('has the rows of the gate', () => {
    expect(rows).toHaveLength(3712);
  });
  for (const [cat, list] of byClass) {
    it(`says "not turned" on every row of ${cat} (${list.length})`, () => {
      expect(list.filter(([source, note]) => followupNoteTurnsVerb(source, note)).map(([source, note]) => `${source} | ${note}`)).toEqual([]);
    });
  }
});
