// SPDX-License-Identifier: AGPL-3.0-only
// What the personal follow-up note may not change of the minutes (#7187, from the AI integration audit): a name nobody gave it, and a negation turned around. The note goes to customers after the
// recorder reads it, one text for every recipient, and the model is given no recipient: a greeting "Chào anh Hùng" with no Hùng in the minutes, or "Khách đã đồng ý giảm giá" where the minutes say
// "Khách không đồng ý giảm giá", has no figure, date or link for the older checks (meeting-followup-note.ts assertGroundedPlainText) to see. Both checks are code on the model's text, linear in it,
// and say "no" only when they can see the change; a refusal is FOLLOWUP_NOTE_REFUSED and the recorder writes the note by hand (the same ending as every other refusal of the note).
import { addsName } from '../added-names.ts';
import { negationFlippedAgainst, rivalClausesOf, type RivalClauses } from '../translation-negation.ts';

// The words a warm note capitalises without naming anyone ("Chào bạn", "Thân ái", "Best regards", "Thank you"): a source of words for the name check, never of names.
const POLITE_WORDS = 'Chào Xin Kính Gửi Cảm Thân Trân Mến Quý Khách Best Thanks Thank Regards Hello Hi Dear Sincerely Warm Kind The Team';

const sentencesOf = (text: string): string[] =>
  text
    .split(/(?<=[.!?。])\s+|\n+/u)
    .map((part) => part.replace(/^[\s\-*•#>]+/u, '').trim())
    .filter((part) => part !== '');

/**
 * Whether the note writes a capitalised name that neither the meeting facts nor `names` (the organization's own name, which the model is given) hold: a person or a company the model added.
 * A sentence that opens with a given name of the curated list is read too (the translation check's rule, #7163).
 */
export function followupNoteAddsName(source: string, body: string, names: readonly string[] = []): boolean {
  return addsName(body, [source, ...names, POLITE_WORDS], { prose: true, foldMarks: true, gatedKnown: true });
}

/** A line of the minutes as a rival of another, parsed once (the coverage guard checks every line against every line that competes with it). */
export const followupNoteRival = (text: string): RivalClauses => rivalClausesOf(sentencesOf(text).join('\n'));

/**
 * Whether the note turns around a negation of the minutes (one dropped or one added): each clause of the note against the clause of the minutes it shares the most words with. Silent when it cannot tell.
 * The minutes are not compared line by line against the note: a neutral line ("Họp với khách về báo giá") shares words with a faithful negated clause of the note and would read as a flip.
 */
export function followupNoteFlipsNegation(source: string, body: string, rivals: readonly RivalClauses[] = [], turned?: (source: string, line: string) => boolean): boolean {
  return negationFlippedAgainst(sentencesOf(source).join('\n'), body, rivals, turned);
}
