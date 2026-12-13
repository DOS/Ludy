// SPDX-License-Identifier: AGPL-3.0-only
// eSign Slice 79 (#8501): pure queue of signing links about to expire. Lists sent or in progress contracts whose
// signers still have to sign and whose link expires within 72 hours (or 7 days), soonest first, one row per contract
// with its pending signers and the time left. The person extends (+3 or +7 days) or reminds per contract, or over an
// explicit selection where each contract runs its own command. The nudge texts are copy-only: a person edits, pastes
// and sends them on Zalo; nothing is sent here. AI drafts are tainted and only ever shown for editing.
import { isConfidentialSignSourceKind } from './sign-zalo-handoff.ts';

export type ExpiringLinksLocale = 'vi' | 'en';

/** Look-ahead windows in hours: 72 hours by default, 7 days as the wider option. */
export const EXPIRING_LINKS_WINDOWS = [72, 168] as const;
export type ExpiringLinksWindowHours = (typeof EXPIRING_LINKS_WINDOWS)[number];

/** One-tap extensions in days (the server adds them to the current deadline). */
export const EXPIRING_LINKS_EXTEND_DAYS = [3, 7] as const;
export type ExpiringLinksExtendDays = (typeof EXPIRING_LINKS_EXTEND_DAYS)[number];

/** Signer rows read in one signer progress page (the API caps a page at 100). */
export const EXPIRING_LINKS_SOURCE_LIMIT = 100;
/** Contracts shown before "show more"; only shown rows trigger the extra per-row detail read. */
export const EXPIRING_LINKS_PAGE_SIZE = 5;

const MS_PER_HOUR = 3_600_000;
const MS_PER_DAY = 86_400_000;
/** Vietnam has no daylight saving time, so its offset is a constant. */
const VN_OFFSET_MS = 7 * MS_PER_HOUR;

const ACTIVE_ENVELOPE_STATUSES: ReadonlySet<string> = new Set(['sent', 'in_progress']);
const PENDING_SIGNER_STATUSES: ReadonlySet<string> = new Set(['waiting', 'pending', 'viewed']);

/** The signer progress fields this queue needs (a subset of `SignSignerProgressItem`). */
export interface ExpiringSignerSource {
  signerId: string;
  envelopeId: string;
  envelopeTitle: string;
  envelopeStatus: string;
  signerName: string;
  signerStatus: string;
  signerRole: string;
  deliveryMode: string;
  hasEmail: boolean;
  expiresAt: string | null;
  lastRemindedAt?: string | null | undefined;
  createdBy?: string | null | undefined;
}

export interface ExpiringSigner {
  signerId: string;
  name: string;
  status: string;
  role: string;
  deliveryMode: string;
  hasEmail: boolean;
  lastRemindedAt: string | null;
}

export interface ExpiringEnvelopeRow {
  envelopeId: string;
  title: string;
  /** ISO time the signing links expire. */
  expiresAt: string;
  /** Milliseconds left at `nowMs` (always positive). */
  msLeft: number;
  createdBy: string | null;
  /** Signers still to sign, in the order the server listed them (by signer id within a contract). */
  signers: ExpiringSigner[];
}

export interface ExpiringLinksQueue {
  windowHours: ExpiringLinksWindowHours;
  rows: ExpiringEnvelopeRow[];
}

export interface BuildExpiringLinksQueueInput {
  items?: readonly ExpiringSignerSource[] | null | undefined;
  nowMs: number;
  windowHours: ExpiringLinksWindowHours;
}

function cleanText(raw: string | null | undefined): string {
  return raw?.trim() ?? '';
}

/** Whether an expiry falls after `nowMs` and within the next `windowHours` hours. */
export function isWithinExpiringWindow(expiresAt: string | null | undefined, nowMs: number, windowHours: number): boolean {
  if (!expiresAt) return false;
  const ms = Date.parse(expiresAt);
  if (!Number.isFinite(ms)) return false;
  return ms > nowMs && ms - nowMs <= windowHours * MS_PER_HOUR;
}

/**
 * Builds the queue: active contracts only, signers still to sign only (never signed, declined or cc), expiring within
 * the window, one row per contract with its signers deduplicated, soonest first (ties by contract id).
 */
