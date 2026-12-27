// SPDX-License-Identifier: AGPL-3.0-only
// plain-line.ts holds no Unicode property escape (#11603, the Hermes item): the classes it used (Cf, Co, Cn, Cs, Extended_Pictographic, Cc, Zl, Zp) are explicit ranges now. This file proves the swap changes nothing: a copy of the
// code that used the property escapes (below, the reference) and the new code give the same text for every code point of the BMP and of the astral planes (surrogates included), alone and in context, and the source holds no property escape
// and no lookbehind. The reference is the only place a property escape is allowed here. The ranges are Unicode 17 and the classes of Cf, Cn and Extended_Pictographic move with the Unicode version of the engine: the equality rows run when Node has Unicode 17 and are shown as skipped on any other version, where one row asserts the one-sided inclusion that keeps the list fail-safe (the frozen list holds every code point of the engine's Cf, Co, Cn and Cs).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { dropSelectors, plainLine, plainText } from '../src/plain-line.ts';
import { EXTENDED_PICTOGRAPHIC_RANGES, FORMAT_PRIVATE_UNASSIGNED_SURROGATE_RANGES } from '../src/plain-line-ranges.ts';

const REFERENCE_DROPPED = new RegExp('[\\p{Cf}\\p{Co}\\p{Cn}\\p{Cs}\\u115f\\u1160\\u180b-\\u180d\\u2800\\u3164\\uffa0]+|\\u034f', 'gu');
const REFERENCE_SELECTOR_RUN = /([^\ufe00-\ufe0f\u{e0100}-\u{e01ef}]?)([\ufe00-\ufe0f\u{e0100}-\u{e01ef}]+)/gsu;
const REFERENCE_EMOJI_FORM = /^\p{Extended_Pictographic}$/u;
const referenceDropSelectors = (value: string): string =>
  /[\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/u.test(value)
    ? value.replace(REFERENCE_SELECTOR_RUN, (_all, base: string, run: string) => {
        const first = run.codePointAt(0);
        const keep = base !== '' && REFERENCE_EMOJI_FORM.test(base) && (first === 0xfe0e || first === 0xfe0f) ? run.slice(0, 1) : '';
        return base + keep;
      })
    : value;
const referencePlainLine = (value: string, max: number): string => {
  const dropped = referenceDropSelectors(value.replace(REFERENCE_DROPPED, ''));
  const spaced = dropped.replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, ' ').trim();
  return [...spaced].slice(0, max).join('').trim();
};
const referencePlainText = (value: string, max: number): { text: string; truncated: boolean } => {
  const dropped = referenceDropSelectors(value.replace(REFERENCE_DROPPED, ''));
  const lines = dropped
    .replace(/\r\n?/g, '\n')
    .replace(/[\p{Zl}\p{Zp}]+/gu, '\n')
    .replace(/[^\P{Cc}\n]+/gu, ' ')
    .split('\n')
    .map((l) => l.replace(/ {2,}/g, ' ').trimEnd());
  const whole = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  const points = [...whole];
  return { text: points.slice(0, max).join('').trim(), truncated: points.length > max };
};

const cp = (code: number): string => String.fromCodePoint(code);
const hex = (code: number): string => code.toString(16);
const HIGH = '\\u007f-\\u009f';
const SAME_UNICODE = process.versions.unicode === '17.0';

describe('plain-line.ts compiles on Hermes', () => {
  it('holds no property escape and no lookbehind, and neither does its list of ranges', () => {
    for (const file of ['plain-line.ts', 'plain-line-ranges.ts']) {
      const source = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
      for (const token of ['\\p{', '\\P{', '(?<=', '(?<!']) expect(source.includes(token), `${file} ${token}`).toBe(false);
    }
  });
});

