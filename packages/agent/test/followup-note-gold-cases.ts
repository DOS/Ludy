// SPDX-License-Identifier: AGPL-3.0-only
// The cases of the personal-note follow-up gold set (#12183): the facts a recorder's follow-up note is written from (the summary, the decisions and the action items with their owner and day), taken from the
// meetings of the digest gold set (a bakery, a furniture shop, an accounting office, and one meeting held in English). Every name, meeting and figure is invented and public. The CI test replays canned notes
// through the scorer; the live eval gives the same facts to a real endpoint and reports how often the note leaves a line out, moves an owner or a day, or is refused.
import type { FollowupNoteFacts } from '../src/member-vy/meeting-followup-note.ts';

interface Raw {
  id: string;
  lang: 'vi' | 'en';
  summary: string;
  decisions: string[];
  items: Array<{ title: string; who: string; when: string }>;
}

export interface FollowupNoteGoldCase {
  id: string;
  language: 'vi' | 'en';
  orgName: string;
  facts: FollowupNoteFacts;
}

const RAW: readonly Raw[] = [
  { id: 'week-bakery', lang: 'vi', summary: 'Các quyết định và việc cần làm của tuần.', decisions: ['Giữ giá bơ 192.000 đồng một ký đến hết tháng năm.', 'Thuê xe tải của anh Bách để giao hàng Tết.', 'Mở thêm ca sáng thứ bảy từ ngày 29/11.'], items: [{ title: 'Gửi báo giá bằng văn bản cho chị Cúc', who: 'Bách', when: 'trước thứ hai' }, { title: 'Kiểm kê kho bột', who: 'Hương', when: 'trước thứ năm' }, { title: 'Làm thử bánh sừng bò với bơ mới và báo kết quả', who: 'Sơn', when: '' }] },
  { id: 'week-furniture', lang: 'vi', summary: 'Các quyết định và việc cần làm của tuần.', decisions: ['Giao đợt hai cho anh Phát vào thứ sáu, chậm nhất thứ năm tuần sau.', 'Giảm sáu phần trăm cho đơn của anh Phát, kèm vận chuyển và đệm ghế.', 'Gửi ảnh chụp tiến độ xưởng cho anh Phát vào cuối mỗi tuần.'], items: [{ title: 'Gửi văn bản thỏa thuận cho anh Phát', who: 'Hương', when: 'trước chiều mai' }, { title: 'Đặt xe đợt một và báo chị Hương', who: 'Tuấn', when: 'trong chiều nay' }, { title: 'Đặt thêm sáp, 100 ký', who: 'Thu', when: 'chậm nhất thứ năm' }] },
  { id: 'month-close', lang: 'vi', summary: 'Các quyết định và việc cần làm của kỳ chốt sổ.', decisions: ['Chốt sổ tháng mười vào ngày 5/11, không nhận chứng từ sau ngày đó.', 'Công nợ khách hàng quá 60 ngày chuyển sang nhóm theo dõi riêng.', 'Thuế giá trị gia tăng kỳ này nộp đúng hạn, không xin gia hạn.', 'Mua thêm một máy in hóa đơn, ngân sách tối đa 4.500.000 đồng.'], items: [{ title: 'Đối chiếu công nợ nhà cung cấp', who: 'chị Lan', when: 'trước ngày 12/11' }, { title: 'Rà soát hóa đơn điện tử còn thiếu mã của cơ quan thuế', who: 'Nam', when: '' }, { title: 'Chốt phương án thuê kho mới', who: 'Hà', when: 'trước cuối tháng' }] },
  { id: 'fortnight-en', lang: 'en', summary: 'Decisions and action items of the last two weeks.', decisions: ['Keep the butter price at 192,000 VND per kg for the Tet orders.', 'Rent the delivery truck from Bách for the Tet orders.', 'Stop buying second-grade flour.'], items: [{ title: 'Send the written quote to Cúc', who: 'Bách', when: 'before Monday' }, { title: 'Count the flour warehouse', who: 'Hương', when: 'before Thursday' }] },
];

export const FOLLOWUP_NOTE_GOLD_CASES: readonly FollowupNoteGoldCase[] = RAW.map((c) => ({
  id: c.id,
  language: c.lang,
  orgName: 'Công ty Mẫu',
  facts: { summary: c.summary, decisions: c.decisions, items: c.items },
}));
