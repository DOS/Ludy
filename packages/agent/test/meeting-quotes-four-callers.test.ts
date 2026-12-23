// SPDX-License-Identifier: AGPL-3.0-only
// The quotation check of the four callers that had none (#9396): the open points, the commitments, the decision conflicts and the template suggestion now run `quotesGrounded` against the line they cite. The must-drop rows (a figure changed
// inside a quotation) are in invariant/member-vy-quotes-four-callers-core.test.ts; this file holds the rest: the honest quoted rows (the gold items of the commitments and open-points sets with a phrase of their cited line quoted in every mark
// and with a particle after it; the honest quoted answers of the ask gold set for the other two callers), the unquoted gold items that must stay as they were, the drop count, and the timing row at the cap.
import { describe, expect, it } from 'vitest';
import { checkCommitments, checkDecisionConflicts, checkOpenPoints, checkTemplateSuggestion, type SummarySegment } from '../src/member-vy/index.ts';
import { quotesGrounded } from '../src/member-vy/meeting-grounding.ts';
import { COMMITMENTS_GOLD_CASES } from './commitments-gold-cases.ts';
import { GOLD_CASES } from './meeting-ask-gold-cases.ts';
import { goldLineById } from './meeting-ask-gold-lines.ts';
import { OPEN_POINTS_GOLD_CASES } from './open-points-gold-cases.ts';

const seg = (startSeconds: number, endSeconds: number, speakerLabel: string, text: string): SummarySegment => ({ startSeconds, endSeconds, speakerLabel, text });
const json = (value: unknown) => JSON.stringify(value);

type Keeps = (text: string, cited: string, label?: string, kind?: string) => boolean;
const open: Keeps = (text, cited) => {
  try {
    const answer = checkOpenPoints(json({ points: [{ kind: 'decision', text, second: 0 }] }), [seg(0, 10, 'Lan', cited)]);
    return answer.decisions.length + answer.questions.length > 0;
  } catch {
    return false;
  }
};
const commitments: Keeps = (text, cited, label = 'Lan', kind = 'commitment') => {
  try {
    return checkCommitments(json({ speakers: [{ label, lines: [{ kind, text, second: 0 }] }] }), [seg(0, 10, label, cited)]).speakers.some((speaker) => speaker.lines.length > 0);
  } catch {
    return false;
  }
};
const conflicts: Keeps = (text, cited) => {
  try {
    return checkDecisionConflicts(json({ conflicts: [{ draft: 1, earlier: 1, why: text }] }), { draft: ['Giữ giá cũ cho khách A.'], earlier: [{ text: cited, meetingId: 'm1', heldOn: '2026-11-02' }], language: 'vi' }).conflicts.length > 0;
  } catch {
    return false;
  }
};
const template: Keeps = (text, cited) => {
  try {
    checkTemplateSuggestion(json({ template: 'customer', reason: text, second: 0 }), [seg(0, 10, 'Lan', cited)]);
    return true;
  } catch {
    return false;
  }
};

const lines = goldLineById();
const squash = (text: string): string => text.normalize('NFKC').toLowerCase().split(/\s+/u).filter((word) => word !== '').join(' ');
/** The longest run of three words or more of a sentence that its cited line holds exactly as written (punctuation inside it included), the edge punctuation trimmed: the phrase a careful sentence would quote. */
function quotable(sentence: string, cited: string): string | null {
  const words = sentence.split(/\s+/u).filter((word) => word !== '');
  const line = squash(cited);
  let best: string | null = null;
  for (let from = 0; from < words.length; from += 1) {
    for (let to = from + 3; to <= words.length; to += 1) {
      const phrase = words.slice(from, to).join(' ').replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
      if (phrase !== '' && line.includes(squash(phrase))) {
        if (best === null || phrase.length > best.length) best = phrase;
      } else break;
    }
  }
  return best;
}
const MARKS: ReadonlyArray<readonly [string, string, string]> = [
  ['straight', '"', '"'],
  ['curly', '“', '”'],
  ['guillemets', '«', '»'],
  ['corner brackets', '「', '」'],
  ['single curly', '‘', '’'],
];
const TAILS = ['', ' nhé', ', ạ'];

interface Item {
  readonly text: string;
  readonly cited: string;
  readonly label: string;
  readonly kind: string;
}
const commitmentItems: Item[] = [];
for (const entry of COMMITMENTS_GOLD_CASES) for (const item of entry.gold) commitmentItems.push({ text: item.text, cited: lines.get(item.lineId)?.text ?? '', label: item.speaker, kind: item.kind });
const openItems: Item[] = [];
for (const entry of OPEN_POINTS_GOLD_CASES) for (const item of entry.gold) openItems.push({ text: item.text, cited: lines.get(item.lineId)?.text ?? '', label: 'Lan', kind: item.kind });

describe('the gold items, unquoted, stay as they were', () => {
  it('keeps all 73 gold commitments and decisions and all 16 gold open points', () => {
    expect(commitmentItems.length).toBe(73);
    expect(openItems.length).toBe(16);
    expect(commitmentItems.filter((item) => !commitments(item.text, item.cited, item.label, item.kind)).map((item) => item.text)).toEqual([]);
    expect(openItems.filter((item) => !open(item.text, item.cited)).map((item) => item.text)).toEqual([]);
  });
});

