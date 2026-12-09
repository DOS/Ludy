// SPDX-License-Identifier: AGPL-3.0-only
// The echo of a translated answer (#7168): how long it is asked to be, how it is compared with the source line, and that the check and the cost figures use it.
import { describe, expect, it } from 'vitest';
import { ECHO_BASE, ECHO_OUTPUT_TOKENS, echoLengths, echoMatches, echoPrefix, foldForEcho } from '../src/member-vy/meeting-translation-echo.ts';
import { checkTranslation, chunkExpectedUsage, lineWeight, TranslationError } from '../src/member-vy/meeting-translation.ts';
import { answerEntries } from './translation-answer.ts';

describe('the length of the echo asked for', () => {
  it('is 12 characters, or the whole line when it is shorter', () => {
    expect(echoLengths(['Chốt giá 1.250.000 cho khách', 'Ok'])).toEqual([ECHO_BASE, 2]);
    expect(echoLengths([])).toEqual([]);
  });

  it('counts characters, not UTF-16 units: an emoji or a CJK character is one', () => {
    expect(echoLengths(['😀😀😀😀😀😀😀😀😀😀😀😀😀😀'])).toEqual([12]);
    expect(echoPrefix('😀😀😀😀', 2)).toBe('😀😀');
  });

  it('grows, 4 at a time up to 40, for lines whose opening another line of the call shares', () => {
    const lengths = echoLengths(['Tôi đồng ý với mức giá đã nêu', 'Tôi đồng ý với việc giao hàng sớm', 'Gửi báo giá chi tiết cho khách']);
    expect(lengths[2]).toBe(12);
    expect(lengths[0]).toBeGreaterThan(12);
    expect(lengths[0]).toBe(lengths[1]);
    const a = 'Tôi đồng ý với mức giá đã nêu';
    const b = 'Tôi đồng ý với việc giao hàng sớm';
    const lcp = [...a].findIndex((ch, index) => ch !== [...b][index]);
    expect(lengths[0]).toBeGreaterThan(lcp);
  });

  it('never goes past 40, and keeps 12 for two lines that are the same text', () => {
    const long = 'Tôi đồng ý với mức giá đã nêu ở trên và điều kiện giao hàng kèm theo';
    expect(Math.max(...echoLengths([`${long} một`, `${long} hai`]))).toBeLessThanOrEqual(40);
    expect(echoLengths(['Giữ giá cũ cho khách A', 'Giữ giá cũ cho khách A'])).toEqual([12, 12]);
  });
});

describe('the comparison of an echo with its source line', () => {
  const source = 'Chốt giá 1.250.000 cho khách Bình Minh';

  it('keeps the start of the line as written, and when case, marks, spacing or a trailing space differ', () => {
    for (const echo of [echoPrefix(source, 12), 'chot gia 1.250', 'CHỐT GIÁ 1.250.', 'Chốt  giá  1.250.0', 'Chốt giá 1.250 ']) expect(echoMatches(source, 12, echo), echo).toBe(true);
  });

  it('keeps an echo that is two folded characters short of what was asked, not three', () => {
    // 12 characters ("Chốt giá 1.2") fold to "chot gia 1 2", 12 folded characters; the echo needs at least 10 of them.
    expect(echoMatches(source, 12, 'chot gia 1')).toBe(true);
    expect(echoMatches(source, 12, 'chot gia')).toBe(false);
  });

  it('refuses an echo that is not the start of the line: another line, the end of the line, an empty or token echo', () => {
    for (const echo of ['Gửi báo giá chi', 'khách Bình Minh', '', '  ', 'Chốt', '...']) expect(echoMatches(source, 12, echo), echo).toBe(false);
  });

  it('refuses anything that is not a string', () => {
    for (const echo of [undefined, null, 12, true, ['Chốt giá'], { a: 1 }]) expect(echoMatches(source, 12, echo)).toBe(false);
  });

  it('asks nothing of a line with nothing to copy, and compares a line of marks as written', () => {
    expect(echoMatches('   ', 12, '')).toBe(true);
    expect(echoMatches('😀😀😀', 3, '😀😀😀')).toBe(true);
    expect(echoMatches('😀😀😀', 3, '👍')).toBe(false);
    expect(echoMatches('😀😀😀', 3, '')).toBe(false);
  });

  it('accepts a short line copied whole and refuses a short line with another line copied', () => {
    expect(echoMatches('Ok', 2, 'ok')).toBe(true);
    expect(echoMatches('Ok', 2, 'No')).toBe(false);
  });

  it('folds the Vietnamese d-bar and a precomposed or decomposed mark alike', () => {
    expect(foldForEcho('Đồng ý')).toBe('dong y');
    expect(foldForEcho('Đồng ý')).toBe(foldForEcho('Đồng ý'));
    expect(echoMatches('Đồng ý với giá', 12, 'dong y voi g')).toBe(true);
  });
});

