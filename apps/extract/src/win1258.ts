// SPDX-License-Identifier: AGPL-3.0-only
// Text of an accounting export whose encoding is not declared: UTF-8, UTF-16 with its byte order mark (Excel's
// "Unicode text"), or Windows-1258, the Vietnamese code page older bank and accounting programs still write. Runs only
// inside a parser process (see sandbox.ts).
//
// Windows-1258 writes most Vietnamese letters as a base letter followed by a combining tone mark, so the decoded text
// is composed (NFC): the header words and the ledger then see the same letters a UTF-8 file has. The code page is a
// guess, so it is taken only when the bytes read as Vietnamese: every tone mark sits on a vowel, no byte is one the
// code page leaves undefined, and letters outside Vietnamese are rare. Anything else (TCVN3, VNI, a binary file) is
// answered with null and never decoded into plausible nonsense.

// Bytes 0x80 to 0x9F; 0 where the code page defines no character.
const C1 = [
  0x20ac, 0, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0, 0x2039, 0x0152, 0, 0, 0,
  0, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0, 0x203a, 0x0153, 0, 0, 0x0178,
];
// Bytes from 0xA0 on that differ from Latin-1.
const HIGH: ReadonlyMap<number, number> = new Map([
  [0xc3, 0x0102], [0xcc, 0x0300], [0xd0, 0x0110], [0xd2, 0x0309], [0xd5, 0x01a0], [0xdd, 0x01af], [0xde, 0x0303],
  [0xe3, 0x0103], [0xec, 0x0301], [0xf0, 0x0111], [0xf2, 0x0323], [0xf5, 0x01a1], [0xfd, 0x01b0], [0xfe, 0x20ab],
]);

const TABLE: readonly string[] = Array.from({ length: 256 }, (_, byte) => {
  const code = byte < 0x80 ? byte : byte < 0xa0 ? (C1[byte - 0x80] ?? 0) : (HIGH.get(byte) ?? byte);
  return code === 0 && byte !== 0 ? '\ufffd' : String.fromCharCode(code);
});

const TONES = new Set(['\u0300', '\u0301', '\u0303', '\u0309', '\u0323']);
const VOWELS = new Set('aăâeêioôơuưyAĂÂEÊIOÔƠUƯY');
// The Vietnamese letters the code page has as one byte.
const LETTERS = new Set('ÀÁÂĂÈÉÊÍĐÓÔƠÙÚƯàáâăèéêíđóôơùúư');
const OTHER_LETTER = /[\u00a1-\u024f]/;

// The bytes as Windows-1258, composed. Never fails: a byte the code page does not define becomes U+FFFD.
export function decodeWindows1258(bytes: Uint8Array): string {
  const chunks: string[] = [];
  for (let at = 0; at < bytes.length; at += 8192) {
    let chunk = '';
    for (const byte of bytes.subarray(at, at + 8192)) chunk += TABLE[byte];
    chunks.push(chunk);
  }
  return chunks.join('').normalize('NFC');
}

// Whether the bytes are plausibly Vietnamese text in Windows-1258.
export function looksLikeWindows1258(bytes: Uint8Array): boolean {
  let vietnamese = 0;
  let other = 0;
  let previous = '';
  for (const byte of bytes) {
    // NUL and the control characters a text file never holds.
    if (byte < 0x20 ? byte !== 0x09 && byte !== 0x0a && byte !== 0x0d : byte === 0x7f) return false;
    const ch = TABLE[byte] ?? '\ufffd';
    if (byte >= 0x80) {
      if (ch === '\ufffd') return false;
      if (TONES.has(ch)) {
        if (!VOWELS.has(previous)) return false;
        vietnamese += 1;
      } else if (LETTERS.has(ch)) vietnamese += 1;
      else if (OTHER_LETTER.test(ch)) other += 1;
    }
    previous = ch;
  }
  return vietnamese > 0 && other * 10 <= vietnamese;
}

// The text of a file in one of the encodings above, without its byte order mark; null when it is none of them. UTF-8 is
// tried first and strictly: Vietnamese text in Windows-1258 is practically never valid UTF-8.
export function decodeText(bytes: Uint8Array): string | null {
  const utf16 = bytes[0] === 0xff && bytes[1] === 0xfe;
  try {
    return new TextDecoder(utf16 ? 'utf-16le' : 'utf-8', { fatal: true }).decode(bytes);
  } catch {
    return !utf16 && looksLikeWindows1258(bytes) ? decodeWindows1258(bytes) : null;
  }
}
