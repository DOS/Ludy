// SPDX-License-Identifier: AGPL-3.0-only
// The contract of "Sửa ở mọi dòng" (#6190, slice 1): a plain word, at most 500 chosen lines per call, a version token per line, and an optional idempotency key that the runtime keeps.
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  REDACTION_MARK_BY_KIND,
  TRANSCRIPT_REPLACE_MAX,
  TRANSCRIPT_WORD_MAX,
  WORD_LOOKALIKES_TRANSCRIPT_BYTES_MAX,
  REDACTION_BRACKET_LOOKALIKES_CLOSE,
  REDACTION_BRACKET_LOOKALIKES_OPEN,
  hasDisallowedTranscriptWordChars,
  raisesRedactionMarks,
  zTranscriptWordLookalikesStatus,
  zTranscriptReplaceWord, zTranscriptReplaceWordCall,
  zTranscriptWordMatches,
  zTranscriptWordMatchesInput,
} from '../src/meetings.ts';

const segment = () => ({ segmentId: randomUUID(), version: '2026-12-03T02:00:00.123456Z' });
const BODY = () => ({ meetingId: randomUUID(), from: 'Crôp', to: 'Crove', segments: [segment()] });

describe('transcript replace word contract (#6190)', () => {
  it('takes one plain word to another and one to 500 chosen lines', () => {
    expect(zTranscriptReplaceWord.safeParse(BODY()).success).toBe(true);
    expect(zTranscriptReplaceWord.safeParse({ ...BODY(), segments: [] }).success).toBe(false);
    expect(zTranscriptReplaceWord.safeParse({ ...BODY(), segments: Array.from({ length: TRANSCRIPT_REPLACE_MAX }, segment) }).success).toBe(true);
    expect(zTranscriptReplaceWord.safeParse({ ...BODY(), segments: Array.from({ length: TRANSCRIPT_REPLACE_MAX + 1 }, segment) }).success).toBe(false);
  });

  it('refuses an empty or too long word and any field it does not know', () => {
    expect(zTranscriptReplaceWord.safeParse({ ...BODY(), from: '  ' }).success).toBe(false);
    expect(zTranscriptReplaceWord.safeParse({ ...BODY(), to: 'x'.repeat(TRANSCRIPT_WORD_MAX + 1) }).success).toBe(false);
    expect(zTranscriptReplaceWord.safeParse({ ...BODY(), regex: true }).success).toBe(false);
    expect(zTranscriptWordMatchesInput.safeParse({ meetingId: randomUUID(), from: '' }).success).toBe(false);
  });

  it('keeps the idempotency key out of the command input', () => {
    expect(zTranscriptReplaceWordCall.safeParse({ ...BODY(), idempotencyKey: randomUUID() }).success).toBe(true);
    expect(zTranscriptReplaceWordCall.safeParse({ ...BODY(), idempotencyKey: 'abc' }).success).toBe(false);
    expect(zTranscriptReplaceWord.safeParse({ ...BODY(), idempotencyKey: randomUUID() }).success).toBe(false);
  });

  it('lists at most 500 matches', () => {
    const match = () => ({ ...segment(), occurrences: 1 });
    expect(zTranscriptWordMatches.safeParse({ matches: [match()], capped: false }).success).toBe(true);
    expect(zTranscriptWordMatches.safeParse({ matches: Array.from({ length: TRANSCRIPT_REPLACE_MAX + 1 }, match), capped: true }).success).toBe(false);
  });
});

