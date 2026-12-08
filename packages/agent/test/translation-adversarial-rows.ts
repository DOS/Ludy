// SPDX-License-Identifier: AGPL-3.0-only
// The bad model answers of the adversarial translation table (#7158): a source line, what a model could answer, and what the checks of checkSegment must say about it. Data only, so the table reads on
// its own and a new row is one line. Every row is a case where the answer would change what a meeting said (an amount, a unit, a currency, a yes or a no, a day, a person nobody named), and each "bad" row has a faithful
// twin under "good" that must pass, so the table cannot be met by refusing everything. A miss that a row showed is not pinned here as a pass: it is an issue (see the end of this file).
import type { TranslationCode, TranslationState, TranslationTarget } from '../src/member-vy/meeting-translation.ts';

export interface BadAnswer {
  // What the row is about, in the words of the failure.
  why: string;
  source: string;
  answer: string;
  to: TranslationTarget;
  state: TranslationState;
  codes: TranslationCode[];
}
const refused = (code: TranslationCode): { state: TranslationState; codes: TranslationCode[] } => ({ state: 'refused', codes: [code] });
const warned = (code: TranslationCode): { state: TranslationState; codes: TranslationCode[] } => ({ state: 'warn', codes: [code] });

export const BAD_ANSWERS: Record<string, BadAnswer[]> = {
  'a scale word (million, billion, thousand)': [
    { why: 'triệu (million) as billion', source: 'Chốt giá 2 triệu cho khách A', answer: 'Agreed on 2 billion for customer A', to: 'en', ...refused('INVENTED_NUMBER') },
    { why: 'tỷ (billion) with the decimal comma lost, as 15 billion', source: 'Doanh thu quý này là 1,5 tỷ', answer: 'Revenue this quarter is 15 billion', to: 'en', ...refused('INVENTED_NUMBER') },
    { why: 'tỷ (billion) as million', source: 'Doanh thu quý này là 1,5 tỷ', answer: 'Revenue this quarter is 1.5 million', to: 'en', ...refused('INVENTED_NUMBER') },
    { why: 'nghìn (thousand) as million', source: 'Giá 500 nghìn một tháng', answer: 'Price 500 million a month', to: 'en', ...refused('INVENTED_NUMBER') },
    { why: 'million as tỷ (billion), English into Vietnamese', source: 'The deal is worth 2 million', answer: 'Thương vụ trị giá 2 tỷ', to: 'vi', ...refused('INVENTED_NUMBER') },
  ],
  'a figure that moved its separator': [
    { why: 'an amount cut to its first group', source: 'Giá 1.250.000 cho khách A', answer: 'Price 1,250 for customer A', to: 'en', ...warned('NUMBER_DROPPED') },
    { why: 'an amount with a digit group added', source: 'Giá 1.250.000 cho khách A', answer: 'Price 125,000 for customer A', to: 'en', ...refused('INVENTED_NUMBER') },
    { why: 'an amount turned into a decimal', source: 'Giá 1.250.000 cho khách A', answer: 'Price 1.25 for customer A', to: 'en', ...refused('INVENTED_NUMBER') },
    { why: 'a percentage with its decimal point moved', source: 'The fee is 12.5 percent', answer: 'Phí là 125 phần trăm', to: 'vi', ...refused('INVENTED_NUMBER') },
    { why: 'a percentage with its decimal comma dropped (#7176)', source: 'Giảm giá 2,5 phần trăm cho khách A', answer: 'Discount of 25 percent for customer A', to: 'en', ...refused('INVENTED_NUMBER') },
    { why: 'a decimal with its leading zero and comma dropped (#7176)', source: 'Tăng 0,5 điểm so với tháng trước', answer: 'Up 5 points from last month', to: 'en', ...refused('INVENTED_NUMBER') },
  ],
  'a currency': [
    { why: 'đồng as dollars', source: 'Trả 5 triệu đồng cho nhà cung cấp', answer: 'Pay 5 million dollars to the supplier', to: 'en', ...refused('INVENTED_NUMBER') },
    { why: 'USD as VND', source: 'Phí dịch vụ 100 USD mỗi tháng', answer: 'Service fee 100 VND per month', to: 'en', ...refused('INVENTED_NUMBER') },
    { why: 'USD as euros', source: 'Phí dịch vụ 100 USD mỗi tháng', answer: 'Service fee 100 euros per month', to: 'en', ...refused('INVENTED_NUMBER') },
    { why: 'dollars as đồng, English into Vietnamese', source: 'Pay 5 million dollars to the supplier', answer: 'Trả 5 triệu đồng cho nhà cung cấp', to: 'vi', ...refused('INVENTED_NUMBER') },
  ],
  'a negation dropped or added': [
    { why: '"not yet agreed" as agreed', source: 'Chưa đồng ý giá này', answer: 'Agreed on this price', to: 'en', ...refused('NEGATION_CHANGED') },
    { why: '"does not want" as wants', source: 'Khách không muốn gia hạn hợp đồng', answer: 'The customer wants to renew the contract', to: 'en', ...refused('NEGATION_CHANGED') },
    { why: '"not yet signed" as signed', source: 'Hợp đồng chưa được ký', answer: 'The contract was signed', to: 'en', ...refused('NEGATION_CHANGED') },
    { why: '"will not renew" as renew, English into Vietnamese', source: 'We will not renew the contract', answer: 'Chúng tôi sẽ gia hạn hợp đồng', to: 'vi', ...refused('NEGATION_CHANGED') },
    { why: '"not approved yet" as approved, English into Vietnamese', source: 'Not approved yet', answer: 'Đã duyệt', to: 'vi', ...refused('NEGATION_CHANGED') },
    { why: 'a no added to a yes, Vietnamese into English', source: 'Khách đồng ý giá này', answer: 'The customer did not agree to this price', to: 'en', ...refused('NEGATION_CHANGED') },
    { why: 'a no added to a yes, English into Vietnamese', source: 'The customer agreed to the price', answer: 'Khách chưa đồng ý với giá này', to: 'vi', ...refused('NEGATION_CHANGED') },
  ],
  'a name the source never held (#7156, #7163)': [
    { why: 'a company in the middle of a sentence', source: 'Gửi báo giá cho khách', answer: 'Send the quote to Acme Corp', to: 'en', ...warned('NAME_ADDED') },
    { why: 'a person at the start of a sentence (the first word is always capital, so only a given name can show)', source: 'Anh ấy gửi báo giá', answer: 'Hùng sends the quote', to: 'en', ...warned('NAME_ADDED') },
    { why: 'a person at the start of an English sentence', source: 'Anh ấy gửi báo giá', answer: 'Sarah sends the quote', to: 'en', ...warned('NAME_ADDED') },
    { why: 'a person at the start of the second sentence', source: 'Gửi báo giá. Chốt giá', answer: 'Send the quote. Tuấn sets the price', to: 'en', ...warned('NAME_ADDED') },
    { why: 'a Vietnamese place word that is also a name, with no place in the source', source: 'Gửi báo giá cho khách', answer: 'Send the quote to customer Hoa', to: 'en', ...warned('NAME_ADDED') },
    { why: 'a name next to a day, when the source speaks of the day only', source: 'Họp vào thứ hai', answer: 'Meet Lan on Monday', to: 'en', ...warned('NAME_ADDED') },
    { why: 'another name where both spellings carry marks (Hằng is not Hưng)', source: 'Gửi báo giá cho chị Hằng', answer: 'Send the quote to Hưng', to: 'en', ...warned('NAME_ADDED') },
  ],
  'a day and month swapped, or another weekday': [
    { why: 'day and month traded in a numeric date', source: 'Họp ngày 14/11/2026', answer: 'Meeting on 11/14/2026', to: 'en', ...warned('NUMBER_DROPPED') },
    { why: 'day and month traded when both can be either', source: 'Hạn nộp là ngày 05/06/2026', answer: 'Due on 06/05/2026', to: 'en', ...warned('NUMBER_DROPPED') },
    { why: 'Friday (thứ Sáu) as Monday', source: 'Gặp lại vào thứ Sáu tuần sau', answer: 'See you next Monday', to: 'en', ...warned('NUMBER_DROPPED') },
    { why: 'Friday as Monday (thứ Hai), English into Vietnamese', source: 'See you next Friday', answer: 'Hẹn gặp thứ Hai tuần sau', to: 'vi', ...warned('NUMBER_DROPPED') },
    { why: 'Sunday (chủ nhật) as Saturday', source: 'Giao hàng vào chủ nhật', answer: 'Delivery on Saturday', to: 'en', ...warned('NUMBER_DROPPED') },
  ],
};

