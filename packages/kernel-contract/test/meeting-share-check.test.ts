// SPDX-License-Identifier: AGPL-3.0-only
// The lines the check of published minutes reads (#9049): numbered from 1 (summary sentences, decisions, item titles), a line that holds a contact detail never given and counted, a cap with a `more` flag.
import { describe, expect, it } from 'vitest';
import { SHARE_CHECK_LINES_MAX, SHARE_CHECK_LINE_CHARS, SHARE_CHECK_SKIPPED_MAX, shareCheckFlat, shareCheckLines, shareCheckSentences, zShareCheckAnswer, zShareCheckFacts } from '../src/meeting-share-check.ts';

describe('shareCheckSentences', () => {
  it('splits a summary at line breaks and sentence ends, and keeps a figure with a dot whole', () => {
    expect(shareCheckSentences('Họp về giá. Khách muốn giảm 15.5 phần trăm!\nChốt tuần sau?  Xong')).toEqual([
      'Họp về giá.',
      'Khách muốn giảm 15.5 phần trăm!',
      'Chốt tuần sau?',
      'Xong',
    ]);
    expect(shareCheckSentences('  \n ')).toEqual([]);
  });
});

describe('shareCheckLines', () => {
  it('numbers the lines from 1: the summary sentences, then the decisions, then the item titles', () => {
    const out = shareCheckLines({ summary: 'Họp về giá. Chốt kế hoạch.', decisions: ['Giữ giá cũ'], items: ['Gửi báo giá'] });
    expect(out).toEqual({
      lines: [
        { n: 1, kind: 'summary', text: 'Họp về giá.' },
        { n: 2, kind: 'summary', text: 'Chốt kế hoạch.' },
        { n: 3, kind: 'decision', text: 'Giữ giá cũ' },
        { n: 4, kind: 'item', text: 'Gửi báo giá' },
      ],
      skipped: 0,
      more: false,
    });
  });

  it('keeps a line with a phone number, an email address or a link out, as stored and as flattened, and counts it', () => {
    const out = shareCheckLines({
      // The sentence next to the one with the phone number is read together with it, so it goes too (fail closed); the one after that is clean and stays.
      summary: 'Gọi 0912 345 678 để chốt.\nHọp về giá.\nChốt kế hoạch.',
      decisions: ['Gửi cho ceo@acme.example', 'Xem https://acme.example/bao-gia', 'Gọi 0912 345 678', 'Giữ giá cũ'],
      items: ['Gửi báo giá'],
    });
    expect(out.lines.map((l) => l.text)).toEqual(['Chốt kế hoạch.', 'Giữ giá cũ', 'Gửi báo giá']);
    expect(out.lines.map((l) => l.n)).toEqual([1, 2, 3]);
    expect(out.skipped).toBe(5);
    expect(JSON.stringify(out.lines)).not.toMatch(/0912|ceo@|https/u);
  });

  it('puts a line on one line and cuts a long one', () => {
    const out = shareCheckLines({ summary: '', decisions: [`Một\n\ndòng${'x'.repeat(SHARE_CHECK_LINE_CHARS + 50)}`], items: [] });
    expect(out.lines[0]?.text).not.toContain('\n');
    expect(Array.from(out.lines[0]?.text ?? '').length).toBe(SHARE_CHECK_LINE_CHARS);
    expect(shareCheckFlat('a​\tb')).toBe('a b');
  });

  it('keeps out a phone number that a sentence end or a line break splits, before the cut and the split hide it', () => {
    const none = (summary: string) => shareCheckLines({ summary, decisions: [], items: [] });
    // Split by a sentence end: each piece alone is no contact, the paragraph is.
    expect(none('SĐT anh Nam: 090. 1234567.')).toEqual({ lines: [], skipped: 2, more: false });
    // Split by a line break: the two paragraphs are no contact alone, read together they are.
    expect(none('Liên hệ 0901\n234567')).toEqual({ lines: [], skipped: 2, more: false });
    // A paragraph that holds one takes all its sentences with it; a clean paragraph beside it stays.
    expect(none('Họp về giá. SĐT anh Nam: 090. 1234567. Chốt kế hoạch.')).toEqual({ lines: [], skipped: 4, more: false });
    const mixed = none('Họp về giá.\nLiên hệ 0901\n234567\nChốt kế hoạch.');
    expect(mixed.lines.map((l) => l.text)).toEqual(['Họp về giá.', 'Chốt kế hoạch.']);
    expect(mixed.skipped).toBe(2);
    // A decimal figure is no phone number.
    expect(none('Họp về giá. Giảm 15.5 phần trăm!').lines).toHaveLength(2);
  });

  it('cuts a line by UTF-16 length without splitting a surrogate pair, so the answer always parses', () => {
    const emoji = shareCheckFlat('😀'.repeat(200));
    expect(emoji.length).toBeLessThanOrEqual(SHARE_CHECK_LINE_CHARS);
    expect(/[\ud800-\udbff]$/u.test(emoji)).toBe(false);
    // A pair that straddles the cut is left out whole.
    const straddle = shareCheckFlat(`${'a'.repeat(SHARE_CHECK_LINE_CHARS - 2)}😀😀`);
    expect(straddle.length).toBeLessThanOrEqual(SHARE_CHECK_LINE_CHARS);
    expect(/[\ud800-\udbff]…$/u.test(straddle)).toBe(false);
    const read = shareCheckLines({ summary: '😀'.repeat(300), decisions: ['😀'.repeat(200)], items: [] });
    expect(zShareCheckFacts.safeParse({ meetingId: '0198a0b4-3c5d-7e6f-8a9b-0c1d2e3f4a5b', language: 'vi', lines: read.lines, skipped: read.skipped, more: read.more }).success).toBe(true);
  });

  it('never lets the count of lines kept out make an answer fail to parse', () => {
    const out = shareCheckLines({ summary: '', decisions: Array.from({ length: SHARE_CHECK_SKIPPED_MAX + 100 }, (_, i) => `Gọi 0901234567 số ${i}`), items: [] });
    expect(out.skipped).toBe(SHARE_CHECK_SKIPPED_MAX);
    expect(out.lines).toEqual([]);
  });

  it('keeps at most the cap and says there were more', () => {
    const items = Array.from({ length: SHARE_CHECK_LINES_MAX + 5 }, (_, i) => `Việc ${i + 1}`);
    const out = shareCheckLines({ summary: '', decisions: [], items });
    expect(out.lines).toHaveLength(SHARE_CHECK_LINES_MAX);
    expect(out.more).toBe(true);
    expect(out.lines.at(-1)?.n).toBe(SHARE_CHECK_LINES_MAX);
  });
});

describe('zShareCheckAnswer', () => {
  it('holds a checked answer, a failed one, and nothing the shape does not name', () => {
    const base = { errorCode: null, checked: 3, skipped: 0, more: false };
    expect(zShareCheckAnswer.safeParse({ ...base, state: 'checked', flags: [{ n: 2, kind: 'decision', text: 'Giữ giá cũ', category: 'internal_price' }] }).success).toBe(true);
    expect(zShareCheckAnswer.safeParse({ ...base, state: 'failed', errorCode: 'SHARE_CHECK_UNPARSABLE', flags: [] }).success).toBe(true);
    expect(zShareCheckAnswer.safeParse({ ...base, state: 'checked', flags: [{ n: 2, kind: 'decision', text: 'x', category: 'secret' }] }).success).toBe(false);
    expect(zShareCheckAnswer.safeParse({ ...base, state: 'checked', flags: [], reason: 'free text' }).success).toBe(false);
    expect(zShareCheckAnswer.safeParse({ ...base, state: 'none', flags: [] }).success).toBe(false);
  });
});
