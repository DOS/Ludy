// SPDX-License-Identifier: AGPL-3.0-only
// Lead score 0..100 pill badge, interactive factor breakdown popover, and contact-detail score card (#13109, Wave J2).
// Uses strictly semantic @ludy/ui Badge variants (zero raw colors) and 44px mobile touch targets (PHONE_TARGET).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  LEAD_SCORE_SURGE_DELTA_MIN,
  type LeadScoreFactor,
  type LeadScoreSuggestFollowupResult,
  type LeadScoreTier,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@ludy/ui/components/popover';
import { Textarea } from '@ludy/ui/components/textarea';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { useCoworkerNames } from '../lib/coworker-names.ts';
import { formatDate } from '../lib/format.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { ErrorText } from './ui.tsx';

export type LeadScoreBadgeVariant = 'destructive' | 'warning' | 'secondary';

export function leadScoreTierVariant(tier: LeadScoreTier): LeadScoreBadgeVariant {
  switch (tier) {
    case 'hot':
      return 'destructive';
    case 'warm':
      return 'warning';
    case 'cold':
    default:
      return 'secondary';
  }
}

export function LeadScorePill({
  score,
  tier,
  scoreDelta = 0,
  topFactors = [],
  testId = 'lead-score-pill',
}: {
  score: number;
  tier: LeadScoreTier;
  scoreDelta?: number;
  topFactors?: readonly LeadScoreFactor[];
  testId?: string;
}) {
  const t = useTranslations('leadScoring');
  const locale = useLocale();
  const localeCode = locale.startsWith('en') ? 'en' : 'vi';
  const isSurging = scoreDelta >= LEAD_SCORE_SURGE_DELTA_MIN;
  const triggerContent = (
    <span className="inline-flex flex-wrap items-center gap-1" data-testid={testId}>
      <Badge variant={leadScoreTierVariant(tier)} className="tabular-nums" data-testid={`${testId}-badge`}>
        {score}/100 · {t(`tier.${tier}`)}
      </Badge>
      {isSurging && (
        <Badge variant="success" className="tabular-nums" data-testid={`${testId}-surge`}>
          +{scoreDelta}
        </Badge>
      )}
    </span>
  );

  if (topFactors.length === 0) {
    return triggerContent;
  }

  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            className={`inline-flex items-center rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${PHONE_TARGET}`}
            aria-label={t('pillAriaLabel', { score: String(score), tier: t(`tier.${tier}`) })}
            data-testid={`${testId}-trigger`}
          />
        }
      >
        {triggerContent}
      </PopoverTrigger>
      <PopoverContent className="w-80 space-y-2 p-3" data-testid={`${testId}-popover`}>
        <PopoverTitle className="text-sm font-semibold text-foreground">{t('breakdownTitle')}</PopoverTitle>
        <ul className="space-y-1.5 text-xs">
          {topFactors.map((factor) => {
            const sign = factor.points >= 0 ? `+${factor.points}` : String(factor.points);
            return (
              <li key={factor.signalType} className="flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="truncate font-medium text-foreground">
                    {t(`signals.${factor.signalType}`)}
                  </p>
                  <p className="text-muted-foreground tabular-nums">
                    {t('factorMeta', {
                      count: String(factor.count),
                      date: formatDate(factor.lastOccurredAt, localeCode),
                    })}
                  </p>
                </div>
                <Badge
                  variant={factor.points > 0 ? 'success' : factor.points < 0 ? 'destructive' : 'outline'}
                  className="shrink-0 tabular-nums"
                >
                  {sign}
                </Badge>
              </li>
            );
          })}
        </ul>
      </PopoverContent>
    </Popover>
  );
}

