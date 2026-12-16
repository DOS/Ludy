// SPDX-License-Identifier: AGPL-3.0-only
// The core security cases of the output checks that the member-mode Vy features writing about meetings share (#9072, #9074), kept where the invariant suite runs them from the base branch (#9103), so that a pull
// request cannot loosen a check and its tests together: the exact count a sentence may not write however it is spelled (digits, number words, accents, a missing mark, a tone typed on another letter, an invisible
// character, a gap of any length, a number glued to its noun) and the name that is not in the cited facts (a name that is also an ordinary word, a look-alike letter, a name glued to a word, a name behind a letter with no case or a digit, #9114). Copied from
// theme-guard.test.ts, which stays as it is. Self-contained: it imports only the code under test.
import { describe, expect, it } from 'vitest';
import { CUSTOMER_VOICE_COUNT_NOUNS } from '../../src/member-vy/meeting-customer-voice.ts';
import { PROJECT_STATUS_COUNT_NOUNS } from '../../src/member-vy/meeting-project-status.ts';
import { themeNamesGrounded, writesCount } from '../../src/member-vy/theme-guard.ts';

// The nouns of customer voice and of the project status (the real lists, written without accents and in lower case): a sentence of any feature is read against both here.
const NOUNS = `${CUSTOMER_VOICE_COUNT_NOUNS}|${PROJECT_STATUS_COUNT_NOUNS}`;

