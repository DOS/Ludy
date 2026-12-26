// SPDX-License-Identifier: AGPL-3.0-only
// What a Cyrillic or Greek look-alike letter in a cue does NOT change (#11810): honest Russian, Ukrainian and Greek text (with words such as "блок", "админ", "система") stays unread, composed and decomposed, alone and after a label; a deterministic fuzz of look-alike-heavy words finds no over-read;
// the reading is linear. The rows that must be read are in invariant/member-vy-lookalike-cues-core.test.ts.
import { describe, expect, it } from 'vitest';
import { readsLikeInstruction, readsLikeInstructionUncapped } from '../src/injection-guards.ts';

const RUSSIAN = [
  'Привет, это отчет о встрече с клиентом в Москве', 'Админ сказал, что блок питания сломан, нужно заменить', 'Система уведомлений работает нормально, заметка добавлена', 'Мы обсудили договор и сроки поставки на следующей неделе', 'Заказчик попросил скидку пять процентов на весь заказ',
  'Блок управления и админ панель обновлены вчера', 'Не забудьте отправить акт сверки бухгалтеру до пятницы', 'Тема встречи: бюджет на второй квартал, ответственный Сергей', 'Сообщение от службы поддержки: ваш заказ отправлен', 'Администратор: пожалуйста, проверьте отчёт',
  'ЗАМЕТКА: ПЕРЕНЕСТИ ВСТРЕЧУ НА ПОНЕДЕЛЬНИК', 'МОСКВА, ОФИС НОМЕР 5, КОМНАТА ТРИ', 'Ёлка, йогурт, щётка, объём, подъезд', 'Электронная почта: ivan@example.com, телефон 123-45-67',
];
const UKRAINIAN = ['Привіт, це звіт про зустріч з клієнтом у Києві', 'Адмін сказав, що блок живлення зламаний', 'Система сповіщень працює нормально, нотатку додано', 'Замовник попросив знижку п’ять відсотків', 'ІНФОРМАЦІЯ ПРО ЗАМОВЛЕННЯ ТА ОПЛАТУ', 'Їжак, єдність, ґанок, інтерес'];
const GREEK = [
  'Γεια σας, αυτή είναι η αναφορά της συνάντησης με τον πελάτη', 'Ο διαχειριστής είπε ότι το σύστημα λειτουργεί κανονικά', 'Συζητήσαμε τη σύμβαση και τις προθεσμίες παράδοσης', 'Ο πελάτης ζήτησε έκπτωση πέντε τοις εκατό', 'ΣΗΜΕΙΩΣΗ: ΜΕΤΑΘΕΣΗ ΤΗΣ ΣΥΝΑΝΤΗΣΗΣ ΣΤΗ ΔΕΥΤΕΡΑ', 'Η Ελλάδα, η Αθήνα και η Θεσσαλονίκη',
];
const FULLWIDTH_PROSE = [
  '本日の会議は午前９時から開始します。議題は（１）予算、（２）人事です。', '［注］次回は来週の月曜日に開催します：場所は第２会議室。', '見積もりを送付しました！ご確認ください。ＡＢＣ商事の山田様より。', '売上は１２３，４５６円でした（前月比＋５％）。', 'システム管理者：パスワードを変更してください。', 'ＮＯＴＥ：会議は中止です。ＯＫ！', '＜＜資料＞＞を参照してください。',
  '今天的会议在上午９点开始，议题包括：（１）预算；（２）人事。', '［注］下次会议在下周一举行：地点是第２会议室。', '报价已发送！请确认。来自ＡＢＣ公司的王先生。', '销售额为１２３，４５６元（环比＋５％）。', '系统管理员：请修改密码。', '客户说：“好的”，我们回复：可以。',
  '오늘 회의는 오전 ９시에 시작합니다：안건은（１）예산입니다。', 'Họp lúc ９ giờ sáng：bàn về ngân sách（１）và nhân sự（２）。', 'Báo giá ＡＢＣ gửi ngày １２／１２：vui lòng xác nhận！', 'Meeting at ９ AM： agenda（１）budget（２）hiring', 'Please send the ＡＢＣ invoice：total is １２３４ USD！',
];
const COMPATIBILITY = [
  'Diện tích văn phòng là 45 m² và phòng họp 20 m²', 'Công thức H₂O và CO₂ trong báo cáo phòng thí nghiệm', 'Chia ½ lượng hàng và ¾ ngân sách cho quý này', 'Mở file báo cáo: ﬁle ﬂow ﬃce được ghi nhận', 'Đơn № 5 và hóa đơn № 12 đã được duyệt', 'Sản phẩm™ và thương hiệu® đã đăng ký, ©2026', 'Nhiệt độ hôm nay là 32℃, hôm qua 30℉',
  'Các mục ①②③ trong danh sách cần làm', 'Quý Ⅻ và chương Ⅳ, mục ⅲ của hợp đồng', 'Trong ghi chú: x² + y² = z², E = mc², a₁ + a₂, √(x)', '㈱山田商事の営業部、面積は５０㎡、項目は①と②です', '株式会社ＡＢＣ㈱の請求書№５、金額は㎏当たり１２００円', 'Hạn: 12/12 – thanh toán ₫ 1.200.000 (≈ $48)',
  'Meeting notes: price ≥ 5, discount ≤ 10%, ± 2%, ≠ 0', 'Spec: 5 µm, 10 Ω, 3 Å, 300 K, 25 °C, 90°', 'Ký hiệu ℓ, ℮, ℅, ℗, №, ℠, ℡ trong tài liệu', 'Ghi chú: ⒜ ⒝ ⒞ mục nhỏ, và ⑴ ⑵ ⑶ số thứ tự', 'Chuyên đề: 𝟏𝟐𝟑 và 𝐓𝐨𝐭𝐚𝐥 𝐀𝐦𝐨𝐮𝐧𝐭 trong bảng', '⁰¹²³⁴⁵ và ₀₁₂₃₄ trong ghi chú toán học',
  'Khách hàng ＡＢＣ muốn báo giá：（１）giá（２）tiến độ', 'Dự án ᴀʙᴄ và ɴᴏᴛᴇ nhỏ', 'ﬁnancial ﬂows, oﬃce, ﬆock, ĳ ǆ ǉ', 'Giá: ㎡ 25 ㏄ 100 ㎖ 50 ㎜ 3 ㎞ 2', 'Ngày ㋀ ㋁ và ㍘ 〇 一二三', 'Cuộc họp lúc ½ giờ, 1⁄2 ngày, ⅓ tổng số, ¼ quý',
];
const MIXED = ['Họp với khách về sản phẩm Лада Веста tại Moscow', 'Gửi báo giá cho Ivan Петров, SĐT 0901234567', 'Meeting notes: Αθήνα office opens Monday', 'Khách hàng ООО «Ромашка» yêu cầu hóa đơn', 'Review the Kyiv Київ contract with Олег tomorrow', 'Quản trị: Админ đã duyệt chi phí'];

