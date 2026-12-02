// SPDX-License-Identifier: AGPL-3.0-only
// Carrying an open item of the previous meeting into the recorder's own notes (#3542): one plain line at the end of what they wrote, once, never cut.
import { describe, expect, it } from 'vitest';
import { appendNoteLine, noteLineFor } from '../src/lib/series-notes.ts';

describe('noteLineFor', () => {
  it('writes the item on one line with its owner in brackets, and without the owner when there is none', () => {
    expect(noteLineFor('Gửi báo giá cho khách A', 'Nam')).toBe('- Gửi báo giá cho khách A (Nam)');
    expect(noteLineFor('Gọi lại khách', '')).toBe('- Gọi lại khách');
    expect(noteLineFor('  Gửi\nbáo   giá\t', ' Nam  Nguyễn ')).toBe('- Gửi báo giá (Nam Nguyễn)');
  });
});

describe('appendNoteLine', () => {
  it('adds the line at the end of the notes, or makes it the notes when they are empty', () => {
    expect(appendNoteLine('', '- Việc A')).toBe('- Việc A');
    expect(appendNoteLine('  \n', '- Việc A')).toBe('- Việc A');
    expect(appendNoteLine('Chốt giá cũ\n', '- Việc A')).toBe('Chốt giá cũ\n- Việc A');
  });

  it('adds a line once, whatever else the notes hold', () => {
    const notes = 'Chốt giá cũ\n- Việc A\nGhi chú khác';
    expect(appendNoteLine(notes, '- Việc A')).toBe(notes);
  });

  it('refuses a line that would pass the limit instead of cutting the notes or the line', () => {
    expect(appendNoteLine('x'.repeat(95), '- Việc A', 100)).toBeNull();
    expect(appendNoteLine('x'.repeat(90), '- Việc A', 100)).toBe(`${'x'.repeat(90)}\n- Việc A`);
  });

  it('counts the limit in code points, as the server does: emoji are not twice as long (#5881)', () => {
    const emoji = '\u{1F600}';
    // 40 emoji and a line of 8 characters are 49 code points (a newline joins them) but 89 UTF-16 units: room under 60, not "full".
    expect(appendNoteLine(emoji.repeat(40), '- Việc A', 60)).toBe(`${emoji.repeat(40)}\n- Việc A`);
    expect(appendNoteLine(emoji.repeat(52), '- Việc A', 60)).toBeNull();
  });
});