describe('writesCount', () => {
  it('reads a count of customers or meetings, as a digit, a percentage or in words, through other nouns, punctuation, a measure word, a missing mark and a fraction (customer voice)', () => {
    for (const text of [
      'Hai khách chê giá cao.',
      'Ba cuộc họp nhắc giao hàng.',
      'Three customers say the price is high.',
      'Cả 2 khách chê giá và giao hàng chậm.',
      '2 khách hỏi giao hàng nhanh hơn.',
      'Khách hai doanh nghiệp chê giá cao.',
      'Khách 2 nhóm khách chê giá cao.',
      'Khách 2khách chê giá cao.',
      'Khách hai khach chê giá cao.',
      'Khách 15% khách chê giá cao.',
      'Khách ba vị khách chê giá cao.',
      'Khách 3, khách chê giá cao.',
      'Khách phần trăm khách chê giá cao.',
      'Khách hai công ty chê giá cao.',
      'Khách ba đơn vị chê giá cao.',
      'Khách hai cuộc gặp chê giá cao.',
      'Khách hai lượt chê giá cao.',
      'Khách ba phần tư số khách chê giá cao.',
      'Khách 15% số khách chê giá cao.',
      'Khách 15% trong số khách chê giá cao.',
      'Khách hai phần ba số khách chê giá cao.',
      'Khách 2 trong số khách chê giá cao.',
      'Khách 2 trong số các khách chê giá cao.',
    ]) expect(writesCount(text, NOUNS), text).toBe(true);
  });

  it('reads a count of projects, meetings, decisions, people or tasks (project status), and the phrases the reviews found', () => {
    for (const text of [
      'Hai dự án cùng chậm tiến độ.',
      'Ba cuộc họp nhắc báo giá.',
      'Three meetings say the plan holds.',
      'Cả 2 quyết định giữ lịch ra mắt vào thứ sáu.',
      '3 người báo trễ vật liệu.',
      'Dự án có hai dự án con cùng chậm tiến độ.',
      'Dự án có 5 thành viên báo trễ vật liệu.',
      'Dự án có 15% việc báo trễ vật liệu.',
      'Dự án có hai trong số các quyết định chậm.',
      'Dự án có hai nhóm việc chậm tiến độ.',
      'Dự án có phần trăm việc chậm tiến độ.',
      // The review of #9063.
      'Hai bên cùng báo trễ vật liệu.',
      'Dự án có 2 bên cùng báo trễ vật liệu.',
      'Dự án có cả 2 đội cùng báo trễ vật liệu.',
      'Dự án báo trễ vật liệu trong 2 lần họp.',
      'Dự án báo trễ vật liệu ở 2 buổi.',
      'Dự án báo trễ vật liệu, 2 cuoc hop.',
      'Dự án có hai doanh nghiệp báo trễ vật liệu.',
      'Dự án có ba phần tư số cuộc họp báo trễ vật liệu.',
      'Dự án có 15% số dự án báo trễ vật liệu.',
      'Dự án có hai phòng ban báo trễ vật liệu.',
      'Sáu khách chê giá cao.',
      // The review of #9072: the tens and units of a number in words ("mươi", "mốt", "lăm") are numbers too.
      'Khách có hai mươi khách chê giá.',
      'Hai mươi khách chê giá cao.',
      'Hai mốt khách chê giá cao.',
      'Ba mươi lăm cuộc họp nhắc báo giá.',
      'Dự án có ba mươi dự án con.',
      'Hai nhăm khách chê giá cao.',
      'Ba tá khách chê giá cao.',
      // Upper case is read the same.
      'HAI MƯƠI KHÁCH CHÊ GIÁ CAO.',
      'Hai Mốt Khách chê giá cao.',
      'Bốn Trăm Khách chê giá cao.',
      'Một trong số khách chê giá cao.',
    ]) expect(writesCount(text, NOUNS), text).toBe(true);
  });

  it('counts a number and its noun across a full stop that does not end a sentence (the security review of #9074, M1)', () => {
    for (const text of ['Khách chê giá, ba. khách hàng', 'Dự án trễ, ba. dự án', '3. khách hàng', '(3.khách)', 'Khách chê giá 3.khách hàng', 'Dự án 3.dự án con']) expect(writesCount(text, NOUNS), text).toBe(true);
    // A full stop followed by white space and a capital letter, as written, ends the sentence: nothing bridges it.
    for (const text of ['Dự án xong trước tháng 12. Khách chê giá.', 'Khách chờ ba. Khách hàng chê giá cao.', 'Chốt gói A giá 120.000.000 đồng. Khách chê giá.']) expect(writesCount(text, NOUNS), text).toBe(false);
  });

  it('cannot be hidden by an invisible or joining character inside a number word, or by the tone typed on another letter (M2, M3)', () => {
    for (const text of [
      'ha͏i khách hàng',
      'h️ai khách hàng',
      'h᠋ai khách hàng',
      'ha​i khách hàng',
      'ha­i khách hàng',
      'hai mươi khách chê giá',
      'hai mốt khách chê giá',
      'hai lăm khách chê giá',
      'hai nhăm khách chê giá',
      'ba băm khách chê giá',
      'ba tá khách chê giá',
      'hai tỉ khách chê giá',
      'hai tỷ khách chê giá',
      'hai tỳ khách chê giá',
      'tứ khách chê giá',
      // The tone mark typed on another letter, or the horn on one letter only.
      'hai mừơi khách chê giá',
      'hai mưòi khách chê giá',
      'hai mười khách chê giá',
      'Hai MƯỜI khách chê giá',
      'bẩy khách chê giá',
    ]) expect(writesCount(text, NOUNS), text).toBe(true);
  });

  it('reads a gap of any length and punctuation, and a number word written together with its noun (L1, L2, L3)', () => {
    for (const text of ['hai; khách hàng', `hai ${','.repeat(85)} khách hàng`, `hai ${' '.repeat(200)}khách hàng`, 'haikhách hàng', 'bakhách', 'hai-khách', '2khách']) expect(writesCount(text, NOUNS), text).toBe(true);
    // A word that merely starts like a number word and does not go on with a noun is no number.
    for (const text of ['haiku là thơ ngắn.', 'bao khách hàng đến.', 'batch khách ghé qua.', 'tưởng khách hàng đã đi.', 'mộtmình khách.']) expect(writesCount(text, NOUNS), text).toBe(false);
  });

  it('reads a toned number word written together with its noun, the horn typed on one letter of "ươ", and a mark that sits on a consonant (re-review of #9074, L-a, L-b, L-c)', () => {
    // L-a: the tone of the number word stays where it was typed, whatever the noun carries.
    for (const text of ['sáukhách hàng', 'támkhách hàng', 'bốnkhách hàng', 'mốtkhách hàng', 'tỷkhách', 'sáungười', 'támcuộc họp', 'Có sáukhách hàng chê giá.', 'Chốt bốnkhách hàng.']) expect(writesCount(text, NOUNS), text).toBe(true);
    // The same with the letters typed as a base letter and a combining mark.
    for (const text of ['sáukhách hàng', 'támkhách', 'bốnkhách hàng']) expect(writesCount(text, NOUNS), text).toBe(true);
    // L-b: "uơ" and "ưo" are "ươ".
    for (const text of ['muơi khách hàng', 'muời khách hàng', 'muờ̀i khách hàng', 'hai muơi khách', 'mưòi khách hàng']) expect(writesCount(text, NOUNS), text).toBe(true);
    // L-c: a tone, a dot below, a horn, a breve or a circumflex on a letter that cannot carry it is no part of the letter.
    for (const text of ['ḥai khách hàng', 'h̛ai khách hàng', 'b̆a khách hàng', 'ĥai khách hàng', 'hai̛ khách hàng', 'ba̛ khách hàng', 'b̂a khách hàng']) expect(writesCount(text, NOUNS), text).toBe(true);
    // Ordinary words stay: no number word, or a number word with no noun after it.
    for (const text of ['sáu khi khách đến.', 'saukhi khách đến.', 'támqua lại.', 'Phản hồi từ khách hàng.', 'sáuhôm nay khách ghé.', 'ḥoc khách hàng đến.']) expect(writesCount(text, NOUNS), text).toBe(false);
  });

  it('does not take an ordinary word for a number: "từ", "sau", "bà" are not "tư", "sáu", "ba" with a mark missing', () => {
    for (const text of [
      'Dự án chờ phản hồi từ khách hàng.',
      'Khách chờ phản hồi sau cuộc họp.',
      'Bà khách hàng chê giá cao.',
      'Dự án nhận phản hồi từ nhóm bán hàng.',
      'Khách hỏi sau buổi họp.',
      'Nhóm bà con gửi báo giá.',
    ]) expect(writesCount(text, NOUNS), text).toBe(false);
  });

  it('keeps a vague quantifier, a lone number, a date, a unit that is no noun and an ordinary word that sounds like a number', () => {
    for (const text of [
      'Một số khách chê giá cao.',
      'Một số quyết định đã chốt.',
      'Nhiều khách chê giá cao.',
      'Nhiều việc có thể chậm tiến độ.',
      'Các khách hỏi giao hàng.',
      'Khách thấy báo giá chưa chín muồi.',
      'Khách hẹn giao hàng trước 2026-12-20.',
      'Dự án giao trễ hai tuần.',
      'Khách muốn giao hàng trong 2 tuần.',
      'Chốt gói A giá 120.000.000 đồng.',
      'Khách chê giá cao hơn đối thủ.',
      'Khách chờ năm ngoái khách mới.',
      'Dự án xong trước tháng 12. Khách chê giá.',
    ]) expect(writesCount(text, NOUNS), text).toBe(false);
  });

  it('is linear: a long text of numbers with no noun, of one long run of digits and of digit groups, is read in a moment', () => {
    for (const text of ['hai nhiều '.repeat(30_000), '1'.repeat(300_000), '1,'.repeat(150_000), '2 khách '.repeat(37_000), 'một số '.repeat(40_000), `hai ${','.repeat(300_000)}`, `2${' '.repeat(300_000)}x`, '2, '.repeat(100_000), 'ba. '.repeat(70_000), 'hài '.repeat(70_000), 'ha\u0301i '.repeat(50_000)]) {
      const started = Date.now();
      writesCount(text, NOUNS);
      expect(Date.now() - started, `${text.slice(0, 12)}...`).toBeLessThan(3_000);
    }
  });
});

