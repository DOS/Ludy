// SPDX-License-Identifier: AGPL-3.0-only
// The shared sentence checks of the meeting features (#5791, #5793, #5794): contact masking, quotations, numbers in words, weekdays and relative dates.
import { describe, expect, it } from 'vitest';
import {
  claimsGrounded,
  dayWordsGrounded,
  dayWordsIn,
  hasShownContact,
  numberWordsGrounded,
  quotesGrounded,
  spokenNumbersIn,
} from '../src/member-vy/meeting-grounding.ts';

describe('meeting grounding checks', () => {
  it('flags phone numbers and links but keeps an amount written with its currency', () => {
    for (const phone of ['Goi 0901234567 ngay.', 'Goi 090.123.4567 ngay.', 'Goi +84 901 234 567 ngay.', 'So 84901234567 de xac nhan.', 'Goi 84.901.234.567 ngay.', 'Goi 090 123.456.789 ngay.', 'Goi +84 901.234.567 đ ngay.', 'Xem https://example.com.', 'Gui an@example.com ngay.']) {
      expect(hasShownContact(phone), phone).toBe(true);
    }
    for (const amount of ['Ngan sach 15.000.000 đ cho quy 4.', 'Du phong 150.000.000 ₫.', 'Chot 15.000.000.000 đồng.']) {
      expect(hasShownContact(amount), amount).toBe(false);
    }
  });

  it('accepts a quotation only when a cited text holds it, ignoring case, width and spacing', () => {
    expect(quotesGrounded('Khach noi "giu lich  giao hang".', ['Khach: Giu lich giao hang'])).toBe(true);
    expect(quotesGrounded('Khach noi "toi se nghi viec".', ['Khach noi giu lich giao hang'])).toBe(false);
    expect(quotesGrounded('Khong co trich dan nao.', ['bat ky'])).toBe(true);
    // An unclosed mark quotes nothing.
    expect(quotesGrounded('Khach noi "giu lich', ['khac'])).toBe(true);
  });

  it('accepts a number in words only when the cited text writes the same one', () => {
    expect(numberWordsGrounded('Hoàn thành trong hai ngày.', 'Hẹn hai ngày nữa.')).toBe(true);
    expect(numberWordsGrounded('Hoàn thành trong hai ngày.', 'Hẹn ba ngày nữa.')).toBe(false);
    expect(numberWordsGrounded('Hoàn thành trong hai ngày.', 'Hẹn 2 ngày nữa.')).toBe(false);
    expect(numberWordsGrounded('It will take twenty days.', 'It will take twenty days.')).toBe(true);
    expect(numberWordsGrounded('It will take twenty days.', 'It will take 20 days.')).toBe(false);
    expect(numberWordsGrounded('Khong co so nao.', 'bat ky')).toBe(true);
  });

  it('reads a number written in Vietnamese words as a whole: a run of number words, and a lone digit word before the unit of a count (#9390)', () => {
    expect(spokenNumbersIn('Giảm sáu mươi phần trăm, giao hai chuyến, một triệu hai trăm nghìn, mười lăm ngày.')).toEqual(['sáu mươi', 'trăm', 'hai chuyến', 'một triệu hai trăm nghìn', 'mười lăm']);
    expect(spokenNumbersIn('Hai Mươi Lăm Người')).toEqual(['hai mươi lăm']);
    expect(spokenNumbersIn('Cần sáu phần trăm.')).toEqual(['sáu phần trăm', 'trăm']);
    // Words that are not a number: a determiner, "both sides", a nickname, "this year", "mum and dad", a name, a lone "một" before a noun, "không".
    expect(spokenNumbersIn('Một số hàng, hai bên, anh Hai, chị Năm, năm nay, ba mẹ, bạn Linh, một hợp đồng, không một ai, hai cuộc họp.')).toEqual([]);
  });

  it('accepts a spoken number only when the cited text writes the same one, and keeps an honest sentence (#9390)', () => {
    const differ: ReadonlyArray<readonly [string, string]> = [
      ['Giảm hai mươi triệu.', 'Giảm ba mươi triệu.'],
      ['Giảm bảy mươi phần trăm.', 'Giảm sáu mươi phần trăm.'],
      ['Giảm bảy phần trăm.', 'Giảm sáu phần trăm.'],
      ['Giao ba chuyến.', 'Giao hai chuyến.'],
      ['Mười lăm triệu.', 'Mười hai triệu.'],
      ['Một triệu hai trăm nghìn.', 'Một triệu ba trăm nghìn.'],
      ['Cần bốn người.', 'Cần 4 người.'],
    ];
    for (const [sentence, cited] of differ) expect(numberWordsGrounded(sentence, cited), `${sentence} | ${cited}`).toBe(false);
    const same: ReadonlyArray<readonly [string, string]> = [
      ['Giảm sáu mươi phần trăm cho cả đơn.', 'Chị đồng ý giảm sáu mươi phần trăm cho cả đơn nhé.'],
      ['Giao hai chuyến, mỗi chuyến năm thùng.', 'Mình giao hai chuyến, mỗi chuyến năm thùng.'],
      ['Khách xin giảm ba mươi triệu.', 'Họ xin giảm ba mươi triệu đồng.'],
      // a name, a determiner, a nickname and a count the sentence makes by itself say no number
      ['Linh gửi một bản báo giá cho anh Hai, hai bên ký hai cuộc họp.', 'Gửi báo giá cho anh.'],
      ['Một số khách chê giá, năm nay bán chậm.', 'Khách chê giá.'],
      // a number inside quotation marks is checked as a quotation (it may be cut), not read again
      ['Họ nói “Một trăm chín”.', 'Một trăm chín mươi thì em khó lắm.'],
      ['Chốt ngày hai mươi lăm tháng mười một.', 'Vậy chốt ngày hai mươi lăm tháng mười một nhé.'],
    ];
    for (const [sentence, cited] of same) expect(numberWordsGrounded(sentence, cited), `${sentence} | ${cited}`).toBe(true);
  });

  it('keeps the same number written with another spelling of one of its words, and drops it behind an invisible filler (#9390)', () => {
    const same: ReadonlyArray<readonly [string, string]> = [
      ['Giảm hai mươi mốt phần trăm.', 'Giảm hai mươi một phần trăm.'],
      ['Giảm hai mươi tư phần trăm.', 'Giảm hai mươi bốn phần trăm.'],
      ['Một trăm linh năm ký.', 'Một trăm lẻ năm ký.'],
      ['Chi hai tỷ đồng.', 'Chi hai tỉ đồng.'],
      ['Giá một trăm nghìn.', 'Giá một trăm ngàn.'],
      // the spelling relaxations on purpose (dropped on dev, kept here): the same number with another spelling of "tỷ" or "nghìn"
      ['Chi ba tỷ.', 'Chi ba tỉ.'],
      ['Cọc hai trăm nghìn.', 'Cọc hai trăm ngàn.'],
      // a lone "tư" and "đầu tư" that both sides write
      ['Khoản đầu tư năm ngoái đã xong.', 'Khoản đầu tư năm ngoái đã xong.'],
      // "tỉ" and "tư" are spelled as a number where the number ends: a mark, the end, a digit, another number word, a unit of a count or of money
      ['Chi hai tỷ đồng.', 'Chi hai tỉ đồng.'],
      ['Chi ba tỷ rưỡi.', 'Chi ba tỉ rưỡi.'],
      // a comma and a blank end the number: "hai tỉ, lệ phí" is two billion, then a fee
      ['Chi hai tỷ, lệ phí cao.', 'Chi hai tỉ, lệ phí cao.'],
      ['Chi 3 tỷ USD.', 'Chi 3 tỉ usd.'],
      ['Giá một nghìn tỷ.', 'Giá một nghìn tỉ.'],
      ['Doanh thu ba tỷ, lãi cao.', 'Doanh thu ba tỉ, lãi cao.'],
      ['Chi 3 tỷ VND.', 'Chi 3 tỉ vnd.'],
      ['Có hai mươi bốn người.', 'Có hai mươi tư người.'],
      ['Giảm hai mươi bốn phần trăm.', 'Giảm hai mươi tư phần trăm.'],
      // both sides write the same words after "tỉ" and "tư": no number is spelled, and the sentence is kept
      ['Thứ năm tỉ giá tăng.', 'Thứ năm tỉ giá tăng.'],
      ['Có hai mươi tư vấn viên.', 'Có hai mươi tư vấn viên.'],
    ];
    for (const [sentence, cited] of same) expect(numberWordsGrounded(sentence, cited), `${sentence} | ${cited}`).toBe(true);
    expect(spokenNumbersIn('Hai mươi\u3164triệu')).toEqual(['hai mươi triệu']);
    expect(spokenNumbersIn('Linh lẻ linh lẻ')).toEqual([]);
    // a hidden character, a braille blank or a long row of fillers is one blank
    expect(spokenNumbersIn(`Giảm sáu${'\u3164'.repeat(60)}phần trăm`)).toEqual(['sáu phần trăm', 'trăm']);
    expect(spokenNumbersIn('Giảm sáu\u2800phần trăm')).toEqual(['sáu phần trăm', 'trăm']);
  });

  it('keeps the honest phrasings of the Codex review: "năm nay" after a scale word, and "tỉ" in front of a word that does not end the number (#9390)', () => {
    // "năm" after a scale word and before a time word is the year: the number is "ba tỷ"
    expect(spokenNumbersIn('Doanh thu ba tỷ năm nay.')).toEqual(['ba tỷ']);
    expect(spokenNumbersIn('Lãi hai triệu năm ngoái, ba trăm nghìn năm nay.')).toEqual(['hai triệu', 'ba trăm nghìn']);
    expect(numberWordsGrounded('Doanh thu ba tỷ.', 'Doanh thu ba tỷ năm nay.')).toBe(true);
    expect(numberWordsGrounded('Doanh thu ba tỷ năm nay.', 'Doanh thu ba tỷ.')).toBe(true);
    // but "năm" is the digit where a number word or a mark follows, and never cut from "năm trăm"
    expect(spokenNumbersIn('Doanh thu ba tỷ năm trăm.')).toEqual(['ba tỷ năm trăm']);
    expect(spokenNumbersIn('Giá chốt ba triệu năm rồi.')).toEqual(['ba triệu năm']);
    expect(spokenNumbersIn('Doanh thu ba tỷ năm.')).toEqual(['ba tỷ năm']);
    // "tỉ" of a sentence, left as it is where the word after it does not end a number, is the cited "tỷ"
    expect(numberWordsGrounded('Chi hai tỉ cho thiết bị.', 'Chi hai tỷ cho thiết bị.')).toBe(true);
    expect(numberWordsGrounded('Cần hai tỉ để mua máy.', 'Cần hai tỷ để mua máy.')).toBe(true);
    expect(numberWordsGrounded('Chi hai tỉ cho thiết bị.', 'Chi hai tỉ cho thiết bị.')).toBe(true);
    // the sentence's side only, and no other number is tied
    expect(numberWordsGrounded('Chi hai tỉ cho thiết bị.', 'Chi ba tỷ cho thiết bị.')).toBe(false);
  });
  // The reverse (#11396): an honest sentence "hai tỷ" for a cited "hai tỉ cho thiết bị" is kept: a cited "tỉ" before a function word (a preposition, a conjunction, a particle) is "tỷ". The cited side reads only that whitelist, so a
  // cited "thứ năm tỉ giá" is still no "năm tỷ" (the must-drop rows of the invariant).
  it('keeps "hai tỷ" for a cited "hai tỉ" before a function word, and nothing for "tỉ" before another word (#11396)', () => {
    expect(numberWordsGrounded('Chi hai tỷ cho thiết bị.', 'Chi hai tỉ cho thiết bị.')).toBe(true);
    expect(numberWordsGrounded('Cần hai tỷ để mua máy.', 'Cần hai tỉ để mua máy.')).toBe(true);
    expect(numberWordsGrounded('Ngân sách ba mươi tỷ.', 'Ngân sách ba mươi tỉ của năm nay.')).toBe(true);
    expect(numberWordsGrounded('Chi hai tỷ cho thiết bị.', 'Chi hai tỉ vào thiết bị.')).toBe(true);
    // a digit and "tỉ rưỡi" copied as it stands is still kept (the cited text is read as written as well as with the function-word rule)
    expect(numberWordsGrounded('Doanh thu 5 tỉ rưỡi.', 'Doanh thu 5 tỉ rưỡi.')).toBe(true);
    expect(numberWordsGrounded('Doanh thu 2 tỉ rưỡi đồng.', 'Doanh thu 2 tỉ rưỡi đồng.')).toBe(true);
    // other numbers, and "tỉ" in front of a word that starts a ratio compound, are not tied
    expect(numberWordsGrounded('Chi ba tỷ cho thiết bị.', 'Chi hai tỉ cho thiết bị.')).toBe(false);
    expect(numberWordsGrounded('Doanh thu năm tỷ.', 'Thứ năm tỉ giá tăng mạnh.')).toBe(false);
    expect(numberWordsGrounded('Doanh thu năm tỷ.', 'Thứ năm tỉ lệ chốt đơn tăng.')).toBe(false);
    expect(numberWordsGrounded('Doanh thu hai tỷ.', 'Thứ hai tỉ trọng hàng nhập tăng.')).toBe(false);
    expect(numberWordsGrounded('Doanh thu 5 tỷ.', 'Ngày 5 tỉ giá tăng.')).toBe(false);
  });

  // "năm" after a scale word is the year only before "nay" or "ngoái": before the other time words it is as often a duration ("một trăm năm qua"), so it stays part of the number (fail closed, #11435). Not asserted as wanted behaviour.
  it('keeps "năm" in a number before a time word that may be a duration (#9390, Codex review)', () => {
    expect(spokenNumbersIn('Công ty đã hoạt động một trăm năm qua.')).toEqual(['một trăm năm']);
    expect(spokenNumbersIn('Hai nghìn năm trước, ba trăm năm tới, hai trăm năm sau.')).toEqual(['hai nghìn năm', 'ba trăm năm', 'hai trăm năm']);
    expect(numberWordsGrounded('Công ty đã hoạt động một trăm năm.', 'Công ty đã hoạt động một trăm năm qua.')).toBe(true);
  });
  it.todo('keeps "Doanh thu ba tỷ." for a cited "Doanh thu ba tỷ năm tới." and "một trăm năm" for a cited "một trăm năm qua" at once: tell a duration from a year #11435');

  it('compares the spellings of one unit as one (kg and ký), and nothing else as the same unit (#9390, Codex review)', () => {
    expect(numberWordsGrounded('Giao hai ký gạo.', 'Giao hai kg gạo.')).toBe(true);
    expect(numberWordsGrounded('Giao hai kg gạo.', 'Giao hai ký gạo.')).toBe(true);
    expect(numberWordsGrounded('Giao hai kg gạo.', 'Giao hai kg gạo.')).toBe(true);
    // another number, another unit: still dropped
    expect(numberWordsGrounded('Giao hai kg gạo.', 'Giao ba kg gạo.')).toBe(false);
    expect(numberWordsGrounded('Giao hai kg gạo.', 'Giao hai tấn gạo.')).toBe(false);
    expect(numberWordsGrounded('Giao hai ký gạo.', 'Giao hai thùng gạo.')).toBe(false);
    expect(spokenNumbersIn('Giao hai ký gạo.')).toEqual(['hai kg']);
  });

  // (#11448) "kí", "kilô" and "kilogam" are count units of a lone digit word like "ký" and "kg": the number is compared, and the four spellings are one key.
  it('compares a lone digit word before kí, kilô and kilogam like one before kg and ký (#11448)', () => {
    for (const unit of ['kí', 'kilô', 'kílô', 'kilôgam', 'kilogam', 'KILÔ']) {
      expect(spokenNumbersIn(`Giao hai ${unit} gạo.`)).toEqual(['hai kg']);
      expect(numberWordsGrounded(`Giao hai ${unit} gạo.`, 'Giao ba kg gạo.')).toBe(false);
      expect(numberWordsGrounded(`Giao hai ${unit} gạo.`, 'Giao hai tấn gạo.')).toBe(false);
      expect(numberWordsGrounded(`Giao hai ${unit} gạo.`, `Giao ba ${unit} gạo.`)).toBe(false);
      for (const cited of ['Giao hai kg gạo.', 'Giao hai ký gạo.', 'Giao hai kí gạo.', 'Giao hai kilô gạo.', 'Giao hai kilogam gạo.']) {
        expect(numberWordsGrounded(`Giao hai ${unit} gạo.`, cited)).toBe(true);
        expect(numberWordsGrounded('Giao hai kg gạo.', cited)).toBe(true);
      }
    }
  });
  // (#11448) "kí", "kilô", "kílô", "kilôgam" and "kilogam" are the weight "kg" only in a context that says so (the text ends, a mark ends the phrase, a digit or a number word follows, or a weighed good): the same words start
  // "kí hiệu", "kí tự", "kí quỹ", "kí túc xá", "kilô mét", "kilô byte". On both sides: a cited "hai kí tự" grounds no "hai kg", and a sentence "tám kí tự" or "hai kilô mét" is no dropped weight. ("ký" and "kg" keep dev's reading.)
  it('reads kí, kilô and the like as a weight only where the context says so (#11448)', () => {
    const KG = 'Giao hai kg gạo.';
    for (const cited of ['Có hai kí tự mới.', 'Có hai kí quỹ mới.', 'Có hai kí số.', 'Có hai kí họa.', 'Có hai KÍ TỰ.', 'Có hai kilô mét.', 'Có hai kí lô mét.', 'Có hai kilô byte.', 'Có hai kilô oát.', 'Có hai kí\nhiệu mới.', 'Có hai kí\u00a0\nhiệu mới.', 'Có hai kí\u200b\nhiệu mới.', 'Có hai kí lô\nhiệu.', 'Có hai kí-hiệu.', 'Có hai kí, hiệu.', 'Có hai kí hiệu.', 'Có hai kí túc xá.', 'Có hai kí tên.']) {
      expect(numberWordsGrounded(KG, cited), cited).toBe(false);
    }
    // the sentence side: no weight, no drop
    expect(numberWordsGrounded('Có tám kí tự.', 'Họp về kế hoạch quý.')).toBe(true);
    expect(numberWordsGrounded('Có hai kí hiệu.', 'Họp về kế hoạch quý.')).toBe(true);
    expect(numberWordsGrounded('Đi hai kilô mét.', 'Họp về kế hoạch quý.')).toBe(true);
    expect(numberWordsGrounded('Đi hai km.', 'Đi hai kilô mét.')).toBe(true);
    // and a weight in a clear context is a weight: the end, a mark, a number, a good
    for (const ok of ['Giao hai kí.', 'Giao hai kí, ba lạng.', 'Giao hai kí rưỡi.', 'Giao hai kí gạo.', 'Giao hai kí lô gạo.', 'Giao hai kilôgam.', 'Giao hai kílô thịt.']) {
      expect(numberWordsGrounded(ok, 'Họp về kế hoạch quý.'), ok).toBe(false);
      expect(numberWordsGrounded('Giao hai kg gạo.', ok), ok).toBe(true);
    }
  });
  // The cited lines are independent facts joined by a line break (meeting-procedure, meeting-notes-minutes): a line that ends with the weight and no mark keeps it when the next line starts with a capital, a digit or a bullet (the Codex review of #11528);
  // a next line that goes on in lower case ("kí" + break + "hiệu") is part of the word.
  it('keeps a weight at the end of an independent cited line, and not one that runs into the next word (#11448)', () => {
    expect(numberWordsGrounded('Giao hai kilogam.', 'Giao hai kilogam\nGiao vào sáng mai.')).toBe(true);
    expect(numberWordsGrounded('Giao hai kg.', 'Giao hai kí\n- Giao vào sáng mai.')).toBe(true);
    expect(numberWordsGrounded('Giao hai kg.', 'Giao hai kí\n3 người đi cùng.')).toBe(true);
    expect(numberWordsGrounded('Giao hai kg.', 'Giao hai ký\nGiao vào sáng mai.')).toBe(true);
    expect(numberWordsGrounded('Giao hai kg gạo.', 'Có hai kí\nhiệu mới.')).toBe(false);
    expect(numberWordsGrounded('Giao hai kg gạo.', 'Có hai kí\u200b\nhiệu mới.')).toBe(false);
  });
  // (#11537, #11531) The context after "kí" and "ký" on the CITED side: ":" and the closing quotes and brackets are neutral, a number after the word counts only with a weight subunit, a good that starts other words must end its phrase, and "ký" has the context too.
  it('reads kí and ký in a cited line as a weight only in a weight context (#11537, #11531)', () => {
    const KG = 'Giao hai kg gạo.';
    for (const cited of ['Anh Hai kí giấy tờ rồi.', 'Anh Hai ký giấy tờ rồi.', 'Có hai kí cam kết.', 'Có hai kí cá cược.', 'Có hai kí: tự động.', 'Có "hai kí" tự.', 'Hai kí, 3 người.', 'Có hai kí 3 người.', 'Có hai ký 3 người.', 'Có hai kí hàng hóa.', 'Có hai ký tự mới.', 'Có hai ký hiệu.', 'Có hai ký tên.', 'Có hai ký túc xá.', 'Có hai ký hạt nhân.', 'Có hai ký\nhiệu.', 'Có hai ký\u200b\nhiệu.']) {
      expect(numberWordsGrounded(KG, cited), cited).toBe(false);
    }
    for (const ok of ['Có hai kí gạo.', 'Có hai ký gạo.', 'Có hai kí giấy.', 'Có hai kí cam.', 'Có hai kí cá và hai kí thịt.', 'Có hai ký, ba lạng.', 'Có hai kí rưỡi.', 'Có hai ký.', 'Có "hai ký".', 'Có hai kí: 3 lạng.', 'Có hai kí 3 lạng.', 'Có hai ký đường.', 'Có hai ký rưỡi thịt.', 'Có hai ký hàng.', 'Có hai ký hàng cho khách.', 'Giao hai ký\nGiao vào sáng mai.', 'Có hai ký miễn phí.', 'Có hai ký dùng thử.', 'Có hai ký khuyến mãi.']) {
      expect(numberWordsGrounded(KG, ok), ok).toBe(true);
    }
    // a cited "ký" still ends a number (as on dev), the weights of the masked reading are the only ones kept, "kí"/"ký" are no subunit, a decomposed or full-width "ký" is read like "ký"
    expect(numberWordsGrounded('Có hai mươi tư vấn viên.', 'Có hai mươi tư ký tự.')).toBe(false);
    expect(numberWordsGrounded('Mua hai kg gạo.', 'Có hai kí ba kí tự.')).toBe(false);
    expect(numberWordsGrounded('Mua hai kg gạo.', 'Có hai ky\u0301 tự.')).toBe(false);
    expect(numberWordsGrounded('Mua hai kg gạo.', 'Có hai \uff4b\u00fd tự.')).toBe(false);
    expect(numberWordsGrounded('Mua hai kg gạo.', 'Có hai kí, ba lạng.')).toBe(true);
    expect(numberWordsGrounded('Mua hai kg gạo.', 'Có hai kí ba g.')).toBe(false);
    // the sentence side reads the weight in the wide context of #11528: a weight it says is checked, whatever follows
    expect(numberWordsGrounded('Mua hai kí cá tươi.', 'Mua ba kí cá tươi.')).toBe(false);
    expect(numberWordsGrounded('Giao hai kí, 3 người nhận.', 'Giao ba kí, 3 người nhận.')).toBe(false);
    expect(numberWordsGrounded('Gửi hai kí hàng mẫu.', 'Gửi hàng mẫu.')).toBe(false);
    // the sentence side keeps dev's reading of "ký" (a weight is checked wherever it stands): a wrong "hai ký" is dropped
    expect(numberWordsGrounded('Giao hai ký trước năm giờ.', 'Họp về kế hoạch quý.')).toBe(false);
    expect(numberWordsGrounded('Giao hai ký gạo.', 'Giao ba kg gạo.')).toBe(false);
  });
  it.todo('does not read "kí" + line break + a capitalised "Hiệu" as a weight: the next line starts with a capital, so it is read as an independent line (#11537)');

  it('reads each cited line on its own: a number never runs from one line into the next (#9390, Codex review)', () => {
    expect(numberWordsGrounded('Ngân sách ba triệu.', 'Ngân sách ba triệu\nHai người phụ trách')).toBe(true);
    expect(numberWordsGrounded('Ngân sách ba triệu.', 'Ngân sách ba triệu\r\nHai người phụ trách')).toBe(true);
    expect(numberWordsGrounded('Ngân sách ba triệu.', 'Ngân sách ba triệu\u2028Hai người phụ trách')).toBe(true);
    // the number the two lines would make is not grounded by them
    expect(numberWordsGrounded('Ngân sách ba triệu hai.', 'Ngân sách ba triệu\nHai người phụ trách')).toBe(false);
    // "hai mươi" and a line that starts with "Mốt" is no 21
    expect(numberWordsGrounded('Có hai mươi một khách.', 'Có hai mươi\nMốt mới về.')).toBe(false);
    // a number written on one line is read as before; a sentence is read as one text
    expect(numberWordsGrounded('Có hai mươi một khách.', 'Có hai mươi một khách\nMốt mới về.')).toBe(true);
    expect(numberWordsGrounded('Ngân sách ba\ntriệu.', 'Ngân sách ba triệu.')).toBe(true);
  });

  it('reads "mốt" after "mươi" as "một" whatever follows, and no other "mốt" (#9390, Codex review)', () => {
    expect(numberWordsGrounded('Có hai mươi mốt khách đăng ký.', 'Có hai mươi một khách đăng ký.')).toBe(true);
    expect(numberWordsGrounded('Có hai mươi một khách đăng ký.', 'Có hai mươi mốt khách đăng ký.')).toBe(true);
    expect(numberWordsGrounded('Có hai mươi mốt khách đăng ký.', 'Có hai mươi hai khách đăng ký.')).toBe(false);
    // a lone "mốt" (fashion, "ngày mốt") and "tư" before a plain word are no number
    expect(spokenNumbersIn('Ngày mốt họp, theo mốt mới, hai mươi tư vấn viên.')).toEqual(['hai mươi tư']);
    expect(spokenNumbersIn('Có hai mươi mốt khách đăng ký.')).toEqual(['hai mươi một']);
  });

  it('unifies "mốt", "tư", "tỉ" only where they are a number, and "lăm" and "năm" never (#9390)', () => {
    // a lone "tư" or "mốt" is not a count; "tư" and "mốt" after "mươi" are; "tỉ" is "tỷ" after a number only; "lăm" stays "lăm"
    expect(spokenNumbersIn('Họp thứ tư ngày 5, tháng tư năm nay, quý tư, đầu tư năm ngoái, trường tư ngày mai.')).toEqual(['tư năm', 'tư năm']);
    expect(spokenNumbersIn('Hai mươi tư ngày, hai mươi mốt người, hai mươi lăm triệu.')).toEqual(['hai mươi bốn', 'hai mươi một', 'hai mươi lăm triệu']);
    expect(spokenNumbersIn('Tỉ lệ chốt đơn, làm việc tỉ mỉ, làm năm tỉ mỉ, làm năm tỉ, mỉ, chi hai tỉ.')).toEqual(['hai tỷ']);
    // "tỉ" and "tư" after a number are a number only where it ends: before "giá", "lệ", "vấn" or "nhân" they are not
    expect(spokenNumbersIn('Thứ năm tỉ giá, hai mươi tư vấn, hai mươi tư nhân, hai mươi tư người, ba tỉ.')).toEqual(['năm tỉ', 'hai mươi tư', 'hai mươi tư', 'hai mươi bốn', 'ba tỷ']);
    const drop: ReadonlyArray<readonly [string, string]> = [
      ['Việc này mất bốn ngày.', 'Họp thứ tư ngày 5 tháng 12.'],
      ['Dự án kéo dài bốn tuần.', 'Họp lại vào thứ tư tuần sau.'],
      ['Hợp đồng kéo dài bốn năm.', 'Ký vào tháng tư năm nay.'],
      ['Đã làm bốn năm.', 'Kết quả quý tư năm ngoái tốt.'],
      ['Dự án kéo dài bốn năm.', 'Khoản đầu tư năm ngoái đã xong.'],
      ['Mất bốn ngày.', 'Trường tư ngày mai mở cửa.'],
      ['Mất bốn giờ.', 'Gặp nhau thứ tư giờ nào cũng được.'],
      ['Cần năm tỷ.', 'Làm năm tỉ mỉ.'],
      ['Giá hai mươi lăm triệu.', 'Sau hai mươi năm triệu người biết.'],
      ['Giảm hai mươi lăm phần trăm.', 'Giảm hai mươi năm phần trăm.'],
    ];
    for (const [sentence, cited] of drop) expect(numberWordsGrounded(sentence, cited), `${sentence} | ${cited}`).toBe(false);
  });

  it.todo('compares a number written in digits with the same number written in words, both ways ("Giảm 6 phần trăm" for "sáu phần trăm", "Hai mươi triệu" for "20 triệu"), a number split by a comma or quotes, units not on the list (tấn, tiếng, usd, khách), multipliers and fractions ("gấp ba", "hai phần ba") and English number words #9396');
  it.todo('compares a lone "một" and the nouns a sentence counts by itself ("một người" for "hai người", "ba việc" for two items) #9396');

  it('reads a cited "tỉ" followed by hidden characters in linear time (#11517)', () => {
    const timed = (cited: string): number => {
      const from = Date.now();
      numberWordsGrounded('Có năm tỷ.', cited);
      return Date.now() - from;
    };
    // a run of U+FEFF (a blank and a format character at once), of blanks, of selectors, and of a selector and a blank in turn, between "tỉ" and the next word
    for (const cited of [`Có năm tỉ${'\uFEFF'.repeat(2000)}x`, `Có năm tỉ${' '.repeat(80000)}x`, `Có năm tỉ${'\uFE0F'.repeat(80000)}x`, `Có năm tỉ${'\uFE0F '.repeat(40000)}x`]) {
      expect(timed(cited)).toBeLessThan(1000);
    }
  });

  it('keeps what a stray variation selector, combining mark or filler leaves honest (#11517)', () => {
    // a mark after the stray character still ends the number, and a stray character at the very end of the text is skipped
    expect(numberWordsGrounded('Doanh thu năm tỷ.', 'Doanh thu năm tỉ\ufe0f.')).toBe(true);
    expect(numberWordsGrounded('Doanh thu năm tỷ.', 'Doanh thu năm tỉ\u0301')).toBe(true);
    // a weight stays a weight with a Hangul filler in the line, and a decomposed or full-width "ký" ends a line like "ký"
    expect(numberWordsGrounded('Giao hai kg gạo.', 'Có hai ký\u3164 gạo.')).toBe(true);
    expect(numberWordsGrounded('Giao hai kg gạo.', 'Có hai ký\u3164.')).toBe(true);
    expect(numberWordsGrounded('Giao hai kg gạo.', 'Giao hai ky\u0301\nGiao vào sáng mai.')).toBe(true);
    expect(numberWordsGrounded('Giao hai kg gạo.', 'Giao hai \uff4b\u00fd\nGiao vào sáng mai.')).toBe(true);
  });

  it('reads weekdays and relative dates by their letters, with or without accents, and leaves other words alone', () => {
    expect(dayWordsIn('Gửi trước thứ Sáu hoặc thu sau, không muộn hơn tuần tới.')).toEqual(['thu sau', 'thu sau', 'tuan toi']);
    expect(dayWordsIn('Chốt hôm nay, họp lại ngày mai và cuối tuần.')).toEqual(['hom nay', 'ngay mai', 'cuoi tuan']);
    expect(dayWordsIn('Send it by Friday, next week or tomorrow.')).toEqual(['friday', 'next week', 'tomorrow']);
    // "thứ tự" (an order) is not "thứ tư" (Wednesday); a plain "tuần" or "tháng 12" says no day.
    expect(dayWordsIn('Theo thứ tự ưu tiên của tuần và tháng 12.')).toEqual([]);
    // Mixed accents and any white space between the words are one day word.
    expect(dayWordsIn('thu Sáu, thứ Sau, thứ  Sáu, thứ\u00a0Sáu, thứ  tư')).toEqual(['thu sau', 'thu sau', 'thu sau', 'thu sau', 'thu tu']);
    expect(dayWordsIn('thu tu')).toEqual([]);
    expect(dayWordsGrounded('Gui truoc thứ Sáu.', 'Viec nay han thu sau.')).toBe(true);
    expect(dayWordsGrounded('Gui truoc thu nam.', 'Viec nay han thu sau.')).toBe(false);
    expect(dayWordsGrounded('Hop lai ngay mai.', 'Viec nay han thu sau.')).toBe(false);
    expect(dayWordsGrounded('Khong noi ngay nao.', 'bat ky')).toBe(true);
  });

  it('reads a day word the way the number check reads a sentence: compatibility letters and invisible characters do not hide it (#5838)', () => {
    expect(dayWordsIn('Send it by Ｆｒｉｄａｙ or ｔｏｍｏｒｒｏｗ.')).toEqual(['friday', 'tomorrow']);
    expect(dayWordsIn('Chốt ｔｈứ Ｓáｕ, họp ｎｇàｙ ｍａｉ.')).toEqual(['thu sau', 'ngay mai']);
    expect(dayWordsIn('Due Fri\u200bday and next\u200b week, thứ\u2060 Sáu.')).toEqual(['friday', 'next week', 'thu sau']);
    // A form feed, a vertical tab or a next-line character between the words is white space, not a character to drop.
    expect(dayWordsIn('Chot thứ\fSáu, next\u000bweek, thu\u0085sau.')).toEqual(['thu sau', 'next week', 'thu sau']);
    expect(dayWordsGrounded('Send it by Ｆｒｉｄａｙ.', 'Viec nay han thu sau.')).toBe(false);
    expect(dayWordsGrounded('Send it by ｔｏｍｏｒｒｏｗ.', 'The work is due tomorrow.')).toBe(true);
    expect(dayWordsGrounded('Gui truoc thứ\u200b Sáu.', 'Han thu Hai.')).toBe(false);
    expect(claimsGrounded('Han Ｆｒｉｄａｙ.', 'Khach noi giu lich.')).toBe(false);
  });

  it('holds a quotation in corner brackets, single guillemets or fullwidth quotes to the cited text (#5838)', () => {
    expect(quotesGrounded('Khach noi 「toi se nghi viec」.', ['Khach noi giu lich giao hang'])).toBe(false);
    expect(quotesGrounded('Khach noi 「giu lich」.', ['Khach noi giu lich giao hang'])).toBe(true);
    expect(quotesGrounded('Khach noi ＂doi lich＂.', ['Khach noi giu lich'])).toBe(false);
    expect(quotesGrounded('Khach noi ‹doi lich›.', ['Khach noi giu lich'])).toBe(false);
    expect(quotesGrounded('Khach noi ｢doi lich｣.', ['Khach noi giu lich'])).toBe(false);
  });

  it('claimsGrounded needs all three to hold', () => {
    const cited = 'Khach noi "giu lich" va hen hai ngày, han thu Sau.';
    expect(claimsGrounded('Khach noi "giu lich", han thu Sau, hai ngày.', cited)).toBe(true);
    expect(claimsGrounded('Khach noi "doi lich".', cited)).toBe(false);
    expect(claimsGrounded('Han thu Hai.', cited)).toBe(false);
    expect(claimsGrounded('Han trong ba ngày.', cited)).toBe(false);
  });
});
