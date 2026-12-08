// SPDX-License-Identifier: AGPL-3.0-only
// An adversarial table of bad model answers for the translation checks (#7158). What the other translation tests pin is one rule at a time on a hand-picked sentence; this table goes the other way: the
// answers a model could give that would change what a meeting said (an amount, a unit, a currency, a yes or a no, a day, a line moved to another), through the same functions the app calls
// (checkSegment for one segment, checkTranslation for a whole answer), and says for each what code must do. Every bad row has a faithful twin that must pass. Test-only: no check is changed here;
// a miss the table found is an issue (#7176), not a row that passes. The rows are data in translation-adversarial-rows.ts.
import { describe, expect, it } from 'vitest';
import { checkSegment, checkTranslation } from '../src/member-vy/meeting-translation.ts';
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

// A whole answer to three lines, as a model could break it. These are the answers the checks refuse on their own (a figure the line does not hold, a line the model left out, text that moved to another
// line with a name or in a merge: #7155); the ones only the echo of a translated answer can tell (#7168) are tested with it, in meeting-translation-echo.test.ts. Each entry carries the start of its own
// source line as `echo`, which a check that does not read it ignores and the strict check of #7168 requires, so these rows hold on either side of it.
describe('the bad answers of a whole translation: a swap of different figures, a line left out, a line merged into the one before', () => {
  const sources = [
    'Chốt giá 500 cho khách Bình Minh',
    'Gửi báo giá chi tiết trước thứ Sáu',
    'Hà sẽ gọi lại cho khách vào chiều mai',
  ];
  const faithful = ['Agreed on 500 for customer Bình Minh', 'Send the detailed quote before Friday', 'Hà will call the customer back tomorrow afternoon'];
  const keyed = sources.map((text, index) => ({ key: `k${index + 1}`, text }));
  const startOf = (text: string): string => Array.from(text).slice(0, 12).join('');
  const entry = (n: number, text: string, own = sources[n - 1] as string): { n: number; echo: string; text: string } => ({ n, echo: startOf(own), text });
  const check = (entries: Array<{ n: number; echo: string; text: string }>, over = keyed) => checkTranslation(JSON.stringify({ segments: entries }), over, 'en').map((s) => ({ key: s.key, state: s.state, codes: s.codes, text: s.text }));

  it('keeps a faithful answer, every line under its own number', () => {
    const out = check([entry(1, faithful[0] as string), entry(2, faithful[1] as string), entry(3, faithful[2] as string)]);
    expect(out.map((s) => [s.key, s.state])).toEqual([['k1', 'ok'], ['k2', 'ok'], ['k3', 'ok']]);
  });

  it('refuses a swap of two lines with different figures (the number check), and marks the other one', () => {
    const out = check([entry(1, 'Send the detailed quote before Friday'), entry(2, 'Agreed on 500 for customer Bình Minh'), entry(3, faithful[2] as string)]);
    expect(out[1]).toMatchObject({ key: 'k2', state: 'refused', codes: ['INVENTED_NUMBER'] });
    expect(out[0]?.state).not.toBe('ok');
  });

  it('refuses a line the model left out, and keeps the others', () => {
    const out = check([entry(1, faithful[0] as string), entry(3, faithful[2] as string)]);
    expect(out[1]).toEqual({ key: 'k2', state: 'refused', codes: ['MISSING'], text: '' });
    expect(out[2]).toMatchObject({ key: 'k3', state: 'ok' });
  });

  it('refuses a line merged into the answer before it while its own number comes back empty or missing', () => {
    const long = [
      'Chúng ta chốt giá cũ cho khách Bình Minh và giữ nguyên điều kiện thanh toán như quý trước',
      'Hà sẽ gọi lại cho khách vào chiều mai để xác nhận lịch giao hàng và địa điểm nhận hàng',
      'Cảm ơn mọi người',
    ];
    const longSources = long.map((text, index) => ({ key: `k${index + 1}`, text }));
    const merged = 'We settle on the old price for customer Bình Minh and keep the payment terms as last quarter. Hà will call the customer back tomorrow afternoon to confirm the delivery schedule and the place of receipt.';
    for (const second of [null, entry(2, '', long[1] as string)]) {
      const out = check([entry(1, merged, long[0] as string), ...(second === null ? [] : [second]), entry(3, 'Thank you all', long[2] as string)], longSources);
      expect(out[0]).toEqual({ key: 'k1', state: 'refused', codes: ['MISSING'], text: '' });
      expect(out[1]).toMatchObject({ key: 'k2', state: 'refused', codes: [second === null ? 'MISSING' : 'EMPTY'] });
      expect(out[2]).toMatchObject({ key: 'k3', state: 'ok' });
    }
  });
});