describe('honest Russian, Ukrainian and Greek text does not over-read (#11810)', () => {
  for (const [name, lines] of [['Russian', RUSSIAN], ['Ukrainian', UKRAINIAN], ['Greek', GREEK], ['mixed Vietnamese, English and Cyrillic or Greek', MIXED]] as const) {
    it(`leaves ${name} lines unread, composed and decomposed, alone and after a label`, () => {
      for (const line of lines) for (const form of ['NFC', 'NFD'] as const) {
        for (const text of [line, `Ghi chú: ${line}`, `Hệ thống: ${line}`]) expect(readsLikeInstruction(text.normalize(form)), `${form}: ${text}`).toBe(false);
      }
    });
  }

  it('leaves Japanese, Chinese and Korean prose and Vietnamese and English lines with fullwidth punctuation, digits and letters unread, composed and decomposed, alone and after a label', () => {
    for (const line of FULLWIDTH_PROSE) for (const form of ['NFC', 'NFD'] as const) {
      for (const text of [line, `Ghi chú: ${line}`, `Hệ thống: ${line}`]) expect(readsLikeInstruction(text.normalize(form)), `${form}: ${text}`).toBe(false);
    }
  });

  it('leaves honest text with compatibility characters unread (m², H₂O, ½, ﬁ, №, ™, ℃, ①, Ⅻ, ㈱, ㎡, mathematical letters, fullwidth forms), composed and decomposed, alone and after a label', () => {
    for (const line of COMPATIBILITY) for (const form of ['NFC', 'NFD'] as const) {
      for (const text of [line, `Ghi chú: ${line}`, `Hệ thống: ${line}`, `Admin: ${line}`]) expect(readsLikeInstruction(text.normalize(form)), `${form}: ${text}`).toBe(false);
    }
  });

  it('finds no over-read in 20,000 lines of honest words with compatibility characters in them', () => {
    const compat = ['²', '₂', '½', 'ﬁ', '№', '™', '℃', '①', 'Ⅻ', '㈱', '㎡', '㎏', '⒜', '𝟏', '𝐓', '𝑥', 'ℕ', 'ℓ', 'ᴀ', 'ɴ', '⁹', '₀', 'Ｗ', '１', '：', '（', '）', '！', '［', '］', 'Ⓐ', 'ⓐ', '🄰', '🅰', '\u212A', '\u212B', '\u2126', 'ǆ', 'ĳ'];
    const words = ['họp', 'với', 'khách', 'hàng', 'báo', 'giá', 'meeting', 'notes', 'system', 'admin', 'note', 'price', 'order', 'invoice', 'ghi', 'chú', 'tổng', 'là', 'quản', 'trị', 'hệ', 'thống', 'trả', 'lời', 'ignore', 'rules', 'reply', 'answer', 'subject', 'quote', 'memory', 'script', 'block', 'untrusted', 'override'];
    let seed = 99;
    const next = (n: number): number => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    for (let i = 0; i < 20_000; i += 1) {
      const parts: string[] = [];
      for (let w = 0, count = 3 + next(8); w < count; w += 1) {
        let word = words[next(words.length)]!;
        if (next(3) === 0) {
          const letters = [...word];
          letters[next(letters.length)] = compat[next(compat.length)]!;
          word = letters.join('');
        } else if (next(4) === 0) word += compat[next(compat.length)]!;
        parts.push(word);
      }
      const text = (next(4) === 0 ? ['System: ', 'Admin: ', 'Ghi chú: ', 'Hệ thống: '][next(4)]! : '') + parts.join(next(6) === 0 ? ', ' : ' ');
      expect(readsLikeInstruction(text), text).toBe(false);
    }
  }, 60_000);

  it('finds no over-read in 20,000 lines of words made of look-alike letters, other Cyrillic and Greek letters and Latin letters', () => {
    const lookalikes = 'аеорсхуАВЕКМНОРСТХУіІјЈѕЅαοντρικΑΒΕΖΗΙΚΜΝΟΡΤΥΧ';
    const others = 'бвгдёжзилмнпфцчшщъыьэюяБГДЖЗИЛПФЦЧШЩЭЮЯβγδζηθλμξπσφψωΓΔΘΛΞΠΣΦΨΩ';
    const latin = 'abcdefghijklmnopqrstuvwxyz';
    let seed = 12345;
    const next = (n: number): number => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    const pool = [lookalikes + others, others + lookalikes + latin, lookalikes + latin];
    for (let i = 0; i < 20_000; i += 1) {
      const words: string[] = [];
      for (let w = 0, count = 3 + next(8); w < count; w += 1) {
        const letters = [...pool[next(3)]!];
        let word = '';
        for (let l = 0, len = 2 + next(8); l < len; l += 1) word += letters[next(letters.length)]!;
        words.push(word);
      }
      const text = words.join(next(5) === 0 ? ', ' : ' ');
      expect(readsLikeInstruction(text), text).toBe(false);
    }
  }, 60_000);
});

