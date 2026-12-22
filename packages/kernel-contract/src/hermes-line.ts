// SPDX-License-Identifier: AGPL-3.0-only
// One plain line from typed or imported text, by code points (#11678). This package is bundled into the mobile app, and Hermes does not compile Unicode property classes or lookbehinds, so
// there is no regex here. Invisible characters (controls, lone surrogates, format and bidi characters, fillers, variation selectors, tags) are dropped, every kind of white space and line
// break becomes one space, the ends are trimmed and the result is NFC.
const SPACES: ReadonlySet<number> = new Set([0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x85, 0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000]);

type Ranges = readonly (readonly [number, number])[];
// Control and format characters (bidi, zero-width, soft hyphen, tags).
const CONTROL_AND_FORMAT: Ranges = [
  [0x00, 0x1f], [0x7f, 0x9f], [0xad, 0xad], [0x600, 0x605], [0x61c, 0x61c], [0x6dd, 0x6dd], [0x70f, 0x70f], [0x890, 0x891], [0x8e2, 0x8e2], [0x180e, 0x180e],
  [0x200b, 0x200f], [0x202a, 0x202e], [0x2060, 0x2064], [0x2066, 0x206f], [0xfeff, 0xfeff], [0xfff9, 0xfffb], [0x110bd, 0x110bd], [0x110cd, 0x110cd], [0x13430, 0x1343f],
  [0x1bca0, 0x1bca3], [0x1d173, 0x1d17a], [0xe0001, 0xe0001], [0xe0020, 0xe007f],
];
// Fillers, lone surrogates and variation selectors.
const FILLERS: Ranges = [
  [0x34f, 0x34f], [0x115f, 0x1160], [0x180b, 0x180f], [0x2800, 0x2800], [0x3164, 0x3164], [0xd800, 0xdfff], [0xfe00, 0xfe0f], [0xffa0, 0xffa0], [0x2065, 0x2065], [0xe0000, 0xe007f], [0xe0100, 0xe01ef],
];
const within = (code: number, ranges: Ranges): boolean => ranges.some(([from, to]) => code >= from && code <= to);

/**
 * `value` as one plain line; '' when it is not a string or nothing visible is left. 'drop' removes control, format and filler characters, so a hidden phone number reads as one, and writes NFC.
 * 'space' is the digest's rule and changes nothing else: control and format characters become a space, fillers stay and there is no NFC, because the mobile card builds the same lines itself
 * (`flattenDigestText`) and its `factsKey` must match byte for byte.
 */
export function hermesLine(value: unknown, invisible: 'drop' | 'space' = 'drop'): string {
  if (typeof value !== 'string') return '';
  const drop = invisible === 'drop';
  let out = '';
  let gap = false;
  // for..of walks code points: a surrogate pair arrives whole, so a code in D800 to DFFF is a lone surrogate.
  for (const char of value) {
    const code = char.codePointAt(0) as number;
    const hidden = within(code, CONTROL_AND_FORMAT);
    if (SPACES.has(code) || (code >= 0x2000 && code <= 0x200a) || (hidden && !drop)) {
      gap = out !== '';
      continue;
    }
    if (drop && (hidden || within(code, FILLERS))) continue;
    if (gap) out += ' ';
    gap = false;
    out += char;
  }
  return drop ? out.normalize('NFC') : out;
}