// A short line that opens a longer one (#7168, review): the two characters of slack let the whole short line pass as the echo of the long line that starts with it. It is not given when another line of the call is the
// start of this one, so the echo has to reach past the short line.
describe('a short line that opens a longer one', () => {
  const pairs = [
    ['Tôi đồng ý.', 'Tôi đồng ý trừ điều khoản 3'],
    ['Em xin lỗi.', 'Em xin lỗi anh vì sự chậm trễ này'],
    ['Tôi sẽ gọi.', 'Tôi sẽ gọi lại cho khách vào chiều mai'],
  ] as const;

  it.each(pairs)('refuses %s copied as the echo of %s, and keeps the true echo of both', (short, long) => {
    const all = [short, long];
    const lengths = echoLengths(all);
    const wholes = all.map(foldForEcho);
    // The short line's whole text is not the echo of the long line.
    expect(echoMatches(long, lengths[1] as number, echoPrefix(short, 99), [wholes[0] as string])).toBe(false);
    // Each line's own echo is kept, and so is the short line copied whole for itself.
    expect(echoMatches(long, lengths[1] as number, echoPrefix(long, lengths[1] as number), [wholes[0] as string])).toBe(true);
    expect(echoMatches(short, lengths[0] as number, echoPrefix(short, lengths[0] as number), [wholes[1] as string])).toBe(true);
    // Before the review the two characters of slack let it through when nothing was known of the other lines.
    expect(echoMatches(long, lengths[1] as number, echoPrefix(short, 99))).toBe(true);
  });

  it.each(pairs)('refuses, in the answer, the long line of %s whose echo is the short line, and keeps the short one', (short, long) => {
    const sources = [short, long];
    const keyed = sources.map((text, index) => ({ key: `k${index}`, text }));
    const [first, second] = answerEntries(sources, ['Agreed.', 'Agreed, with a condition about the later items.']);
    const out = checkTranslation(JSON.stringify({ segments: [first, { ...second, echo: first?.echo }] }), keyed, 'en');
    expect(out[0]?.state).toBe('ok');
    expect(out[1]).toEqual({ key: 'k1', text: '', state: 'refused', codes: ['MISSING'] });
  });
});

describe('the echo in the check of an answer', () => {
  const sources = ['Chốt giá 500 cho khách A', 'Giữ giá cũ cho khách B'];
  const keyed = sources.map((text, index) => ({ key: `k${index}`, text }));

  it('keeps entries whose echoes are their own lines and refuses, as MISSING, one whose echo is missing or another line\'s', () => {
    const [first, second] = answerEntries(sources, ['Agreed 500 for customer A', 'Keep the old price for customer B']);
    const ok = checkTranslation(JSON.stringify({ segments: [first, second] }), keyed, 'en');
    expect(ok.map((s) => s.state)).toEqual(['ok', 'ok']);
    const swapped = checkTranslation(JSON.stringify({ segments: [{ ...first, echo: second?.echo }, second] }), keyed, 'en');
    expect(swapped[0]).toEqual({ key: 'k0', text: '', state: 'refused', codes: ['MISSING'] });
    const bare = checkTranslation(JSON.stringify({ segments: [{ n: 1, text: 'Agreed 500 for customer A' }, second] }), keyed, 'en');
    expect(bare[0]).toEqual({ key: 'k0', text: '', state: 'refused', codes: ['MISSING'] });
    expect(bare[1]?.state).toBe('ok');
  });

  it('never carries the echo into the checked segments (key, text, state and codes only)', () => {
    const out = checkTranslation(JSON.stringify({ segments: answerEntries(sources, ['Agreed 500 for customer A', 'Keep the old price for customer B']) }), keyed, 'en');
    for (const segment of out) expect(Object.keys(segment).sort()).toEqual(['codes', 'key', 'state', 'text']);
    expect(JSON.stringify(out)).not.toContain('Chốt giá 500');
  });
});

describe('the cost of the echo', () => {
  it('weighs a line 24 bytes over its JSON string (the numbering and the echo number)', () => {
    expect(lineWeight('abc')).toBe(new TextEncoder().encode('"abc"').length + 24);
  });

  it('adds ECHO_OUTPUT_TOKENS of expected output for every line of the chunk and nothing to the input', () => {
    const without = chunkExpectedUsage(2500);
    const withLines = chunkExpectedUsage(2500, undefined, 20);
    expect(withLines.inputTokens).toBe(without.inputTokens);
    expect(withLines.outputTokens).toBe(without.outputTokens + 20 * ECHO_OUTPUT_TOKENS);
    expect(chunkExpectedUsage(2500, 'zh', 5).outputTokens).toBe(chunkExpectedUsage(2500, 'zh').outputTokens + 5 * ECHO_OUTPUT_TOKENS);
  });
});

