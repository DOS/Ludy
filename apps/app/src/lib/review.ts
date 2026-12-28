// Reviewing the AI Inbox quickly (issue #315): bulk approval in batches the server accepts, and keyboard shortcuts on
// a proposal. The server decides every approval; these only shape the requests and the keys.

import { z } from 'zod';
import { ADS_PROPOSAL_KIND_PREFIX, ADVANCE_REFUND_KIND, ADVANCE_REQUEST_KIND, EINVOICE_ISSUE_KIND, EXPENSE_CLAIM_KIND, FINANCE_EINVOICE_DRAFT_CREATE_KIND, FINANCE_PAYMENT_REMINDER_SEND_KIND, PROPOSAL_APPROVE_PERMISSION, isEngageCardKind, isEngageProposalKind, zId, type ConfidenceTier } from '@ludy/kernel-contract';
import { readSearch, type Defined } from './search.ts';

// A request to open the way to spend on an ad platform (ADR-0043 point 1, #2294): the org switch, an account's flag, a cap set
// or raised, launches opened again. It posts nothing to the books, so it has no invoice, no checks and no "matched" badge.
// The ads kinds an AI coworker asks for (stopping a launch, pausing, archiving, a lower budget, a shorter schedule; E4 #3863) are the Engage card's, not this one's.
export const isAdsProposalKind = (kind: string): boolean => kind.startsWith(ADS_PROPOSAL_KIND_PREFIX) && !isEngageProposalKind(kind);

// What an AI coworker asks for in an Engage line (a reply, a quote, a booking change, a post, an ad that only stops or reduces spend; E4 #3863): approved one at a time, on its own page, where the text and the
// asker are shown as the AI's. It posts nothing to the books, so it has no invoice, no checks and no "matched" badge.
export const isEngageKind = isEngageCardKind;

// A request to issue a sales e-invoice (ADR-0044 point 3, #2502): it posts nothing to the books and is approved one at a time, never in a batch.
export const isEInvoiceIssueKind = (kind: string): boolean => kind === EINVOICE_ISSUE_KIND;

// The Inbox tabs, by proposal status; pending is the default. Expired proposals (#876) waited past the org's expiry;
// their author may ask for them again.
export const INBOX_TABS = ['pending', 'executed', 'rejected', 'expired'] as const;
export type InboxTab = (typeof INBOX_TABS)[number];

// ?status= of the Inbox (#1513): the tab, left out for the pending proposals. ?flow= filters by Ludy Flows source_flow_id or 'any' (#13542).
const zInboxSearch = z.object({
  status: z.enum(INBOX_TABS).optional().catch(undefined),
  flow: z.union([z.literal('any'), zId]).optional().catch(undefined),
});
export type InboxSearch = Defined<z.output<typeof zInboxSearch>>;
export const parseInboxSearch = (search: Record<string, unknown>): InboxSearch => readSearch(zInboxSearch, search);

// The most proposals one bulk approval takes (kernel.proposal.approve_many). A larger selection goes in several
// batches, each checked against the same step-up freshness rule (P11) when it arrives.
export const BULK_LIMIT = 50;

