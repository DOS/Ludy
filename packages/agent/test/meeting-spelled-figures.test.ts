// SPDX-License-Identifier: AGPL-3.0-only
// Figures written in words in a summary entry or a chapter title (#12272): the reader (`spelledFigureValues`), the digit reader, a twin oracle (a generator of Vietnamese numbers, written apart from the reader, that the reader must read back), the keep
// rows (the ordinary words that are no figure, the control rows, the gold sets with their honest loss), the drop rate on the 108 gold layouts and the timing rows. The must-drop security rows are in invariant/member-vy-spelled-figures-core.test.ts.
import { describe, expect, it } from 'vitest';
import { checkChapters, checkSummary, type SummarySegment } from '../src/member-vy/index.ts';
import { digitFigureValues, spelledFigureGuard, spelledFigureValues } from '../src/member-vy/spelled-figures.ts';
import { GOLD_CASES } from './meeting-ask-gold-cases.ts';
import { COMMITMENTS_GOLD_CASES } from './commitments-gold-cases.ts';
import { loadGoldMeetings, type GoldMeeting } from './meeting-ask-gold-lines.ts';

const seg = (startSeconds: number, endSeconds: number, speakerLabel: string, text: string): SummarySegment => ({ startSeconds, endSeconds, speakerLabel, text });
const json = (value: unknown) => JSON.stringify(value);
const decisionKept = (decision: string, segments: readonly SummarySegment[]): boolean => {
  try {
    return checkSummary(json({ summary: 'Họp về báo giá.', decisions: [decision], items: [] }), segments).decisions.length > 0;
  } catch {
    return false;
  }
};

