// SPDX-License-Identifier: AGPL-3.0-only
// The weekdays and relative dates a text says ("thứ năm", "tuần sau", "tomorrow"), and whether a sentence says no day word that its cited text lacks. Pure string code with no member-Vy name: the member-Vy grounding checks
// (member-vy/meeting-grounding.ts) and the portal update draft check (meeting-portal-draft-checks.ts) both read day words the same way.
import { stripStealthControls } from './injection-guards.ts';
import { isFloodSentence, safeNormalize, withoutFloodLines } from './mark-run-cap.ts';

// A weekday or a relative date as a person says it. The Vietnamese ones are read with their accents where the bare letters mean two things ("thứ tư" is Wednesday, "thứ tự" is an order),
// and a day word is compared by its letters without accents, so "thứ Sáu" and "thu sau" are one day.
const DAY_WORD_RE = new RegExp(
  '(?<![\\p{L}\\p{N}])(?:' +
    [
      // "thứ" and "thu" are one word here, and so are the accented and bare forms of the day after it, in any mix; only "tư" needs its accent ("thu tu" would also read "thứ tự", an order).
      'th[ứu] (?:hai|ba|tư|n[ăa]m|s[áa]u|b[ảa]y)',
      'chủ nhật|chu nhat',
      'cuối tuần|cuoi tuan',
      'hôm nay|hom nay|hôm qua|hom qua|ngày mai|ngay mai|ngày kia|ngay kia',
      'sáng mai|sang mai|sáng nay|sang nay|chiều nay|chieu nay|chiều mai|chieu mai|tối nay|toi nay|tối mai|toi mai',
      '(?:tuần|tuan|tháng|thang|quý|quy|năm|nam) (?:sau|tới|toi|trước|truoc|này|nay|ngoái|ngoai)',
      '(?:đầu|dau) (?:tuần|tuan|tháng|thang|quý|quy|năm|nam)',
      '(?:cuối|cuoi) (?:tháng|thang|quý|quy|năm|nam)',
      '(?:giữa|giua) (?:tuần|tuan|tháng|thang)',
      'monday|tuesday|wednesday|thursday|friday|saturday|sunday|today|tomorrow|yesterday|tonight',
      '(?:next|last|this) (?:week|month|quarter|year)',
      'end of (?:the )?(?:week|month|quarter|year)',
    ]
      .join('|')
      // Any run of white space (two spaces, a no-break space) between the words of a day word.
      .replace(/ /g, '\\s+') +
    ')(?![\\p{L}\\p{N}])',
  'giu',
);

const foldAccents = (text: string): string => safeNormalize(text, 'NFD').replace(/\p{M}/gu, '').replace(/đ/giu, 'd').toLowerCase();

/**
 * The weekdays and relative dates a text says, each as its letters without accents. The text is read as numberWordsIn reads it (stealth controls out, NFKC), so a day word written in fullwidth or
 * other compatibility letters, or with an invisible character inside, is the same day word (#5838).
 */
export function dayWordsIn(text: string): string[] {
  // Form feed, vertical tab and NEL are white space to a reader and to \s, but control characters to stripStealthControls: they become a space first, so they do not glue two words together.
  return [...safeNormalize(stripStealthControls(text.replace(/[\f\v\u0085]/gu, ' ')), 'NFKC').matchAll(DAY_WORD_RE)].map((m) => foldAccents(m[0]).replace(/\s+/gu, ' '));
}

/** Whether every weekday and relative date a sentence says ("thứ năm", "tuần sau", "tomorrow") is also in the cited text. */
export function dayWordsGrounded(text: string, rawCitedText: string): boolean {
  // A sentence with a flood of marks (#11717) is not grounded; a cited line with one holds nothing.
  if (isFloodSentence(text)) return false;
  const citedText = withoutFloodLines(rawCitedText);
  const said = dayWordsIn(text);
  if (said.length === 0) return true;
  const held = new Set(dayWordsIn(citedText));
  return said.every((d) => held.has(d));
}
