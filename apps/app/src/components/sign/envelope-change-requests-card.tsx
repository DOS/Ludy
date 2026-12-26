// SPDX-License-Identifier: AGPL-3.0-only
// Sender Envelope Clause Change-Request Review Card (#11871 Wave 38B Slice 108):
// Lists counterparty clause change-requests with 1-click Resolve (addressed/dismissed),
// 1-click jump to Revise & Resend, and optional metered Playbook summary (100% AI-off parity).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type { SignChangeRequestResolveStatus } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { AiActionButton } from '../ai-action-button.tsx';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText } from '../ui.tsx';
import { errorMessage, queryClient } from '../../lib/api.ts';
import { signApi } from '../../lib/sign-api.ts';
import { toast } from '../../lib/toast.ts';

export interface EnvelopeChangeRequestsCardProps {
  envelopeId: string;
  envelopeStatus: string;
  sourceKind: string;
  canWrite: boolean;
  onJumpToPage: (pageNumber: number) => void;
  onOpenRevision?: (() => void) | undefined;
}

export function EnvelopeChangeRequestsCard(props: EnvelopeChangeRequestsCardProps) {
  const { envelopeId, envelopeStatus, sourceKind, canWrite, onJumpToPage, onOpenRevision } = props;
  const t = useTranslations('sign.changeRequests');
  const locale = useLocale();
  const [summaryText, setSummaryText] = useState<string | null>(null);
  const [summaryNotice, setSummaryNotice] = useState<string | null>(null);

  const isConfidential = sourceKind === 'hr_contract' || sourceKind === 'meeting_minutes';
  const canRevise =
    canWrite &&
    Boolean(onOpenRevision) &&
    (envelopeStatus === 'sent' || envelopeStatus === 'in_progress' || envelopeStatus === 'declined');

  const listQuery = useQuery({
    queryKey: ['sign', 'changeRequests', envelopeId],
    queryFn: () => signApi.listChangeRequests(envelopeId),
  });

  const resolveMutation = useMutation({
    mutationFn: (vars: { requestId: string; status: SignChangeRequestResolveStatus }) =>
      signApi.resolveChangeRequest({
        envelopeId,
        requestId: vars.requestId,
        status: vars.status,
      }),
    onSuccess: (_res, vars) => {
      void queryClient.invalidateQueries({ queryKey: ['sign', 'changeRequests', envelopeId] });
      toast(vars.status === 'addressed' ? t('addressedToast') : t('dismissedToast'));
    },
    onError: (err) => {
      toast(errorMessage(err));
    },
  });

  const summarizeMutation = useMutation({
    mutationFn: () =>
      signApi.summarizeChangeRequests({
        envelopeId,
        language: locale.startsWith('en') ? 'en' : 'vi',
      }),
    onSuccess: (res) => {
      if (res.ai === 'used' && res.summaryText) {
        setSummaryText(res.summaryText);
        setSummaryNotice(null);
      } else if (res.ai === 'off') {
        setSummaryText(null);
        setSummaryNotice(t('aiOffNotice'));
      } else if (res.ai === 'budget') {
        setSummaryText(null);
        setSummaryNotice(t('aiBudgetNotice'));
      } else if (res.ai === 'busy') {
        setSummaryText(null);
        setSummaryNotice(t('aiBusyNotice'));
      } else {
        setSummaryText(null);
        setSummaryNotice(t('aiFailedNotice'));
      }
    },
    onError: (err) => {
      setSummaryText(null);
      setSummaryNotice(errorMessage(err));
    },
  });

  const items = listQuery.data?.items ?? [];
  const openCount = listQuery.data?.openCount ?? 0;

  return (
    <Card data-testid="envelope-change-requests-card">
      <CardHeader className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <CardTitle className="text-sm font-semibold">{t('cardTitle')}</CardTitle>
            {openCount > 0 ? (
              <Badge variant="secondary" data-testid="change-requests-open-badge">
                {t('openCountBadge', { count: String(openCount) })}
              </Badge>
            ) : null}
          </div>
          {canRevise && openCount > 0 ? (
            <Button
              type="button"
              size="sm"
              className="min-h-11 sm:min-h-9"
              onClick={onOpenRevision}
              data-testid="change-requests-revise-btn"
            >
              {t('reviseResendButton')}
            </Button>
          ) : null}
        </div>
        <CardDescription className="text-xs">{t('cardDescription')}</CardDescription>
      </CardHeader>

      <CardContent className="space-y-3">
        {listQuery.isLoading ? (
          <p className="text-xs text-muted-foreground">{t('loading')}</p>
        ) : listQuery.isError ? (
          <ErrorText>{errorMessage(listQuery.error)}</ErrorText>
        ) : items.length === 0 ? (
          <p className="text-xs text-muted-foreground" data-testid="change-requests-empty">
            {t('empty')}
          </p>
        ) : (
          <>
            {canWrite && openCount > 0 && !isConfidential ? (
              <div className="space-y-2">
                <AiActionButton
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11 sm:min-h-9"
                  disabled={summarizeMutation.isPending}
                  onClick={() => summarizeMutation.mutate()}
                  data-testid="change-requests-ai-summary-btn"
                >
                  {summarizeMutation.isPending ? t('summarizingButton') : t('summarizeButton')}
                </AiActionButton>
                <div role="status" aria-live="polite">
                  {summaryNotice ? (
                    <p
                      className="text-xs text-muted-foreground"
                      data-testid="change-requests-ai-notice"
                    >
                      {summaryNotice}
                    </p>
                  ) : summaryText ? (
                    <span className="sr-only">{t('summaryTitle')}</span>
                  ) : null}
                </div>
                {summaryText ? (
                  <ProposalSurface className="space-y-2">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="space-y-0.5">
                        <CoworkerAttribution coworker="gm" />
                        <p className="text-xs font-medium text-foreground">{t('summaryTitle')}</p>
                        <p className="text-xs text-muted-foreground">{t('summaryAdvisoryHint')}</p>
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="min-h-11 sm:min-h-8"
                        onClick={() => setSummaryText(null)}
                      >
                        {t('dismissButton')}
                      </Button>
                    </div>
                    <p className="whitespace-pre-wrap text-xs text-foreground">{summaryText}</p>
                  </ProposalSurface>
                ) : null}
              </div>
            ) : null}

            <ul className="space-y-2.5" data-testid="change-requests-list">
              {items.map((item) => (
                <li
                  key={item.id}
                  className="space-y-2 rounded-md border border-border bg-card p-3"
                  data-testid={`change-request-item-${item.id}`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5 text-xs">
                      <span className="font-medium text-foreground">{item.signerName}</span>
                      <span className="text-muted-foreground">({item.signerRoleLabel})</span>
                      <Button
                        type="button"
                        variant="link"
                        size="sm"
                        className="min-h-11 px-1 text-xs sm:h-auto sm:min-h-0 sm:p-0"
                        onClick={() => onJumpToPage(item.pageNumber)}
                      >
                        {t('pageBadge', { page: String(item.pageNumber) })}
                      </Button>
                    </div>
                    <Badge variant={item.status === 'open' ? 'secondary' : 'outline'}>
                      {item.status === 'open'
                        ? t('statusOpen')
                        : item.status === 'addressed'
                          ? t('statusAddressed')
                          : t('statusDismissed')}
                    </Badge>
                  </div>

                  {item.clauseExcerpt ? (
                    <blockquote className="break-words border-l-2 border-border pl-2.5 text-xs italic text-muted-foreground">
                      {item.clauseExcerpt}
                    </blockquote>
                  ) : null}

                  <p className="whitespace-pre-wrap break-words text-xs text-foreground">{item.comment}</p>

                  {canWrite && item.status === 'open' ? (
                    <div className="flex flex-wrap gap-2 pt-1">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="min-h-11 sm:min-h-8"
                        disabled={resolveMutation.isPending}
                        onClick={() => resolveMutation.mutate({ requestId: item.id, status: 'addressed' })}
                        data-testid={`change-request-address-${item.id}`}
                      >
                        {t('markAddressedButton')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="min-h-11 sm:min-h-8"
                        disabled={resolveMutation.isPending}
                        onClick={() => resolveMutation.mutate({ requestId: item.id, status: 'dismissed' })}
                        data-testid={`change-request-dismiss-${item.id}`}
                      >
                        {t('dismissButton')}
                      </Button>
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          </>
        )}
      </CardContent>
    </Card>
  );
}