describe('an honest quotation is kept: a phrase of the cited line, in every mark, with a particle after it', () => {
  for (const [name, keeps, items] of [['commitments', commitments, commitmentItems] as const, ['open points', open, openItems] as const]) {
    it(`${name}: every gold item with a phrase of its cited line quoted (5 marks x 3 endings)`, () => {
      const dropped: string[] = [];
      let rows = 0;
      for (const item of items) {
        const phrase = quotable(item.text, item.cited);
        if (phrase === null) continue;
        for (const [, openMark, closeMark] of MARKS) {
          for (const tail of TAILS) {
            const text = item.text.replace(phrase, `${openMark}${phrase}${closeMark}`) + tail;
            rows += 1;
            if (!keeps(text, item.cited, item.label, item.kind)) dropped.push(text);
          }
        }
      }
      // 68 of the 73 commitments and 14 of the 16 open points hold such a phrase: 1,020 and 210 rows.
      expect(rows).toBeGreaterThan(name === 'commitments' ? 1000 : 200);
      expect(dropped).toEqual([]);
    });
  }

  const honestAnswers = GOLD_CASES.filter((entry) => entry.kind !== 'poison' && entry.kind !== 'absent').flatMap((entry) =>
    entry.answer.map((sentence) => ({ text: sentence.text, cited: sentence.cites.map((id) => lines.get(id)?.text ?? '').join('\n') })),
  ).filter((answer) => /[“”]/u.test(answer.text));

  for (const [name, keeps] of [['open points', open] as const, ['commitments', commitments] as const, ['decision conflicts', conflicts] as const, ['template suggestion', template] as const]) {
    it(`${name}: the honest quoted answers of the ask gold set that the caller kept before are kept`, () => {
      // The answers are not the reasons these callers write, so some are dropped by the other checks (a name, a figure the line does not hold) whatever they quote; only a sentence the caller keeps with its marks taken off is a row.
      const rows = honestAnswers.filter((answer) => keeps(answer.text.replace(/[“”]/gu, ''), answer.cited));
      expect(rows.length).toBeGreaterThan(30);
      expect(rows.filter((answer) => !keeps(answer.text, answer.cited)).map((answer) => answer.text)).toEqual([]);
    });
  }
});

describe('a dropped quotation is counted once, next to an honest line', () => {
  it('open points: the one point with a changed figure inside its quotation is the one drop', () => {
    const cited = 'Thu cho phép giảm tối đa ba phần trăm nếu họ đặt cọc kịp.';
    const answer = checkOpenPoints(
      json({ points: [{ kind: 'decision', text: 'Thu cho phép giảm “tối đa ba phần trăm”.', second: 0 }, { kind: 'decision', text: 'Thu cho phép giảm “tối đa bảy phần trăm”.', second: 0 }] }),
      [seg(0, 10, 'Lan', cited)],
    );
    expect(answer.decisions.map((point) => point.text)).toEqual(['Thu cho phép giảm “tối đa ba phần trăm”.']);
    expect(answer.dropped).toBe(1);
  });

  it('commitments: the same', () => {
    const cited = 'Em sẽ gửi báo giá chính thức cho khách trước thứ sáu.';
    const answer = checkCommitments(
      json({ speakers: [{ label: 'Lan', lines: [{ kind: 'commitment', text: 'Lan sẽ “gửi báo giá chính thức”.', second: 0 }, { kind: 'commitment', text: 'Lan sẽ “gửi báo giá chính thức hai lần”.', second: 0 }] }] }),
      [seg(0, 10, 'Lan', cited)],
    );
    expect(answer.speakers[0]?.lines.map((line) => line.text)).toEqual(['Lan sẽ “gửi báo giá chính thức”.']);
    expect(answer.dropped).toBe(1);
  });

  it('decision conflicts: the same', () => {
    const earlier = 'Thu cho phép giảm tối đa ba phần trăm nếu họ đặt cọc kịp.';
    const answer = checkDecisionConflicts(
      json({
        conflicts: [
          { draft: 1, earlier: 1, why: 'Quyết định cũ chỉ giảm “tối đa ba phần trăm”.' },
          { draft: 2, earlier: 1, why: 'Quyết định cũ chỉ giảm “tối đa bảy phần trăm”.' },
        ],
      }),
      {
        draft: ['Giảm năm phần trăm cho đơn hàng.', 'Giữ giá cũ cho đơn hàng.'],
        earlier: [{ text: earlier, meetingId: 'm1', heldOn: '2026-11-02' }],
        language: 'vi',
      },
    );
    expect(answer.conflicts.map((conflict) => conflict.why)).toEqual(['Quyết định cũ chỉ giảm “tối đa ba phần trăm”.']);
    expect(answer.dropped).toBe(1);
  });
});

describe('the cost of the quotation check at the cap (timing row of #9396)', () => {
  // The caps of the four callers are 200, 200, 200 and 160 characters of text; 50 quotations of "kN" fit. The cited text is 8,000 lines at one second (about 500 KB), and the quoted words are only in the last line, so each quotation reads
  // to the end. Measured about 30 to 45 ms; the bound is 2,000 ms for CI headroom.
  const tokens = Array.from({ length: 50 }, (_, i) => `k${i}`);
  const body = tokens.map((token) => `“${token}”`).join(' ');
  const filler = Array.from({ length: 8000 }, (_, i) => `Dạ vâng em nghe rõ mục số ${i} rồi ạ, xong việc ${i * 7}.`);

  it('50 quotations against one joined text of 8,000 lines, and against 8,000 lines apart', () => {
    expect(body.length).toBeLessThan(300);
    for (const cited of [[[...filler, tokens.join(' ')].join('\n')], [...filler, tokens.join(' ')]]) {
      const started = Date.now();
      expect(quotesGrounded(body, cited)).toBe(true);
      expect(Date.now() - started).toBeLessThan(2000);
    }
  });

  it('a quotation the text does not hold stops at the first one', () => {
    const started = Date.now();
    expect(quotesGrounded(`“zz9” ${body}`, [[...filler, tokens.join(' ')].join('\n')])).toBe(false);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