export function buildExpiringLinksQueue(input: BuildExpiringLinksQueueInput): ExpiringLinksQueue {
  const byEnvelope = new Map<string, ExpiringEnvelopeRow>();
  for (const item of input.items ?? []) {
    if (!ACTIVE_ENVELOPE_STATUSES.has(item.envelopeStatus)) continue;
    if (!PENDING_SIGNER_STATUSES.has(item.signerStatus)) continue;
    if (item.signerRole !== 'signer' && item.signerRole !== 'approver') continue;
    if (!item.expiresAt || !isWithinExpiringWindow(item.expiresAt, input.nowMs, input.windowHours)) continue;
    let row = byEnvelope.get(item.envelopeId);
    if (!row) {
      row = {
        envelopeId: item.envelopeId,
        title: cleanText(item.envelopeTitle),
        expiresAt: item.expiresAt,
        msLeft: Date.parse(item.expiresAt) - input.nowMs,
        createdBy: item.createdBy ?? null,
        signers: [],
      };
      byEnvelope.set(item.envelopeId, row);
    }
    if (row.signers.some((signer) => signer.signerId === item.signerId)) continue;
    row.signers.push({
      signerId: item.signerId,
      name: cleanText(item.signerName),
      status: item.signerStatus,
      role: item.signerRole,
      deliveryMode: item.deliveryMode,
      hasEmail: item.hasEmail,
      lastRemindedAt: item.lastRemindedAt ?? null,
    });
  }
  const rows = [...byEnvelope.values()].sort((a, b) => {
    const diff = Date.parse(a.expiresAt) - Date.parse(b.expiresAt);
    return diff !== 0 ? diff : a.envelopeId.localeCompare(b.envelopeId);
  });
  return { windowHours: input.windowHours, rows };
}

/** True when the signer progress page or the 500-envelope active scan was cut off, so some expiring signers may be missing. */
export function expiringLinksTruncated(
  page:
    | {
        items: readonly unknown[];
        counts?: { expiring_soon?: number | undefined } | undefined;
        scanTruncated?: boolean | undefined;
      }
    | null
    | undefined,
): boolean {
  if (!page) return false;
  if (page.scanTruncated === true) return true;
  const total = page.counts?.expiring_soon;
  return typeof total === 'number' && total > page.items.length;
}

export type ExpiringTimeLeft =
  | { unit: 'lessThanHour' }
  | { unit: 'hours'; value: number }
  | { unit: 'days'; value: number };

/** Time left, rounded down: under an hour, whole hours under 48 hours, else whole days. */
export function expiringTimeLeft(msLeft: number): ExpiringTimeLeft {
  if (msLeft < MS_PER_HOUR) return { unit: 'lessThanHour' };
  if (msLeft < 48 * MS_PER_HOUR) return { unit: 'hours', value: Math.floor(msLeft / MS_PER_HOUR) };
  return { unit: 'days', value: Math.floor(msLeft / MS_PER_DAY) };
}

