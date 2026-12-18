// SPDX-License-Identifier: AGPL-3.0-only
// eSign Slice 77 (#8472): pure closed-contract recovery queue for the Closed tab. Lists declined, expired and voided
// contracts from the last 30 or 90 days, grouped by reason and newest first, with the counterparty and the offered
// value. Money stays a decimal string, totalled per currency with Decimal and never summed across currencies;
// a missing value is left out of totals, never counted as zero. The re-engage texts are copy-only: a person edits,
// pastes and sends them on Zalo; nothing is sent here. AI drafts are tainted and only ever shown for editing.
import {
  buildDefaultSignPricingTableSelection,
  evaluateSignPricingTable,
  parseSignPricingTableComputed,
  zSignPricingTableConfig,
} from '@ludy/kernel-contract';
import { Decimal } from '@ludy/l10n-vn';
import type { RenewalCurrencyTotal } from './sign-renewal-calendar.ts';
import { sumTeamDigestByCurrency, vnYmdFromIso } from './sign-team-digest.ts';
import { isConfidentialSignSourceKind } from './sign-zalo-handoff.ts';

export type ClosedRecoveryLocale = 'vi' | 'en';

/** Group order on screen: declined first (a reason to answer), then expired, then voided. */
export const CLOSED_RECOVERY_REASONS = ['declined', 'expired', 'voided'] as const;
export type ClosedRecoveryReason = (typeof CLOSED_RECOVERY_REASONS)[number];

export const CLOSED_RECOVERY_WINDOWS = [30, 90] as const;
export type ClosedRecoveryWindowDays = (typeof CLOSED_RECOVERY_WINDOWS)[number];

/** Rows read per status list (the list API caps a page at 100). */
export const CLOSED_RECOVERY_SOURCE_LIMIT = 100;
/** Rows shown per group before "show more"; only shown rows trigger the extra per-row reads. */
export const CLOSED_RECOVERY_PAGE_SIZE = 5;
/** The signer's decline reason is quoted in the draft up to this many characters. */
export const CLOSED_RECOVERY_REASON_MAX = 300;

const MS_PER_DAY = 86_400_000;

type DecimalValue = InstanceType<typeof Decimal>;

/** The list fields this queue needs (a subset of the envelope list summary). */
export interface ClosedRecoveryEnvelope {
  id: string;
  title: string;
  status: string;
  sourceKind: string;
  updatedAt: string;
  declinedAt?: string | null | undefined;
  voidedAt: string | null;
  expiredAt: string | null;
  recipients?:
    | readonly { displayName: string; status: string; signerRole: string; signedAt?: string | null | undefined }[]
    | undefined;
}

/** What the bounded per-row envelope detail read adds for a shown row. */
export interface ClosedRecoveryDetail {
  /** Envelope `declinedAt` from the detail read (shown as the decline date once loaded). */
  declinedAt?: string | null | undefined;
  /** Name of the signer who declined. */
  declinerName?: string | null | undefined;
  /** The decline reason the signer typed (their own words, shown and quoted back to them). */
  declineReason?: string | null | undefined;
  /** The offered value (pricing table total, else the deposit) as a decimal string, or null. */
  offeredValue?: string | null | undefined;
  /** Where the offered value came from: a pricing table total, or only the deposit (#8489). */
  offeredSource?: ClosedRecoveryAmountSource | null | undefined;
  currency?: string | null | undefined;
}

/** Where a row's value came from; a deposit understates the contract, so the row says "deposit" (#8489). */
export type ClosedRecoveryAmountSource = 'pricing' | 'deposit';

/** The envelope detail fields the recovery queue reads (a subset of the detail read). */
export interface ClosedRecoveryDetailSource {
  envelope: { declinedAt?: string | null | undefined };
  signers: readonly { name: string; status: string; declineReason?: string | null | undefined }[];
  fields?: readonly { fieldType: string; valueText: string | null; options?: unknown }[] | undefined;
  deposit?: { amount: string | null; currency: string } | null | undefined;
}

