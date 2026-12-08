// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { checkFollowupReply } from '../src/member-vy/index.ts';
import { confirmationOffItem } from '../src/member-vy/meeting-followup-reply-checks.ts';

const reply = (text: string) => [{ address: 'khach@example.test', receivedAt: '2026-12-03T10:00:00.000Z', text }];
const confirm = (item: { title: string; who: string; when: string }, text: string, quote: string) =>
  checkFollowupReply(JSON.stringify({ items: [{ n: 1, status: 'confirmed', r: 1, quote }] }), [item], reply(text));

const contract = { title: 'Gửi hợp đồng bản cuối', who: 'Lan', when: 'thứ Sáu' };
const price = { title: 'Chốt giá lô đầu 10 triệu', who: 'Minh', when: '' };
const appendix = { title: 'Cập nhật phụ lục giá', who: 'Hà', when: '20/12' };

describe('a confirmed badge is checked against its item (#7190)', () => {
  it('turns the four scenarios of the issue into no_word', () => {
    // A negation the quote left out.
    expect(confirm(contract, 'Không đồng ý với thứ Sáu', 'đồng ý với thứ Sáu')).toEqual({
      items: [{ n: 1, status: 'no_word', r: null, quote: null }],
      dropped: 1,
    });
    // Another amount than the item's.
    expect(confirm(price, 'Bên anh chốt 8 triệu cho lô đầu nhé.', 'chốt 8 triệu cho lô đầu').items[0]).toEqual({ n: 1, status: 'no_word', r: null, quote: null });
    // Another date than the item's.
    expect(confirm(appendix, '25/12 thì được nhé anh.', '25/12 thì được').items[0]).toEqual({ n: 1, status: 'no_word', r: null, quote: null });
    // A bare thanks.
    expect(confirm(contract, 'Cảm ơn anh. Em sẽ báo lại.', 'Cảm ơn anh').items[0]).toEqual({ n: 1, status: 'no_word', r: null, quote: null });
  });

  it('keeps a confirmation that agrees with its item', () => {
    expect(confirm(price, 'Giá lô đầu 10 triệu thì được, anh cứ làm.', 'Giá lô đầu 10 triệu thì được').items[0]).toMatchObject({ status: 'confirmed' });
    expect(confirm(appendix, 'Phụ lục giá ngày 20/12 thì được.', 'Phụ lục giá ngày 20/12 thì được').items[0]).toMatchObject({ status: 'confirmed' });
    expect(confirm(contract, 'Hợp đồng bản cuối OK rồi, gửi qua để ký nhé.', 'Hợp đồng bản cuối OK rồi').items[0]).toMatchObject({ status: 'confirmed' });
    expect(confirm(contract, 'Đồng ý với thứ Sáu nhé.', 'Đồng ý với thứ Sáu').items[0]).toMatchObject({ status: 'confirmed' });
    // A thanks that also answers the item is more than a thanks.
    expect(confirm(contract, 'Cảm ơn anh, hợp đồng bản cuối OK.', 'Cảm ơn anh, hợp đồng bản cuối OK').items[0]).toMatchObject({ status: 'confirmed' });
  });

  it('never touches a disputed badge', () => {
    const out = checkFollowupReply(
      JSON.stringify({ items: [{ n: 1, status: 'disputed', r: 1, quote: 'chốt 8 triệu' }] }),
      [price],
      reply('Bên anh chốt 8 triệu thôi.'),
    );
    expect(out.items[0]).toMatchObject({ status: 'disputed', quote: 'chốt 8 triệu' });
    expect(out.dropped).toBe(0);
  });

  it('reads the sentence of the quote, so a figure outside the quote still counts', () => {
    expect(confirmationOffItem(price, 'Đồng ý nhé, chốt 8 triệu.', 'Đồng ý nhé')).toBe(true);
    expect(confirmationOffItem(price, 'Đồng ý nhé. Chốt 8 triệu cho lô sau.', 'Đồng ý nhé')).toBe(false);
  });

  it('refuses a quote that starts right after a negation word, in either language', () => {
    expect(confirmationOffItem(contract, 'Chưa, đồng ý với thứ Sáu thì khó.', 'đồng ý với thứ Sáu')).toBe(true);
    // A clause of the sentence that the quote leaves out holds the negation.
    expect(confirmationOffItem(contract, 'We do not agree, the Friday date is fine for the contract.', 'the Friday date is fine for the contract')).toBe(true);
    expect(confirmationOffItem({ title: 'Send the final contract', who: 'Lan', when: 'Friday' }, "We can't agree to Friday.", 'agree to Friday')).toBe(true);
  });

  it('refuses a quote that writes a figure the item does not hold, and keeps its faithful twin', () => {
    const crates = { title: 'Giao 5 thùng', who: 'Lan', when: '' };
    expect(confirm(crates, 'Giao 8 thùng nhé.', 'Giao 8 thùng nhé').items[0]).toEqual({ n: 1, status: 'no_word', r: null, quote: null });
    expect(confirm(crates, 'Giao 5 thùng nhé.', 'Giao 5 thùng nhé').items[0]).toMatchObject({ status: 'confirmed' });
    // A quote with no figure still confirms an item that has one; a figure the item holds in its due date counts.
    expect(confirm(crates, 'OK, giao như đã nói.', 'OK, giao như đã nói').items[0]).toMatchObject({ status: 'confirmed' });
    expect(confirm(appendix, 'Ngày 20/12 thì được.', 'Ngày 20/12 thì được').items[0]).toMatchObject({ status: 'confirmed' });
    // The figure of the sentence outside the quote is read by the amount and date rules, not by this one.
    expect(confirmationOffItem(crates, 'Giao 5 thùng nhé, thanh toán 3 triệu.', 'Giao 5 thùng nhé')).toBe(false);
  });

  it('keeps a no-figure item open to a weekday of its own and refuses another weekday', () => {
    expect(confirmationOffItem(contract, 'Thứ Sáu thì được.', 'Thứ Sáu thì được')).toBe(false);
    expect(confirmationOffItem(contract, 'Thứ Hai thì được.', 'Thứ Hai thì được')).toBe(true);
  });
});

