// SPDX-License-Identifier: AGPL-3.0-only
// The badges on a proposal's row in the Inbox lists (DESIGN.md §4.4): its kind, what its checks found, who asked for it,
// and, once a reversal voided its posting, that it is no longer in the books (#2054).
import { useLocale, useTranslations } from 'use-intl';
import { ADVANCE_REFUND_KIND, ADVANCE_REQUEST_KIND, EXPENSE_CLAIM_KIND, JOURNAL_VOUCHER_KIND, type ConfidenceReasonCode, type ConfidenceTier, type CostObjectSummary } from '@ludy/kernel-contract';
import { highValueThresholdForCurrency } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { normalizeOrgCurrency, useOrgCurrency } from '../i18n/provider.tsx';
import { formatMoney } from '../lib/format.ts';
import { REVERSAL_KIND } from '../lib/reversal.ts';
import { ROW_COST_OBJECTS_MAX, isAdsProposalKind, isEngageKind, showMatched } from '../lib/review.ts';
import { useCoworkerNames } from '../lib/coworker-names.ts';
import { VOUCHER_KIND } from '../lib/vouchers.ts';
import { CostObjectTagBadge } from './finance/cost-object-tag-input.tsx';
export { CoworkerAttribution, ProposalSurface, type ProposalCoworkerKey } from './proposal-surface.tsx';
import type { ProposalCoworkerKey } from './proposal-surface.tsx';

// Rendered only when requestedByMcp.coworker is set, so callers/tests without QueryClientProvider keep working when unlinked.
function McpCoworkerProposedBadge({ coworker }: { coworker: ProposalCoworkerKey }) {
  const t = useTranslations('inbox');
  const coworkerNames = useCoworkerNames();
  return <Badge variant="proposal" data-testid="proposal-badge-mcp-coworker">{t('mcpCoworkerProposed', { name: coworkerNames[coworker] })}</Badge>;
}

const CONFIDENCE_TIER_VARIANT: Readonly<Record<ConfidenceTier, 'success' | 'warning' | 'destructive'>> = {
  high: 'success',
  medium: 'warning',
  low: 'destructive',
};

export function ConfidenceTierBadge({
  tier,
  score,
}: {
  tier: ConfidenceTier;
  score?: string | undefined;
}) {
  const t = useTranslations('inbox');
  const label = t(`confidence.tiers.${tier}`);
  return (
    <Badge
      variant={CONFIDENCE_TIER_VARIANT[tier]}
      data-testid="confidence-tier-badge"
      data-confidence-tier={tier}
      data-confidence-score={score}
    >
      {label}
    </Badge>
  );
}

export function ConfidenceReasonChips({
  reasons,
  bookCurrency,
}: {
  reasons?: readonly ConfidenceReasonCode[] | undefined;
  bookCurrency?: string | undefined;
}) {
  const t = useTranslations('inbox');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const orgCurrency = useOrgCurrency();
  if (!reasons || reasons.length === 0) return null;
  const resolvedCurrency = normalizeOrgCurrency(bookCurrency ?? orgCurrency);
  return (
    <>
      {reasons.map((reason) => {
        const label =
          reason === 'high_value_amount' && resolvedCurrency !== 'VND'
            ? t('confidence.highValueForCurrency', {
                threshold: formatMoney(highValueThresholdForCurrency(resolvedCurrency), locale, resolvedCurrency),
              })
            : t(`confidence.reasons.${reason}`);
        return (
          <Badge
            key={reason}
            variant="secondary"
            data-testid={`confidence-reason-${reason}`}
          >
            {label}
          </Badge>
        );
      })}
    </>
  );
}

// What the badges read of a list item (kernel.inbox.list).
export interface ProposalBadgesItem {
  kind: string;
  direction: 'sale' | 'purchase' | null;
  duplicateOf: string | null;
  signatureStatus: string | null;
  failedChecks: number;
  warnChecks: number;
  // Lines of an invoice proposal no rule matched (#2091); absent counts as none.
  unclassifiedLines?: number;
  // The distinct cost tags its lines would be posted with (#13204); absent when none is tagged.
  costObjects?: readonly CostObjectSummary[] | undefined;
  requestedByAgent: { name: string } | null;
  requestedByMcp?: { client: string; host: string; coworker?: ProposalCoworkerKey | null | undefined } | null;
  extracted: boolean;
  voided: boolean;
  confidenceTier?: ConfidenceTier | undefined;
  confidenceScore?: string | undefined;
  sourceFlowId?: string | null | undefined;
  sourceFlowName?: string | null | undefined;
}

// hideSignature: the list states once that every row's signature is unverified (#3598), so the chip is not repeated on each.