export interface ClosedRecoveryRow {
  envelopeId: string;
  title: string;
  reason: ClosedRecoveryReason;
  sourceKind: string;
  /** ISO timestamp the contract closed (see `closedAtOf`). */
  closedAt: string;
  /** `YYYY-MM-DD` in Vietnam time of `closedAt` (window and order). */
  closedYmd: string;
  /** `YYYY-MM-DD` shown on the row: the signer's decline date once the detail loaded, else `closedYmd`. */
  displayYmd: string;
  /** Person to greet and the counterparty shown (decliner, else the first signer still to sign), or empty. */
  contactName: string;
  declineReason: string | null;
  /** Offered value as a canonical decimal string, or null when the contract carries none. */
  amount: string | null;
  /** Where `amount` came from, or null when there is none. */
  amountSource: ClosedRecoveryAmountSource | null;
  currency: string;
}

export interface ClosedRecoveryGroup {
  reason: ClosedRecoveryReason;
  rows: ClosedRecoveryRow[];
}

export interface ClosedRecoveryQueue {
  windowDays: ClosedRecoveryWindowDays;
  groups: ClosedRecoveryGroup[];
  rowCount: number;
}

export interface ClosedRecoveryTotals {
  totals: RenewalCurrencyTotal[];
  /** Rows without a confirmed value (left out of totals, never counted as zero). */
  missingAmountCount: number;
}

export interface BuildClosedRecoveryQueueInput {
  declined?: readonly ClosedRecoveryEnvelope[] | null | undefined;
  expired?: readonly ClosedRecoveryEnvelope[] | null | undefined;
  voided?: readonly ClosedRecoveryEnvelope[] | null | undefined;
  nowMs: number;
  windowDays: ClosedRecoveryWindowDays;
  details?: Readonly<Record<string, ClosedRecoveryDetail | undefined>> | undefined;
}

function isReason(status: string): status is ClosedRecoveryReason {
  return (CLOSED_RECOVERY_REASONS as readonly string[]).includes(status);
}

function validIso(raw: string | null | undefined): string | null {
  if (!raw) return null;
  return Number.isFinite(Date.parse(raw)) ? raw : null;
}

/**
 * When the contract closed: `voidedAt` for voided, `expiredAt` for expired, and `declinedAt` for declined (falling back
 * to `updatedAt` when missing); the window and the order use these list dates only, so a row never moves when its
 * detail loads.
 */
export function closedAtOf(envelope: ClosedRecoveryEnvelope): string | null {
  if (envelope.status === 'voided') return validIso(envelope.voidedAt) ?? validIso(envelope.updatedAt);
  if (envelope.status === 'expired') return validIso(envelope.expiredAt) ?? validIso(envelope.updatedAt);
  if (envelope.status === 'declined') return validIso(envelope.declinedAt) ?? validIso(envelope.updatedAt);
  return validIso(envelope.updatedAt);
}

/** Whether an ISO time falls within the last `windowDays` days of `nowMs` (a little clock skew ahead allowed). */
export function isWithinRecoveryWindow(iso: string, nowMs: number, windowDays: number): boolean {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return false;
  return ms >= nowMs - windowDays * MS_PER_DAY && ms <= nowMs + MS_PER_DAY;
}

function cleanText(raw: string | null | undefined): string {
  return raw?.trim() ?? '';
}

function normalizeCurrency(raw: string | null | undefined): string {
  return raw?.trim().toUpperCase() || 'VND';
}

function canonicalAmount(raw: string | null | undefined, currency: string): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const dec = new Decimal(trimmed);
    if (!dec.isFinite()) return null;
    if (currency === 'VND' && dec.isInteger()) return dec.toFixed(0);
    if (currency !== 'VND' && dec.decimalPlaces() <= 2) return dec.toFixed(2);
    return dec.toFixed();
  } catch {
    return null;
  }
}

/** The person to greet: who declined, else the first signer who has not signed, else the first recipient. */
export function pickRecoveryContact(envelope: ClosedRecoveryEnvelope): string {
  const recipients = envelope.recipients ?? [];
  const named = recipients.filter((r) => cleanText(r.displayName).length > 0);
  const declined = named.find((r) => r.status === 'declined');
  if (envelope.status === 'declined' && declined) return cleanText(declined.displayName);
  const unsigned = named.find((r) => r.signerRole === 'signer' && r.status !== 'signed');
  if (unsigned) return cleanText(unsigned.displayName);
  const signer = named.find((r) => r.signerRole === 'signer');
  return cleanText((signer ?? named[0])?.displayName);
}