export function chunks<T>(items: readonly T[], size: number = BULK_LIMIT): T[][] {
  // A size below 1 (or a fraction, or NaN) would never advance the loop.
  if (!Number.isInteger(size) || size < 1) throw new RangeError(`chunk size must be a positive integer, got ${size}`);
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

// Whether a list row can be selected for bulk approval: a pending proposal that is not a reversal, with no failed check
// and no duplicate warning. That takes purchases and sales read from invoices and cash and bank vouchers (#327; they
// carry no checks and no duplicate, and are approved as shown, as one by one). A failed check needs the approver to
// confirm the original document one by one (acceptFailedChecks), which a bulk approval never does; a possible duplicate
// and a reversal (it voids a posted document) are reviewed one by one too. The server still decides each item
// (four-eyes, eligibility, revision, the voucher's own rules) and refuses what it would refuse alone. A request to open the
// way to spend on an ad platform (#2294) is read on its own page, where the change is stated and a fresh second factor asked
// for: it is never approved in a batch.
export function bulkSelectable(
  item: { status: string; failedChecks: number; kind: string; duplicateOf: string | null; unclassifiedLines?: number; anomalyChecks?: number | undefined; costObjects?: readonly unknown[] | undefined },
  reversalKind: string,
): boolean {
  return item.status === 'pending' && bulkExclusion(item, reversalKind) === null;
}

// Why a pending row is left out of the bulk approval (#3598), in the order a person fixes them: null when it can be
// approved in bulk. The Inbox says the reason on the row, so "Chọn tất cả (6)" with seven rows never leaves the seventh
// unexplained. The same rules as bulkSelectable above, which is built on this.
export type BulkExclusion = 'own_page' | 'checks' | 'duplicate' | 'reversal' | 'account' | 'anomaly' | 'cost_objects';

// The most cost tags a row spells out (#13204). A proposal with more is approved on its own page, where every line shows its tag, so a
// bulk approval never covers a tag the row did not show.
export const ROW_COST_OBJECTS_MAX = 3;
// Flow finance proposals rendered via EngageProposalCard that remain batch-eligible (not in SINGLE_APPROVAL_COMMANDS, #13534).
const BATCH_ELIGIBLE_CARD_KINDS = new Set<string>([
  FINANCE_EINVOICE_DRAFT_CREATE_KIND,
  FINANCE_PAYMENT_REMINDER_SEND_KIND,
]);

export function bulkExclusion(
  item: { failedChecks: number; kind: string; duplicateOf: string | null; unclassifiedLines?: number; anomalyChecks?: number | undefined; costObjects?: readonly unknown[] | undefined },
  reversalKind: string,
): BulkExclusion | null {
  if (
    isAdsProposalKind(item.kind) ||
    isEInvoiceIssueKind(item.kind) ||
    (isEngageKind(item.kind) && !BATCH_ELIGIBLE_CARD_KINDS.has(item.kind)) ||
    item.kind === ADVANCE_REQUEST_KIND ||
    item.kind === ADVANCE_REFUND_KIND ||
    item.kind === EXPENSE_CLAIM_KIND
  ) {
    return 'own_page';
  }
  if (item.failedChecks > 0) return 'checks';
  if (item.duplicateOf !== null) return 'duplicate';
  if (item.kind === reversalKind) return 'reversal';
  // A line no rule matched (#2091) has no account to approve: it is classified on the proposal's own page first.
  if ((item.unclassifiedLines ?? 0) > 0) return 'account';
  if ((item.anomalyChecks ?? 0) > 0) return 'anomaly';
  if ((item.costObjects?.length ?? 0) > ROW_COST_OBJECTS_MAX) return 'cost_objects';
  return null;
}

// The files of the "Tệp mới nhận" row that still need a look (#3598): one being read or one that failed. A file read into
// a proposal is the proposal's row below, so it is not listed twice.
export function filesNeedingAttention<T extends { status: string }>(files: readonly T[]): T[] {
  return files.filter((file) => file.status === 'processing' || file.status === 'failed');
}

// Whether every row of a list carries the unverified-signature chip (#3598): then the red says nothing, and the list
// states it once instead. One row alone keeps its own chip.
export function allSignaturesUnverified(items: ReadonlyArray<{ signatureStatus: string | null }>): boolean {
  return items.length > 1 && items.every((item) => item.signatureStatus === 'unverified');
}

// The "Chưa phân loại" filter of the Inbox (#2091): the proposals with at least one invoice line no rule matched, and how
// many there are among `items`. The server counts the lines (kernel.inbox.list); these only narrow the page it returned.
export function hasUnclassifiedLines(item: { unclassifiedLines?: number }): boolean {
  return (item.unclassifiedLines ?? 0) > 0;
}
export function countUnclassified(items: ReadonlyArray<{ unclassifiedLines?: number }>): number {
  return items.filter(hasUnclassifiedLines).length;
}

// Deterministic 3-tier confidence triage filters and high-confidence batch selection (#8837).
// Selecting high-confidence items strictly preserves bulkSelectable, MFA step-up, and four-eyes approval.
export type ConfidenceFilter = 'all' | ConfidenceTier;

export function countByConfidenceTier(
  items: ReadonlyArray<{ confidenceTier?: ConfidenceTier | undefined }>,
): Record<ConfidenceTier, number> {
  const counts: Record<ConfidenceTier, number> = { high: 0, medium: 0, low: 0 };
  for (const item of items) {
    if (item.confidenceTier === 'high' || item.confidenceTier === 'medium' || item.confidenceTier === 'low') {
      counts[item.confidenceTier] += 1;
    }
  }
  return counts;
}

export function matchesConfidenceFilter(
  item: { confidenceTier?: ConfidenceTier | undefined },
  filter: ConfidenceFilter,
): boolean {
  if (filter === 'all') return true;
  return item.confidenceTier === filter;
}

export function highConfidenceSelectable<
  T extends {
    status: string;
    failedChecks: number;
    kind: string;
    duplicateOf: string | null;
    unclassifiedLines?: number;
    anomalyChecks?: number | undefined;
    costObjects?: readonly unknown[] | undefined;
    confidenceTier?: ConfidenceTier | undefined;
  },
>(items: readonly T[], reversalKind: string): T[] {
  return items.filter((item) => item.confidenceTier === 'high' && bulkSelectable(item, reversalKind));
}

// Ludy Flows attribution filter & batch vs single-approval bucket split (#13542, Refs #13365).
export type FlowProposalFilter = 'all' | 'any_flow' | string;

export function isFlowOriginated(item: { sourceFlowId?: string | null | undefined }): boolean {
  return typeof item.sourceFlowId === 'string' && item.sourceFlowId.length > 0;
}

export function countFlowOriginated(items: ReadonlyArray<{ sourceFlowId?: string | null | undefined }>): number {
  return items.filter(isFlowOriginated).length;
}

export function matchesFlowFilter(
  item: { sourceFlowId?: string | null | undefined },
  filter: FlowProposalFilter,
): boolean {
  if (filter === 'all') return true;
  if (filter === 'any_flow') return isFlowOriginated(item);
  return item.sourceFlowId === filter;
}

export function splitFlowApprovalBuckets<
  T extends {
    status: string;
    failedChecks: number;
    kind: string;
    duplicateOf: string | null;
    unclassifiedLines?: number;
    anomalyChecks?: number | undefined;
    costObjects?: readonly unknown[] | undefined;
    sourceFlowId?: string | null | undefined;
  },
>(items: readonly T[], reversalKind: string): { batchEligible: T[]; singleOnly: T[] } {
  const batchEligible: T[] = [];
  const singleOnly: T[] = [];
  for (const item of items) {
    if (bulkSelectable(item, reversalKind)) batchEligible.push(item);
    else singleOnly.push(item);
  }
  return { batchEligible, singleOnly };
}

// Whether a list row shows the "matched" success badge: only when invoice checks ran and none failed or warned. A
// reversal and a voucher carry no checks, and an agent's proposal that no extraction read (#435) ran none either, so
// "matched" would claim a verification that never happened. A posting a reversal voided (#2054) is no longer in the books:
// its row says so, and no success badge sits beside it. A request to open the way to spend (#2294) ran no check either.
export function showMatched(
  item: { kind: string; failedChecks: number; warnChecks: number; duplicateOf: string | null; requestedByAgent: unknown; extracted: boolean; voided?: boolean },
  // The kinds approved as shown, with no checks: a reversal, a cash or bank voucher, a general journal voucher (#888).
  ...plainKinds: string[]
): boolean {
  if (plainKinds.includes(item.kind) || isAdsProposalKind(item.kind) || isEInvoiceIssueKind(item.kind) || isEngageKind(item.kind)) return false;
  if (item.voided) return false;
  if (item.requestedByAgent && !item.extracted) return false;
  return item.failedChecks === 0 && item.warnChecks === 0 && !item.duplicateOf;
}

// Who may approve proposals (kernel.proposal.approve and approve_many): owners and admins, and a member holding the
// approval permission through an org-wide role assignment (a chief accountant, #1279). The kernel checks again.
export function canApproveProposals(role: string | null | undefined, permissions: readonly string[] = []): boolean {
  return role === 'owner' || role === 'admin' || (role != null && permissions.includes(PROPOSAL_APPROVE_PERMISSION));
}

export interface BulkItem {
  id: string;
  revision: number;
  // The approver confirmed this revision of an invoice whose digital signature is unverified (#674).
  acceptUnverifiedSignature?: true;
}

// One request of a bulk approval. Its idempotency key is fixed when the batches are planned, so a retry (after a
// step-up, or after a lost answer) repeats the same request and never approves twice.
export interface BulkBatch {
  items: BulkItem[];
  idempotencyKey: string;
}

export type BulkResult =
  | { id: string; outcome: 'approved' }
  | { id: string; outcome: 'refused'; code: string; rule: string | null };

export function planBatches(items: readonly BulkItem[], newKey: () => string = () => crypto.randomUUID()): BulkBatch[] {
  return chunks(items).map((batch) => ({ items: batch, idempotencyKey: newKey() }));
}

export interface BulkProgress {
  // Every batch's results so far, in order.
  results: BulkResult[];
  // The batch to send next: batches.length when all were sent.
  next: number;
  // Why the batch at `next` was not done (a stale step-up, a network failure), or null.
  error: unknown;
}

// Sends the batches from `progress.next` on, one at a time, and stops at the first that fails: the caller asks for a
// fresh step-up (or offers a retry) and resumes from there with the same batches.
export async function sendBatches(
  batches: readonly BulkBatch[],
  progress: Pick<BulkProgress, 'results' | 'next'>,
  send: (batch: BulkBatch) => Promise<{ results: BulkResult[] }>,
  onBatch?: (progress: BulkProgress) => void,
): Promise<BulkProgress> {
  let results = progress.results;
  for (let next = progress.next; next < batches.length; next += 1) {
    try {
      const answer = await send(batches[next] as BulkBatch);
      results = [...results, ...answer.results];
      onBatch?.({ results, next: next + 1, error: null });
    } catch (error) {
      return { results, next, error: error ?? new Error('bulk approval failed') };
    }
  }
  return { results, next: batches.length, error: null };
}

// reject: R, which on a Social post opens the request for changes with its reason (#1221).
export type ReviewAction = 'next' | 'previous' | 'approve' | 'edit' | 'reject';

const KEYS: Readonly<Record<string, ReviewAction>> = { j: 'next', n: 'next', k: 'previous', p: 'previous', a: 'approve', e: 'edit', r: 'reject' };

interface KeyLike {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  repeat?: boolean;
  defaultPrevented?: boolean;
  isComposing?: boolean;
  target: EventTarget | null;
}

function editable(target: EventTarget | null): boolean {
  const el = target as { tagName?: string; isContentEditable?: boolean } | null;
  if (!el) return false;
  const tag = el.tagName?.toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable === true) return true;
  // A key pressed in an open dialog, list box or menu belongs to it, not to the page behind.
  const closest = (target as { closest?: (selector: string) => unknown }).closest;
  return typeof closest === 'function' && closest.call(target, 'dialog[open], [role="dialog"], [role="listbox"], [role="menu"], [role="combobox"]') != null;
}

