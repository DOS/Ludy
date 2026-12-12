// SPDX-License-Identifier: AGPL-3.0-only
// The transfer note of a payment reminder (#6709, "Nội dung chuyển khoản"): a short code the mail prints so a customer's transfer can be matched to the reminder on the bank feed without anyone typing an
// invoice number. It is `LN` and eight letters or digits of a bank-safe alphabet (no 0, 1, I, O), a digest of ids: the org, the legal entity, the customer, the notice level and the Vietnam day
// the reminder went out. It carries no name, tax code, amount or free text, and nothing is stored for it: the reminder mail's own row (its source, which holds the level and the entity, its source id,
// the customer, and its time) is what the code is recomputed from, so it keeps working after the mail's payload has been purged. A code is only ever a hint of WHO paid: a person still makes and approves
// the voucher (domain/bank-match.ts, reason `reminder`).
import { sha256Hex, type QueryContext } from '@ludy/kernel-runtime';
import { paymentReminderSource } from './payment-reminder-mail.ts';

// Capital letters and digits without the look-alikes 0, 1, I and O: nothing a bank, a keyboard or a person's eye confuses.
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const REMINDER_MEMO_PREFIX = 'LN';
const BODY_LENGTH = 8;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export interface ReminderMemoInput {
  orgId: string;
  legalEntityId: string;
  partyId: string;
  level: 1 | 2 | 3;
  // The Vietnam day (YYYY-MM-DD) the reminder goes out.
  day: string;
}

/** The transfer note of a reminder: `LN` and eight characters of the alphabet, always the same for the same inputs. */
export function reminderMemo(input: ReminderMemoInput): string {
  if (!DAY.test(input.day)) throw new Error('a reminder memo needs a YYYY-MM-DD day');
  const digest = sha256Hex(`ludy.payment_reminder.memo.v1|${input.orgId.toLowerCase()}|${input.legalEntityId.toLowerCase()}|${input.partyId.toLowerCase()}|${input.level}|${input.day}`);
  // The first 40 bits of the digest, five at a time, one symbol each.
  let bits = BigInt(`0x${digest.slice(0, 10)}`);
  let body = '';
  for (let i = 0; i < BODY_LENGTH; i += 1) {
    body = `${ALPHABET.charAt(Number(bits & 31n))}${body}`;
    bits >>= 5n;
  }
  return `${REMINDER_MEMO_PREFIX}${body}`;
}

const MEMO_SHAPE = new RegExp(`^${REMINDER_MEMO_PREFIX}[${ALPHABET}]{${BODY_LENGTH}}$`);
/** Whether a text is exactly a reminder memo. */
export const isReminderMemo = (text: string): boolean => MEMO_SHAPE.test(text);

// The most codes one statement line is asked about: a line that writes more says nothing certain.
export const REMINDER_MEMO_TOKENS_MAX = 5;

/**
 * The reminder memos a bank statement description writes, in order of appearance, without repeats. Banks upper-case the note and may put spaces or dashes inside it, so the text is read as its letters and
 * digits only; a code is looked for at every `LN`. Finding one proves nothing by itself: it counts only when it is the code of a reminder the org really sent (remindedParties).
 */
export function reminderMemosIn(description: string): string[] {
  const squeezed = description.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const found: string[] = [];
  const length = REMINDER_MEMO_PREFIX.length + BODY_LENGTH;
  for (let at = squeezed.indexOf(REMINDER_MEMO_PREFIX); at !== -1; at = squeezed.indexOf(REMINDER_MEMO_PREFIX, at + 1)) {
    const candidate = squeezed.slice(at, at + length);
    if (candidate.length === length && MEMO_SHAPE.test(candidate) && !found.includes(candidate)) found.push(candidate);
  }
  return found;
}

// A mail in these states went (or is going) to the customer; a suppressed or failed one did not.
export const REMINDED_STATES = ['queued', 'sending', 'sent', 'delivered', 'ambiguous'] as const;
// The reminders of the last year are looked at, newest first, and no more than this many: a statement line is not read against the whole mail log.
const LOOKBACK_DAYS = 400;
const MAIL_ROWS = 2000;
const DAY_MS = 86_400_000;
const vietnamDay = (at: Date): string => new Date(at.getTime() + 7 * 3_600_000).toISOString().slice(0, 10);