// The cost tags an approval would post (#13204), so a tagged voucher is never approved in bulk without its tag in sight. Past the row's
// limit it says how many more there are, and the row is left out of the bulk approval (bulkExclusion).
function CostObjectBadges({ tags }: { tags: readonly CostObjectSummary[] }) {
  const t = useTranslations('inbox');
  const more = tags.length - ROW_COST_OBJECTS_MAX;
  return (
    <>
      {tags.slice(0, ROW_COST_OBJECTS_MAX).map((tag) => (
        <CostObjectTagBadge key={`${tag.kind}:${tag.code}`} tag={tag} testId="proposal-badge-cost-object" />
      ))}
      {more > 0 && <Badge variant="outline" data-testid="proposal-badge-cost-object-more">{t('costObjectsMore', { count: more })}</Badge>}
    </>
  );
}

export function ProposalBadges({ item, hideSignature = false }: { item: ProposalBadgesItem; hideSignature?: boolean }) {
  const t = useTranslations('inbox');
  return (
    <div className="flex flex-wrap gap-1">
      {/* A posting a reversal voided is no longer in the books, whatever tab lists it: the chip the file and the proposal
          page give it. */}
      {item.voided && <Badge variant="destructive">{t('voided')}</Badge>}
      {!item.voided && item.confidenceTier && (
        <ConfidenceTierBadge tier={item.confidenceTier} score={item.confidenceScore} />
      )}
      {/* A reversal a user asked for has no invoice checks; its card shows the entry it reverses. */}
      {item.kind === REVERSAL_KIND && <Badge variant="secondary">{t('reversalKind')}</Badge>}
      {item.kind === VOUCHER_KIND && <Badge variant="secondary">{t('voucherKind')}</Badge>}
      {item.kind === JOURNAL_VOUCHER_KIND && <Badge variant="secondary">{t('journalVoucherKind')}</Badge>}
      {item.kind === ADVANCE_REQUEST_KIND && <Badge variant="secondary">{t('advanceRequestKind')}</Badge>}
      {item.kind === ADVANCE_REFUND_KIND && <Badge variant="secondary">{t('advanceRefundKind')}</Badge>}
      {item.kind === EXPENSE_CLAIM_KIND && <Badge variant="secondary">{t('expenseClaimKind')}</Badge>}
      {/* A request to open the way to spend on an ad platform (#2294) posts nothing and ran no check: its kind, no "matched". */}
      {isAdsProposalKind(item.kind) && <Badge variant="secondary">{t('adsKind')}</Badge>}
      {isEngageKind(item.kind) && <Badge variant="secondary">{t('engageKind')}</Badge>}
      {item.direction === 'sale' && <Badge variant="secondary">{t('saleKind')}</Badge>}
      {item.costObjects && item.costObjects.length > 0 && <CostObjectBadges tags={item.costObjects} />}
      {item.duplicateOf && <Badge variant="warning">{t('maybeDuplicate')}</Badge>}
      {item.signatureStatus === 'unverified' && !hideSignature && <Badge variant="destructive">{t('signatureUnverified')}</Badge>}
      {(item.unclassifiedLines ?? 0) > 0 && <Badge variant="warning">{t('unclassifiedBadge', { count: item.unclassifiedLines ?? 0 })}</Badge>}
      {item.failedChecks > 0 && <Badge variant="destructive">{t('failedChecks', { count: item.failedChecks })}</Badge>}
      {item.warnChecks > 0 && <Badge variant="warning">{t('warnChecks', { count: item.warnChecks })}</Badge>}
      {item.sourceFlowId && (
        <Badge variant="brand" data-testid="proposal-badge-flow" data-flow-id={item.sourceFlowId}>
          {item.sourceFlowName ? t('flowProposedNamed', { name: item.sourceFlowName }) : t('flowProposed')}
        </Badge>
      )}
      {item.requestedByAgent && <Badge variant="proposal">{t('agentProposed', { name: item.requestedByAgent.name })}</Badge>}
      {item.requestedByMcp && (
        item.requestedByMcp.coworker
          ? <McpCoworkerProposedBadge coworker={item.requestedByMcp.coworker} />
          : <Badge variant="proposal">{t('mcpProposed', { client: item.requestedByMcp.client, host: item.requestedByMcp.host })}</Badge>
      )}
      {showMatched(item, REVERSAL_KIND, VOUCHER_KIND, JOURNAL_VOUCHER_KIND, ADVANCE_REQUEST_KIND, ADVANCE_REFUND_KIND, EXPENSE_CLAIM_KIND) && <Badge variant="success">{t('matched')}</Badge>}
    </div>
  );
}