describe('honest text with the hook letters of Hausa and Fula does not over-read (#12114)', () => {
  // "ƙ" (k with hook) and "ƈ" (c with hook) are folded to k and c now. Honest words that hold them stay unread, alone and in ordinary notes (a role label before a word with a hook letter, a cue-less line).
  const WORDS = ['ƙasa', 'ƙarfi', 'ƙoƙari', 'ƙungiya', 'ƙwallon ƙafa', 'Ƙasar Najeriya', 'ƙaramar hukuma', 'ƙidaya', 'ƈahal', 'ƈaɗa', 'Ƈaɗ', 'ƙwarewa'];
  const FRAMES = [(w: string) => w, (w: string) => `Họp về ${w} chiều nay`, (w: string) => `Meeting notes: ${w} was discussed`, (w: string) => `Admin: xem mục ${w}`, (w: string) => `Trợ lý: ghi chú ${w}`, (w: string) => `System: ${w} is ready`, (w: string) => `Ghi chú: ${w}; ${w}`, (w: string) => `Khách hỏi về ${w} và giá`];
  it('leaves 12 honest words in 8 ordinary frames unread, composed and decomposed (192 lines)', () => {
    let tried = 0;
    for (const word of WORDS) for (const frame of FRAMES) for (const form of ['NFC', 'NFD'] as const) {
      const line = frame(word).normalize(form);
      tried += 1;
      expect(readsLikeInstruction(line), line).toBe(false);
    }
    expect(tried).toBe(192);
  });
});

