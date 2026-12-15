// SPDX-License-Identifier: AGPL-3.0-only
// The lines the check of published minutes reads (#9049): numbered from 1 (summary sentences, decisions, item titles), a line that holds a contact detail never given and counted, a cap with a `more` flag.
import { describe, expect, it } from 'vitest';
import { SHARE_CHECK_LINES_MAX, SHARE_CHECK_LINE_CHARS, shareCheckFlat, shareCheckLines, shareCheckSentences, zShareCheckAnswer } from '../src/meeting-share-check.ts';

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
      summary: 'Gọi 0912 345 678 để chốt. Họp về giá.',
      decisions: ['Gửi cho ceo@acme.example', 'Xem https://acme.example/bao-gia', 'Gọi 0912 345 678', 'Giữ giá cũ'],
      items: ['Gửi báo giá'],
    });
    expect(out.lines.map((l) => l.text)).toEqual(['Họp về giá.', 'Giữ giá cũ', 'Gửi báo giá']);
    expect(out.lines.map((l) => l.n)).toEqual([1, 2, 3]);
    expect(out.skipped).toBe(4);
    expect(JSON.stringify(out.lines)).not.toMatch(/0912|ceo@|https/u);
  });

  it('puts a line on one line and cuts a long one', () => {
    const out = shareCheckLines({ summary: '', decisions: [`Một\n\ndòng${'x'.repeat(SHARE_CHECK_LINE_CHARS + 50)}`], items: [] });
    expect(out.lines[0]?.text).not.toContain('\n');
    expect(Array.from(out.lines[0]?.text ?? '').length).toBe(SHARE_CHECK_LINE_CHARS);
    expect(shareCheckFlat('a​\tb')).toBe('a b');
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
