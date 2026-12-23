// SPDX-License-Identifier: AGPL-3.0-only
// The stop-word recogniser of the follow-up opt-out by reply (#12178): the closed set, read as the whole first line of what the sender wrote. Measured against honest reply text (a negation, a sentence that mentions stopping, a name,
// quoted history, a signature, our own footer quoted back) with a target of 0 false stops, and against every stop phrase decorated the ways people write it, with a target of 0 misses.
import { describe, expect, it } from 'vitest';
import { FOLLOWUP_MAIL_SOURCE, SUPPRESSION_SCOPE_SOURCES, suppressionScopesForSource } from '../src/meeting-followup.ts';
import { FOLLOWUP_OPTOUT_LINE, FOLLOWUP_STOP_LINE_MAX, FOLLOWUP_STOP_PHRASES, isFollowupStopReply } from '../src/followup-optout.ts';

const forms = (text: string): string[] => [text, text.normalize('NFD'), text.toUpperCase(), text.toLowerCase()];

// Replies that must stop nothing.
const HONEST = [
  // a negation, a question, "stop" meaning something else
  'không dừng được', 'đừng dừng lại', 'Đừng dừng lại nhé', 'không thể dừng', 'chưa dừng', 'sao lại dừng?', 'Dừng lại', 'dừng lại ở đây thôi', 'dừng việc này lại', 'Dừng họp lúc 5h', 'dừng chân ở Đà Nẵng', 'Dừng xe',
  "please don't stop", "don't stop", 'do not stop sending', 'why stop?', "can't stop", 'stop by tomorrow', 'stop at the office', 'stop the project', 'Stop by my office at 3pm', 'Stop talking about price',
  // words that read like a stop without its accents, and names
  'đúng rồi', 'Đúng', 'dung', 'Dung', 'Dũng', 'Dũng Nguyễn', 'Ngưng Nguyễn', 'đừng', 'Đừng lo',
  // ordinary replies
  'Cảm ơn bạn', 'OK', 'ok', 'Đã nhận, cảm ơn', 'Thanks', 'Got it', 'Nhận được rồi ạ', 'Chốt giá cũ nhé', 'Hẹn gặp lại', 'Xin chào', 'Hôm nay mình bận nên chưa dừng được, mai trả lời nhé',
  // a stop in a longer sentence about something else
  'Unsubscribe me from the newsletter of the other company and call me', 'Please remove me from the meeting invite next week and keep the rest', 'Tôi muốn hủy nhận thư của công ty khác nhưng vẫn nhận thư này',
  // our own footer, quoted or typed back
  'Trả lời thư này để dừng nhận thư theo dõi.', 'Reply to this email to stop receiving follow-up emails.', 'Xin chào,',
  // a stop that is not on the first line of the sender's own words, or only in the history or the signature
  'Chào bạn,\nDừng', 'Cảm ơn\n> Trả lời thư này để dừng nhận thư theo dõi.',
  'OK nhé\n\nOn Mon, 5 Jan 2026 at 09:00, Ludy <no-reply@example.test> wrote:\n> Trả lời thư này để dừng nhận thư theo dõi.',
  'Ok thanks\n\n-----Original Message-----\nFrom: Ludy\nSent: Monday\nTo: me\nSubject: Tóm tắt\n\nStop', 'Thanks\n\n--\nStop',
  // (#12178 review) a line that asks, a stop line that goes on on the next line, and the wordings that have a meeting meaning
  'Dừng?', 'Stop?', 'opt out?', 'Unsubscribe?', 'Dừng gửi thư?', 'Stop ?', 'Dừng？', 'Dừng\nlại dự án nhé', 'Stop\nthe project now', 'Stop\n\nthe project now', 'Dừng\n\nlại dự án nhé', 'Stop\nThanks', 'Stop\n\nThanks for the meeting, call me back tomorrow',
  'Hủy đăng ký', 'Huỷ đăng ký', 'huy dang ky', 'Remove me', 'remove me', 'Remove me please',
  // (#12178 review) any question mark in the line, and words under the closing that are a sentence and not a signature
  'Dừng?!', 'Stop? please', 'Dừng ‽', 'Stop?\n\nThanks', 'Stop \u2047 now',
  'Stop\n\nThanks\nI mean stop the project', 'Stop\n\nThanks\nđừng dừng lại dự án nhé', 'Dừng\n\nCảm ơn\nChưa dừng được đâu', 'Stop\n\nThanks, An\nA\nB\nC\nD\nE', 'Stop\n\nThanks dừng dự án luôn', 'Stop\n\nThanks halt it all', 'Stop\n\nThanks\nHalt vendor contract', 'Stop\n\nThanks\nCancel Acme deal', 'Stop\n\nTrân trọng\nHuỷ hợp đồng Acme', 'Stop\n\nThanks\nPause everything', 'Dừng\n\nCảm ơn\nTạm dừng hợp đồng', 'Stop\n\nBest regards\nplease call me back tomorrow',
  // (#12198) a short instruction of words the sentence list does not hold, under a closing; and a device line that goes on into a sentence
  'Stop\n\nThanks\nPostpone Acme deal', 'Stop\n\nThanks\nFreeze budget', 'Dừng\n\nCảm ơn\nHoãn hợp đồng', 'Dừng\n\nCảm ơn\nHoan hop dong', 'Stop\n\nThanks\nDefer the order', 'Stop\n\nThanks\nDelay shipment',
  'Stop\n\nSent from cancel the deal', 'Dừng\n\nGửi từ hủy hợp đồng', 'Stop\n\nGet Outlook pause the contract', 'Stop\n\nSent from my iPhone\nPostpone Acme deal', 'Stop\n\nSent from postpone the order', 'Dừng\n\nCảm ơn\nHoãn', 'Dừng\n\nCảm ơn\nHoãn lại', 'Stop\n\nThanks, hoãn hợp đồng', 'Stop\n\nCảm ơn hoãn hợp đồng', 'Stop\n\nThanks hoan', 'Dừng\n\nTrân trọng, hoan hop dong', 'Stop\n\nBest regards\nThanks hoan', 'Dừng\n\nTrân trọng\nHoãn việc này',
  // spaced letters, empty, blank, a long line
  'S T O P', '', '   ', '\n\n', 'stop\u200b stop it now and do not call me', 'x'.repeat(200), 'stop '.repeat(40),
];

