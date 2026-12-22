// SPDX-License-Identifier: AGPL-3.0-only
// Labels and minutes templates (#11611): no regex the mobile engine cannot compile, no fullwidth or invisible way around the label checks, and section keys that always end and stay in bounds.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { INVISIBLE_PATTERN, MEETING_LABEL_LENGTH_MAX, assignSectionKeys, cleanLabelText, cleanTemplateText, labelKey, labelProblem, zMinutesTemplateCreate } from '../src/index.ts';

const cp = (code: number) => String.fromCodePoint(code);
const hex = (code: number) => `U+${code.toString(16)}`;
const NOT_STRINGS = [null, undefined, 7, {}, []] as unknown as string[];

describe('the two files compile on Hermes', () => {
  it('hold no property escape and no lookbehind', () => {
    for (const file of ['meeting-labels.ts', 'meeting-minutes-templates.ts']) {
      const source = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8');
      for (const token of ['\\p{', '\\P{', '(?<=', '(?<!']) expect(source.includes(token), `${file} ${token}`).toBe(false);
    }
  });
});

describe('label digits', () => {
  it('refuses seven digits of every script, and takes six', () => {
    for (const zero of [0x30, 0xff10, 0x0660, 0x06f0, 0x0966, 0x09e6, 0x0e50, 0x104a0, 0x1e950]) {
      const digits = Array.from({ length: 7 }, (_, i) => cp(zero + i));
      expect(labelProblem(digits.join('')), hex(zero)).toBe('digits');
      expect(labelProblem(digits.join(' - ')), hex(zero)).toBe('digits');
      expect(labelProblem(digits.slice(0, 6).join('')), hex(zero)).toBeNull();
    }
  });

  it('knows every decimal digit the engine knows, and nothing just outside a run of them', () => {
    // A newer Unicode version in Node can add digits: then this names the code points the table lacks.
    const isDigit = (code: number) => /^\p{Nd}$/u.test(cp(code));
    const missing: string[] = [];
    const extra: string[] = [];
    for (let code = 0; code < 0x110000; code++) {
      if (!isDigit(code)) continue;
      if (labelProblem(cp(code).repeat(7)) !== 'digits') missing.push(hex(code));
      for (const near of [code - 1, code + 1]) {
        // After NFKC a neighbour can become a digit (a superscript), so only one that stays itself is judged.
        if (!isDigit(near) && cp(near).normalize('NFKC') === cp(near) && labelProblem(cp(near).repeat(7)) === 'digits') extra.push(hex(near));
      }
    }
    expect(missing).toEqual([]);
    expect(extra).toEqual([]);
  });

  it('starts again after a letter', () => {
    expect(labelProblem('123456a123456')).toBeNull();
    expect(labelProblem('123a4567890')).toBe('digits');
  });
});

describe('label text', () => {
  it('refuses an "@" in its fullwidth and small forms', () => {
    for (const at of ['@', '\uff20', '\ufe6b']) expect(labelProblem(`khach${at}example.com`), hex(at.codePointAt(0) ?? 0)).toBe('address');
  });

  it('refuses every character of the invisible class and an unpaired surrogate', () => {
    const invisible = new RegExp(INVISIBLE_PATTERN, 'u');
    for (let code = 0; code < 0x110000; code++) {
      // A tab is a space here, and collapses.
      if (code === 0x09 || !invisible.test(cp(code))) continue;
      expect(labelProblem(`ab${cp(code)}cd`), hex(code)).toBe('control');
    }
    for (const lone of ['a\ud800b', 'a\udc00b', 'a\ud83d', '\ude00a']) expect(labelProblem(lone)).toBe('control');
    expect(labelProblem('Ghim \ud83d\ude00')).toBeNull();
  });

  it('collapses the Unicode spaces, and keeps the line breaks for the check to refuse', () => {
    for (const code of [0x00a0, 0x1680, 0x2000, 0x2003, 0x200a, 0x202f, 0x205f, 0x3000]) {
      expect(cleanLabelText(`Khách${cp(code)} ${cp(code)}Hoa Sen${cp(code)}`), hex(code)).toBe('Khách Hoa Sen');
      expect(labelKey(`KHÁCH${cp(code)}Hoa`), hex(code)).toBe('khách hoa');
    }
    for (const br of ['\n', '\r', '\u2028', '\u2029']) {
      expect(cleanLabelText(`a${br}b`)).toBe(`a${br}b`);
      expect(labelProblem(`a${br}b`)).toBe('control');
    }
  });

  it('reads anything but a string as empty', () => {
    for (const bad of NOT_STRINGS) {
      expect(cleanLabelText(bad)).toBe('');
      expect(labelKey(bad)).toBe('');
      expect(labelProblem(bad)).toBe('empty');
    }
    expect(labelProblem('x'.repeat(MEETING_LABEL_LENGTH_MAX))).toBeNull();
  });
});

