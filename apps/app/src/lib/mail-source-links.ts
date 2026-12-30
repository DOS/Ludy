// SPDX-License-Identifier: AGPL-3.0-only
// Finds the email address Ludy Mail writes into chat messages, task descriptions and CRM notes (#14028).

export interface MailSourceRef {
  readonly mailbox: string;
  readonly thread: string;
}

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const MAX_LINKS = 3;
const MAIL_SOURCE_PATTERN = new RegExp(`(?<!\\S)/([a-z0-9-]+)/mail\\?mailbox=(${UUID})&thread=(${UUID})(?![\\w&=#/-])`, 'gi');

/**
 * Returns the last emails of this organisation named in `text`: Mail writes its own link after the email's words. Only the exact in-app path counts, at the start of
 * the text or after a space, so a full URL to another host never matches.
 */
export function findMailSourceRefs(text: string, slug: string): MailSourceRef[] {
  const lowerSlug = slug.toLowerCase();
  const found = new Map<string, MailSourceRef>();
  for (const match of text.matchAll(MAIL_SOURCE_PATTERN)) {
    const [, org, mailbox, thread] = match;
    if (!org || !mailbox || !thread || org.toLowerCase() !== lowerSlug) continue;
    const normMailbox = mailbox.toLowerCase();
    const normThread = thread.toLowerCase();
    const key = `${normMailbox}/${normThread}`;
    // A repeat moves to the end, so the line Mail wrote last is always kept.
    found.delete(key);
    found.set(key, { mailbox: normMailbox, thread: normThread });
  }
  return [...found.values()].slice(-MAX_LINKS);
}
