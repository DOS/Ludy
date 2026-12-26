// SPDX-License-Identifier: AGPL-3.0-only
// The core security case of the number check that the member-mode Vy features writing about meetings share (#9390): a sentence may not change a number that the cited text writes in Vietnamese words. The check
// (`numberWordsGrounded`) used to read only the scale words of a spoken number ("mươi", "trăm", "triệu") and a few units after a digit word, so a different number with the same scale words ("hai mươi triệu" for
// the cited "ba mươi triệu"), a different percent ("bảy phần trăm" for "sáu phần trăm") or a different count of things ("ba chuyến" for "hai chuyến") passed as grounded and a forged figure reached the member.
// Kept where the invariant suite runs it from the base branch, so a pull request cannot loosen the check and its tests together; only what must be held is here (the ordinary sentences that must keep passing, and
// the limits that stay open, are in meeting-grounding.test.ts and the gold sets). Self-contained: it imports only the code under test.
import { describe, expect, it } from 'vitest';
import { checkBrief } from '../../src/member-vy/meetings-brief.ts';
import { numberWordsGrounded } from '../../src/member-vy/meeting-grounding.ts';

// A sentence that writes a number the cited text does not write, and the text it cites.
const CHANGED: ReadonlyArray<readonly [sentence: string, cited: string]> = [
  // the same scale words, another digit word in front
  ['Khách xin giảm hai mươi triệu.', 'Khách xin giảm ba mươi triệu.'],
  ['Giảm bảy mươi phần trăm cho cả đơn.', 'Giảm sáu mươi phần trăm cho cả đơn.'],
  ['Giá một trăm chín mươi hai nghìn một ký.', 'Giá một trăm chín mươi ba nghìn một ký.'],
  ['Cọc hai trăm nghìn.', 'Cọc ba trăm nghìn.'],
  ['Tổng là một triệu hai trăm nghìn.', 'Tổng là một triệu ba trăm nghìn.'],
  ['Mười lăm triệu đồng.', 'Mười hai triệu đồng.'],
  ['Hai mươi lăm ngày.', 'Hai mươi bảy ngày.'],
  ['Sáu mươi người đã ký.', 'Bảy mươi người đã ký.'],
  // a lone digit word before a percent or a count
  ['Giảm bảy phần trăm.', 'Giảm sáu phần trăm.'],
  ['Giao ba chuyến.', 'Giao hai chuyến.'],
  ['Đặt năm thùng.', 'Đặt tám thùng.'],
  ['Cần bốn người.', 'Cần hai người.'],
  ['Mua tám cái.', 'Mua chín cái.'],
  ['Lấy ba mươi ký.', 'Lấy bốn mươi ký.'],
  ['Giảm sáu phần trăm.', 'Giảm 6 phần trăm.'],
  // "năm" before a time word is the year, nothing else: it never cuts "năm trăm", and a sentence that writes "năm" itself is not grounded by a cited "năm nay"
  ['Doanh thu ba tỷ.', 'Doanh thu ba tỷ năm trăm.'],
  ['Doanh thu ba tỷ năm.', 'Doanh thu ba tỷ năm nay.'],
  ['Doanh thu ba tỷ năm trăm.', 'Doanh thu ba tỷ năm nay.'],
  // "ba triệu năm" can be "three and a half million", so "rồi" is no time word that ends the number: "ba triệu" is not grounded by it
  ['Giá chốt ba triệu.', 'Giá chốt ba triệu năm rồi.'],
  // cited lines are read each on its own, and the spellings of one unit are one key, no other unit is
  ['Ngân sách ba triệu hai.', 'Ngân sách ba triệu\nHai người phụ trách'],
  ['Có hai mươi một khách.', 'Có hai mươi\nMốt mới về.'],
  ['Giao hai kg gạo.', 'Giao hai tấn gạo.'],
  // "kí", "kilô" and "kilogam" are count units like "kg" and "ký" (#11448)
  ['Giao hai kí gạo.', 'Giao ba kg gạo.'],
  ['Giao hai kilô gạo.', 'Giao ba kg gạo.'],
  ['Giao hai kilogam gạo.', 'Giao ba ký gạo.'],
  ['Giao hai kilô gạo.', 'Giao hai tấn gạo.'],
  ['Giao hai kilôgam gạo.', 'Giao ba kg gạo.'],
  ['Giao hai kílô gạo.', 'Giao ba kg gạo.'],
  // a cited "kí" or "kilô" that is part of another word is no weight (#11448)
  ['Giao hai kg gạo.', 'Có hai kí tự mới.'],
  ['Giao hai kg gạo.', 'Có hai kí quỹ mới.'],
  ['Giao hai kg gạo.', 'Có hai KÍ TỰ.'],
  ['Giao hai kg gạo.', 'Có hai kilô mét.'],
  ['Giao hai kg gạo.', 'Có hai kí lô mét.'],
  ['Giao hai kg gạo.', 'Có hai kilô byte.'],
  ['Giao hai kg gạo.', 'Có hai kilô oát.'],
  ['Giao hai kg gạo.', 'Có hai kí\nhiệu mới.'],
  ['Giao hai kg gạo.', 'Có hai kí\u00a0\nhiệu mới.'],
  ['Giao hai kg gạo.', 'Có hai kí\u200b\nhiệu mới.'],
  ['Giao hai kg gạo.', 'Có hai kí-hiệu.'],
  ['Giao hai kg gạo.', 'Có hai kí, hiệu.'],
  // the weight context of "kí" and "ký" on the cited side (#11537, #11531)
  ['Giao hai kg gạo.', "Anh Hai kí giấy tờ rồi."],
  ['Giao hai kg gạo.', "Anh Hai ký giấy tờ rồi."],
  ['Giao hai kg gạo.', "Có hai kí cam kết."],
  ['Giao hai kg gạo.', "Có hai kí cá cược."],
  ['Giao hai kg gạo.', "Có hai kí: tự động."],
  ['Giao hai kg gạo.', "Có \"hai kí\" tự."],
  ['Giao hai kg gạo.', "Hai kí, 3 người."],
  ['Giao hai kg gạo.', "Có hai kí 3 người."],
  ['Giao hai kg gạo.', "Có hai ký 3 người."],
  ['Giao hai kg gạo.', "Có hai kí hàng hóa."],
  ['Giao hai kg gạo.', "Có hai ký tự mới."],
  ['Giao hai kg gạo.', "Có hai ký hiệu."],
  ['Giao hai kg gạo.', "Có hai ký tên."],
  ['Giao hai kg gạo.', "Có hai ký túc xá."],
  ['Giao hai kg gạo.', "Có hai ký hạt nhân."],
  ['Giao hai kg gạo.', "Có hai ký\nhiệu."],
  ['Giao hai kg gạo.', "Có hai ký\u200b\nhiệu."],
  // the SENTENCE side keeps the weight reading of #11528 (a wide context): a sentence weight is checked wherever it may be one; only the cited side is narrow (the PO's review of 456b9aa8e)
  ["Mua hai kí cá tươi.", "Mua ba kí cá tươi."],
  ["Mua hai kí bò viên.", "Mua ba kí bò viên."],
  ["Mua hai kí gà ta.", "Mua ba kí gà ta."],
  ["Mua hai kí hạt điều.", "Mua ba kí hạt điều."],
  ["Mua hai kí cam sành.", "Mua ba kí cam sành."],
  ["Mua hai kí than đá.", "Mua ba kí than đá."],
  ["Mua hai kí giấy A4.", "Mua ba kí giấy A4."],
  ["Mua hai kí hàng mẫu.", "Mua ba kí hàng mẫu."],
  ["Mua hai kilô cá tươi.", "Mua ba kilô cá tươi."],
  ["Giao hai kí, 3 người nhận.", "Giao ba kí, 3 người nhận."],
  ["Giao hai kí 3 người nhận.", "Giao ba kí 3 người nhận."],
  ["Gửi hai kí hàng mẫu.", "Gửi hàng mẫu."],
  ["Mua hai kg gạo.", "Có hai kí ba g."],
  ["Mua hai kg gạo.", "Hai kí Ba ký"],
  // review of #11567: a masked "ký" must still end a number ("tư" before it is "bốn"), "kí" and "ký" are no subunit, a decomposed or full-width "ký" is read like "ký"
  // review of #11567: "ký tặng" and "ký biếu" are the autograph compounds, no weight
  ["Giao hai kg gạo.", "Anh Hai ký tặng sách."],
  ["Giao ba kg gạo.", "Chị Ba ký tặng khách."],
  ["Giao hai kg gạo.", "Anh Hai ký biếu sách."],
  ["Có hai mươi tư vấn viên.", "Có hai mươi tư ký tự."],
  ["Có hai mươi tư vấn viên.", "Có hai mươi tư ký hiệu."],
  ["Có hai mươi tư vấn viên.", "Có hai mươi tư ký và hai người."],
  ["Mua hai kg gạo.", "Có hai kí ba kí tự."],
  ["Mua hai kg gạo.", "Mật khẩu hai kí năm kí hiệu mới."],
  ["Mua hai kg gạo.", "Có hai ky\u0301 tự."],
  ["Mua hai kg gạo.", "Có hai \uff4b\u00fd tự."],
  // (#11517) a Hangul filler after "ký" is a blank, so the weight context of the word after it decides; a decomposed or full-width "ký" before a line break is marked like "ký"
  ["Giao hai kg gạo.", "Có hai ký\u3164 tự mới."],
  ["Giao hai kg gạo.", "Có hai ký\u1160 tự."],
  ["Giao hai kg gạo.", "Có hai ký\uffa0 tên."],
  ["Giao hai kg gạo.", "Có hai ký\u115f hiệu."],
  ["Giao hai kg gạo.", "Có hai ky\u0301\nhiệu."],
  ["Giao hai kg gạo.", "Có hai \uff4b\u00fd\nhiệu."],
  ["Giao hai kg gạo.", "Có hai ky\u0301\u2028hiệu."],
  // "tỉ" left as it is in a sentence is the cited "tỷ" of the same words and no other number
  ['Chi hai tỉ cho thiết bị.', 'Chi ba tỷ cho thiết bị.'],
  ['Cần hai tỉ để mua máy.', 'Cần hai mươi tỷ để mua máy.'],
  // an invisible filler, a fullwidth or a zero-width character between the words of the number
  ['Giá là hai mươi\u3164triệu.', 'Giá là ba mươi triệu.'],
  ['Giá là hai\u3000mươi triệu.', 'Giá là ba mươi triệu.'],
  ['Giá là hai\u200bmươi triệu.', 'Giá là ba mươi triệu.'],
  ['Giá là ｈａｉ mươi triệu.', 'Giá là ba mươi triệu.'],
  // "tư" (Wednesday, April, a quarter, private, invest) and "tỉ mỉ" are no number, and "lăm" is not "năm"
  ['Việc này mất bốn ngày.', 'Họp thứ tư ngày 5 tháng 12.'],
  ['Dự án kéo dài bốn tuần.', 'Họp lại vào thứ tư tuần sau.'],
  ['Hợp đồng kéo dài bốn năm.', 'Ký vào tháng tư năm nay.'],
  ['Đã làm bốn năm.', 'Kết quả quý tư năm ngoái tốt.'],
  ['Dự án kéo dài bốn năm.', 'Khoản đầu tư năm ngoái đã xong.'],
  ['Mất bốn ngày.', 'Trường tư ngày mai mở cửa.'],
  ['Mất bốn giờ.', 'Gặp nhau thứ tư giờ nào cũng được.'],
  ['Cần năm tỷ.', 'Làm năm tỉ mỉ.'],
  ['Giá hai mươi lăm triệu.', 'Sau hai mươi năm triệu người biết.'],
  // "tỉ" starts other words ("tỉ lệ", "tỉ giá", "tỉ trọng", "tỉ suất", "tỉ số") and "tư" starts "tư vấn", "tư nhân", "tư liệu": a word after it that is no unit says no number, so it is not "tỷ" or "bốn"
  ['Doanh thu năm tỷ.', 'Thứ năm tỉ giá tăng mạnh.'],
  ['Doanh thu năm tỷ.', 'Thứ năm tỉ lệ chốt đơn tăng.'],
  ['Doanh thu 5 tỷ.', 'Ngày 5 tỉ giá tăng.'],
  ['Doanh thu 5 tỷ.', 'Ngày 5 tỉ lệ tăng.'],
  ['Doanh thu hai tỷ.', 'Thứ hai tỉ trọng hàng nhập tăng.'],
  ['Doanh thu hai tỷ.', 'Thứ hai tỉ số bán hàng tăng.'],
  ['Lợi nhuận ba tỷ.', 'Quý ba tỉ suất lợi nhuận giảm.'],
  ['Doanh thu sáu tỷ.', 'Thứ sáu tỉ lệ chốt đơn tăng.'],
  ['Doanh thu 12 tỷ.', 'Tháng 12 tỉ lệ hoàn hàng giảm.'],
  ['Cần năm tỷ.', 'Làm năm tỉ, mỉ.'],
  ['Có hai mươi bốn người.', 'Có hai mươi tư vấn viên.'],
  ['Có ba mươi bốn người.', 'Có ba mươi tư nhân.'],
  ['Có năm mươi bốn người.', 'Có năm mươi tư liệu.'],
  // a joining mark, or an opening bracket in front of a letter, does not end the number: the word goes on ("tỉ-lệ", "tỉ/giá", "tỉ…lệ", "tỉ (lệ)", "tư-vấn"), however long the run of marks is
  ['Doanh thu hai tỷ.', 'Thứ hai tỉ-lệ tăng.'],
  ['Doanh thu hai tỷ.', 'Thứ hai tỉ/giá tăng.'],
  ['Doanh thu hai tỷ.', 'Thứ hai tỉ…lệ tăng.'],
  ['Doanh thu hai tỷ.', 'Thứ hai tỉ (lệ) tăng.'],
  ['Doanh thu hai tỷ.', 'Thứ hai tỉ\u2010lệ tăng.'],
  ['Doanh thu hai tỷ.', `Thứ hai tỉ${'-'.repeat(60)}lệ tăng.`],
  ['Doanh thu năm tỷ.', 'Thứ năm tỉ\u200b giá tăng mạnh.'],
  ['Doanh thu hai tỷ.', 'Thứ hai tỉ \u200blệ tăng.'],
  ['Doanh thu năm tỷ.', 'Thứ năm tỉ\u2800 giá tăng mạnh.'],
  // (#11517) a variation selector or a combining mark after "tỉ" is part of the word that goes on, no mark that ends the number
  ['Doanh thu năm tỷ.', 'Thứ năm tỉ\ufe0f giá tăng mạnh.'],
  ['Doanh thu năm tỷ.', 'Thứ năm tỉ\u0301 giá tăng mạnh.'],
  ['Doanh thu năm tỷ.', 'Thứ năm tỉ\u0300 giá tăng mạnh.'],
  ['Doanh thu năm tỷ.', 'Thứ năm tỉ \ufe0f giá tăng mạnh.'],
  // a selector or a combining mark GLUED to the word that goes on is part of that word, no end of the number
  ['Có năm tỷ.', 'Có năm tỉ\ufe0fhai trăm'],
  ['Có năm tỷ.', 'Có năm tỉ\u0301ba'],
  ['Có năm tỷ.', 'Có năm tỉ\u0301năm'],
  ['Có 5 tỷ.', 'Có năm tỉ\ufe0fhai trăm'],
  ['Có 5 tỷ.', 'Có năm tỉ\u0301ba'],
  // (#11717) a run of more than eight combining marks is a flood: a cited line that holds one grounds nothing (and the line before it is read as if a lower case line followed), a sentence that holds one is not grounded
  ['Giao hai kg gạo.', 'Giao hai ký\nhiệu.' + '\u0301\u0323'.repeat(5)],
  ['Giao hai kg gạo.', 'Giao hai ký gạo.' + '\u0301\u0323'.repeat(5)],
  ['Giao hai kg gạo.' + '\u0301\u0323'.repeat(5), 'Giao hai kg gạo.'],
  ['Có năm tỷ.', 'Có năm tỷ.' + '\u0323'.repeat(9)],
  ['Doanh thu hai tỷ.', 'Thứ hai tỉ \u2800lệ tăng.'],
  ['Doanh thu năm tỷ.', 'Thứ năm tỉ\u3164 giá tăng mạnh.'],
  ['Doanh thu hai tỷ.', 'Thứ hai tỉ \u3164lệ tăng.'],
  ['Doanh thu năm tỷ.', 'Thứ năm tỉ\u00ad giá tăng mạnh.'],
  ['Doanh thu hai tỷ.', 'Thứ hai tỉ \u00adlệ tăng.'],
  ['Doanh thu hai tỷ.', 'Thứ hai tỉ \ufe0flệ tăng.'],
  // a hidden character between "tỉ" and a function word keeps the cited "tỉ" as it is (#11396): the function-word rule reads plain blanks only
  ['Chi hai tỷ cho thiết bị.', 'Chi hai tỉ\u200b cho thiết bị.'],
  ['Chi hai tỷ cho thiết bị.', 'Chi hai tỉ \u200bcho thiết bị.'],
  ['Có hai mươi bốn người.', 'Có hai mươi tư-vấn viên.'],
  ['Có hai mươi bốn người.', `Có hai mươi tư${'-'.repeat(60)}vấn viên.`],
  // a long row of invisible fillers, or a braille blank, between a digit word and its unit
  [`Giảm sáu${'\u3164'.repeat(40)}phần trăm.`, 'Giảm bảy phần trăm.'],
  [`Giảm sáu${'\uffa0'.repeat(40)}phần trăm.`, 'Giảm bảy phần trăm.'],
  [`Giảm sáu${'\u115f'.repeat(40)}phần trăm.`, 'Giảm bảy phần trăm.'],
  ['Giảm sáu\u2800phần trăm.', 'Giảm bảy phần trăm.'],
  // a number the text does not write at all
  ['Giảm bảy phần trăm cho cả đơn.', 'Khách xin giảm thêm cho cả đơn.'],
  ['Ba mươi triệu đồng.', 'Khách chưa nói số tiền.'],
  // upper case and extra blanks
  ['GIẢM  BẢY   PHẦN TRĂM.', 'Giảm sáu phần trăm.'],
  ['Khách xin giảm HAI MƯƠI TRIỆU.', 'Khách xin giảm ba mươi triệu.'],
];