describe('template text', () => {
  it('turns each unpaired surrogate into a space and keeps the pairs', () => {
    expect(cleanTemplateText('a\ud800\ud83d\ude00b')).toBe('a \ud83d\ude00b');
    expect(cleanTemplateText('a\ud83d\ude00\ude00b')).toBe('a\ud83d\ude00 b');
    expect(cleanTemplateText('\udc00a\ud800')).toBe('a');
    expect(cleanTemplateText('\ud800\ud800\udc00\udc00')).toBe('\ud800\udc00');
  });

  it('gives one text for the same Vietnamese typed two ways, so two such titles are refused as one', () => {
    const nfc = 'Quyết định'.normalize('NFC');
    const nfd = nfc.normalize('NFD');
    expect(nfd).not.toBe(nfc);
    expect(cleanTemplateText(nfd)).toBe(nfc);
    expect(zMinutesTemplateCreate.safeParse({ name: 'Mẫu', sections: [{ title: nfc, hint: '' }, { title: nfd, hint: '' }] }).success).toBe(false);
  });

  it('reads anything but a string as empty', () => {
    for (const bad of NOT_STRINGS) expect(cleanTemplateText(bad)).toBe('');
  });
});

describe('section keys', () => {
  const had = (...keys: string[]) => keys.map((key) => ({ key, title: key, hint: '' }));
  const add = (count: number) => Array.from({ length: count }, (_, i) => ({ title: `Mới ${i}`, hint: '' }));
  const keys = (list: ReturnType<typeof assignSectionKeys>) => list?.map((s) => s.key);

  it('ends, inside the bounds, whatever number a stored key holds', () => {
    expect(keys(assignSectionKeys(had('s999999999999999999999999'), add(3)))).toEqual(['s1', 's2', 's3']);
    expect(keys(assignSectionKeys(had('s2', `s${'9'.repeat(31)}`), add(2)))).toEqual(['s3', 's4']);
    for (const top of [Number.MAX_SAFE_INTEGER - 2, Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER]) {
      const made = keys(assignSectionKeys(had('s1', `s${top}`), add(4))) ?? [];
      expect(new Set(made).size, String(top)).toBe(4);
      for (const key of made) {
        expect(key).toMatch(/^[a-z][a-z0-9_]{0,31}$/);
        expect(['s1', `s${top}`]).not.toContain(key);
      }
    }
  });

  it('keeps a stored key with a huge number when the edit sends it back', () => {
    const key = 's999999999999999999999999';
    expect(keys(assignSectionKeys(had(key), [{ key, title: 'Cũ', hint: '' }, ...add(1)]))).toEqual([key, 's1']);
  });

  it('refuses values of the wrong shape and keys outside the bounds', () => {
    const bad = (existing: unknown, input: unknown) => assignSectionKeys(existing as never, input as never);
    for (const value of [null, undefined, 'x', {}]) {
      expect(bad(value, add(1))).toBeNull();
      expect(bad([], value)).toBeNull();
    }
    for (const key of ['', 'S1', '1s', 's-1', `s${'1'.repeat(32)}`, 5, null]) {
      expect(bad([{ key, title: 'A', hint: '' }], add(1)), String(key)).toBeNull();
      expect(bad(had('s1'), [{ key, title: 'A', hint: '' }]), String(key)).toBeNull();
    }
    expect(bad([null], add(1))).toBeNull();
    for (const item of [null, undefined, 3, { title: 'A' }, { hint: '' }]) expect(bad([], [item])).toBeNull();
  });
});
