// SPDX-License-Identifier: AGPL-3.0-only
// Compact 3-line plain-language pre-sign summary card for the external signing ceremony (#8142).
// Visible on desktop and 375px mobile when state === 'ready'; works 100% with AI off (zero AI calls).
import { useId, useMemo, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardHeader, CardTitle } from '@ludy/ui/components/card';
import type { PublicSignField } from '../../lib/sign-api.ts';
import {
  buildPreSignSummary,
  type ComputedPricingTotalLike,
  type ReadyPublicSignView,
} from '../../lib/sign-pre-sign-summary.ts';

export interface CeremonyPreSignSummaryCardProps {
  viewState: ReadyPublicSignView;
  visibleFields: readonly PublicSignField[];
  incompleteRequiredCount: number;
  isApproverCeremony: boolean;
  computedPricingTotals?: Readonly<Record<string, ComputedPricingTotalLike | undefined>> | undefined;
  onJumpNextRequired?: (() => void) | undefined;
  onOpenFullTerms?: (() => void) | undefined;
}

export function CeremonyPreSignSummaryCard({
  viewState,
  visibleFields,
  incompleteRequiredCount,
  isApproverCeremony,
  computedPricingTotals,
  onJumpNextRequired,
  onOpenFullTerms,
}: CeremonyPreSignSummaryCardProps) {
  const t = useTranslations('sign.ceremony.preSignSummary');
  const locale = useLocale();
  const bodyId = useId();
  const [expanded, setExpanded] = useState(true);

  const summary = useMemo(
    () =>
      buildPreSignSummary({
        viewState,
        locale,
        incompleteRequiredCount,
        visibleFields,
        isApproverCeremony,
        computedPricingTotals,
      }),
    [viewState, locale, incompleteRequiredCount, visibleFields, isApproverCeremony, computedPricingTotals],
  );

  const showJumpAction = Boolean(!isApproverCeremony && summary.line3.remainingRequiredCount > 0 && onJumpNextRequired);

  return (
    <Card className="border-border bg-card shadow-sm" data-testid="ceremony-pre-sign-summary-card">
      <CardHeader className="px-3 py-2.5 sm:px-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <CardTitle className="text-sm font-semibold leading-snug text-foreground">
              {t('heading')}
            </CardTitle>
            {summary.line2.verifiedBySender ? (
              <Badge variant="brand" data-testid="ceremony-pre-sign-summary-verified-badge">
                {t('verifiedBadge')}
              </Badge>
            ) : null}
          </div>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="min-h-11 shrink-0 px-2.5 text-xs"
            aria-expanded={expanded}
            aria-controls={bodyId}
            onClick={() => setExpanded((prev) => !prev)}
            data-testid="ceremony-pre-sign-summary-toggle"
          >
            {expanded ? t('collapseButton') : t('expandButton')}
          </Button>
        </div>
      </CardHeader>

      {expanded ? (
        <CardContent
          id={bodyId}
          className="space-y-2.5 px-3 pb-3 pt-0 sm:px-4"
          data-testid="ceremony-pre-sign-summary-body"
        >
          <ol className="space-y-1.5 text-xs leading-relaxed text-foreground sm:text-sm">
            <li
              className="rounded-md bg-muted/30 px-2.5 py-1.5 [overflow-wrap:anywhere]"
              data-testid="ceremony-pre-sign-summary-line-1"
            >
              <span className="font-medium text-muted-foreground">{t('line1Label')}: </span>
              <span>{summary.line1.text}</span>
            </li>
            <li
              className="rounded-md bg-muted/30 px-2.5 py-1.5 [overflow-wrap:anywhere]"
              data-testid="ceremony-pre-sign-summary-line-2"
            >
              <span className="font-medium text-muted-foreground">{t('line2Label')}: </span>
              <span>{summary.line2.text}</span>
            </li>
            <li
              className="rounded-md bg-muted/30 px-2.5 py-1.5 [overflow-wrap:anywhere]"
              data-testid="ceremony-pre-sign-summary-line-3"
            >
              <span className="font-medium text-muted-foreground">{t('line3Label')}: </span>
              <span>{summary.line3.text}</span>
            </li>
          </ol>

          {showJumpAction || onOpenFullTerms ? (
            <div className="flex flex-wrap items-center gap-2 pt-0.5">
              {showJumpAction ? (
                <Button
                  type="button"
                  size="sm"
                  className="min-h-11 shrink-0 text-xs"
                  onClick={onJumpNextRequired}
                  data-testid="ceremony-pre-sign-summary-jump-btn"
                >
                  {t('jumpNextButton')}
                </Button>
              ) : null}
              {onOpenFullTerms ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11 shrink-0 text-xs"
                  onClick={onOpenFullTerms}
                  data-testid="ceremony-pre-sign-summary-terms-btn"
                >
                  {t('openTermsButton')}
                </Button>
              ) : null}
            </div>
          ) : null}
        </CardContent>
      ) : null}
    </Card>
  );
}