export function PartyLeadScoreCard({
  partyId,
  canEdit,
}: {
  partyId: string;
  canEdit: boolean;
}) {
  const t = useTranslations('leadScoring');
  const tCommon = useTranslations('common');
  const coworkers = useCoworkerNames();
  const locale = useLocale();
  const localeCode = locale.startsWith('en') ? 'en' : 'vi';

  const [draft, setDraft] = useState<LeadScoreSuggestFollowupResult | null>(null);
  const [draftBody, setDraftBody] = useState('');
  const [suggestError, setSuggestError] = useState<string | null>(null);

  const scoreQuery = useQuery({
    ...orpc.crm.leadScoring.partyGet.queryOptions({ input: { partyId } }),
    retry: false,
    staleTime: 30_000,
  });

  const recomputeMutation = useMutation({
    mutationFn: () => client.crm.leadScoring.recompute({ partyId }),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: orpc.crm.leadScoring.partyGet.queryOptions({ input: { partyId } }).queryKey,
      });
      void queryClient.invalidateQueries({ queryKey: orpc.crm.leadScoring.queueList.key() });
      toast(t('recomputeSingleSuccess'), 'success');
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const suggestMutation = useMutation({
    mutationFn: () =>
      client.crm.leadScoring.suggestFollowup({
        partyId,
        locale: localeCode,
      }),
    onSuccess: (res) => {
      setDraft(res);
      setDraftBody(res.draftBody);
      setSuggestError(null);
    },
    onError: (err) => setSuggestError(errorMessage(err)),
  });

  const createTaskMutation = useMutation({
    mutationFn: (title: string) =>
      client.crm.leadScoring.createFollowupTask({
        partyId,
        title,
        notes: draft?.whyHotBrief,
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: orpc.crm.activities.byParty.key() });
      toast(t('taskCreatedToast'), 'success');
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const data = scoreQuery.data;
  if (scoreQuery.isLoading && !data) {
    return (
      <Card className="p-4 text-xs text-muted-foreground" data-testid="party-lead-score-loading">
        {t('loading')}
      </Card>
    );
  }
  if (!data) return null;

  const handleCopyDraft = async () => {
    if (!draftBody.trim()) return;
    try {
      await navigator.clipboard.writeText(draftBody);
      toast(t('copiedToast'), 'success');
    } catch {
      toast(t('copyFailedToast'), 'error');
    }
  };

  return (
    <Card className="space-y-3 p-4" data-testid="party-lead-score-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold text-foreground">{t('cardTitle')}</h2>
          <LeadScorePill
            score={data.score}
            tier={data.tier}
            scoreDelta={data.scoreDelta}
            topFactors={data.topFactors}
            testId="party-lead-score-pill"
          />
        </div>
        {canEdit && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={PHONE_TARGET}
            loading={recomputeMutation.isPending}
            onClick={() => recomputeMutation.mutate()}
            data-testid="party-lead-score-recompute-btn"
          >
            {t('refreshScore')}
          </Button>
        )}
      </div>

      {data.topFactors.length > 0 ? (
        <ul className="space-y-1 text-xs">
          {data.topFactors.slice(0, 4).map((factor) => (
            <li key={factor.signalType} className="flex items-center justify-between gap-2">
              <span className="truncate text-muted-foreground">{t(`signals.${factor.signalType}`)}</span>
              <span className="shrink-0 font-medium tabular-nums text-foreground">
                {factor.points >= 0 ? `+${factor.points}` : String(factor.points)}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-muted-foreground">{t('noSignalsYet')}</p>
      )}

      {canEdit && (
        <div className="space-y-2 border-t border-border/60 pt-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={PHONE_TARGET}
              loading={suggestMutation.isPending}
              onClick={() => suggestMutation.mutate()}
              data-testid="party-lead-score-suggest-btn"
            >
              {t('draftFollowupAction', { sales: coworkers.sales })}
            </Button>
            {draft && (
              <Badge variant={draft.tainted ? 'proposal' : 'outline'} data-testid="party-lead-score-ai-state">
                {draft.ai === 'used' ? t('draftStateAi', { sales: coworkers.sales }) : t('draftStateTemplate')}
              </Badge>
            )}
          </div>
          {suggestError && <ErrorText>{suggestError}</ErrorText>}
          {draft && (
            <div className="space-y-2 rounded-md border border-border bg-muted/30 p-2.5" data-testid="party-lead-score-draft-box">
              <p className="text-xs text-foreground" data-testid="party-lead-score-why-hot">
                {draft.whyHotBrief}
              </p>
              <Textarea
                rows={4}
                value={draftBody}
                onChange={(e) => setDraftBody(e.target.value)}
                aria-label={t('draftBodyLabel')}
                className="text-xs"
                data-testid="party-lead-score-draft-textarea"
              />
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs text-muted-foreground">{t('approvalNotice', { sales: coworkers.sales })}</span>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className={PHONE_TARGET}
                    onClick={() => void handleCopyDraft()}
                    data-testid="party-lead-score-copy-btn"
                  >
                    {t('copyDraft')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="default"
                    className={PHONE_TARGET}
                    loading={createTaskMutation.isPending}
                    onClick={() => createTaskMutation.mutate(draft.suggestedTaskTitle)}
                    data-testid="party-lead-score-create-task-btn"
                  >
                    {t('createTaskAction')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className={PHONE_TARGET}
                    onClick={() => {
                      setDraft(null);
                      setDraftBody('');
                    }}
                  >
                    {tCommon('close')}
                  </Button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
