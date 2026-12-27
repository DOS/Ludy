// SPDX-License-Identifier: AGPL-3.0-only
// The text a redacted label is stored as (#12250). A label is stored composed (NFC) by `meetings.label.add`, and the filter of `meetings.search` compares the stored text with the text a member types, which is NFC too.
// A redaction puts a label back as a new row with its redacted text (a label is never edited), and that text came out of the database as it was: composing it here keeps the one rule for every label row, even for
// a row that an older or a manual write left decomposed.
import { MEETING_LABEL_LENGTH_MAX } from '@ludy/kernel-contract';

/**
 * The label in NFC, or the label as it is when composing would not help: a text over the label limit is no label (so it is not read at all, which also keeps the call below bounded: at most
 * MEETING_LABEL_LENGTH_MAX characters, and no run of combining marks can make `normalize` slow), and a few characters grow when they are composed (U+0344 becomes two), so a label that would then pass the
 * table's limit of 40 characters stays as it was and the redaction does not fail on it.
 */
export function composedLabel(text: string): string {
  if ([...text].length > MEETING_LABEL_LENGTH_MAX) return text;
  const composed = text.normalize('NFC');
  return [...composed].length > MEETING_LABEL_LENGTH_MAX ? text : composed;
}