// The review action a key press asks for: J or N the next pending item, K or P the previous one, A approve, E edit, R
// reject or ask for changes. Never while typing in a field, with a modifier (browser and system shortcuts), or for a
// held-down key. A page acts only on the actions it has a handler for.
export function reviewShortcut(event: KeyLike): ReviewAction | null {
  if (event.ctrlKey || event.metaKey || event.altKey || event.repeat || event.defaultPrevented || event.isComposing) return null;
  if (editable(event.target)) return null;
  return Object.hasOwn(KEYS, event.key.toLowerCase()) ? (KEYS[event.key.toLowerCase()] as ReviewAction) : null;
}

// Where the focus goes in a list of `length` items when J or K moves it by `step` from `current` (-1: nothing of the
// list has the focus yet), stopping at either end (#1405): the first or the last item from outside the list, null for
// an empty list.
export function steppedIndex(current: number, length: number, step: 1 | -1): number | null {
  if (length === 0) return null;
  if (current < 0) return step === 1 ? 0 : length - 1;
  return Math.min(length - 1, Math.max(0, current + step));
}

// The pending proposal after `current` in the list order, or the first other one when `current` is not in the list
// (it was just decided); null when none is left.
export function nextPendingId(items: ReadonlyArray<{ id: string }>, current: string): string | null {
  const at = items.findIndex((i) => i.id === current);
  if (at === -1) return items[0]?.id ?? null;
  return items[at + 1]?.id ?? null;
}

