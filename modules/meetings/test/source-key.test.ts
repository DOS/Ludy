// SPDX-License-Identifier: AGPL-3.0-only
// The key of the text a private Vy result was made from (#5922): it moves with any word, second or speaker of the lines and with the notes, and it rides in the stored body.
import { describe, expect, it } from 'vitest';
import { withSourceKey } from '@ludy/kernel-contract';
import { transcriptSourceKey } from '../src/transcript.ts';

const LINE = { startSeconds: 5, endSeconds: 9, speakerLabel: 'Nam', text: 'Anh Nam hẹn gửi báo giá' };

describe('transcriptSourceKey (#5922)', () => {
  it('is the same for the same lines and moves with a word, a second, a speaker, another line or the notes', () => {
    const key = transcriptSourceKey([LINE]);
    expect(key).toMatch(/^[0-9a-f]{64}$/u);
    expect(transcriptSourceKey([{ ...LINE }])).toBe(key);
    expect(transcriptSourceKey([{ ...LINE, text: 'Anh [đã xoá] hẹn gửi báo giá' }])).not.toBe(key);
    expect(transcriptSourceKey([{ ...LINE, startSeconds: 6 }])).not.toBe(key);
    expect(transcriptSourceKey([{ ...LINE, speakerLabel: 'Lan' }])).not.toBe(key);
    expect(transcriptSourceKey([LINE, { ...LINE, startSeconds: 20, endSeconds: 25 }])).not.toBe(key);
    // Notes count, and no notes is not the same as empty notes (a summary and an expansion are different runs).
    expect(transcriptSourceKey([LINE], 'ghi chú')).not.toBe(key);
    expect(transcriptSourceKey([LINE], '')).not.toBe(key);
    expect(transcriptSourceKey([LINE], 'ghi chú')).toBe(transcriptSourceKey([LINE], 'ghi chú'));
  });
});

describe('withSourceKey (#5922)', () => {
  it('sets the key in the body of a result and keeps the rest', () => {
    const key = transcriptSourceKey([LINE]);
    expect(JSON.parse(withSourceKey('{"summary":"Họp.","decisions":[],"dropped":0}', key))).toEqual({ summary: 'Họp.', decisions: [], dropped: 0, sourceKey: key });
  });

  it('refuses a body that is not a JSON object, so a result that cannot carry a key is never stored', () => {
    expect(() => withSourceKey('[]', 'a'.repeat(64))).toThrow();
    expect(() => withSourceKey('"text"', 'a'.repeat(64))).toThrow();
    expect(() => withSourceKey('not json', 'a'.repeat(64))).toThrow();
  });
});