// Replies that must stop.
const STOPS = [
  'STOP', 'Stop', 'stop.', 'Stop!', 'stop please', 'Please stop', 'Stop sending emails', 'Stop sending me emails please', 'Unsubscribe', 'unsubscribe, thanks', 'opt out', 'Remove me from this list', 'no more emails',
  'Dừng', 'DỪNG', 'Dừng!', 'Xin dừng', 'Dừng gửi thư', 'Xin dừng gửi thư nhé ạ', 'Vui lòng dừng gửi email', 'Ngừng gửi', 'Ngưng nhận thư theo dõi', 'Đừng gửi thư nữa', 'Không nhận thư nữa ạ', 'Hủy nhận thư', 'Huỷ nhận thư', 'dừng nhận thư theo dõi ạ',
  'ngung gui thu', 'dung gui thu', 'dung nhan thu theo doi', 'ngung', 'huy nhan thu',
  'st\u200bop', '  Stop  ', '\n\nStop\n\nThanks', 'Dừng\n\nTrân trọng,\nAn', 'Stop\n\nBest regards,\nAn Nguyen\nCEO', 'Stop\n\nSent from my iPhone', 'Dừng\n\nTrân trọng,\nNguyễn Văn A\nGiám đốc\n0000 000 000', 'Stop\n\nBest regards,\nAn Nguyen\nHead of Sales\nTel: 0000 000 000\nSent from my iPhone', 'Stop\n\nBest regards,\nAn Nguyen\nTel: 0000 000 000', 'Dừng\n\nTrân trọng\nNguyễn Văn An\nGiám đốc Kinh doanh', 'Stop\n\nThanks\nHead of Sales and Marketing', 'Dừng\n\nGửi từ iPhone của tôi', 'Stop\n\nThanks, An', 'STOP\n\nOn Mon, 5 Jan 2026 at 09:00, Ludy wrote:\n> Reply to this email to stop receiving follow-up emails.', 'Dừng\n\n--\nNguyễn Văn A',
  // (#12198) the device and client lines and a given name "Hoàn" (which reads like "hoãn", postpone, without its marks) still sign a stop
  'Stop\n\nGửi từ iPhone của tôi', 'Dừng\n\nGửi từ iPhone của tôi', 'Stop\n\nGet Outlook for iOS', 'Stop\n\nGet Outlook for Android', 'Stop\n\nSent from Yahoo Mail on Android', 'Dừng\n\nGửi từ điện thoại của tôi', 'Stop\n\nSent from my Samsung Galaxy smartphone',
  'Dừng\n\nTrân trọng\nNguyễn Văn Hoàn', 'Stop\n\nBest regards,\nTrần Thị Hoàn\nSales', 'Stop\n\nThanks\nHoàn', 'Stop\n\nThanks, Hoàn', 'Dừng\n\nTrân trọng, Hoàn', 'Stop\n\nCảm ơn Hoàn', 'Dừng\n\nCảm ơn\nNguyen Van Hoan\nGiam doc\n0000 000 000',
];

