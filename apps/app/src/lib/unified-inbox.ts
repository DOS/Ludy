// SPDX-License-Identifier: AGPL-3.0-only
// Unified Ludy Inbox helpers (#11990): module-gated categories, cross-module badge aggregation,
// path matching, and deterministic chronological stream sorting.
import { parseOrgPathname } from './org-path.ts';

export const UNIFIED_INBOX_CATEGORIES = ['all', 'approvals', 'social', 'email', 'quotes-esign'] as const;
export type UnifiedInboxCategory = (typeof UNIFIED_INBOX_CATEGORIES)[number];

/** True for `/<slug>/inbox` and `/<slug>/inbox/<id>` (including legacy `/o/<slug>/inbox`). */
export function isInboxWorkspacePath(pathname: string): boolean {
  const parsed = parseOrgPathname(pathname);
  return Boolean(parsed?.slug) && parsed?.segments[0]?.toLowerCase() === 'inbox';
}

/** True only for the unified Inbox root screen `/<slug>/inbox` (excludes `/<slug>/inbox/<id>` detail). */
export function isExactInboxRootPath(pathname: string): boolean {
  const parsed = parseOrgPathname(pathname);
  return Boolean(parsed?.slug) && parsed?.segments.length === 1 && parsed.segments[0]?.toLowerCase() === 'inbox';
}

/** Categories visible in the 256px Ludy Inbox sub-sidebar for the org's enabled modules. */
export function visibleInboxCategories(modules: readonly string[]): UnifiedInboxCategory[] {
  const categories: UnifiedInboxCategory[] = ['all', 'approvals'];
  if (modules.includes('social')) categories.push('social');
  if (modules.includes('email')) categories.push('email');
  if (modules.includes('crm') || modules.includes('sign')) categories.push('quotes-esign');
  return categories;
}

/** Resolves a requested URL category against enabled modules, falling back safely to `all`. */
export function resolveInboxCategory(
  requested: UnifiedInboxCategory | undefined,
  modules: readonly string[],
): UnifiedInboxCategory {
  if (!requested) return 'all';
  const visible = visibleInboxCategories(modules);
  return visible.includes(requested) ? requested : 'all';
}

export interface InboxCountInputs {
  readonly modules: readonly string[];
  readonly pendingApprovals?: number | undefined;
  readonly failedJobs?: number | undefined;
  readonly socialUnread?: number | undefined;
  readonly socialAttention?: number | undefined;
  readonly socialReviews?: number | undefined;
  readonly emailIssues?: number | undefined;
  readonly quotesAction?: number | undefined;
  readonly esignAction?: number | undefined;
}

export interface UnifiedInboxCounts {
  readonly all: number;
  readonly approvals: number;
  readonly social: number;
  readonly email: number;
  readonly quotesEsign: number;
}

const clampNonNegative = (value: number | undefined): number => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
};

/**
 * Aggregates live unread/pending counts across enabled modules only.
 * Counts for disabled modules are strictly forced to 0 so no phantom badges appear.
 */
export function aggregateInboxCounts(input: InboxCountInputs): UnifiedInboxCounts {
  const socialOn = input.modules.includes('social');
  const emailOn = input.modules.includes('email');
  const crmOn = input.modules.includes('crm');
  const signOn = input.modules.includes('sign');

  const approvals = clampNonNegative(input.pendingApprovals) + clampNonNegative(input.failedJobs);
  const social = socialOn
    ? clampNonNegative(input.socialUnread) + clampNonNegative(input.socialAttention) + clampNonNegative(input.socialReviews)
    : 0;
  const email = emailOn ? clampNonNegative(input.emailIssues) : 0;
  const quotesEsign = (crmOn ? clampNonNegative(input.quotesAction) : 0) + (signOn ? clampNonNegative(input.esignAction) : 0);

  return {
    all: approvals + social + email + quotesEsign,
    approvals,
    social,
    email,
    quotesEsign,
  };
}

/** Formats an aggregated Inbox count for the AppRail badge pill (`null` when 0, `'99+'` above 99). */
export function formatInboxBadge(total: number): number | string | null {
  const safe = clampNonNegative(total);
  if (safe === 0) return null;
  if (safe > 99) return '99+';
  return safe;
}

