// SPDX-License-Identifier: AGPL-3.0-only
// The exact mirror of ludy_kernel.search_fold in TypeScript, shared by the meeting list search (meetings.ts) and the open action items search (open-action-items.ts), so a non-Latin term
// behaves the same in both: a term the SQL fold empties is matched on the raw text instead of matching every row.
// Exact Vietnamese fold map of ludy_kernel.search_fold (migration 20261023060000): preserves symbols like `%`, `_`,
// CJK, emoji, and regional-indicator flags while folding Vietnamese diacritics and `đ/Đ`.
export const VI_FOLD_FROM =
  'àáạảãâầấậẩẫăằắặẳẵÀÁẠẢÃÂẦẤẬẨẪĂẰẮẶẲẴèéẹẻẽêềếệểễÈÉẸẺẼÊỀẾỆỂỄìíịỉĩÌÍỊỈĨòóọỏõôồốộổỗơờớợởỡÒÓỌỎÕÔỒỐỘỔỖƠỜỚỢỞỠùúụủũưừứựửữÙÚỤỦŨƯỪỨỰỬỮỳýỵỷỹỲÝỴỶỸđĐ';
export const VI_FOLD_TO =
  'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaeeeeeeeeeeeeeeeeeeeeeeiiiiiiiiiioooooooooooooooooooooooooooooooooouuuuuuuuuuuuuuuuuuuuuuyyyyyyyyyydd';
const SEARCH_FOLD_KEPT = new Set(`abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789${VI_FOLD_FROM}`);
const GRAPHEME_SEGMENTER = new Intl.Segmenter('en', { granularity: 'grapheme' });
const SEARCH_MEANINGFUL_GRAPHEME = /[\p{L}\p{N}\p{Extended_Pictographic}\p{Regional_Indicator}]/u;

// Maximal runs of meaningful graphemes dropped or altered by search_fold (CJK, Hangul, Cyrillic, emoji,
// regional-indicator flags, keycap sequences like `1️⃣`/`#️⃣`, non-Vietnamese diacritics).
export function unfoldedMeaningfulRuns(search: string): string[] {
  const nfc = search.normalize('NFC');
  const terms = new Set<string>();
  let run = '';
  for (const { segment } of GRAPHEME_SEGMENTER.segment(nfc)) {
    const isKeycap = segment.includes('\u{20E3}');
    if (!SEARCH_FOLD_KEPT.has(segment) && (isKeycap || SEARCH_MEANINGFUL_GRAPHEME.test(segment))) {
      run += segment;
    } else if (run !== '') {
      terms.add(run);
      run = '';
    }
  }
  if (run !== '') terms.add(run);
  return [...terms];
}

// Maximal runs of meaningful graphemes dropped or altered by search_fold plus whitespace-delimited
// tokens carrying literal `%` or `_`, so mixed and non-Latin queries enforce those parts consistently (#5052).
export function unfoldedSearchTerms(search: string): string[] {
  const nfc = search.normalize('NFC');
  const terms = new Set<string>(unfoldedMeaningfulRuns(nfc));
  for (const token of nfc.split(/\s+/u)) {
    if (token !== '' && (token.includes('%') || token.includes('_'))) {
      terms.add(token);
    }
  }
  return [...terms];
}