/** Plain text of the time left for the copy texts. */
export function formatExpiringTimeLeft(msLeft: number, locale: ExpiringLinksLocale): string {
  const left = expiringTimeLeft(msLeft);
  if (left.unit === 'lessThanHour') return locale === 'en' ? 'less than an hour' : 'chưa đến 1 giờ';
  if (left.unit === 'hours') {
    if (locale === 'en') return `about ${String(left.value)} ${left.value === 1 ? 'hour' : 'hours'}`;
    return `khoảng ${String(left.value)} giờ`;
  }
  if (locale === 'en') return `about ${String(left.value)} ${left.value === 1 ? 'day' : 'days'}`;
  return `khoảng ${String(left.value)} ngày`;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** A deadline as `HH:mm DD/MM/YYYY` in Vietnam time, or the raw text when it does not parse. */
export function formatVnDeadline(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const vn = new Date(ms + VN_OFFSET_MS);
  return `${pad2(vn.getUTCHours())}:${pad2(vn.getUTCMinutes())} ${pad2(vn.getUTCDate())}/${pad2(vn.getUTCMonth() + 1)}/${String(vn.getUTCFullYear())}`;
}

/** The deadline after an extension, as the server computes it: the later of the deadline and now, plus the days. */
export function extendedExpiryIso(expiresAt: string, addDays: number, nowMs: number): string {
  const current = Date.parse(expiresAt);
  const base = Number.isFinite(current) && current > nowMs ? current : nowMs;
  return new Date(base + addDays * MS_PER_DAY).toISOString();
}

/** Contracts whose source keeps its own block (HR contracts, meeting minutes): no Zalo text and no Vy draft. */
export function isConfidentialExpiringSource(sourceKind: string | null | undefined): boolean {
  return typeof sourceKind === 'string' && isConfidentialSignSourceKind(sourceKind);
}

export type ExpiringLinkErrorKey =
  | 'versionConflict'
  | 'notActive'
  | 'expired'
  | 'invalidExpiry'
  | 'forbidden'
  | 'rateLimited'
  | 'noPendingSigners'
  | 'notFound';

/** The server code for a Vy invite draft asked on an HR contract or meeting minutes envelope (#8552). */
export const SIGN_CONFIDENTIAL_AI_DRAFT_FORBIDDEN = 'SIGN_CONFIDENTIAL_AI_DRAFT_FORBIDDEN';

/**
 * Whether an error is the server refusing a Vy invite draft for an HR contract or meeting minutes envelope. The web
 * shows the existing confidential note (`sign.expiringLinks.confidentialNote`) for it instead of a generic error.
 */
export function isConfidentialAiDraftRefusal(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  return (err as { code?: unknown }).code === SIGN_CONFIDENTIAL_AI_DRAFT_FORBIDDEN;
}

/** Maps a server refusal of the extend or remind command to a message key; unknown errors return null. */
export function expiringLinkErrorKey(err: unknown): ExpiringLinkErrorKey | null {
  if (!err || typeof err !== 'object') return null;
  const code = (err as { code?: unknown }).code;
  switch (code) {
    case 'SIGN_VERSION_CONFLICT':
      return 'versionConflict';
    case 'SIGN_ENVELOPE_NOT_ACTIVE':
      return 'notActive';
    case 'SIGN_ENVELOPE_EXPIRED':
      return 'expired';
    case 'SIGN_INVALID_EXPIRY':
      return 'invalidExpiry';
    case 'SIGN_FORBIDDEN':
    case 'FORBIDDEN':
      return 'forbidden';
    case 'SIGN_REMIND_RATE_LIMITED':
      return 'rateLimited';
    case 'SIGN_NO_PENDING_SIGNERS':
      return 'noPendingSigners';
    case 'SIGN_ENVELOPE_NOT_FOUND':
      return 'notFound';
    default:
      return null;
  }
}

export type ExpiringAction = 'extend' | 'remind';

export type ExpiringActionOutcome = { ok: true } | { ok: false; error: unknown };

/**
 * Runs one command per contract, one after another, so a refusal on one contract never stops the others and each
 * contract gets its own result. Duplicate ids run once.
 */
export async function runPerEnvelope(
  envelopeIds: readonly string[],
  action: (envelopeId: string) => Promise<unknown>,
  onSettled?: (envelopeId: string, outcome: ExpiringActionOutcome) => void,
): Promise<Record<string, ExpiringActionOutcome>> {
  const results: Record<string, ExpiringActionOutcome> = {};
  for (const id of new Set(envelopeIds)) {
    let outcome: ExpiringActionOutcome;
    try {
      await action(id);
      outcome = { ok: true };
    } catch (error) {
      outcome = { ok: false, error };
    }
    results[id] = outcome;
    onSettled?.(id, outcome);
  }
  return results;
}

/**
 * The version an extend sends: the newer of the one the row detail read and the one an earlier extend in this panel
 * returned (a detail read can lag one extend behind). Undefined when neither is known, so the caller reads it first.
 */
export function expiringExpectedVersion(
  detailVersion: number | undefined,
  extendedVersion: number | undefined,
): number | undefined {
  const known = [detailVersion, extendedVersion].filter(
    (value): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0,
  );
  return known.length > 0 ? Math.max(...known) : undefined;
}

/** How many contract titles a batch confirmation lists before "+N more". */
export const EXPIRING_CONFIRM_TITLE_LIMIT = 5;

/**
 * The titles a batch confirmation lists: the first few selected contracts in order (an empty title gets the fallback)
 * and how many more are selected beyond them.
 */
export function expiringConfirmTitles(
  ids: readonly string[],
  titleOf: (envelopeId: string) => string | undefined,
  fallback: string,
  limit: number = EXPIRING_CONFIRM_TITLE_LIMIT,
): { items: { envelopeId: string; title: string }[]; more: number } {
  const unique = [...new Set(ids)];
  const cap = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : EXPIRING_CONFIRM_TITLE_LIMIT;
  const items = unique.slice(0, cap).map((envelopeId) => {
    const title = titleOf(envelopeId)?.trim();
    return { envelopeId, title: title ? title : fallback };
  });
  return { items, more: unique.length - items.length };
}

/** Adds or removes one contract from the explicit selection. */
export function toggleExpiringSelection(selection: ReadonlySet<string>, envelopeId: string): Set<string> {
  const next = new Set(selection);
  if (next.has(envelopeId)) next.delete(envelopeId);
  else next.add(envelopeId);
  return next;
}

/** Selects every shown contract, or clears the selection when all of them are already selected. */
export function toggleAllExpiringSelection(selection: ReadonlySet<string>, shownIds: readonly string[]): Set<string> {
  const allSelected = shownIds.length > 0 && shownIds.every((id) => selection.has(id));
  if (allSelected) {
    const next = new Set(selection);
    for (const id of shownIds) next.delete(id);
    return next;
  }
  return new Set([...selection, ...shownIds]);
}

/** The selected contracts still listed, in list order (a contract that left the list drops out of the batch). */
export function selectedExpiringIds(selection: ReadonlySet<string>, rows: readonly { envelopeId: string }[]): string[] {
  return rows.filter((row) => selection.has(row.envelopeId)).map((row) => row.envelopeId);
}

function greetingOf(name: string, locale: ExpiringLinksLocale): string {
  if (locale === 'en') return name ? `Hi ${name},` : 'Hello,';
  return name ? `Chào ${name},` : 'Chào anh/chị,';
}

/** The deadline paragraph (no greeting or sign-off), deterministic. */
export function expiringDeadlineNote(row: ExpiringEnvelopeRow, locale: ExpiringLinksLocale): string {
  const title = row.title || (locale === 'en' ? 'the contract' : 'hợp đồng');
  const deadline = formatVnDeadline(row.expiresAt);
  const left = formatExpiringTimeLeft(row.msLeft, locale);
  return locale === 'en'
    ? `Signing deadline for "${title}": ${deadline} (${left} left).`
    : `Hạn ký hợp đồng "${title}": ${deadline} (còn ${left}).`;
}

/** The deterministic nudge for one signer (works with AI off): greeting, deadline, ask, sign-off. No link inside. */
export function buildExpiringNudge(row: ExpiringEnvelopeRow, signer: ExpiringSigner, locale: ExpiringLinksLocale): string {
  const title = row.title || (locale === 'en' ? 'the contract' : 'hợp đồng');
  const deadline = formatVnDeadline(row.expiresAt);
  const left = formatExpiringTimeLeft(row.msLeft, locale);
  if (locale === 'en') {
    return [
      greetingOf(signer.name, locale),
      `The contract "${title}" can be signed until ${deadline} (${left} left). Please open the signing invitation we sent earlier and sign before then. If you need more time, let us know and we will extend it.`,
      'Thank you!',
    ].join('\n');
  }
  return [
    greetingOf(signer.name, locale),
    `Hợp đồng "${title}" sẽ hết hạn ký lúc ${deadline} (còn ${left}). Anh/chị mở lời mời ký bên em đã gửi trước đó và ký giúp bên em trước thời hạn nhé. Nếu cần thêm thời gian, anh/chị báo để bên em gia hạn.`,
    'Em cảm ơn!',
  ].join('\n');
}

// The invite draft is written for an email that carries a signing button; a copied Zalo message has none, so any
// sentence pointing at a link or button, or carrying a web address, is dropped (removal only, the person still reviews
// the rest).
const LINK_SENTENCE_RE = /liên kết|đường link|đường dẫn|\blink\b|\bnút\b|\bbutton\b|\bURL\b|https?:\/\/|www\./iu;

/** Drops the sentences of a Vy draft that point at a signing link or button. */
export function stripExpiringLinkSentences(text: string): string {
  return text
    .split('\n')
    .map((line) =>
      line
        .split(/(?<=[.!?])\s+/u)
        .filter((sentence) => !LINK_SENTENCE_RE.test(sentence))
        .join(' ')
        .trimEnd(),
    )
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Vy's reminder (the existing metered invite draft) with the deterministic deadline paragraph after it, so the date
 * and time left are always right. An empty draft falls back to the template.
 */
export function composeVyExpiringNudge(
  vyMessage: string,
  row: ExpiringEnvelopeRow,
  signer: ExpiringSigner,
  locale: ExpiringLinksLocale,
): string {
  const draft = stripExpiringLinkSentences(vyMessage);
  return draft ? `${draft}\n\n${expiringDeadlineNote(row, locale)}` : buildExpiringNudge(row, signer, locale);
}