function rowOf(
  envelope: ClosedRecoveryEnvelope,
  closedAt: string,
  detail: ClosedRecoveryDetail | undefined,
): ClosedRecoveryRow | null {
  if (!isReason(envelope.status)) return null;
  const contactName = cleanText(detail?.declinerName) || pickRecoveryContact(envelope);
  const currency = normalizeCurrency(detail?.currency);
  const reasonText = cleanText(detail?.declineReason);
  const closedYmd = vnYmdFromIso(closedAt) ?? closedAt.slice(0, 10);
  const declinedYmd = envelope.status === 'declined' ? vnYmdFromIso(validIso(detail?.declinedAt)) : null;
  const amount = canonicalAmount(detail?.offeredValue, currency);
  const source = detail?.offeredSource;
  return {
    envelopeId: envelope.id,
    title: cleanText(envelope.title),
    reason: envelope.status,
    sourceKind: envelope.sourceKind,
    closedAt,
    closedYmd,
    displayYmd: declinedYmd ?? closedYmd,
    contactName,
    declineReason:
      envelope.status === 'declined' && reasonText ? reasonText.slice(0, CLOSED_RECOVERY_REASON_MAX) : null,
    amount,
    amountSource: amount === null ? null : source === 'deposit' ? 'deposit' : source === 'pricing' ? 'pricing' : null,
    currency,
  };
}

/**
 * Builds the queue: each status list filtered to its own status, deduplicated, confidential sources (HR contracts,
 * meeting minutes) left out, kept within the window, grouped by reason and newest first.
 */
export function buildClosedRecoveryQueue(input: BuildClosedRecoveryQueueInput): ClosedRecoveryQueue {
  const seen = new Set<string>();
  const byReason: Record<ClosedRecoveryReason, ClosedRecoveryRow[]> = { declined: [], expired: [], voided: [] };
  const sources: Record<ClosedRecoveryReason, readonly ClosedRecoveryEnvelope[]> = {
    declined: input.declined ?? [],
    expired: input.expired ?? [],
    voided: input.voided ?? [],
  };
  for (const reason of CLOSED_RECOVERY_REASONS) {
    for (const envelope of sources[reason]) {
      if (envelope.status !== reason || seen.has(envelope.id)) continue;
      if (isConfidentialSignSourceKind(envelope.sourceKind)) continue;
      const closedAt = closedAtOf(envelope);
      if (!closedAt || !isWithinRecoveryWindow(closedAt, input.nowMs, input.windowDays)) continue;
      const row = rowOf(envelope, closedAt, input.details?.[envelope.id]);
      if (!row) continue;
      seen.add(envelope.id);
      byReason[reason].push(row);
    }
  }
  const groups = CLOSED_RECOVERY_REASONS.map((reason) => ({
    reason,
    rows: byReason[reason].sort((a, b) => {
      const diff = Date.parse(b.closedAt) - Date.parse(a.closedAt);
      return diff !== 0 ? diff : a.envelopeId.localeCompare(b.envelopeId);
    }),
  }));
  return { windowDays: input.windowDays, groups, rowCount: groups.reduce((sum, g) => sum + g.rows.length, 0) };
}

function positiveDecimal(raw: string | null | undefined): DecimalValue | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const dec = new Decimal(trimmed);
    return dec.isFinite() && dec.greaterThan(0) ? dec : null;
  } catch {
    return null;
  }
}

/** A pricing table's total: the signer's computed choice, else the default package of its configuration. */
function pricingTableTotal(field: { valueText: string | null; options?: unknown }): DecimalValue | null {
  const computed = parseSignPricingTableComputed(field.valueText);
  if (computed) return positiveDecimal(computed.grandTotal);
  const config = zSignPricingTableConfig.safeParse(field.options);
  if (!config.success) return null;
  const pkg = config.data.packages.find((p) => p.defaultSelected) ?? config.data.packages[0];
  if (!pkg) return null;
  const fallbackSelection = buildDefaultSignPricingTableSelection(config.data) ?? { packageId: pkg.id, addons: {} };
  const evaluated = evaluateSignPricingTable(config.data, fallbackSelection, Decimal);
  return evaluated.ok ? positiveDecimal(evaluated.result.grandTotal) : null;
}