/**
 * The customers (kept party ids) whose reminder mail of this legal entity carries a memo the statement line writes (#6709). The line's description is read for codes first (reminderMemosIn); with none, nothing is
 * queried. Otherwise the entity's sent reminders of the last year are read from the mail log (source and source id, which survive the payload's purge) and each one's code is worked out again, for the day
 * the mail was made and the day either side of it (the mail's time and the day the command read can differ across midnight): a code counts only when it is the code of a reminder really sent.
 */
export async function remindedParties(ctx: Pick<QueryContext, 'trx' | 'orgId'>, line: { description: string; legalEntityId: string }): Promise<string[]> {
  const tokens = reminderMemosIn(line.description).slice(0, REMINDER_MEMO_TOKENS_MAX);
  if (tokens.length === 0) return [];
  const levels = [1, 2, 3] as const;
  const since = new Date(Date.now() - LOOKBACK_DAYS * DAY_MS);
  const rows = await ctx.trx
    .selectFrom('ludy_kernel.mail_message as m')
    .select(['m.source', 'm.source_id', 'm.created_at'])
    .where('m.org_id', '=', ctx.orgId)
    .where('m.source', 'in', levels.map((level) => paymentReminderSource(level, line.legalEntityId)))
    .where('m.status', 'in', [...REMINDED_STATES])
    .where('m.created_at', '>', since)
    .orderBy('m.created_at', 'desc')
    .limit(MAIL_ROWS)
    .execute();
  const wanted = new Set(tokens);
  const parties = new Set<string>();
  for (const row of rows) {
    const level = levels.find((l) => paymentReminderSource(l, line.legalEntityId) === row.source);
    if (!level || !row.source_id) continue;
    const made = new Date(row.created_at);
    for (const shift of [0, -1, 1]) {
      const day = vietnamDay(new Date(made.getTime() + shift * DAY_MS));
      if (wanted.has(reminderMemo({ orgId: ctx.orgId, legalEntityId: line.legalEntityId, partyId: row.source_id, level, day }))) parties.add(row.source_id);
    }
  }
  return [...parties];
}

// Batched variant of remindedParties for multiple inflow lines in one legal entity (#8170): reads the entity's
// reminder mail log at most once per request and maps each line's memo tokens in memory.
export async function remindedPartiesBatch(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  legalEntityId: string,
  lines: ReadonlyArray<{ id: string; description: string }>,
): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (lines.length === 0) return out;

  const tokensByLine = new Map<string, string[]>();
  const allTokens = new Set<string>();
  for (const line of lines) {
    const tokens = reminderMemosIn(line.description).slice(0, REMINDER_MEMO_TOKENS_MAX);
    tokensByLine.set(line.id, tokens);
    for (const token of tokens) allTokens.add(token);
  }
  if (allTokens.size === 0) {
    for (const line of lines) out.set(line.id, []);
    return out;
  }

  const levels = [1, 2, 3] as const;
  const since = new Date(Date.now() - LOOKBACK_DAYS * DAY_MS);
  const rows = await ctx.trx
    .selectFrom('ludy_kernel.mail_message as m')
    .select(['m.source', 'm.source_id', 'm.created_at'])
    .where('m.org_id', '=', ctx.orgId)
    .where('m.source', 'in', levels.map((level) => paymentReminderSource(level, legalEntityId)))
    .where('m.status', 'in', [...REMINDED_STATES])
    .where('m.created_at', '>', since)
    .orderBy('m.created_at', 'desc')
    .limit(MAIL_ROWS)
    .execute();

  const partiesByToken = new Map<string, Set<string>>();
  for (const row of rows) {
    const level = levels.find((l) => paymentReminderSource(l, legalEntityId) === row.source);
    if (!level || !row.source_id) continue;
    const made = new Date(row.created_at);
    for (const shift of [0, -1, 1]) {
      const day = vietnamDay(new Date(made.getTime() + shift * DAY_MS));
      const memo = reminderMemo({ orgId: ctx.orgId, legalEntityId, partyId: row.source_id, level, day });
      if (!allTokens.has(memo)) continue;
      let set = partiesByToken.get(memo);
      if (!set) {
        set = new Set();
        partiesByToken.set(memo, set);
      }
      set.add(row.source_id);
    }
  }

  for (const line of lines) {
    const tokens = tokensByLine.get(line.id) ?? [];
    if (tokens.length === 0) {
      out.set(line.id, []);
      continue;
    }
    const matched = new Set<string>();
    for (const token of tokens) {
      const hit = partiesByToken.get(token);
      if (hit) {
        for (const partyId of hit) matched.add(partyId);
      }
    }
    out.set(line.id, [...matched]);
  }
  return out;
}