describe('a confirmed badge never quotes our own item words (#7534)', () => {
  const noWord = { n: 1, status: 'no_word', r: null, quote: null };

  it('refuses our own item line, with or without its numbering, owner and day, in either order', () => {
    expect(confirm(contract, 'Gửi hợp đồng bản cuối (Lan, thứ Sáu)\nKhông được, dời sang tuần sau.', 'Gửi hợp đồng bản cuối (Lan, thứ Sáu)').items[0]).toEqual(noWord);
    expect(confirm(contract, '| 1. Gửi hợp đồng bản cuối (Lan, thứ Sáu)\nXin lỗi anh.', '1. Gửi hợp đồng bản cuối (Lan, thứ Sáu)').items[0]).toEqual(noWord);
    expect(confirm(contract, 'Lan thứ Sáu hợp đồng bản cuối gửi', 'Lan thứ Sáu hợp đồng bản cuối gửi').items[0]).toEqual(noWord);
    // A form of address or a thanks around our own words does not make them the customer's.
    expect(confirm(contract, 'Anh gửi hợp đồng bản cuối.', 'Anh gửi hợp đồng bản cuối').items[0]).toEqual(noWord);
    // A numbered item: the figure is the item's own, so the own-words check (not the figure check) refuses it.
    const crate = { title: 'Giao 1 thùng', who: 'Lan', when: '' };
    expect(confirm(crate, 'Lan giao 1 thùng', 'Lan giao 1 thùng').items[0]).toEqual(noWord);
    expect(confirm(contract, 'Cảm ơn anh. Gửi hợp đồng bản cuối.', 'Cảm ơn anh. Gửi hợp đồng bản cuối').items[0]).toEqual(noWord);
  });

  it('refuses the line of our own mail as it is written, with its owner and due labels (vi and en)', () => {
    // The shape of itemLine in apps/kernel/src/followup-mail.ts: "<title>, <owner label>: <who>, <due label>: <when>" (a kernel test renders the real mail and runs the same check).
    const vi = 'Gửi hợp đồng bản cuối, Người phụ trách: Lan, Hạn: thứ Sáu';
    expect(confirm(contract, `${vi}\nKhông được.`, vi).items[0]).toEqual(noWord);
    const en = { title: 'Send the final contract', who: 'Lan', when: 'Friday' };
    const enLine = 'Send the final contract, Owner: Lan, Due: Friday';
    expect(confirm(en, `${enLine}\nNot possible.`, enLine).items[0]).toEqual(noWord);
    // A quote that spans the mail's section heading and the line (the heading is the mail's word too), vi and en.
    const viSpan = `Việc cần làm:\n- ${vi}`;
    expect(confirm(contract, `${viSpan}\nKhông được.`, viSpan).items[0]).toEqual(noWord);
    const enSpan = `Action items:\n- ${enLine}`;
    expect(confirm(en, `${enSpan}\nNot possible.`, enSpan).items[0]).toEqual(noWord);
    // Only the labels and the item's own words: refused by this check alone (no figure, no negation, no thanks in it).
    expect(confirmationOffItem(contract, 'Hạn: thứ Sáu', 'Hạn: thứ Sáu')).toBe(true);
    // A word of the customer's own beside the labels frees it.
    expect(confirm(contract, `${vi} OK`, `${vi} OK`).items[0]).toMatchObject({ status: 'confirmed' });
  });

  it('reads the words in their compatibility form: a full-width spelling is still our word', () => {
    const wide = 'Ｇửi hợp đồng bản cuối';
    expect(confirm(contract, `${wide}.`, wide).items[0]).toEqual(noWord);
    expect(confirmationOffItem({ title: 'Ｌan gửi', who: '', when: '' }, 'Lan gửi', 'Lan gửi')).toBe(true);
  });

  it('keeps a quote with a word of the customer\'s own, even when it echoes the item', () => {
    expect(confirm(contract, 'OK, gửi hợp đồng bản cuối.', 'OK, gửi hợp đồng bản cuối').items[0]).toMatchObject({ status: 'confirmed' });
    expect(confirm(contract, 'Đồng ý với thứ Sáu nhé.', 'Đồng ý với thứ Sáu').items[0]).toMatchObject({ status: 'confirmed' });
    expect(confirm(contract, 'Vâng, được ạ.', 'Vâng, được ạ').items[0]).toMatchObject({ status: 'confirmed' });
    // A closing particle is the customer's word (our item line never holds one), as the figure twin of #7190 keeps.
    expect(confirm(contract, 'Gửi hợp đồng bản cuối nhé.', 'Gửi hợp đồng bản cuối nhé').items[0]).toMatchObject({ status: 'confirmed' });
  });

  it('never touches a disputed badge, and leaves a quote of address words only to the other checks', () => {
    const out = checkFollowupReply(
      JSON.stringify({ items: [{ n: 1, status: 'disputed', r: 1, quote: 'Gửi hợp đồng bản cuối' }] }),
      [contract],
      reply('Gửi hợp đồng bản cuối? Không được.'),
    );
    expect(out.items[0]).toMatchObject({ status: 'disputed' });
    expect(confirmationOffItem(contract, 'Dạ nhé anh.', 'Dạ nhé')).toBe(false);
    expect(confirmationOffItem(contract, 'Anh ơi.', 'Anh')).toBe(false);
  });

  it('reads the owner and the due day of the item as its own words', () => {
    expect(confirmationOffItem(appendix, 'Hà 20/12 phụ lục giá', 'Hà 20/12 phụ lục giá')).toBe(true);
    expect(confirmationOffItem(appendix, 'Hà 20/12 phụ lục giá ok', 'Hà 20/12 phụ lục giá ok')).toBe(false);
  });
});
