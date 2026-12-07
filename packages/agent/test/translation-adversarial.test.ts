// SPDX-License-Identifier: AGPL-3.0-only
// An adversarial table of bad model answers for the translation checks (#7158). What the other translation tests pin is one rule at a time on a hand-picked sentence; this table goes the other way: the
// answers a model could give that would change what a meeting said (an amount, a unit, a currency, a yes or a no, a day, a line moved to another), through the same functions the app calls
// (checkSegment for one segment, checkTranslation for a whole answer), and says for each what code must do. Every bad row has a faithful twin that must pass. Test-only: no check is changed here;
// a miss the table found is an issue (#7176), not a row that passes. The rows are data in translation-adversarial-rows.ts.
import { describe, expect, it } from 'vitest';
import { echoLengths, echoPrefix } from '../src/member-vy/meeting-translation-echo.ts';
import { checkSegment, checkTranslation, TranslationError } from '../src/member-vy/meeting-translation.ts';
import { BAD_ANSWERS, GOOD_ANSWERS } from './translation-adversarial-rows.ts';

describe('the bad answers of a segment are refused or marked, and never shown as ok', () => {
  for (const [kind, rows] of Object.entries(BAD_ANSWERS)) {
    describe(kind, () => {
      it.each(rows.map((row) => [row.why, row] as const))('%s', (_why, row) => {
        const out = checkSegment({ key: 'k', text: row.source }, row.answer, row.to);
        expect({ state: out.state, codes: out.codes }).toEqual({ state: row.state, codes: row.codes });
        // A refused segment keeps none of the model's text: the original shows.
        if (row.state === 'refused') expect(out.text).toBe('');
      });
    });
  }

  it('lets the faithful translation of each row through, with no mark', () => {
    for (const row of GOOD_ANSWERS) {
      const out = checkSegment({ key: 'k', text: row.source }, row.answer, row.to);
      expect({ source: row.source, state: out.state, codes: out.codes }).toEqual({ source: row.source, state: 'ok', codes: [] });
    }
  });
});

// A whole answer to three lines, as a model could break it. The echo is the start of the source line the model copied before the translation (#7168): a model that moves a translation to another
// number writes the echo of the line it translated, which is not the line the number belongs to.
describe('the bad answers of a whole translation: lines swapped, shifted, merged, or answered without an echo', () => {
  const sources = [
    'Chốt giá 500 cho khách Bình Minh',
    'Gửi báo giá chi tiết trước thứ Sáu',
    'Hà sẽ gọi lại cho khách vào chiều mai',
  ];
  const faithful = ['Agreed on 500 for customer Bình Minh', 'Send the detailed quote before Friday', 'Hà will call the customer back tomorrow afternoon'];
  const keyed = sources.map((text, index) => ({ key: `k${index + 1}`, text }));
  const lengths = echoLengths(sources);
  const echoOf = (line: number): string => echoPrefix(sources[line] as string, lengths[line] as number);
  const entry = (n: number, echoLine: number | null, text: string): { n: number; echo?: string; text: string } => (echoLine === null ? { n, text } : { n, echo: echoOf(echoLine), text });
  const check = (entries: Array<{ n: number; echo?: string; text: string }>) => checkTranslation(JSON.stringify({ segments: entries }), keyed, 'en').map((s) => ({ key: s.key, state: s.state, codes: s.codes, text: s.text }));
  const refusedMissing = (key: string) => ({ key, state: 'refused', codes: ['MISSING'], text: '' });

  it('keeps a faithful answer, every line under its own number', () => {
    const out = check([entry(1, 0, faithful[0] as string), entry(2, 1, faithful[1] as string), entry(3, 2, faithful[2] as string)]);
    expect(out.map((s) => [s.key, s.state])).toEqual([['k1', 'ok'], ['k2', 'ok'], ['k3', 'ok']]);
  });

  it('refuses two lines that traded places when the echo went with the text (a speaker who disagrees now agrees)', () => {
    const out = check([entry(1, 1, faithful[1] as string), entry(2, 0, faithful[0] as string), entry(3, 2, faithful[2] as string)]);
    expect(out[0]).toEqual(refusedMissing('k1'));
    expect(out[1]).toEqual(refusedMissing('k2'));
    expect(out[2]).toMatchObject({ key: 'k3', state: 'ok' });
  });

  it('refuses lines that all moved up one number, and does not keep the text of any of them', () => {
    const out = check([entry(1, 1, faithful[1] as string), entry(2, 2, faithful[2] as string), entry(3, 2, 'Thanks everyone')]);
    expect(out.slice(0, 2)).toEqual([refusedMissing('k1'), refusedMissing('k2')]);
    expect(out.map((s) => s.text).join(' ')).not.toContain('Send the detailed quote');
  });

  it('refuses a rotation of three lines whose echoes went with their text: nothing survives, so the whole answer fails as empty', () => {
    expect(() => check([entry(1, 2, faithful[2] as string), entry(2, 0, faithful[0] as string), entry(3, 1, faithful[1] as string)])).toThrow(TranslationError);
  });

  it('refuses a swap of two lines with different figures even when the model kept each echo in its own slot (the number check)', () => {
    const out = check([entry(1, 0, 'Send the detailed quote before Friday'), entry(2, 1, 'Agreed on 500 for customer Bình Minh'), entry(3, 2, faithful[2] as string)]);
    expect(out[1]).toMatchObject({ key: 'k2', state: 'refused', codes: ['INVENTED_NUMBER'] });
    expect(out[0]?.state).not.toBe('ok');
  });

  it('refuses every entry that has no echo, so an answer that leaves the echo out is not accepted entry by entry', () => {
    const out = check([entry(1, null, faithful[0] as string), entry(2, 1, faithful[1] as string), entry(3, 2, faithful[2] as string)]);
    expect(out[0]).toEqual(refusedMissing('k1'));
    expect(out.slice(1).map((s) => s.state)).toEqual(['ok', 'ok']);
    expect(() => check([entry(1, null, faithful[0] as string), entry(2, null, faithful[1] as string), entry(3, null, faithful[2] as string)])).toThrow(TranslationError);
  });

  it('refuses a line merged into the answer before it while its own number comes back empty or missing', () => {
    const long = [
      'Chúng ta chốt giá cũ cho khách Bình Minh và giữ nguyên điều kiện thanh toán như quý trước',
      'Hà sẽ gọi lại cho khách vào chiều mai để xác nhận lịch giao hàng và địa điểm nhận hàng',
      'Cảm ơn mọi người',
    ];
    const longSources = long.map((text, index) => ({ key: `k${index + 1}`, text }));
    const longLengths = echoLengths(long);
    const echo = (line: number): string => echoPrefix(long[line] as string, longLengths[line] as number);
    const merged = 'We settle on the old price for customer Bình Minh and keep the payment terms as last quarter. Hà will call the customer back tomorrow afternoon to confirm the delivery schedule and the place of receipt.';
    const run = (second: { n: number; echo: string; text: string } | null) =>
      checkTranslation(JSON.stringify({ segments: [{ n: 1, echo: echo(0), text: merged }, ...(second === null ? [] : [second]), { n: 3, echo: echo(2), text: 'Thank you all' }] }), longSources, 'en').map((s) => [s.key, s.state, s.codes.join()]);
    for (const second of [null, { n: 2, echo: echo(1), text: '' }]) {
      const out = run(second);
      expect(out[0]).toEqual(['k1', 'refused', 'MISSING']);
      expect(out[1]).toEqual(['k2', 'refused', second === null ? 'MISSING' : 'EMPTY']);
    }
  });
});