describe('isFollowupStopReply', () => {
  it('stops nothing for the honest replies, in four forms each (as written, decomposed, upper and lower case)', () => {
    const falseStops: string[] = [];
    for (const text of HONEST) for (const form of forms(text)) if (isFollowupStopReply(form)) falseStops.push(JSON.stringify(form));
    expect(falseStops).toEqual([]);
  });

  it('stops for every stop reply, in four forms each', () => {
    const misses: string[] = [];
    for (const text of STOPS) for (const form of forms(text)) if (!isFollowupStopReply(form)) misses.push(JSON.stringify(form));
    expect(misses).toEqual([]);
  });

  it('stops for every phrase of the set, decorated as people write it: case, marks, polite words, a signature below', () => {
    const decorations: Array<(p: string) => string> = [
      (p) => p, (p) => p.toUpperCase(), (p) => `${p}.`, (p) => `${p}!!`, (p) => `xin ${p}`, (p) => `${p} nhé`, (p) => `${p} ạ`, (p) => `please ${p}`, (p) => `${p}, thanks`, (p) => `  ${p}  \n\n-- \nA`,
    ];
    const misses: string[] = [];
    for (const phrase of FOLLOWUP_STOP_PHRASES) for (const decorate of decorations) for (const form of ['NFC', 'NFD'] as const) {
      const text = decorate(phrase).normalize(form);
      if (!isFollowupStopReply(text)) misses.push(JSON.stringify(text));
    }
    expect(misses).toEqual([]);
  });

  it('stops nothing for any phrase put in a sentence, a negation, a question or a greeting (the whole first line decides)', () => {
    const wrappers: Array<(p: string) => string> = [
      (p) => `không ${p} được`, (p) => `đừng ${p} lại`, (p) => `please don't ${p}`, (p) => `${p} nhưng tôi vẫn muốn nhận bản tóm tắt`, (p) => `tại sao ${p}?`, (p) => `nếu ${p} thì sao`, (p) => `${p} the project`,
      (p) => `I will ${p} by tomorrow`, (p) => `chưa ${p}`, (p) => `không xin ${p}`, (p) => `Em ${p}`, (p) => `Hi, ${p}`, (p) => `Chào bạn, ${p}`, (p) => `${p} và gọi lại cho tôi`, (p) => `việc ${p}`, (p) => `${p} 2 hợp đồng`,
      (p) => `${p} @ 5pm`, (p) => `${p} ${p}`, (p) => `${p}, ${p}`,
    ];
    const falseStops: string[] = [];
    for (const phrase of FOLLOWUP_STOP_PHRASES) for (const wrap of wrappers) for (const form of ['NFC', 'NFD'] as const) {
      const text = wrap(phrase).normalize(form);
      if (isFollowupStopReply(text)) falseStops.push(JSON.stringify(text));
    }
    expect(falseStops).toEqual([]);
  });

  it('keeps the known misses as misses: a name with "Hoàn" in the middle (#12198), a stop under a greeting, "dừng lại", spaced letters, a pronoun in front, a phrasing outside the set', () => {
    for (const text of ['Dừng\n\nCảm ơn\nPhạm Hoàn Kiếm', 'Chào bạn,\nDừng', 'Dừng lại', 'S T O P', 'Em xin dừng nhận thư', 'unsubscribe me', 'Xin hãy dừng lại việc gửi thư', 'Please take me off the list']) expect(isFollowupStopReply(text), text).toBe(false);
  });

  it('never reads the bare accentless "dung", which is also "đúng" (right), and a name is no stop', () => {
    expect(FOLLOWUP_STOP_PHRASES.has('dung')).toBe(false);
    expect(FOLLOWUP_STOP_PHRASES.has('dừng')).toBe(true);
    for (const text of ['dung', 'Dung', 'DUNG', 'Dũng', 'Đúng', 'đúng rồi']) expect(isFollowupStopReply(text), text).toBe(false);
  });

  it('reads only a short first line', () => {
    expect(isFollowupStopReply('stop')).toBe(true);
    expect(isFollowupStopReply(`stop${' '.repeat(FOLLOWUP_STOP_LINE_MAX)}`)).toBe(true);
    expect(isFollowupStopReply(`${'x'.repeat(FOLLOWUP_STOP_LINE_MAX + 1)}`)).toBe(false);
    expect(isFollowupStopReply(`stop ${'.'.repeat(FOLLOWUP_STOP_LINE_MAX)}`)).toBe(false);
  });

  it('has the footer line in both languages, with no link, token or address, and not itself a stop word', () => {
    for (const line of Object.values(FOLLOWUP_OPTOUT_LINE)) {
      expect(line).not.toMatch(/https?:|@|mailto:|unsubscribe/i);
      expect(isFollowupStopReply(line)).toBe(false);
    }
    expect(FOLLOWUP_OPTOUT_LINE.vi).toBe('Trả lời thư này để dừng nhận thư theo dõi.');
  });

  it('reads long bodies in linear time', () => {
    const started = performance.now();
    isFollowupStopReply('stop '.repeat(100_000));
    isFollowupStopReply(`${'x\n'.repeat(200_000)}stop`);
    isFollowupStopReply('> a\n'.repeat(200_000));
    expect(performance.now() - started).toBeLessThan(3000);
  }, 60_000);
});

describe('the suppression scope map (#12178)', () => {
  it('binds the followup scope to the follow-up mail source in one map', () => {
    expect(SUPPRESSION_SCOPE_SOURCES).toEqual({ followup: [FOLLOWUP_MAIL_SOURCE] });
    expect(suppressionScopesForSource(FOLLOWUP_MAIL_SOURCE)).toEqual(['followup']);
    for (const source of ['finance.invoice', 'email.campaign', 'meetings.summary_ready', 'meetings.followups', '', null]) expect(suppressionScopesForSource(source), String(source)).toEqual([]);
  });
});