// The item to open after deciding `current`, from the list as the reviewer saw it (`before`) and as it is now
// (`after`): the first one that followed `current` and still waits, else the first one still waiting (one placed above
// it, or one that came in meanwhile); null when none is left. The list is newest change first, so a decided item that
// still waits for someone else moves to the top: following the old order keeps the reviewer moving down the list.
export function nextAfterDecision(before: ReadonlyArray<{ id: string }>, after: ReadonlyArray<{ id: string }>, current: string): string | null {
  const left = new Set(after.map((i) => i.id).filter((id) => id !== current));
  const at = before.findIndex((i) => i.id === current);
  for (const item of before.slice(at + 1)) if (left.has(item.id)) return item.id;
  return after.find((i) => left.has(i.id))?.id ?? null;
}

// The pending proposal before `current` in the list order; null when `current` is the first or not in the list.
export function previousPendingId(items: ReadonlyArray<{ id: string }>, current: string): string | null {
  const at = items.findIndex((i) => i.id === current);
  return at > 0 ? (items[at - 1]?.id ?? null) : null;
}

// The name a proposal goes by in lists: the other party (the buyer on a sale, the seller otherwise), or its title.
export function proposalName(item: { direction: string | null; sellerName: string | null; buyerName: string | null; title: string }): string {
  return (item.direction === 'sale' ? item.buyerName : item.sellerName) || item.title;
}

// The checks in the order a reviewer needs them (DESIGN.md §5.1, #1409): failed first, then warnings, then passes,
// each group in its stored order.
const CONCERN: Readonly<Record<string, number>> = { fail: 0, warn: 1, pass: 2 };
export function checksByConcern<T extends { status: string }>(checks: readonly T[]): T[] {
  return checks
    .map((check, at) => ({ check, at }))
    .sort((a, b) => (CONCERN[a.check.status] ?? 3) - (CONCERN[b.check.status] ?? 3) || a.at - b.at)
    .map(({ check }) => check);
}