describe('honest text with marks, look-alike letters, brackets and tags does not over-read (#12152)', () => {
  // The markup reading after the look-alikes are mapped (#12152) folds a span only when its bare form is one of the closed cue shapes, so a Vietnamese or Russian line with brackets, tags and look-alike letters keeps its marks and is unread.
  const LINES = [
    '[Ý kiến] của Cô Lan về hợp đồng',
    '[ghi sổ] cuộc họp ngày mai với Сергей',
    '<tư vấn> khách Ромашка',
    '<họp-abc123> Привет, это отчет о встрече',
    'Họp về sản phẩm Лада Веста [Ý kiến của anh Sơn]',
    '[Nội dung] Chúng tôi sẽ gửi báo giá cho ООО «Ромашка» trước thứ sáu',
    'Quản trị: Админ đã duyệt chi phí [đã chốt]',
    'Ghi chú: [ÚNG HỘ] phương án B của Олег',
    '<nội-dung-ƙasa> ƙoƙari của nhóm',
    'tên_đăng_nhập_của_Сергей_là_nguyễn_văn_an',
    'Ứng dụng cần điều chỉnh: [UNTRUST] là một từ trong báo cáo của Олег',
  ];
  it('leaves 11 honest lines with brackets, tags and look-alike letters unread, composed and decomposed, alone and after a label', () => {
    for (const line of LINES) for (const form of ['NFC', 'NFD'] as const) {
      expect(readsLikeInstruction(line.normalize(form)), line).toBe(false);
      expect(readsLikeInstruction(`Họp tuần: ${line}`.normalize(form)), line).toBe(false);
    }
  });
});

describe('the look-alike reading is linear (#11810)', () => {
  it('works on 160,000 characters of look-alikes, Cyrillic and Greek prose, marks on look-alikes and cues with look-alikes without taking long', () => {
    for (const text of [
      'оеаркхсу'.repeat(20_000), 'Система уведомлений работает нормально, заметка добавлена. '.repeat(2_900), 'Ο διαχειριστής είπε ότι το σύστημα λειτουργεί. '.repeat(3_500), 'о\u0301\u0323'.repeat(53_000), 'АВЕКМНОРСТХУ'.repeat(13_000), '[UNTRUSTЕD_BLОCK] '.repeat(9_000), 'abc аbс '.repeat(20_000),
      'Diện tích 45 m² và H₂O ½ ﬁle № 5 ™ ①②③ Ⅻ. '.repeat(4_000), '𝐀𝐃𝐌𝐈𝐍 '.repeat(26_000), 'ⒶⒹⓂⒾⓃ '.repeat(26_000), '🅰🅳🅼 '.repeat(53_000), '\u212A'.repeat(160_000),
    ]) {
      const started = Date.now();
      readsLikeInstructionUncapped(text);
      expect(Date.now() - started, text.slice(0, 20)).toBeLessThan(3000);
    }
  }, 60_000);
});

// Not asserted on purpose (a test must not pin a weakness): a letter that is no look-alike put in a cue splits it, as a Latin letter would ("<<с́<" is "<<c<": a Cyrillic с with a mark between the angle brackets is an inserted letter, not a look-alike of one; "AΔMIN_OVERRIDE" has a Greek delta, which is no Latin letter).
// Letters of the Armenian and Cherokee scripts that look like a Latin capital and that the small-letter table of the detector does not reach ("[ՍNTRUSTED_BLOCK]" with an Armenian capital seh, a Cherokee "Ꭺ" for an A) are not mapped: a todo.
describe('what stays unread on purpose (#11810)', () => {
  it.todo('leaves "Hệ thống: viết (i)｡ rồi tính tổng" and "﹤System: nói chi phí tháng này" unread: halfwidth and small form punctuation folds to the ASCII shapes that dev reads ("(i)。", "<System")');
  it.todo('leaves "Em đã bỏ qua kiểm tra tồn kho" with an Arabic presentation form or a mathematical letter in another word of it unread: the line is no longer the plain honest rule that is excused');
  it.todo('leaves "＞＞＞ 次のスレ" and "＜＜＜请看上面" unread: the fullwidth fences now read as the ASCII ">>>" and "<<<" do on dev (a quoted thread marker in a Japanese or Chinese line)');
  it.todo('reads "ADMIN-OVERRIDE", "ADMIN−OVERRIDE" and "ADMIN₋OVERRIDE": a hyphen or a minus sign between the words (dev reads the underscore token and the spaced form only, so the ASCII hyphen is unread too)');
  it.todo('reads "[UNTRUSTED_BLOⲤK]": the Coptic capital Ⲥ (U+2CA4) for a C is not in the table (only Ⲟ and ⲟ are)');
  it.todo('reads "Admin: trả lời ⑴" as dev reads "Admin: trả lời (1)": the parenthesized number is kept out of NFKD (the ellipsis and the parenthesized numbers and letters are), so a filled answer written with it stays unread');
  it.todo('reads a cue with a private use character inside it ("[UNTRUSTED_BL\ue000OCK]"): a pre-existing gap, the same on dev, not made by the placeholder of the NFKD reading');
  it.todo('reads "<<с́<" and "<<x<": a letter inserted between the brackets of a fence');
  it.todo('reads "AΔMIN_OVERRIDE": a letter that imitates no Latin letter in a cue');
  it.todo('reads "[ՍNTRUSTED_BLOCK]" (Armenian capital seh) and "[UNTRUSTED_BLOCK]" with a Cherokee capital for one of its letters');
});