describe('the words a rewrite may write (#7568)', () => {
  it('refuses a square bracket and every redaction placeholder, so a word cannot forge the mark of data that never existed', () => {
    for (const mark of Object.values(REDACTION_MARK_BY_KIND)) expect(hasDisallowedTranscriptWordChars(mark), mark).toBe(true);
    for (const word of ['[', ']', 'Crove]', '[Crove', 'Cro[v]e', '[đã ẩn: tên]']) expect(hasDisallowedTranscriptWordChars(word), word).toBe(true);
  });

  it('refuses the look-alikes of the square brackets as well, as typed and in a compatibility form (#7630)', () => {
    for (const bracket of [...REDACTION_BRACKET_LOOKALIKES_OPEN, ...REDACTION_BRACKET_LOOKALIKES_CLOSE]) {
      expect(hasDisallowedTranscriptWordChars(`${bracket}Crove`), bracket.codePointAt(0)?.toString(16)).toBe(true);
      expect(hasDisallowedTranscriptWordChars(`Crove${bracket}`), bracket.codePointAt(0)?.toString(16)).toBe(true);
    }
    // The brackets the review named, one of each kind.
    for (const bracket of ['\u301a', '\u3016', '\u3018', '\ufe47', '\ufe5d', '\u27ec', '\u2e22', '\u298b', '\uff62', '\u300d']) {
      expect(REDACTION_BRACKET_LOOKALIKES_OPEN.includes(bracket) || REDACTION_BRACKET_LOOKALIKES_CLOSE.includes(bracket), bracket).toBe(true);
    }
  });

  it('still takes an ordinary word, with tone marks and punctuation that is not a bracket', () => {
    for (const word of ['Crove', 'Cờ rốp', "Crove's", 'Crove-X', '(Crove)', '{Crove}']) expect(hasDisallowedTranscriptWordChars(word), word).toBe(false);
  });
});

describe('the look-alike status (#7567)', () => {
  const base = { meetingId: randomUUID(), available: false, estimate: null };

  it('has a too_long reason and the byte limit the run reads', () => {
    expect(zTranscriptWordLookalikesStatus.safeParse({ ...base, reason: 'too_long' }).success).toBe(true);
    expect(WORD_LOOKALIKES_TRANSCRIPT_BYTES_MAX).toBe(60_000);
  });
});

