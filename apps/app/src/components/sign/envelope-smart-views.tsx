// SPDX-License-Identifier: AGPL-3.0-only
// Pure deterministic Smart View classifier and horizontal pill bar for the eSign Envelopes list
// (Wave 45B, Slice 145, #12610). Operates strictly on already-authorized envelopes with zero
// extra backend queries, 100% AI-off parity, and 375px mobile touch accessibility (>= 44px).
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { cn } from '@ludy/ui/lib/utils';
import type { SignEnvelopeSummary } from '../../lib/sign-api.ts';
import { isEnvelopeExpiringSoon } from '../../lib/sign-dashboard-layout.ts';

export const ENVELOPE_SMART_VIEWS = [
  'all',
  'pending_post_seal',
  'awaiting_customer',
  'awaiting_internal',
  'expiring_soon',
  'hr_records',
  'addendum',
] as const;

export type EnvelopeSmartView = (typeof ENVELOPE_SMART_VIEWS)[number];

const VALID_SMART_VIEWS: ReadonlySet<string> = new Set<string>(ENVELOPE_SMART_VIEWS);

export interface EnvelopeSmartViewCounts {
  all: number;
  pending_post_seal: number;
  awaiting_customer: number;
  awaiting_internal: number;
  expiring_soon: number;
  hr_records: number;
  addendum: number;
}

export interface EnvelopeSmartViewOptions {
  /** Reference epoch in ms; pass null during SSR to avoid hydration mismatch on time-windowed checks. */
  nowMs?: number | null | undefined;
  /** Optional free-text search query combined deterministically with Smart View matching. */
  searchQuery?: string | null | undefined;
  /** Optional set of sealed commercial envelope IDs with ops_status = pending from sign.post_seal.pending_list. */
  pendingPostSealEnvelopeIds?: ReadonlySet<string> | undefined;
}

const HR_TITLE_PATTERNS: readonly RegExp[] = [
  /\b(?:hdld|hr|onboarding)\b/,
  /\b(?:offer\s+letter|employment\s+contract|labou?r\s+contract)\b/,
  /hop\s+dong\s+lao\s+dong/,
  /hop\s+dong\s+thu\s+viec/,
  /thu\s+moi\s+nhan\s+viec/,
  /ho\s+so\s+nhan\s+su/,
  /quyet\s+dinh\s+(?:bo\s+nhiem|tuyen\s+dung|tiep\s+nhan)/,
  /thoa\s+thuan\s+lao\s+dong/,
  /\bnhan\s+su\b/,
];

const ADDENDUM_TITLE_PATTERNS: readonly RegExp[] = [
  /\b(?:phu\s+luc|plhd|addendum|amendment)\b/,
];

function normalizeForMatch(value: string | null | undefined): string {
  if (!value) return '';
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .trim();
}

function resolveNowMs(options?: EnvelopeSmartViewOptions): number | null {
  if (options && 'nowMs' in options) {
    return options.nowMs ?? null;
  }
  return Date.now();
}

/**
 * Validates a `?smartView=` query parameter against the allowed Smart Views,
 * falling back safely to `'all'` on missing, empty, or unknown values.
 */
export function parseEnvelopeSmartViewParam(raw: string | null | undefined): EnvelopeSmartView {
  if (typeof raw !== 'string') return 'all';
  const trimmed = raw.trim();
  if (VALID_SMART_VIEWS.has(trimmed)) {
    return trimmed as EnvelopeSmartView;
  }
  return 'all';
}

function isTerminalStatus(status: SignEnvelopeSummary['status']): boolean {
  return status === 'completed' || status === 'declined' || status === 'voided' || status === 'expired';
}

function hasPendingInternalApprover(item: Pick<SignEnvelopeSummary, 'recipients'>): boolean {
  const recipients = item.recipients ?? [];
  for (const recipient of recipients) {
    if (
      recipient.signerRole === 'approver' &&
      (recipient.status === 'pending' || recipient.status === 'viewed')
    ) {
      return true;
    }
  }
  return false;
}

function isAwaitingInternalSignature(
  item: Pick<
    SignEnvelopeSummary,
    'status' | 'approvalStatus' | 'waitingForMyApproval' | 'signerSummary' | 'recipients'
  >,
): boolean {
  if (isTerminalStatus(item.status)) return false;
  if (item.waitingForMyApproval || item.approvalStatus === 'pending') {
    return true;
  }
  if (item.status === 'sent' || item.status === 'in_progress') {
    return Boolean(item.signerSummary.waitingForMe) || hasPendingInternalApprover(item);
  }
  return false;
}

