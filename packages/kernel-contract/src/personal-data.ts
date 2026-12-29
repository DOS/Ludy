// Personal-data requests under the PDPL (issue #923): the shapes of the finder an owner or admin uses to answer a
// person's request to see their data. The kernel decides what a value matches (packages/kernel/src/personal-data.ts).
import { z } from 'zod';

export const zPersonalDataQuery = z.strictObject({
  // An email address, a phone number, or a tax code or national ID.
  value: z.string().trim().min(3).max(320),
});
export type PersonalDataQuery = z.infer<typeof zPersonalDataQuery>;

// What the personal-data finder looks for (#923, shared with conversation lookup #3669): an email address (folded to lower
// case) or 8 to 20 digits (a phone number, tax code, national ID or bank account number).
export type Probe = { kind: 'email'; email: string } | { kind: 'digits'; digits: string };

export function personalDataProbe(value: string): Probe | null {
  const trimmed = value.trim();
  if (/^[^\s@]+@[^\s@]+$/.test(trimmed)) return { kind: 'email', email: trimmed.toLowerCase() };
  // A phone number (spaces, dots, dashes, brackets and a leading + allowed, as in "(028) 3829 1234"), a tax code (10
  // digits, or 13 with a branch suffix), a national ID (12 digits) or a bank account number (8 to 20 digits; the 6 and 7 digit
  // accounts are out of reach, as such a short value also matches amounts written with dots in free text).
  if (/^[+(\d][\d\s().-]{7,40}$/.test(trimmed)) {
    const digits = trimmed.replace(/\D/g, '');
    if (digits.length >= 8 && digits.length <= 20) return { kind: 'digits', digits };
  }
  return null;
}

// (Not the version of the ledger-account rule in finance's bank-account-rules.ts, a different key.) The learned bank-line rule that points a counterparty account number at a party (#2402, #2484) holds only a keyed hash of "<version>:<digits>". The version and the
// shape of that key live here, so the finance module that learns a rule and the erasure that removes it by the digits of a searched account number build the same key.
export const BANK_PARTY_ACCOUNT_KEY_VERSION = 1;
export const bankAccountRuleKey = (digits: string): string => `${BANK_PARTY_ACCOUNT_KEY_VERSION}:${digits}`;

export const zPersonalDataMatch = z.object({
  // schema.table.column where the value was found.
  column: z.string(),
  // What an erasure does to that column: erase, or keep (legal records, the org's own identity), with the reason.
  handling: z.enum(['erase', 'keep_legal', 'keep_org', 'keep_record']),
  reason: z.string(),
  rowId: z.string().nullable(),
  // The whole row, for the export.
  row: z.record(z.string(), z.unknown()),
});
export type PersonalDataMatch = z.infer<typeof zPersonalDataMatch>;

// How many private notes and to-dos of one author mention a value (#1678, ADR-0037): never which or their text.
export const zPrivateItemCount = z.object({ authorUserId: z.string(), notes: z.number().int(), todos: z.number().int() });

// How much text of one recorder's meetings mentions a value, among the meetings the owner cannot read (#2594, ADR-0047): counts only, never which meeting, its title
// or its text.
export const zMeetingTextCount = z.object({
  recorderUserId: z.string(),
  meetings: z.number().int(),
  lines: z.number().int(),
  results: z.number().int(),
  items: z.number().int(),
  titles: z.number().int(),
  // The recorder's own rough notes (A5, #3163) that mention the value, private to them: present only when there are some, so an answer without notes reads as it always did.
  notes: z.number().int().optional(),
});
export type MeetingTextCount = z.infer<typeof zMeetingTextCount>;

// Invoice reads that hold the value (#6389): the columns that copy an invoice's seller and buyer (the read of an uploaded invoice, the proposal raised from it, the name of its file), counted and never listed:
// a row is kept by law (keep_legal) when its invoice is posted or its original file is under an evidence hold, and kept as a record otherwise. Counts and a reason only, never a value.
export const zPersonalDataReadCount = z.object({
  column: z.string(),
  handling: z.enum(['keep_legal', 'keep_record']),
  rows: z.number().int(),
  reason: z.string(),
});
export type PersonalDataReadCount = z.infer<typeof zPersonalDataReadCount>;

export const zPersonalDataResult = z.object({
  kind: z.enum(['email', 'digits']),
  matches: z.array(zPersonalDataMatch),
  // Private notes and to-dos that mention the value (#1678, ADR-0037): how many each author has, never which or their
  // text, so the owner can tell the authors before an erasure. Owners only: null for an admin.
  privateItems: z.array(zPrivateItemCount).nullable(),
  // Meeting text that mentions the value in meetings the owner cannot read, per recorder (#2594): never which or its text. Owners only: null for an admin.
  meetingText: z.array(zMeetingTextCount).nullable(),
  // The meeting text could not be searched in time (the org holds too much of it for one search): the other rows are still here (#2594).
  meetingTextSkipped: z.boolean(),
  // Note attachments still awaiting text extraction (#5127): their extracted text could not be searched yet.
  // Present only when at least one pending attachment exists in the caller's scope (`private` is null for an admin).
  pendingNoteAttachments: z.object({ shared: z.number().int(), private: z.number().int().nullable() }).optional(),
  // Invoice reads, proposals and file names that hold the value, counted per column and handling (#6389): present only when there are some.
  documentReads: z.array(zPersonalDataReadCount).optional(),
  // The invoice reads of the organization could not be searched in time: the other rows are still here, and nothing here says the reads hold no match (#6389).
  documentReadsSkipped: z.boolean().optional(),
  // Other members' private Vy topic channels whose name holds the value (#13588): count only, never channel text or IDs.
  // Owners only; omitted when 0 or when called by an admin.
  privateVyChannels: z.number().int().positive().optional(),
  // A column had more matching rows than the finder returns.
  truncated: z.boolean(),
});
export type PersonalDataResult = z.infer<typeof zPersonalDataResult>;

// What an erasure did (#923): rows cleared per column, and what it kept with the reason (legal retention, the org's
// own identity, an append-only record). Counts only.
export const zPersonalDataErasure = z.object({
  erased: z.array(z.object({ column: z.string(), rows: z.number().int() })),
  kept: z.array(z.object({ column: z.string(), rows: z.number().int(), reason: z.string() })),
  // The rough notes (A5, #3163) the erasure changed, per recorder: counts only. Present only when some were changed.
  meetingNotes: z.array(z.object({ recorderUserId: z.string(), notes: z.number().int() })).optional(),
  // Unexpired sealed org export snapshots that still hold pre-erasure rows until they expire (#6048). Omitted when 0.
  sealedExports: z.object({ count: z.number().int().positive(), latestExpiresAt: z.string() }).optional(),
});
export type PersonalDataErasure = z.infer<typeof zPersonalDataErasure>;

// The owner's notice before an erasure (#1678, ADR-0037 section 5): the authors it told, with how many of their private
// notes and to-dos mention the value. The erasure deletes only the items a notice named.
// told: the authors a notification goes to (members now, the owner who sent it aside).
export const zPersonalDataNotice = z.object({ authors: z.array(zPrivateItemCount.extend({ meetings: z.number().int() })), told: z.number().int() });
export type PersonalDataNotice = z.infer<typeof zPersonalDataNotice>;