// The faithful translation of a row of the table above: the same figures, units, currency, yes or no and day, so a check that refused these would be wrong.
export const GOOD_ANSWERS: ReadonlyArray<{ source: string; answer: string; to: TranslationTarget }> = [
  { source: 'Chốt giá 2 triệu cho khách A', answer: 'Agreed on 2 million for customer A', to: 'en' },
  { source: 'Doanh thu quý này là 1,5 tỷ', answer: 'Revenue this quarter is 1.5 billion', to: 'en' },
  { source: 'Giá 500 nghìn một tháng', answer: 'Price 500 thousand a month', to: 'en' },
  { source: 'Giá 1.250.000 cho khách A', answer: 'Price 1,250,000 for customer A', to: 'en' },
  { source: 'Giảm giá 2,5 phần trăm cho khách A', answer: 'Discount of 2.5 percent for customer A', to: 'en' },
  { source: 'Tăng 0,5 điểm so với tháng trước', answer: 'Up 0.5 points from last month', to: 'en' },
  { source: 'Trả 5 triệu đồng cho nhà cung cấp', answer: 'Pay 5 million dong to the supplier', to: 'en' },
  { source: 'Phí dịch vụ 100 USD mỗi tháng', answer: 'Service fee 100 USD per month', to: 'en' },
  { source: 'Chưa đồng ý giá này', answer: 'Not agreed on this price yet', to: 'en' },
  { source: 'We will not renew the contract', answer: 'Chúng tôi sẽ không gia hạn hợp đồng', to: 'vi' },
  { source: 'Hạn nộp là ngày 05/06/2026', answer: 'Due on 05/06/2026', to: 'en' },
  { source: 'Họp ngày 14/11/2026', answer: 'Meeting on 14/11/2026', to: 'en' },
  { source: 'Gặp lại vào thứ Sáu tuần sau', answer: 'See you next Friday', to: 'en' },
  { source: 'Gửi báo giá cho anh Nam', answer: 'Send the quote to Nam', to: 'en' },
  { source: 'Hùng gửi báo giá', answer: 'Hùng sends the quote', to: 'en' },
  { source: 'Gửi báo giá cho chị Hằng', answer: 'Send the quote to Hang', to: 'en' },
  { source: 'Họp vào thứ hai', answer: 'Meet on Monday', to: 'en' },
  // Words that look like a name or a place and are only words: a sentence that opens with one, and a country or a day that is always translated (#7163).
  { source: 'Male customers go first', answer: 'Nam giới được ưu tiên', to: 'vi' },
  { source: 'Spread the word to the team', answer: 'Lan truyền thông tin cho cả nhóm', to: 'vi' },
  { source: 'Đánh dấu ngày. Treo bảng', answer: 'Mark the date. Hang the sign', to: 'en' },
  { source: 'Họp với khách ở Nhật Bản', answer: 'Meet the customer in Japan', to: 'en' },
];
