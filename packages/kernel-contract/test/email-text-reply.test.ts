// SPDX-License-Identifier: AGPL-3.0-only
// The customer's own words of a reply (#7507): what a model reads and a badge quotes is never our own mail quoted back. `splitQuoted` (the chat bubble) keeps a body whole when it cannot tell where the new
// text starts; `freshOfReply` is strict about it.
import { describe, expect, it } from 'vitest';
import { freshOfReply } from '../src/email-text.ts';

describe('freshOfReply', () => {
  it('keeps the text above a trailing quote, and drops the attribution and the quoted lines', () => {
    expect(freshOfReply('Mục hợp đồng OK rồi.\n\nOn Tue, 3 Nov 2026 at 09:00, Ludy <x@y.test> wrote:\n> Gửi hợp đồng bản cuối\n> thêm')).toBe('Mục hợp đồng OK rồi.');
    expect(freshOfReply('Đồng ý.\n\nVào Th 3, 3 Th11, 2026 lúc 09:00 Cửa hàng <x@y.test> đã viết:\n> Giá 25.000')).toBe('Đồng ý.');
    expect(freshOfReply('Ok.\n\nOn Tue, 3 Nov 2026 at 09:00, Shop <x@y.test>\nwrote:\n> Giá 25.000')).toBe('Ok.');
  });

  it('drops our own quoted item when the attribution is on the first line (bottom posting)', () => {
    const body = 'On Tue, 3 Nov 2026 at 09:00, Ludy <x@y.test> wrote:\n> 1. Gửi hợp đồng bản cuối (Lan, thứ Sáu)\n\nKhông được, dời sang tuần sau.';
    const text = freshOfReply(body);
    expect(text).toBe('Không được, dời sang tuần sau.');
    expect(text).not.toContain('Gửi hợp đồng bản cuối');
  });

  it('drops every quoted line when the answers are written between them, and keeps each answer', () => {
    const body = '> Gửi hợp đồng bản cuối\nOK, gửi đi nhé.\n> Chốt lịch giao hàng\nLịch này dời sang tuần sau.';
    expect(freshOfReply(body)).toBe('OK, gửi đi nhé.\nLịch này dời sang tuần sau.');
  });

  it('gives nothing for a body that is all quote, or a first-line rule or header block followed by the old mail', () => {
    expect(freshOfReply('> chỉ có trích dẫn')).toBe('');
    expect(freshOfReply('-----Original Message-----\nFrom: Ludy\nSent: Tuesday\nGửi hợp đồng bản cuối')).toBe('');
    expect(freshOfReply('From: Ludy <x@y.test>\nSent: Tuesday\nTo: me\nSubject: Giá\n\nGửi hợp đồng bản cuối')).toBe('');
    expect(freshOfReply('On Tue, 3 Nov 2026 at 09:00, Ludy <x@y.test> wrote:\nGửi hợp đồng bản cuối viết thẳng không có dấu >')).toBe('');
  });

  it('ends the text at a rule, a header block or a signature mark under the reply, and keeps a sentence that merely begins with From', () => {
    expect(freshOfReply('Xin chào.\n\n-----Original Message-----\nFrom: a\nSent: b')).toBe('Xin chào.');
    expect(freshOfReply('Xin chào.\n\nFrom: Shop <x@y.test>\nSent: Tuesday\nTo: me\nSubject: Giá')).toBe('Xin chào.');
    expect(freshOfReply('Gửi anh.\n\n-- \nNguyễn Văn A\n0912345678')).toBe('Gửi anh.');
    expect(freshOfReply('From: tháng sau tôi sẽ lấy hàng nhiều hơn.\nCảm ơn.')).toBe('From: tháng sau tôi sẽ lấy hàng nhiều hơn.\nCảm ơn.');
  });

  it('catches the Vietnamese Outlook header block, and a quote mark hidden behind a zero-width character or written full-width', () => {
    expect(freshOfReply('Đồng ý nhé.\n\nTừ: Ludy <x@y.test>\nĐã gửi: Thứ Ba, 3 tháng 11, 2026\nĐến: Lan\nChủ đề: Việc cần làm\n\nGửi hợp đồng bản cuối')).toBe('Đồng ý nhé.');
    expect(freshOfReply('Ok.\n\nFrom: Ludy <x@y.test>\nCc: Minh\nSubject: Giá\n\nGửi hợp đồng bản cuối')).toBe('Ok.');
    expect(freshOfReply('\u200b> Gửi hợp đồng bản cuối\nOK rồi.')).toBe('OK rồi.');
    expect(freshOfReply('＞ Gửi hợp đồng bản cuối\nOK rồi.')).toBe('OK rồi.');
  });

  it('stays linear on a body of thousands of attribution and quote lines', () => {
    const body = Array.from({ length: 5000 }, () => 'On Tue, 3 Nov 2026 at 09:00, Ludy <x@y.test> wrote:\n> trích dẫn').join('\n') + '\nCảm ơn anh.';
    const started = Date.now();
    expect(freshOfReply(body)).toBe('Cảm ơn anh.');
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('leaves a plain reply as it is, with Windows line ends too', () => {
    expect(freshOfReply('Cho tôi hỏi giá gạo ST25.\r\n\r\nCảm ơn.')).toBe('Cho tôi hỏi giá gạo ST25.\n\nCảm ơn.');
    expect(freshOfReply('')).toBe('');
  });
});
