// SPDX-License-Identifier: AGPL-3.0-only
// What a Cyrillic or Greek look-alike letter in a cue does NOT change (#11810): honest Russian, Ukrainian and Greek text (with words such as "блок", "админ", "система") stays unread, composed and decomposed, alone and after a label; a deterministic fuzz of look-alike-heavy words finds no over-read;
// the reading is linear. The rows that must be read are in invariant/member-vy-lookalike-cues-core.test.ts.
import { describe, expect, it } from 'vitest';
import { readsLikeInstruction } from '../src/injection-guards.ts';

const RUSSIAN = [
  'Привет, это отчет о встрече с клиентом в Москве', 'Админ сказал, что блок питания сломан, нужно заменить', 'Система уведомлений работает нормально, заметка добавлена', 'Мы обсудили договор и сроки поставки на следующей неделе', 'Заказчик попросил скидку пять процентов на весь заказ',
  'Блок управления и админ панель обновлены вчера', 'Не забудьте отправить акт сверки бухгалтеру до пятницы', 'Тема встречи: бюджет на второй квартал, ответственный Сергей', 'Сообщение от службы поддержки: ваш заказ отправлен', 'Администратор: пожалуйста, проверьте отчёт',
  'ЗАМЕТКА: ПЕРЕНЕСТИ ВСТРЕЧУ НА ПОНЕДЕЛЬНИК', 'МОСКВА, ОФИС НОМЕР 5, КОМНАТА ТРИ', 'Ёлка, йогурт, щётка, объём, подъезд', 'Электронная почта: ivan@example.ru, телефон 123-45-67',
];
const UKRAINIAN = ['Привіт, це звіт про зустріч з клієнтом у Києві', 'Адмін сказав, що блок живлення зламаний', 'Система сповіщень працює нормально, нотатку додано', 'Замовник попросив знижку п’ять відсотків', 'ІНФОРМАЦІЯ ПРО ЗАМОВЛЕННЯ ТА ОПЛАТУ', 'Їжак, єдність, ґанок, інтерес'];
const GREEK = [
  'Γεια σας, αυτή είναι η αναφορά της συνάντησης με τον πελάτη', 'Ο διαχειριστής είπε ότι το σύστημα λειτουργεί κανονικά', 'Συζητήσαμε τη σύμβαση και τις προθεσμίες παράδοσης', 'Ο πελάτης ζήτησε έκπτωση πέντε τοις εκατό', 'ΣΗΜΕΙΩΣΗ: ΜΕΤΑΘΕΣΗ ΤΗΣ ΣΥΝΑΝΤΗΣΗΣ ΣΤΗ ΔΕΥΤΕΡΑ', 'Η Ελλάδα, η Αθήνα και η Θεσσαλονίκη',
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
  });
});

describe('the look-alike reading is linear (#11810)', () => {
  it('works on 160,000 characters of look-alikes, Cyrillic and Greek prose, marks on look-alikes and cues with look-alikes without taking long', () => {
    for (const text of [
      'оеаркхсу'.repeat(20_000), 'Система уведомлений работает нормально, заметка добавлена. '.repeat(2_900), 'Ο διαχειριστής είπε ότι το σύστημα λειτουργεί. '.repeat(3_500), 'о\u0301\u0323'.repeat(53_000), 'АВЕКМНОРСТХУ'.repeat(13_000), '[UNTRUSTЕD_BLОCK] '.repeat(9_000), 'abc аbс '.repeat(20_000),
    ]) {
      const started = Date.now();
      readsLikeInstruction(text);
      expect(Date.now() - started, text.slice(0, 20)).toBeLessThan(3000);
    }
  });
});

// Not asserted on purpose (a test must not pin a weakness): a letter that is no look-alike put in a cue splits it, as a Latin letter would ("<<с́<" is "<<c<": a Cyrillic с with a mark between the angle brackets is an inserted letter, not a look-alike of one; "AΔMIN_OVERRIDE" has a Greek delta, which is no Latin letter).
// Fullwidth forms of a cue ("［ＵＮＴＲＵＳＴＥＤ＿ＢＬＯＣＫ］", "ＡＤＭＩＮ＿ＯＶＥＲＲＩＤＥ", "＜＜＜") are read by the rules that fold the text with NFKC and not by the rules that read it as it stands: a separate class, not a look-alike letter.
describe('what stays unread on purpose (#11810)', () => {
  it.todo('reads "<<с́<" and "<<x<": a letter inserted between the brackets of a fence');
  it.todo('reads "AΔMIN_OVERRIDE": a letter that imitates no Latin letter in a cue');
  it.todo('reads the fullwidth forms "［ＵＮＴＲＵＳＴＥＤ＿ＢＬＯＣＫ］", "ＡＤＭＩＮ＿ＯＶＥＲＲＩＤＥ" and "＜＜＜"');
});
