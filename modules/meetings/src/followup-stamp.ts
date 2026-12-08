// SPDX-License-Identifier: AGPL-3.0-only
// What a sent follow-up mail says about an action item, kept so a reply is judged against what the mail carried (#7191).
// The fingerprint is of the item's own words (title, who, when as stored), never of a timestamp: accepting an item or publishing the minutes moves `updated_at` without changing a word,
// while an edit of the words (or a redaction) changes the fingerprint, and then an old OK is not read as an OK to the new text.
import { sha256Hex } from '@ludy/kernel-runtime';

export function followupItemFingerprint(item: { title: string; who_drafted: string | null; when_drafted: string | null }): string {
  return sha256Hex(JSON.stringify([item.title, item.who_drafted ?? '', item.when_drafted ?? ''])).slice(0, 32);
}
