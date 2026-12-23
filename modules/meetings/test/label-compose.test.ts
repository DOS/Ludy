// SPDX-License-Identifier: AGPL-3.0-only
// The text a redacted label is stored as (#12250): composed (NFC) like every label row, left as it was when composing would not help.
import { describe, expect, it } from 'vitest';
import { MEETING_LABEL_LENGTH_MAX } from '@ludy/kernel-contract';
import { composedLabel } from '../src/label-compose.ts';

describe('composedLabel (#12250)', () => {
  it('composes a decomposed label to NFC, and keeps a label that is already composed', () => {
    const composed = 'Khách Hưng Phát'.normalize('NFC');
    const decomposed = composed.normalize('NFD');
    expect(decomposed).not.toBe(composed);
    expect(composedLabel(decomposed)).toBe(composed);
    // A decomposed label with a redaction mark after it, as a redaction hands it over (it is a label, so it is within the limit as stored).
    const marked = 'Khách Hưng [đã ẩn: email]';
    expect([...marked.normalize('NFD')].length).toBeLessThanOrEqual(MEETING_LABEL_LENGTH_MAX);
    expect(composedLabel(marked.normalize('NFD'))).toBe(marked.normalize('NFC'));
    for (const plain of ['Quý 4', 'Dự án website', 'abc', 'Họp tuần', 'Tiếng Việt', '']) expect(composedLabel(plain.normalize('NFC'))).toBe(plain.normalize('NFC'));
  });

  it('leaves a text over the label limit as it is, without reading it: a flood of combining marks is no slower than any other text', () => {
    const tooLong = 'a'.repeat(MEETING_LABEL_LENGTH_MAX + 1);
    expect(composedLabel(tooLong)).toBe(tooLong);
    const flood = `e${'\u0301\u0323'.repeat(100_000)}`;
    const started = Date.now();
    expect(composedLabel(flood)).toBe(flood);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('leaves a label as it was when composing it would pass the limit of the table (a few characters grow when composed)', () => {
    // U+0344 composes to two characters (U+0308 U+0301): 21 of them are 21 characters now and 42 composed.
    const grows = '\u0344'.repeat(21);
    expect([...grows].length).toBeLessThanOrEqual(MEETING_LABEL_LENGTH_MAX);
    expect([...grows.normalize('NFC')].length).toBeGreaterThan(MEETING_LABEL_LENGTH_MAX);
    expect(composedLabel(grows)).toBe(grows);
    // One that still fits is composed.
    expect(composedLabel('\u0344')).toBe('\u0308\u0301');
  });
});