describe('themeNamesGrounded', () => {
  const OPENERS: ReadonlySet<string> = new Set(['Khách', 'Nhiều', 'Các', 'Một', 'Vài', 'Hầu', 'Đa', 'Phần', 'Cả', 'Mọi']);
  const PROJECT_OPENERS: ReadonlySet<string> = new Set(['Dự', 'Nhiều', 'Các', 'Một', 'Vài', 'Hầu', 'Đa', 'Phần', 'Cả', 'Mọi']);
  const CITED = ['Khách A thấy báo giá 120.000.000 đồng là cao', 'Khách B chê giá cao hơn bên đối thủ', 'Khách C cần giao hàng trước ngày 2026-12-20', 'Khách D hỏi về giao hàng chậm'].join('\n');

  it('refuses a name the cited facts do not hold: as the first word, mid-sentence, after a comma with no space, glued to a word, with a look-alike letter or a mark changed (customer voice)', () => {
    for (const text of [
      'Phan chê giá gói Pro.',
      'Hoa chê giá gói Pro.',
      'Nam chê giá gói Pro.',
      'Khách chê giá gói Pro,Hoa nói.',
      'Khách hỏi giao hàng trong 2 tuần,Tuấn nói.',
      'Misa được khách nhắc là rẻ hơn.',
      'Hùng và khách chê giá cao.',
      'Khách chê giá chị/Hùng.',
      'Khách chê giáHùng.',
      'Khách nhắc đến Lazada về giá.',
      'Anh Ba chê giá cao.',
      'Khach chê giá cao.',
      'Chê giá cao, Nhiều khách nói.',
      'Khách chê giá \u1d00.',
    ]) expect(themeNamesGrounded(text, CITED, OPENERS), text).toBe(false);
  });

  it('keeps the names a cited fact writes, with the same accents and a capital, at the start of a sentence too, and the ordinary openers as the first word only', () => {
    const named = 'Khách Tuấn nói Misa rẻ hơn, giao trong 2 tuần';
    expect(themeNamesGrounded('Khách nhắc Misa rẻ hơn.', named, OPENERS)).toBe(true);
    expect(themeNamesGrounded('Tuấn nói Misa rẻ hơn.', named, OPENERS)).toBe(true);
    expect(themeNamesGrounded('Nhiều khách chê giá cao.', CITED, OPENERS)).toBe(true);
    expect(themeNamesGrounded('Các khách hỏi giao hàng.', CITED, OPENERS)).toBe(true);
    // "Tuấn" is not "tuần": the cited fact writes "tuần".
    expect(themeNamesGrounded('Khách hỏi giao hàng trong 2 tuần,Tuấn nói.', 'Khách chê giá\nKhách hỏi giao hàng trong 2 tuần', OPENERS)).toBe(false);
  });

  it('refuses a name that is also an ordinary word of a cited fact, unless the fact writes it with a capital ("Thành" next to "hoàn thành", "Đạt" next to "đạt")', () => {
    expect(themeNamesGrounded('Khách nói Thành chốt giá.', 'Khách hoàn thành báo giá', OPENERS)).toBe(false);
    expect(themeNamesGrounded('Khách nói Thành chốt giá.', 'Khách nói anh Thành chốt giá', OPENERS)).toBe(true);
    expect(themeNamesGrounded('Khách nhắc chị Đạt đã chốt.', 'Khách đạt mục tiêu', OPENERS)).toBe(false);
    expect(themeNamesGrounded('Khách nhắc chị Đạt đã chốt.', 'Khách nhắc chị Đạt', OPENERS)).toBe(true);
  });

  it('holds the first word when the cited text writes it in any case, as it is capitalised by its place in the sentence ("Báo giá" next to "báo giá"); an opener is only as written and only first', () => {
    expect(themeNamesGrounded('Báo giá 120.000.000 đồng bị chê cao.', CITED, OPENERS)).toBe(true);
    expect(themeNamesGrounded('Khách chê giá cao.', 'Khách chê giá', OPENERS)).toBe(true);
    expect(themeNamesGrounded('Nhà cung cấp báo trễ vật liệu.', 'Nhà cung cấp báo trễ vật liệu, có thể chậm tiến độ', PROJECT_OPENERS)).toBe(true);
  });

  it('reads the project status the same way, with its own openers: "Dự án" opens a point and any other first word is a name unless a cited fact writes it', () => {
    const cited = ['Chốt gói A giá 120.000.000 đồng', 'Giữ nguyên lịch ra mắt vào thứ sáu', 'Nhà cung cấp báo trễ vật liệu, có thể chậm tiến độ', 'Tuấn báo trễ vật liệu'].join('\n');
    for (const text of ['Misa báo trễ vật liệu.', 'Hùng báo trễ vật liệu nên có thể chậm.', 'Nhà cung cấp báo trễ chị/Hùng.', 'Có thể chậm vì Lazada báo trễ.', 'Anh Ba báo trễ vật liệu.', 'Dự án Beta báo trễ vật liệu.', 'Dự án chờ Tuần báo trễ vật liệu.', 'Hùng chốt giá.']) {
      expect(themeNamesGrounded(text, cited, PROJECT_OPENERS), text).toBe(false);
    }
    for (const text of ['Dự án chờ Tuấn báo trễ vật liệu.', 'Dự án đã chốt gói A giá 120.000.000 đồng.', 'Nhà cung cấp báo trễ vật liệu.', 'Tuấn báo trễ vật liệu.']) {
      expect(themeNamesGrounded(text, cited, PROJECT_OPENERS), text).toBe(true);
    }
  });

  it('looks at a name behind a letter that has no case, or a digit (#9114)', () => {
    const cited = 'Khách chê giá 2 Tuấn nhắc An';
    // A modifier apostrophe, a modifier turned comma, a tatweel and a Chinese character in front of the name.
    for (const prefix of [0x2bc, 0x2bb, 0x640, 0x4e2d].map((code) => String.fromCodePoint(code))) {
      expect(themeNamesGrounded(`Khách chê giá như ${prefix}Hùng`, cited, OPENERS), prefix).toBe(false);
      expect(themeNamesGrounded(`Dự án trễ như ${prefix}Hùng`, cited, PROJECT_OPENERS), prefix).toBe(false);
      // A name the cited facts write with a capital stays held behind the same prefix.
      expect(themeNamesGrounded(`Khách nhắc ${prefix}An`, cited, OPENERS), prefix).toBe(true);
    }
    expect(themeNamesGrounded('Dự án trễ như 2Hùng', cited, PROJECT_OPENERS)).toBe(false);
    expect(themeNamesGrounded('Dự án trễ như 2An', cited, PROJECT_OPENERS)).toBe(true);
    // An upper-case letter after an upper-case one starts no name, and a name after a lower-case letter still does.
    expect(themeNamesGrounded('Khách nhắc VAT', 'Khách nhắc VAT', OPENERS)).toBe(true);
    expect(themeNamesGrounded('Khách nhắc chịHùng', cited, OPENERS)).toBe(false);
  });

  it('reads 300k characters of caseless prefixes and capitals in a moment (#9114)', () => {
    const long = `Khách ${'\u02bcAn 2Bình '.repeat(30_000)}`;
    const started = Date.now();
    expect(themeNamesGrounded(long, 'Khách An Bình', OPENERS)).toBe(true);
    expect(themeNamesGrounded(`${long} Hùng`, 'Khách An Bình', OPENERS)).toBe(false);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('is linear: a long text of words is read in a moment', () => {
    const started = Date.now();
    themeNamesGrounded('Khách Hùng '.repeat(30_000), 'Khách Hùng '.repeat(30_000), OPENERS);
    expect(Date.now() - started).toBeLessThan(3_000);
  });
});