function isAwaitingCustomerSignature(
  item: Pick<
    SignEnvelopeSummary,
    'status' | 'approvalStatus' | 'waitingForMyApproval' | 'signerSummary' | 'recipients'
  >,
): boolean {
  if (item.status !== 'sent' && item.status !== 'in_progress') return false;
  return !isAwaitingInternalSignature(item);
}

function isHrRecordEnvelope(
  item: Pick<SignEnvelopeSummary, 'sourceKind' | 'title' | 'folderName'>,
): boolean {
  if (item.sourceKind === 'hr_contract') return true;
  const haystacks = [normalizeForMatch(item.title), normalizeForMatch(item.folderName)];
  for (const text of haystacks) {
    if (!text) continue;
    for (const pattern of HR_TITLE_PATTERNS) {
      if (pattern.test(text)) return true;
    }
  }
  return false;
}

function isAddendumEnvelope(
  item: Pick<SignEnvelopeSummary, 'relationshipKind' | 'title'>,
): boolean {
  if (item.relationshipKind === 'addendum') return true;
  const title = normalizeForMatch(item.title);
  if (!title) return false;
  for (const pattern of ADDENDUM_TITLE_PATTERNS) {
    if (pattern.test(title)) return true;
  }
  return false;
}

function matchesNormalizedSearchQuery(
  item: Pick<SignEnvelopeSummary, 'title' | 'folderName' | 'certificateCode' | 'recipients'>,
  normalizedQuery: string,
): boolean {
  if (!normalizedQuery) return true;
  if (normalizeForMatch(item.title).includes(normalizedQuery)) return true;
  if (normalizeForMatch(item.folderName).includes(normalizedQuery)) return true;
  if (normalizeForMatch(item.certificateCode).includes(normalizedQuery)) return true;
  for (const recipient of item.recipients ?? []) {
    if (normalizeForMatch(recipient.displayName).includes(normalizedQuery)) return true;
  }
  return false;
}

function matchesSmartViewCategory(
  item: SignEnvelopeSummary,
  view: EnvelopeSmartView,
  nowMs: number | null,
  pendingPostSealEnvelopeIds?: ReadonlySet<string> | undefined,
): boolean {
  switch (view) {
    case 'all':
      return true;
    case 'pending_post_seal':
      return Boolean(pendingPostSealEnvelopeIds?.has(item.id));
    case 'awaiting_customer':
      return isAwaitingCustomerSignature(item);
    case 'awaiting_internal':
      return isAwaitingInternalSignature(item);
    case 'expiring_soon':
      return isEnvelopeExpiringSoon(item, nowMs);
    case 'hr_records':
      return isHrRecordEnvelope(item);
    case 'addendum':
      return isAddendumEnvelope(item);
  }
}

export function matchesEnvelopeSmartView(
  item: SignEnvelopeSummary,
  view: EnvelopeSmartView,
  options?: EnvelopeSmartViewOptions,
): boolean {
  const normalizedQuery = normalizeForMatch(options?.searchQuery);
  if (!matchesNormalizedSearchQuery(item, normalizedQuery)) return false;
  return matchesSmartViewCategory(item, view, resolveNowMs(options), options?.pendingPostSealEnvelopeIds);
}

/**
 * Computes live counts for all Smart Views in a single O(n) pass over the already-loaded
 * envelope list, respecting any active text search query.
 */
export function computeEnvelopeSmartViewCounts(
  envelopes: readonly SignEnvelopeSummary[],
  options?: EnvelopeSmartViewOptions,
): EnvelopeSmartViewCounts {
  const nowMs = resolveNowMs(options);
  const normalizedQuery = normalizeForMatch(options?.searchQuery);
  const pendingPostSealIds = options?.pendingPostSealEnvelopeIds;

  let all = 0;
  let pendingPostSeal = 0;
  let awaitingCustomer = 0;
  let awaitingInternal = 0;
  let expiringSoon = 0;
  let hrRecords = 0;
  let addendum = 0;

  for (const item of envelopes) {
    if (!matchesNormalizedSearchQuery(item, normalizedQuery)) continue;
    all += 1;
    if (pendingPostSealIds?.has(item.id)) {
      pendingPostSeal += 1;
    }
    if (isAwaitingInternalSignature(item)) {
      awaitingInternal += 1;
    } else if (item.status === 'sent' || item.status === 'in_progress') {
      awaitingCustomer += 1;
    }
    if (isEnvelopeExpiringSoon(item, nowMs)) {
      expiringSoon += 1;
    }
    if (isHrRecordEnvelope(item)) {
      hrRecords += 1;
    }
    if (isAddendumEnvelope(item)) {
      addendum += 1;
    }
  }

  return {
    all,
    pending_post_seal: pendingPostSeal,
    awaiting_customer: awaitingCustomer,
    awaiting_internal: awaitingInternal,
    expiring_soon: expiringSoon,
    hr_records: hrRecords,
    addendum,
  };
}