/**
 * Reads what a row needs from the envelope detail: who declined, their reason and date, and the offered value. A
 * closed contract never has an obligation record (that needs a completed one), so the value follows the pipeline
 * pulse precedent: the largest pricing table total, else the fixed deposit amount, in VND.
 */
export function closedRecoveryDetailFromEnvelope(source: ClosedRecoveryDetailSource): ClosedRecoveryDetail {
  const decliner = source.signers.find((signer) => signer.status === 'declined');
  let offered: DecimalValue | null = null;
  for (const field of source.fields ?? []) {
    if (field.fieldType !== 'pricing_table') continue;
    const total = pricingTableTotal(field);
    if (total && (!offered || total.greaterThan(offered))) offered = total;
  }
  let currency = 'VND';
  let offeredSource: ClosedRecoveryAmountSource | null = offered ? 'pricing' : null;
  if (!offered && source.deposit) {
    offered = positiveDecimal(source.deposit.amount);
    currency = normalizeCurrency(source.deposit.currency);
    offeredSource = offered ? 'deposit' : null;
  }
  return {
    declinedAt: source.envelope.declinedAt ?? null,
    declinerName: decliner?.name ?? null,
    declineReason: decliner?.declineReason ?? null,
    offeredValue: offered ? offered.toFixed() : null,
    offeredSource,
    currency,
  };
}

/** Per-currency totals of the given rows with Decimal (VND first); rows without a value are counted apart. */
export function closedRecoveryTotals(rows: readonly ClosedRecoveryRow[]): ClosedRecoveryTotals {
  return {
    totals: sumTeamDigestByCurrency(rows.map((row) => ({ amount: row.amount, currency: row.currency }))),
    missingAmountCount: rows.filter((row) => row.amount === null).length,
  };
}

/** True when a status list was cut off (more rows than one page), so older closed contracts may be missing. */
export function closedRecoveryTruncated(
  pages: readonly ({ items: readonly unknown[]; totalCount?: number | undefined; hasMore?: boolean | undefined } | null | undefined)[],
): boolean {
  return pages.some(
    (page) =>
      page !== null &&
      page !== undefined &&
      (page.hasMore === true || (typeof page.totalCount === 'number' && page.totalCount > page.items.length)),
  );
}

/** Vy tone per reason: formal after a decline or a cancellation, friendly for a contract that simply ran out. */
export function closedRecoveryTone(reason: ClosedRecoveryReason): 'formal' | 'friendly' {
  return reason === 'expired' ? 'friendly' : 'formal';
}

/** The reason-specific paragraph (no greeting or sign-off), deterministic. */
export function closedRecoveryReasonNote(row: ClosedRecoveryRow, locale: ClosedRecoveryLocale): string {
  const title = row.title || (locale === 'en' ? 'the contract' : 'hợp đồng');
  if (locale === 'en') {
    if (row.reason === 'declined') {
      return row.declineReason
        ? `Thank you for taking the time to review "${title}". We have noted your feedback: "${row.declineReason}". We will adjust the contract and send you a new version to review.`
        : `Thank you for taking the time to review "${title}". If you let us know what did not work for you, we will adjust it and send a new version.`;
    }
    if (row.reason === 'expired') {
      return `The signing period for "${title}" ended before it was completed. If you are still interested, we can send you a new version to sign.`;
    }
    return `The contract "${title}" was cancelled earlier. We would like to send you a new, better fitting version for your review.`;
  }
  if (row.reason === 'declined') {
    return row.declineReason
      ? `Cảm ơn anh/chị đã dành thời gian xem hợp đồng "${title}". Bên em đã ghi nhận góp ý: "${row.declineReason}". Bên em sẽ điều chỉnh cho phù hợp và gửi lại bản mới để anh/chị xem.`
      : `Cảm ơn anh/chị đã dành thời gian xem hợp đồng "${title}". Nếu anh/chị cho bên em biết điểm nào chưa phù hợp, bên em sẽ điều chỉnh và gửi lại bản mới.`;
  }
  if (row.reason === 'expired') {
    return `Hợp đồng "${title}" đã hết hạn ký trước khi hoàn tất. Nếu anh/chị vẫn quan tâm, bên em xin gửi lại bản mới để anh/chị ký thuận tiện hơn.`;
  }
  return `Hợp đồng "${title}" trước đây đã được hủy. Bên em muốn gửi lại một bản mới phù hợp hơn, anh/chị xem giúp bên em nhé.`;
}