describe('the explicit ranges equal the property classes they replace, for every code point', () => {
  const classes: ReadonlyArray<{ name: string; ranges: string; engine: RegExp; moves: boolean }> = [
    { name: 'Cf, Co, Cn and Cs', ranges: FORMAT_PRIVATE_UNASSIGNED_SURROGATE_RANGES, engine: /^[\p{Cf}\p{Co}\p{Cn}\p{Cs}]$/u, moves: true },
    { name: 'Extended_Pictographic', ranges: EXTENDED_PICTOGRAPHIC_RANGES, engine: /^\p{Extended_Pictographic}$/u, moves: true },
  ];
  for (const { name, ranges, engine, moves } of classes) {
    it.skipIf(moves && !SAME_UNICODE)(`${name}: every code point of the BMP and the astral planes${moves ? ' (Unicode 17 only: skipped on another version, see the inclusion row)' : ''}`, () => {
      const mine = new RegExp(`^[${ranges}]$`, 'u');
      const wrong: string[] = [];
      for (let code = 0; code < 0x110000; code += 1) if (mine.test(cp(code)) !== engine.test(cp(code))) wrong.push(hex(code));
      expect(wrong).toEqual([]);
    });
  }

  // On another Unicode version the lists are not equal to the engine's classes, and that is fine as long as the list is the safe side: a character a later Unicode version assigns (it was unassigned, so it is in the list) stays dropped,
  // and every code point of the engine's Cf, Co, Cn and Cs (a format character, private use, unassigned or a surrogate: what the line must drop) is in the list. The list can only hold more (newly assigned characters), never less.
  it.skipIf(SAME_UNICODE)('another Unicode version: the frozen list holds every code point of the engine Cf, Co, Cn and Cs (fail-safe)', () => {
    const mine = new RegExp(`^[${FORMAT_PRIVATE_UNASSIGNED_SURROGATE_RANGES}]$`, 'u');
    const engine = /^[\p{Cf}\p{Co}\p{Cn}\p{Cs}]$/u;
    const missing: string[] = [];
    for (let code = 0; code < 0x110000; code += 1) if (engine.test(cp(code)) && !mine.test(cp(code))) missing.push(hex(code));
    expect(missing).toEqual([]);
  });

  it('the controls and separators written by hand: Cc, Zl and Zp', () => {
    const cc = new RegExp(`^[\\u0000-\\u001f${HIGH}]$`, 'u');
    const ccNotNewline = new RegExp(`^[\\u0000-\\u0009\\u000b-\\u001f${HIGH}]$`, 'u');
    const wrong: string[] = [];
    for (let code = 0; code < 0x110000; code += 1) {
      const ch = cp(code);
      if (cc.test(ch) !== /^\p{Cc}$/u.test(ch)) wrong.push(`cc ${hex(code)}`);
      if (/^[\u2028\u2029]$/u.test(ch) !== /^[\p{Zl}\p{Zp}]$/u.test(ch)) wrong.push(`z ${hex(code)}`);
      if (ccNotNewline.test(ch) !== /^[^\P{Cc}\n]$/u.test(ch)) wrong.push(`cc-not-newline ${hex(code)}`);
    }
    expect(wrong).toEqual([]);
  });
});

describe('plainLine, plainText and dropSelectors give what the code with the property escapes gave', () => {
  const sweep = (what: (code: number) => boolean): string[] => {
    const wrong: string[] = [];
    for (let code = 0; code < 0x110000; code += 1) {
      if (!what(code)) continue;
      const ch = cp(code);
      const inside = `a${ch}b`;
      if (plainLine(inside, 40) !== referencePlainLine(inside, 40)) wrong.push(`line ${hex(code)}`);
      const [a, b] = [plainText(inside, 40), referencePlainText(inside, 40)];
      if (a.text !== b.text || a.truncated !== b.truncated) wrong.push(`text ${hex(code)}`);
      // The emoji form: a character with an emoji form keeps one presentation selector.
      const emoji = `${ch}\ufe0f`;
      if (dropSelectors(emoji) !== referenceDropSelectors(emoji)) wrong.push(`selector ${hex(code)}`);
    }
    return wrong;
  };

  it.skipIf(!SAME_UNICODE)('every code point of the BMP and the astral planes, in context (Unicode 17 only: skipped on another version, the stable classes below still run)', () => {
    expect(sweep(() => true)).toEqual([]);
  }, 60_000);

  it('the code points that never move with the Unicode version: controls, separators, surrogates, private use, fillers, variation selectors, the combining grapheme joiner', () => {
    const stable = (code: number): boolean =>
      code < 0xa0 || code === 0x2028 || code === 0x2029 || (code >= 0xd800 && code < 0xf900) || (code >= 0xf0000 && code < 0x110000) || (code >= 0xfe00 && code <= 0xfe0f) || (code >= 0xe0100 && code <= 0xe01ef) || code === 0x115f || code === 0x1160 || code === 0x2800 || code === 0x3164 || code === 0xffa0 || code === 0x034f || (code >= 0x180b && code <= 0x180d);
    expect(sweep(stable)).toEqual([]);
  }, 60_000);

  it('whole strings: an emoji keeps one presentation selector, a run of selectors goes, the invisible characters go, controls become a space', () => {
    for (const text of ['Ok \u2764\ufe0f xong', 'A\ufe0f\ufe0e\ufe0f', '\ufe0fabc', '\u{1f600}\ufe0f\ufe0f', 'a\u200bb\u00adc\u{e0041}d', 'one\u2028two\u2029three', 'a\tb\u0085c', 'x\r\ny\rz\n\n\n\nw', '\u2764\ufe0e\u2764\ufe0f\u{1f1fb}\u{1f1f3}', 'Họp ngày 15.10 \u0e01\u0e32']) {
      expect(plainLine(text, 30), text).toBe(referencePlainLine(text, 30));
      expect(plainText(text, 30), text).toEqual(referencePlainText(text, 30));
    }
  });
});
