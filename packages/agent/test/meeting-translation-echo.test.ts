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