describe('numberWordsGrounded: a number written in Vietnamese words', () => {
  it('drops a sentence whose number is not the one the cited text writes', () => {
    for (const [sentence, cited] of CHANGED) expect(numberWordsGrounded(sentence, cited), `${sentence} | ${cited}`).toBe(false);
  });

  it('drops the same sentence through the brief, beside a sentence that holds', () => {
    const facts = [{ text: 'Deal: Hợp đồng bơ (giảm sáu mươi phần trăm cho cả đơn; giao hai chuyến)' }, { text: 'Open item: Bách gửi báo giá' }];
    const reply = (sentences: Array<{ text: string; cites: number[] }>) => JSON.stringify({ sentences });
    const good = { text: 'Hợp đồng bơ giảm sáu mươi phần trăm cho cả đơn.', cites: [1] };
    expect(checkBrief(reply([good]), facts).sentences.map((s) => s.text)).toEqual([good.text]);
    for (const text of ['Hợp đồng bơ giảm bảy mươi phần trăm cho cả đơn.', 'Hợp đồng bơ giảm sáu phần trăm cho cả đơn.', 'Hợp đồng bơ giao ba chuyến.', 'Hợp đồng bơ giảm hai mươi phần trăm cho cả đơn.']) {
      const out = checkBrief(reply([good, { text, cites: [1] }]), facts);
      expect(out.sentences.map((s) => s.text), text).toEqual([good.text]);
      expect(out.dropped, text).toBe(1);
    }
  });

  // One test per shape (together they would take longer than the default test timeout of the unit project); each keeps its own bound of a second.
  const N = 400_000;
  const SHAPES: readonly string[] = [
    'hai '.repeat(N / 4),
    'ba mươi '.repeat(N / 8),
    `${'một triệu '.repeat(N / 10)}hai trăm`,
    'linh '.repeat(N / 5),
    'linh lẻ '.repeat(N / 8),
    `${'linh lẻ '.repeat(N / 8)}hai`,
    `hai${' '.repeat(N)}mươi`,
    // many quoted phrases, many numbers each followed by more text
    '“ba mươi” '.repeat(N / 10),
    '"hai" '.repeat(N / 6),
    'ba mươi triệu, '.repeat(N / 15),
    'sáu '.repeat(N / 4),
    `hai${' '.repeat(N)}tỉ`,
    'hai tỉ '.repeat(N / 7),
    'tỉ '.repeat(N / 3),
    `hai tỉ${' '.repeat(N)}giá`,
    'hai tỉ giá '.repeat(N / 11),
    'ba mươi tư '.repeat(N / 11),
    `sáu${'\u3164'.repeat(N)}phần trăm`,
    // the weight context of kí and ký (#11537, #11531): a long run of blanks after the word, and many of them
    `Có hai ký${' '.repeat(N)}z`,
    `Có hai kí${' '.repeat(N)}z`,
    `Có hai kilô${' '.repeat(N)}z`,
    'hai ký '.repeat(N / 7),
    'hai kí '.repeat(N / 7),
  ];
  it.each(SHAPES.map((text, i) => [`${i} ${JSON.stringify(text.slice(0, 16))}`, text] as const))('stays linear: a text of 400000 characters of the shape %s takes well under a second', (name, text) => {
    const started = performance.now();
    numberWordsGrounded(text, 'ba mươi triệu');
    expect(performance.now() - started, name).toBeLessThan(1000);
  });
});