/** True for email delivery statuses requiring operator attention in the unified Inbox. */
export function isEmailIssueStatus(status: string): boolean {
  return status === 'bounced' || status === 'complained' || status === 'failed';
}

/** Recent window (days) for email alerts and declined CRM quotes to surface as actionable inbox work (#11990). */
export const INBOX_RECENT_DECLINE_DAYS = 30;

/** True when an email alert status is actionable and updated within the recent window (default 30 days). */
export function isRecentEmailIssue(
  message: { status: string; updatedAt: string },
  nowMs: number = Date.now(),
  windowDays: number = INBOX_RECENT_DECLINE_DAYS,
): boolean {
  if (!isEmailIssueStatus(message.status)) return false;
  const updatedMs = Date.parse(message.updatedAt);
  if (!Number.isFinite(updatedMs)) return false;
  return nowMs - updatedMs <= windowDays * 24 * 60 * 60 * 1000;
}

/** True for CRM quotes needing follow-up or revision review (declined or open sent quotes). */
export function isQuoteActionNeeded(quote: { status: string }): boolean {
  return quote.status === 'declined' || quote.status === 'sent';
}

/** True when a declined quote was updated within the actionable recent window (default 30 days). */
export function isRecentDeclinedQuote(
  quote: { status: string; updatedAt: string },
  nowMs: number = Date.now(),
  windowDays: number = INBOX_RECENT_DECLINE_DAYS,
): boolean {
  if (quote.status !== 'declined') return false;
  const updatedMs = Date.parse(quote.updatedAt);
  if (!Number.isFinite(updatedMs)) return false;
  return nowMs - updatedMs <= windowDays * 24 * 60 * 60 * 1000;
}

/** Sums declined quote counts across all currency buckets (or top-level byStatus when single-currency). */
export function countReportDeclinedQuotes(
  report:
    | {
        byStatus: readonly { status: string; count: number }[];
        byCurrency?: readonly { byStatus: readonly { status: string; count: number }[] }[] | undefined;
      }
    | undefined,
): number {
  if (!report) return 0;
  if (report.byCurrency && report.byCurrency.length > 0) {
    return report.byCurrency.reduce(
      (sum, group) => sum + (group.byStatus.find((entry) => entry.status === 'declined')?.count ?? 0),
      0,
    );
  }
  return report.byStatus.find((entry) => entry.status === 'declined')?.count ?? 0;
}

/** True for eSign envelopes needing sender follow-up, counterparty change-request review, or decline acknowledgement. */
export function isSignEnvelopeActionNeeded(envelope: {
  status: string;
  declineAcknowledgedAt?: string | null | undefined;
}): boolean {
  if (envelope.status === 'declined') return !envelope.declineAcknowledgedAt;
  return envelope.status === 'sent' || envelope.status === 'in_progress';
}

export type UnifiedStreamSource = 'social' | 'email' | 'quote' | 'esign';

export type UnifiedStreamTarget =
  | { readonly to: '/$slug/social/inbox'; readonly search: { readonly c: string } }
  | { readonly to: '/$slug/social/$id'; readonly id: string }
  | { readonly to: '/$slug/email' }
  | { readonly to: '/$slug/deals/$dealId'; readonly dealId: string }
  | { readonly to: '/$slug/sign/envelopes/$id'; readonly id: string };

export interface UnifiedStreamItem {
  readonly id: string;
  readonly source: UnifiedStreamSource;
  readonly title: string;
  readonly subtitle: string;
  readonly badge: string;
  readonly tone: 'default' | 'warning' | 'destructive';
  readonly timestamp: string | null;
  readonly target: UnifiedStreamTarget;
}

/** Sorts unified stream items newest-first with deterministic id tie-breaking. */
export function sortUnifiedStream(items: readonly UnifiedStreamItem[]): UnifiedStreamItem[] {
  return [...items].sort((a, b) => {
    const aMs = a.timestamp ? Date.parse(a.timestamp) : 0;
    const bMs = b.timestamp ? Date.parse(b.timestamp) : 0;
    const safeA = Number.isFinite(aMs) ? aMs : 0;
    const safeB = Number.isFinite(bMs) ? bMs : 0;
    if (safeB !== safeA) return safeB - safeA;
    return a.id.localeCompare(b.id);
  });
}