/** The deterministic re-engage message for a row (works with AI off): greeting, reason paragraph, sign-off. */
export function buildClosedRecoveryMessage(row: ClosedRecoveryRow, locale: ClosedRecoveryLocale): string {
  const greeting =
    locale === 'en'
      ? row.contactName
        ? `Hi ${row.contactName},`
        : 'Hello,'
      : row.contactName
        ? `Chào ${row.contactName},`
        : 'Chào anh/chị,';
  const signOff = locale === 'en' ? 'Please reply whenever convenient. Thank you!' : 'Anh/chị phản hồi giúp bên em khi tiện nhé. Em cảm ơn!';
  return `${greeting}\n${closedRecoveryReasonNote(row, locale)}\n${signOff}`;
}

// The invite draft is written for an email that carries a signing button; a copied Zalo message has none, so any
// sentence pointing at a link or button is dropped (removal only, the person still reviews the rest). A call to
// action with no link word ("nhấn vào đây để ký", "click here") points at the same missing button (#8489).
const LINK_SENTENCE_RE = /liên kết|đường link|đường dẫn|\blink\b|\bnút\b|\bbutton\b|\bURL\b/iu;
const CTA_SENTENCE_RES: readonly RegExp[] = [
  /(?<!\p{L})(?:nhấn|bấm|nhấp|chạm|ấn)\s+(?:vào\s+|chọn\s+)?(?:đây|bên dưới|phía dưới|ở dưới)/iu,
  /\b(?:click|tap|press)\s+(?:on\s+)?(?:here|below)\b/iu,
];

function isLinkSentence(sentence: string): boolean {
  return LINK_SENTENCE_RE.test(sentence) || CTA_SENTENCE_RES.some((re) => re.test(sentence));
}

/** Drops the sentences of a Vy draft that point at a signing link or button. */
export function stripLinkSentences(text: string): string {
  return text
    .split('\n')
    .map((line) =>
      line
        .split(/(?<=[.!?])\s+/u)
        .filter((sentence) => !isLinkSentence(sentence))
        .join(' ')
        .trimEnd(),
    )
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** A row's message box: what the person typed on top of `base` (the text shown when they started), else null. */
export interface ClosedRecoveryDraft {
  base: string;
  text: string;
}

/**
 * What the message box shows (#8489): the person's edits are kept once they typed, even when the base changes under
 * them (the detail or a Vy answer arrived). `staleBase` then asks whether to replace the edits with the new text.
 * An untouched draft (text equal to its base) simply follows the new base.
 */
export function resolveRecoveryDraft(
  draft: ClosedRecoveryDraft | null,
  base: string,
): { text: string; staleBase: boolean; dirty: boolean } {
  const dirty = draft !== null && draft.text !== draft.base;
  if (!draft || !dirty) return { text: base, staleBase: false, dirty: false };
  return { text: draft.text, staleBase: draft.base !== base, dirty: true };
}

/** The document title sent to Vy: the contract as a new version, so the invitation reads as a fresh offer. */
export function closedRecoveryVyDocTitle(row: ClosedRecoveryRow, locale: ClosedRecoveryLocale): string {
  const suffix = locale === 'en' ? ' (new version)' : ' (bản mới)';
  const base = row.title || (locale === 'en' ? 'Contract' : 'Hợp đồng');
  return `${base.slice(0, 300 - suffix.length)}${suffix}`;
}

/**
 * Vy's polite invitation (the existing metered invite draft) with the deterministic reason paragraph after it, so the
 * note always fits the reason. The signer's decline reason is never sent to the model; it is added here.
 */
export function composeVyRecoveryMessage(
  vyMessage: string,
  row: ClosedRecoveryRow,
  locale: ClosedRecoveryLocale,
): string {
  const draft = stripLinkSentences(vyMessage);
  const note = closedRecoveryReasonNote(row, locale);
  return draft ? `${draft}\n\n${note}` : buildClosedRecoveryMessage(row, locale);
}