// A whole answer to three lines, as a model could break it (#7158). The rows the checks refuse without an echo are in translation-adversarial.test.ts; these are the ones only the echo can tell: a model
// that moves a translation to another number writes the echo of the line it translated, which is not the line the number belongs to.
describe('the bad answers of a whole translation that only the echo can tell: lines swapped or shifted with their echoes, an entry without one', () => {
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

  it('refuses every entry that has no echo, so an answer that leaves the echo out is not accepted entry by entry', () => {
    const out = check([entry(1, null, faithful[0] as string), entry(2, 1, faithful[1] as string), entry(3, 2, faithful[2] as string)]);
    expect(out[0]).toEqual(refusedMissing('k1'));
    expect(out.slice(1).map((s) => s.state)).toEqual(['ok', 'ok']);
    expect(() => check([entry(1, null, faithful[0] as string), entry(2, null, faithful[1] as string), entry(3, null, faithful[2] as string)])).toThrow(TranslationError);
  });
});

// The moved-text check of #7155 reads two answers next to each other, so an entry the echo refuses must not leave its neighbour kept (#7168, review): the check runs on the answers as given too.
describe('the moved-text check next to an entry the echo refused', () => {
  const sources = [
    'Chúng ta có nên gia hạn hợp đồng với nhà cung cấp cũ không?',
    'Tôi đồng ý cứ làm vậy nhé.',
    'Cảm ơn các bạn rất nhiều.',
  ];
  const keyed = sources.map((text, index) => ({ key: `k${index + 1}`, text }));
  const lengths = echoLengths(sources);
  const echoOf = (line: number): string => echoPrefix(sources[line] as string, lengths[line] as number);
  // The question was answered with the agreement and the agreement with the question: the two ends and the lengths cross, which is what the check reads.
  const agreement = 'I agree, just do it that way.';
  const question = 'Should we renew the contract with the old supplier?';
  const check = (entries: Array<{ n: number; echo: string; text: string }>) => checkTranslation(JSON.stringify({ segments: entries }), keyed, 'en').map((s) => ({ key: s.key, state: s.state, codes: s.codes, text: s.text }));

  it('refuses both lines of a swap when the echoes went with the text (the echo refuses both)', () => {
    const out = check([{ n: 1, echo: echoOf(1), text: agreement }, { n: 2, echo: echoOf(0), text: question }, { n: 3, echo: echoOf(2), text: 'Thank you all very much.' }]);
    expect(out[0]?.state).toBe('refused');
    expect(out[1]?.state).toBe('refused');
    expect(out[2]?.state).toBe('ok');
  });

  it('refuses both lines of a swap when the echo of n=1 is right and the echo of n=2 is wrong: the right one is not kept with its neighbour\'s text', () => {
    const out = check([{ n: 1, echo: echoOf(0), text: agreement }, { n: 2, echo: echoOf(0), text: question }, { n: 3, echo: echoOf(2), text: 'Thank you all very much.' }]);
    expect(out[0]).toEqual({ key: 'k1', state: 'refused', codes: ['MISSING'], text: '' });
    expect(out[1]).toEqual({ key: 'k2', state: 'refused', codes: ['MISSING'], text: '' });
    expect(out[2]?.state).toBe('ok');
  });

  it('keeps the faithful answer', () => {
    const out = check([{ n: 1, echo: echoOf(0), text: question }, { n: 2, echo: echoOf(1), text: agreement }, { n: 3, echo: echoOf(2), text: 'Thank you all very much.' }]);
    expect(out.map((s) => s.state)).toEqual(['ok', 'ok', 'ok']);
  });
});

// Every line of a chunk failing its echo (#7168, review): the answer is refused as a whole, TRANSLATE_EMPTY, so a model that does not follow the echo instruction costs one call, not one a line.
describe('an answer in which every line failed its echo', () => {
  const sources = ['Chốt giá 500 cho khách A', 'Giữ giá cũ cho khách B', 'Cảm ơn mọi người'];
  const keyed = sources.map((text, index) => ({ key: `k${index}`, text }));
  const faithful = ['Agreed 500 for customer A', 'Keep the old price for customer B', 'Thank you everyone'];

  it('throws TRANSLATE_EMPTY when no entry has an echo, or every echo is another line\'s', () => {
    const noEcho = faithful.map((text, index) => ({ n: index + 1, text }));
    expect(() => checkTranslation(JSON.stringify({ segments: noEcho }), keyed, 'en')).toThrowError(expect.objectContaining({ code: 'TRANSLATE_EMPTY' }));
    const entries = answerEntries(sources, faithful);
    const shifted = entries.map((entry, index) => ({ ...entry, echo: (entries[(index + 1) % entries.length] as { echo: string }).echo }));
    expect(() => checkTranslation(JSON.stringify({ segments: shifted }), keyed, 'en')).toThrowError(expect.objectContaining({ code: 'TRANSLATE_EMPTY' }));
  });

  it('keeps the other lines when only one failed', () => {
    const entries = answerEntries(sources, faithful);
    const out = checkTranslation(JSON.stringify({ segments: [{ n: 1, text: faithful[0] }, entries[1], entries[2]] }), keyed, 'en');
    expect(out.map((s) => s.state)).toEqual(['refused', 'ok', 'ok']);
  });
});