/**
 * Filters the already-loaded envelope list by the active Smart View and optional search query.
 * Always returns a new array preserving input ordering.
 */
export function filterEnvelopesBySmartView(
  envelopes: readonly SignEnvelopeSummary[],
  view: EnvelopeSmartView,
  options?: EnvelopeSmartViewOptions,
): SignEnvelopeSummary[] {
  const nowMs = resolveNowMs(options);
  const normalizedQuery = normalizeForMatch(options?.searchQuery);
  const pendingPostSealIds = options?.pendingPostSealEnvelopeIds;
  if (view === 'all' && !normalizedQuery) {
    return [...envelopes];
  }
  return envelopes.filter(
    (item) =>
      matchesNormalizedSearchQuery(item, normalizedQuery) &&
      matchesSmartViewCategory(item, view, nowMs, pendingPostSealIds),
  );
}

export interface EnvelopeSmartViewsBarProps {
  readonly activeView: EnvelopeSmartView;
  readonly counts: EnvelopeSmartViewCounts;
  readonly countsUnavailable?: boolean | undefined;
  readonly onSelectView: (next: EnvelopeSmartView, label: string) => void;
  readonly className?: string | undefined;
}

export function EnvelopeSmartViewsBar({
  activeView,
  counts,
  countsUnavailable = false,
  onSelectView,
  className,
}: EnvelopeSmartViewsBarProps) {
  const t = useTranslations('sign');

  const pills: ReadonlyArray<{ key: EnvelopeSmartView; label: string }> = [
    { key: 'all', label: t('smartViews.all') },
    { key: 'pending_post_seal', label: t('smartViews.pendingPostSeal') },
    { key: 'awaiting_customer', label: t('smartViews.awaitingCustomer') },
    { key: 'awaiting_internal', label: t('smartViews.awaitingInternal') },
    { key: 'expiring_soon', label: t('smartViews.expiringSoon') },
    { key: 'hr_records', label: t('smartViews.hrRecords') },
    { key: 'addendum', label: t('smartViews.addendum') },
  ];

  return (
    <div
      role="group"
      aria-label={t('smartViews.groupLabel')}
      data-testid="sign-smart-views-bar"
      className={cn(
        'flex max-w-full items-center gap-1.5 overflow-x-auto border-b border-border bg-background px-4 py-2',
        className,
      )}
    >
      {pills.map((pill) => {
        const isActive = activeView === pill.key;
        return (
          <Button
            key={pill.key}
            type="button"
            size="sm"
            variant={isActive ? 'secondary' : 'ghost'}
            aria-pressed={isActive}
            data-testid={`sign-smart-view-${pill.key}`}
            className={cn(
              'min-h-11 shrink-0 gap-1.5 whitespace-nowrap rounded-full px-3',
              isActive
                ? 'border border-primary/40 bg-primary/10 text-primary hover:bg-primary/15'
                : 'border border-border/70 bg-background text-foreground hover:bg-muted',
            )}
            onClick={() => {
              const nextView: EnvelopeSmartView = isActive && pill.key !== 'all' ? 'all' : pill.key;
              onSelectView(nextView, pill.label);
            }}
          >
            <span>{pill.label}</span>
            <span
              data-testid={`sign-smart-view-count-${pill.key}`}
              className={cn(
                'rounded-full px-1.5 py-0.5 text-xs font-medium tabular-nums',
                isActive ? 'bg-primary/15 text-primary' : 'bg-muted text-muted-foreground',
              )}
            >
              {countsUnavailable ? '-' : counts[pill.key]}
            </span>
          </Button>
        );
      })}
      {activeView !== 'all' ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          data-testid="sign-smart-view-clear"
          className="min-h-11 shrink-0 whitespace-nowrap px-2.5 text-muted-foreground hover:text-foreground"
          onClick={() => onSelectView('all', t('smartViews.all'))}
        >
          {t('smartViews.clear')}
        </Button>
      ) : null}
    </div>
  );
}