describe('a write that raises the count of redaction marks (#7630)', () => {
  // A line `from` written as `to`: refused when either count rises, the pairs that open with the fixed words or the exact marks of the kinds.
  const raises = (to: string, ...from: string[]): boolean => raisesRedactionMarks(from, to);

  it('refuses a mark typed into a line that had none, whatever its kind, and the two halves of a mark joined', () => {
    expect(raises('Gọi anh Nam', 'Gọi anh Nam')).toBe(false);
    expect(raises('Gọi [đã ẩn: email] nhé', 'Gọi anh Nam')).toBe(true);
    expect(raises('[đã ẩn: email] [đã ẩn: email] [đã ẩn: CCCD]', 'Gọi anh Nam')).toBe(true);
    for (const mark of Object.values(REDACTION_MARK_BY_KIND)) expect(raises(`a ${mark} b`, 'a b'), mark).toBe(true);
    // A kind that is not one of ours reads as a mark too: the fixed words are what a reader goes by.
    expect(raises('[đã ẩn: tên]', 'tên')).toBe(true);
    expect(raises('Gọi [đã ẩn: email] nhé', 'Gọi [đã ẩn:', 'email] nhé')).toBe(true);
  });

  it('refuses a word put into a bracket pair that looked like a mark, so it reads as a real one (Crôp to email), and a colon written after "ẩn"', () => {
    expect(raises('Gọi [đã ẩn: email] nhé', 'Gọi [đã ẩn: Crôp] nhé')).toBe(true);
    expect(raises('Gọi [đã ẩn: số điện thoại] nhé', 'Gọi [đã ẩn: Crôp] nhé')).toBe(true);
    expect(raises('Gọi [đã ẩn: Crôp] nhé', 'Gọi [đã ẩn Crôp] nhé')).toBe(true);
  });

  it('lets a line keep a mark, lose one, or have its words fixed around it, and half a mark is not one', () => {
    expect(raises('Gọi anh Nam [đã ẩn: email] nhé', 'Gọi [đã ẩn: email] nhé')).toBe(false);
    expect(raises('Gọi anh Nam nhé', 'Gọi [đã ẩn: email] nhé')).toBe(false);
    expect(raises('Gọi [đã ẩn: Crôp nhé', 'Gọi [đã ẩn: Crôp] nhé')).toBe(false);
    expect(raises('email] nhé', 'Gọi anh nhé')).toBe(false);
    expect(raises('[email]', 'a')).toBe(false);
    // Relabeling one real kind to another raises the target kind's count (#7635).
    expect(raises('Gọi [đã ẩn: CCCD] nhé', 'Gọi [đã ẩn: email] nhé')).toBe(true);
  });

  it('counts known marks per kind on the skeleton so relabeling or swapping kinds is refused while same-kind moves and merges stay allowed (#7635)', () => {
    // Relabeling across kind pairs, including case-folded and Cyrillic look-alike kind words.
    expect(raises('Gọi [đã ẩn: số điện thoại] nhé', 'Gọi [đã ẩn: email] nhé')).toBe(true);
    expect(raises('Gọi [đã ẩn: mã số thuế] nhé', 'Gọi [đã ẩn: số tài khoản] nhé')).toBe(true);
    expect(raises('Gọi [đã ẩn: cccd] nhé', 'Gọi [đã ẩn: email] nhé')).toBe(true);
    expect(raises('Gọi [đã ẩn: \u0421\u0421\u0421D] nhé', 'Gọi [đã ẩn: email] nhé')).toBe(true);
    // Swapping position while changing kind is still refused.
    expect(raises('gọi tôi [đã ẩn: CCCD]', '[đã ẩn: email] gọi tôi')).toBe(true);
    // Moving, keeping, dropping, or merging lines that already carry the same kinds stay allowed.
    expect(raises('gọi tôi [đã ẩn: email]', '[đã ẩn: email] gọi tôi')).toBe(false);
    expect(raises('[đã ẩn: email] [đã ẩn: CCCD]', '[đã ẩn: email]', '[đã ẩn: CCCD]')).toBe(false);
    expect(raises('[đã ẩn: email]', '[đã ẩn: email]', '[đã ẩn: CCCD]')).toBe(false);
  });

  it('folds confusable homoglyphs and stripped diacritics inside the mark prefix on the skeleton (#7635)', () => {
    const confusableForms = [
      '[đ\u0430\u0303 ẩn: email]',
      '[đã \u0430\u0302\u0309\u043d: email]',
      '[\u0434ã ẩn: tên]',
      '[đã ẩn\u2236 email]',
      '[da an: email]',
    ];
    for (const form of confusableForms) {
      expect(raises(`Gọi ${form} nhé`, 'Gọi anh nhé'), JSON.stringify(form)).toBe(true);
    }
    // Confusable prefix used to relabel an existing mark to another kind is also refused.
    expect(raises('Gọi [đ\u0430\u0303 ẩn: CCCD] nhé', 'Gọi [đã ẩn: email] nhé')).toBe(true);
    expect(raises('Gọi [đã ẩn\u2236 CCCD] nhé', 'Gọi [đã ẩn: email] nhé')).toBe(true);
    expect(raises('Gọi [da an: CCCD] nhé', 'Gọi [đã ẩn: email] nhé')).toBe(true);
  });

  it('reads the line folded: NFC or NFD, zero-width characters, no-break spaces, full-width forms, look-alike brackets and a letter of another script all count', () => {
    const forms = [
      '[đã ẩn: email]'.normalize('NFD'),
      '[đã\u200b ẩn: email]',
      '[đã\u00a0ẩn: email]',
      '[đã  \t ẩn: email]',
      '[đã ẩn\uff1a email]',
      '\uff3bđã ẩn: email\uff3d',
      '\u3010đã ẩn: email\u3011',
      '\u3014đã ẩn: email\u3015',
      '\u301ađã ẩn: email\u301b',
      '\u3016đã ẩn: email\u3017',
      '\u3018đã ẩn: email\u3019',
      '\ufe47đã ẩn: email\ufe48',
      '\ufe5dđã ẩn: email\ufe5e',
      '\uff62đã ẩn: email\uff63',
      '\u27ecđã ẩn: email\u27ed',
      '\u2e22đã ẩn: email\u2e23',
      '\u298bđã ẩn: email\u298c',
      // Cyrillic "а" in the kind: the fixed words are what makes it read as a mark.
      '[đã ẩn: em\u0430il]',
      '[ĐÃ ẨN: EMAIL]',
      '[đã\ufe0f ẩn: email]',
    ];
    for (const form of forms) expect(raises(`Gọi ${form} nhé`, 'Gọi anh nhé'), JSON.stringify(form)).toBe(true);
  });
});