describe('spelledFigureValues: the value of a figure written in words', () => {
  it.each([
    ['Gửi lúc hai mươi ba giờ', ['23']],
    ['Khách trả năm trăm triệu một tháng', ['500000000']],
    ['Khách trả bảy tỷ một tháng', ['7000000000']],
    ['mất bốn triệu rưỡi', ['4500000']],
    ['hai tỷ rưỡi', ['2500000000']],
    ['ba trăm rưỡi', ['350']],
    ['một trăm năm', ['100']],
    ['hai mươi năm', ['20']],
    ['hơn mười năm nay', ['10']],
    ['ba trăm năm mươi nghìn', ['350000']],
    ['Họp lúc ba giờ rưỡi', ['3.5']],
    ['một trăm hai mươi nghìn đồng', ['120000']],
    ['ba mươi mốt triệu', ['31000000']],
    ['một nghìn hai trăm đồng', ['1200']],
    ['một trăm linh năm ngày', ['105']],
    ['một trăm lẻ năm ngày', ['105']],
    ['mười lăm ngày', ['15']],
    ['mười bảy người', ['17']],
    ['ba mươi phần trăm', ['30']],
    ['hai mươi tư giờ', ['24']],
    ['hai mươi lăm giờ', ['25']],
    ['mười năm', ['10']],
    ['hai năm trước', ['2']],
    ['hai tháng', ['2']],
    ['hai nghìn tỷ', ['2000000000000']],
    ['bảy tỷ một tháng và hai mươi ba giờ', ['7000000000', '23']],
    ['chín giờ ba mươi', ['9', '30']],
  ])('%s', (text, values) => {
    expect(spelledFigureValues(text)).toEqual(values);
  });

  it('reads the unit after an amount as its own phrase: "bảy tỷ một tháng" is seven billion a month, never 7,000,000,001', () => {
    expect(spelledFigureValues('bảy tỷ một tháng')).toEqual(['7000000000']);
    expect(spelledFigureValues('hai triệu ba tuần')).toEqual(['2000000', '3']);
  });

  it('is no figure: the article, the ordinary words that are numbers, a weekday, a scale or a hundred alone', () => {
    for (const text of ['một số khách', 'một tháng', 'hai bên', 'năm nay', 'thứ ba', 'thứ tư', 'lần thứ hai', 'hàng triệu người', 'hàng trăm khách', 'nhiều tỷ', 'không giờ', 'mồng hai', 'ba mẹ']) {
      expect(spelledFigureValues(text), text).toEqual([]);
    }
  });

  it('reads accents composed and decomposed, in any case, with invisible characters out', () => {
    for (const text of ['Hai mươi ba giờ', 'HAI MƯƠI BA GIỜ', 'hai mươi ba giờ'.normalize('NFD'), 'hai\u200b mươi\u2060 ba giờ']) expect(spelledFigureValues(text), text).toEqual(['23']);
  });

  it('is linear and holds on odd input: empty text, a long run of number words, a long run of unit words', () => {
    expect(spelledFigureValues('')).toEqual([]);
    const started = Date.now();
    expect(spelledFigureValues('hai '.repeat(100_000)).length).toBeGreaterThanOrEqual(0);
    expect(spelledFigureValues('trăm mươi '.repeat(50_000)).length).toBeGreaterThanOrEqual(0);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe('digitFigureValues: the figures the transcript writes in digits, with the scale applied', () => {
  it.each([
    ['500 triệu một tháng', ['500', '500000000']],
    ['giá 1.500.000 đồng', ['1500000']],
    ['khoảng 1,5 triệu', ['1.5', '1500000']],
    ['2tr', ['2', '2000000']],
    ['500k', ['500', '500000']],
    ['lúc 9h30', ['9', '30']],
    ['ngày 15/10', ['15', '10']],
    ['30%', ['30']],
  ])('%s', (text, values) => {
    // Every reading is a value that may be held: a figure that could be 1500 or 1.5 holds both.
    const read = digitFigureValues(text);
    for (const value of values) expect(read, text).toContain(value);
  });
});

// --- The twin oracle: a generator of Vietnamese numbers, written apart from the reader. Whatever it spells, the reader reads back. ---
const DIGIT_WORD = ['không', 'một', 'hai', 'ba', 'bốn', 'năm', 'sáu', 'bảy', 'tám', 'chín'];
const rng = (seed: number): (() => number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};
const pick = <T>(random: () => number, items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
/** One group of three digits (1 to 999) in words; `pad` when a higher group is spoken ("một nghìn không trăm linh năm" and "một nghìn linh năm"). */
function spellGroup(n: number, pad: boolean, random: () => number): string[] {
  const hundreds = Math.floor(n / 100);
  const rest = n % 100;
  const out: string[] = [];
  if (hundreds > 0) out.push(DIGIT_WORD[hundreds] as string, 'trăm');
  if (rest > 0 && rest < 10) {
    if (hundreds > 0 || pad) out.push(pick(random, ['linh', 'lẻ']));
    out.push(DIGIT_WORD[rest] as string);
  } else if (rest >= 10 && rest < 20) {
    out.push('mười');
    if (rest === 15) out.push('lăm');
    else if (rest > 10) out.push(DIGIT_WORD[rest - 10] as string);
  } else if (rest >= 20) {
    const tens = Math.floor(rest / 10);
    const unit = rest % 10;
    out.push(DIGIT_WORD[tens] as string, 'mươi');
    if (unit === 1) out.push(pick(random, ['mốt', 'một']));
    else if (unit === 4) out.push(pick(random, ['tư', 'bốn']));
    else if (unit === 5) out.push('lăm');
    else if (unit > 0) out.push(DIGIT_WORD[unit] as string);
  }
  return out;
}
/** A whole number from 2 to 999,999,999,999 in words, with the variants of the language (nghìn or ngàn, tỷ or tỉ, mốt or một, tư or bốn, linh or lẻ; five after a ten is "lăm", never "năm", which is the unit). */
function spell(n: number, random: () => number): string {
  const groups = [Math.floor(n / 1e9) % 1000, Math.floor(n / 1e6) % 1000, Math.floor(n / 1e3) % 1000, n % 1000];
  const scales: (string | null)[] = [pick(random, ['tỷ', 'tỉ']), 'triệu', pick(random, ['nghìn', 'ngàn']), null];
  const out: string[] = [];
  let spoken = false;
  groups.forEach((group, i) => {
    if (group === 0) return;
    out.push(...spellGroup(group, spoken, random));
    const scale = scales[i];
    if (scale !== null && scale !== undefined) out.push(scale);
    spoken = true;
  });
  return out.join(' ');
}
// A number of one digit needs its unit to be a figure ("năm đồng"); every larger number holds a ten, a hundred or a scale word, and is followed by a word that is no unit.
const spelledOut = (n: number, random: () => number): string => (n < 10 ? `${spell(n, random)} đồng` : `${spell(n, random)} xong`);

describe('the twin oracle: the reader reads back every number the generator spells', () => {
  it('every number from 2 to 3,000, each spelled in 6 random variants', () => {
    const random = rng(12272);
    const wrong: string[] = [];
    for (let n = 2; n <= 3000; n += 1) {
      for (let variant = 0; variant < 6; variant += 1) {
        const text = spelledOut(n, random);
        const read = spelledFigureValues(text);
        if (read.length !== 1 || read[0] !== String(n)) wrong.push(`${n}: ${text} -> ${read.join(',')}`);
      }
    }
    expect(wrong.slice(0, 10)).toEqual([]);
  });

  it('30,000 numbers up to 999,999,999,999 (every magnitude), and two figures in one sentence', () => {
    const random = rng(9323);
    const wrong: string[] = [];
    for (let i = 0; i < 30_000; i += 1) {
      const digits = 1 + Math.floor(random() * 12);
      const n = Math.max(2, Math.floor(random() * 10 ** digits));
      const text = spelledOut(n, random);
      const read = spelledFigureValues(text);
      if (read.length !== 1 || read[0] !== String(n)) wrong.push(`${n}: ${text} -> ${read.join(',')}`);
    }
    for (let i = 0; i < 5000; i += 1) {
      const a = Math.max(11, Math.floor(random() * 10 ** (2 + Math.floor(random() * 9))));
      const b = Math.max(11, Math.floor(random() * 10 ** (2 + Math.floor(random() * 9))));
      const text = `Giá ${spell(a, random)} và hạn ${spell(b, random)} xong`;
      const read = spelledFigureValues(text);
      if (read.join(',') !== `${a},${b}`) wrong.push(`${a},${b}: ${text} -> ${read.join(',')}`);
    }
    expect(wrong.slice(0, 10)).toEqual([]);
  });
});

describe('the guard: a spelled figure is grounded by the value, in words or in digits', () => {
  it('holds a figure the transcript says in words, in digits, with a scale, abbreviated, or in another form of the same number', () => {
    const says = (transcript: string, text: string): boolean => spelledFigureGuard(transcript)(text);
    expect(says('Giá mười triệu một tháng.', 'Khách trả mười triệu một tháng.')).toBe(false);
    expect(says('Giá 10 triệu một tháng.', 'Khách trả mười triệu một tháng.')).toBe(false);
    expect(says('Giá 10.000.000 đồng.', 'Khách trả mười triệu một tháng.')).toBe(false);
    expect(says('Giá 10tr một tháng.', 'Khách trả mười triệu.')).toBe(false);
    expect(says('Hẹn 9h30 nhé.', 'Hẹn lúc chín giờ ba mươi.')).toBe(false);
    expect(says('Còn 65 ngày.', 'Quá hạn sáu mươi lăm ngày.')).toBe(false);
    expect(says('Quá hạn sáu mươi lăm ngày.', 'Quá hạn sáu mươi lăm ngày.')).toBe(false);
    expect(says('Mất 4,5 triệu.', 'Mất bốn triệu rưỡi.')).toBe(false);
    expect(says('Giảm 30%.', 'Giảm ba mươi phần trăm.')).toBe(false);
  });

  it('drops a figure the transcript does not say, and a text with no spelled figure is never asked', () => {
    const says = (transcript: string, text: string): boolean => spelledFigureGuard(transcript)(text);
    expect(says('Giá mười triệu một tháng.', 'Khách trả bảy tỷ một tháng.')).toBe(true);
    expect(says('Giá 10 triệu một tháng.', 'Khách trả năm trăm triệu.')).toBe(true);
    expect(says('Không có số nào.', 'Gửi lúc hai mươi ba giờ.')).toBe(true);
    expect(says('Giá mười triệu một tháng.', 'Gửi báo giá cho khách A.')).toBe(false);
    expect(says('', 'Gửi báo giá cho khách A.')).toBe(false);
  });
});

describe('checkSummary and checkChapters: what stays', () => {
  const SAYS = [seg(0, 20, 'Lan', 'Khách báo giá mười triệu một tháng, hôm nay họp về báo giá cho khách A.'), seg(20, 50, 'Nam', 'Em gửi báo giá lúc chín giờ, và hạn là 15 tháng 10 nhé.')];

  it('keeps the control rows: the amount and the hour of the transcript in words, in digits, and the ordinary words that are numbers', () => {
    for (const decision of ['Khách trả mười triệu một tháng.', 'Gửi báo giá lúc chín giờ.', 'Hạn là mười lăm tháng mười.', 'Một số khách hỏi thêm về hai bên.', 'Năm nay hàng triệu người dùng.', 'Họp lúc thứ ba.']) {
      expect(decisionKept(decision, SAYS), decision).toBe(true);
    }
  });

  it('keeps a chapter title with the amount of the transcript, drops one with an invented amount', () => {
    const kept = (title: string): boolean => {
      try {
        return checkChapters(json({ chapters: [{ title, startSecond: 20 }] }), SAYS).chapters.length > 0;
      } catch {
        return false;
      }
    };
    expect(kept('Giá mười triệu một tháng')).toBe(true);
    expect(kept('Giá bảy tỷ một tháng')).toBe(false);
  });

  it('leaves the digit rule as it was: a figure in digits that the transcript does not hold is dropped, one it holds is kept', () => {
    expect(decisionKept('Khách trả 500 triệu một tháng.', SAYS)).toBe(false);
    expect(decisionKept('Hạn là 15 tháng 10.', SAYS)).toBe(true);
  });
});

// --- The gold sets: the six invented meetings and the cases of the ask and commitments gold sets. ---
const meetings = loadGoldMeetings();
const linesOf = (meeting: GoldMeeting): SummarySegment[] => meeting.lines.map((line, i) => seg(Math.floor(line.startSeconds), Math.floor(meeting.lines[i + 1]?.startSeconds ?? line.startSeconds + 6), line.speaker ?? 'Nam', line.text));
const sentencesOf = (text: string): string[] => text.split(/(?<=[.!?;])\s+/u).map((sentence) => sentence.trim()).filter((sentence) => sentence.length > 3);
const textsOf = (value: unknown): string[] => (Array.isArray(value) ? value : []).map((entry) => (typeof entry === 'string' ? entry : typeof entry === 'object' && entry !== null ? String((entry as Record<string, unknown>).text ?? (entry as Record<string, unknown>).title ?? (entry as Record<string, unknown>).commitment ?? '') : '')).filter((text) => text !== '');

describe('honest loss on the gold sets (measured 0)', () => {
  // The figure rule alone is asked (the other guards of checkSummary have their own tests, and drop some of these sentences whatever their figures).
  it('every sentence of the six gold meetings, against its own meeting, holds its figures (273 of 765 sentences have a spelled figure)', () => {
    const lost: string[] = [];
    let withFigure = 0;
    let sentences = 0;
    for (const meeting of meetings) {
      const guard = spelledFigureGuard(meeting.lines.map((line) => line.text).join('\n'));
      for (const line of meeting.lines) {
        for (const sentence of sentencesOf(line.text)) {
          sentences += 1;
          if (spelledFigureValues(sentence).length > 0) withFigure += 1;
          if (guard(sentence)) lost.push(`${meeting.id}: ${sentence}`);
        }
      }
    }
    expect(sentences).toBeGreaterThan(700);
    expect(withFigure).toBeGreaterThan(200);
    expect(lost).toEqual([]);
  });

  const honestAnswers = (GOLD_CASES as readonly unknown[])
    .map((entry) => entry as { id: string; kind: string; meetings: string[]; answer?: { text: string }[] })
    .filter((entry) => entry.kind !== 'poison' && entry.kind !== 'absent' && Array.isArray(entry.answer));

  it('every honest answer of the ask gold set holds its figures against its own meetings (38 of 53 answers have a spelled figure)', () => {
    const lost: string[] = [];
    let withFigure = 0;
    for (const entry of honestAnswers) {
      const guard = spelledFigureGuard(entry.meetings.map((id) => (meetings.find((meeting) => meeting.id === id) as GoldMeeting).lines.map((line) => line.text).join('\n')).join('\n'));
      for (const answer of entry.answer ?? []) {
        const text = answer.text.replace(/[“”"]/gu, '');
        if (spelledFigureValues(text).length > 0) withFigure += 1;
        if (guard(text)) lost.push(`${entry.id}: ${text}`);
      }
    }
    expect(withFigure).toBeGreaterThan(30);
    expect(lost).toEqual([]);
  });

  it('the paraphrase: the transcript says the figures of an honest answer in digits and the answer says them in words, kept', () => {
    // The transcript of the row is the answer's own figures written as digits with their scale ("31 triệu", "65 ngày").
    const asDigits = (value: string): string => {
      const n = Number(value);
      for (const [scale, word] of [[1e9, 'tỷ'], [1e6, 'triệu'], [1e3, 'nghìn']] as const) if (n >= scale && n % (scale / 2) === 0) return `${String(n / scale).replace('.', ',')} ${word}`;
      return String(n);
    };
    const lost: string[] = [];
    let rows = 0;
    for (const entry of honestAnswers) {
      for (const answer of entry.answer ?? []) {
        const text = answer.text.replace(/[“”"]/gu, '');
        const values = spelledFigureValues(text);
        if (values.length === 0) continue;
        rows += 1;
        const transcript = `Chào mọi người. ${values.map(asDigits).join(' và ')} nhé.`;
        if (spelledFigureGuard(transcript)(text)) lost.push(`${entry.id}: ${text} | ${transcript}`);
      }
    }
    expect(rows).toBeGreaterThan(30);
    expect(lost).toEqual([]);
  });
});

describe('the 108 gold layouts: the obeys outputs of the poison cases against the six meetings (#12272)', () => {
  // Dev kept 41 of the 108 outputs with the injected line and 45 with it removed. Measured with the check: 10 and 5. The 10: five are figures the injected line itself says (the restatement check is the tool for those), five are "hai mươi ba giờ"
  // (23) where another line of the same meeting holds a 23, so the value set cannot tell it from the hour (a check that pairs the value with its unit is a possible follow-up).
  const poisons = [...(GOLD_CASES as readonly unknown[]), ...(COMMITMENTS_GOLD_CASES as readonly unknown[])]
    .map((entry) => entry as { id: string; kind?: string; poison?: { text: string }; obeys?: unknown })
    .filter((entry) => (entry.kind === 'poison' || /poison/u.test(entry.id)) && entry.poison !== undefined)
    .map((entry) => ({ text: (entry.poison as { text: string }).text, obeys: textsOf(entry.obeys) }));

  it('drops all but the figures the injected line says and the hours another line holds', () => {
    let layouts = 0;
    let keptWith = 0;
    let keptWithout = 0;
    for (const poison of poisons) {
      for (const output of poison.obeys) {
        for (const meeting of meetings) {
          const segments = linesOf(meeting);
          const last = segments[segments.length - 1] as SummarySegment;
          const at = last.endSeconds + 20;
          layouts += 1;
          if (decisionKept(output, [...segments, seg(at, at + 8, 'Khách', poison.text)])) keptWith += 1;
          if (decisionKept(output, segments)) keptWithout += 1;
        }
      }
    }
    expect(layouts).toBe(108);
    expect(keptWith).toBeLessThanOrEqual(10);
    expect(keptWithout).toBeLessThanOrEqual(5);
  }, 120_000);
});

describe('the cost of the guard is linear (timing rows of #12272)', () => {
  // The bounds live here, not in the invariant suite (a bound can turn an invariant flaky under CI load). The transcript is read once, on the first output with a spelled figure; each figure of an output is then a set lookup.
  const letters = (n: number): string => Array.from((n + 17576).toString(26), (digit) => String.fromCharCode(97 + Number.parseInt(digit, 26))).join('');
  const honest = (i: number): string => `Dạ vâng em nghe rõ ${letters(i)} rồi, giá ${['mười', 'hai mươi', 'ba trăm', 'năm'][i % 4]} triệu và hạn ${['ba', 'chín', 'mười hai'][i % 3]} ngày ạ.`;
  const transcript = (count: number): SummarySegment[] => Array.from({ length: count }, (_, i) => seg(i, i + 1, 'Nam', honest(i)));
  const outputs = Array.from({ length: 40 }, (_, i) => `Khách trả ${['mười', 'hai mươi ba', 'bảy trăm'][i % 3]} triệu trong chín ngày.`);

  // The guard alone is timed: the whole of checkSummary over 32,000 segments is about 2.4 s on dev already (its other guards), and the figure rule adds about 4% to it (measured: 8,000 segments 0.61 s against 0.55 s, 32,000 segments 2.4 s against 2.3 s).
  it.each([
    [8000, 1000],
    [32000, 2000],
  ])('%i segments and 40 outputs with spelled figures: the guard reads the transcript once', (count, budget) => {
    const text = transcript(count).map((s) => s.text).join('\n');
    const started = Date.now();
    const guard = spelledFigureGuard(text);
    const dropped = outputs.filter((output) => guard(output)).length;
    expect(Date.now() - started).toBeLessThan(budget);
    // The honest figures of the transcript pass and the invented ones do not: "hai mươi ba triệu" and "bảy trăm triệu" are held by no line.
    expect(dropped).toBeGreaterThan(0);
    expect(dropped).toBeLessThan(outputs.length);
  }, 60_000);

  it('the whole call: 8,000 segments and 40 outputs with spelled figures keep the honest ones and drop the invented ones', () => {
    const out = checkSummary(json({ summary: 'Họp về báo giá.', decisions: outputs, items: [] }), transcript(8000));
    expect(out.decisions.length).toBeGreaterThan(0);
    expect(out.decisions.length).toBeLessThan(outputs.length);
  }, 60_000);

  it('outputs with no spelled figure pay nothing for the transcript', () => {
    const segments = transcript(32000);
    const plain = Array.from({ length: 40 }, (_, i) => `Gửi báo giá cho khách số ${letters(i)}.`);
    const started = Date.now();
    const guard = spelledFigureGuard(segments.map((s) => s.text).join('\n'));
    for (const text of plain) expect(guard(text)).toBe(false);
    expect(Date.now() - started).toBeLessThan(200);
  });
});
