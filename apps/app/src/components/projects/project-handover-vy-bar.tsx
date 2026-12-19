// SPDX-License-Identifier: AGPL-3.0-only
// Wave 31C Slice 3 (#10195):
// Human-approved @Vy Client Handover & Internal Retrospective draft proposal bar.
// Designed for direct mounting into Wave 31C Slice 2 (#10194 / PR #10198) project-handover-pack-drawer.tsx
// via its `clientVySlot` (mode="client") and `retroVySlot` (mode="retro") slots once #10194 merges to dev.
// Strictly Vy (gm) only, zero DB mutations, cross-org & cache-epoch guarded,
// >= 44px mobile touch targets, AI vs deterministic AI-off fallback provenance badge,
// and explicit "Apply to draft" / "Dismiss" controls (never auto-saves or auto-publishes).
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type {
  ProjectHandoverPackVyDraftClientSummaryResult,
  ProjectHandoverPackVyDraftRetrospectiveResult,
  ProjectHandoverRetroActionItemInput,
  ProjectHandoverVyAiState,
} from '@ludy/kernel-contract';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { errorMessage, orpc } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { useCoworkerNames } from '../../lib/coworker-names.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { toast } from '../../lib/toast.ts';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText } from '../ui.tsx';

export interface ProjectHandoverVyClientApplyPayload {
  clientSummaryMd: string;
  highlights: string[];
}

export interface ProjectHandoverVyRetroApplyPayload {
  retroWhatWentWell: string;
  retroWhatToImprove: string;
  retroActionItems: ProjectHandoverRetroActionItemInput[];
}

export type ProjectHandoverVyBarProps =
  | {
      mode: 'client';
      projectId: string;
      packId: string;
      slug?: string | undefined;
      disabled?: boolean | undefined;
      onApplyClientSummary: (payload: ProjectHandoverVyClientApplyPayload) => void;
    }
  | {
      mode: 'retro';
      projectId: string;
      packId: string;
      slug?: string | undefined;
      disabled?: boolean | undefined;
      onApplyRetrospective: (payload: ProjectHandoverVyRetroApplyPayload) => void;
    };

type HandoverVyFallbackKey =
  | 'fallbackAiOff'
  | 'fallbackPaused'
  | 'fallbackForbidden'
  | 'fallbackBudget'
  | 'fallbackBusy'
  | 'fallbackLeakRefused'
  | 'fallbackUnavailable';

function resolveFallbackNoticeKey(aiState: ProjectHandoverVyAiState): HandoverVyFallbackKey | null {
  switch (aiState) {
    case 'off':
      return 'fallbackAiOff';
    case 'paused':
      return 'fallbackPaused';
    case 'forbidden':
      return 'fallbackForbidden';
    case 'budget':
      return 'fallbackBudget';
    case 'busy':
      return 'fallbackBusy';
    case 'leak_refused':
      return 'fallbackLeakRefused';
    case 'failed':
      return 'fallbackUnavailable';
    case 'used':
      return null;
  }
}

export function ProjectHandoverVyBar(props: ProjectHandoverVyBarProps) {
  const { mode, projectId, packId, slug, disabled = false } = props;
  const t = useTranslations('projects.handoverPackVy');
  const locale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';
  const queryClient = useQueryClient();
  const { gm } = useCoworkerNames();

  const [clientResult, setClientResult] =
    useState<ProjectHandoverPackVyDraftClientSummaryResult | null>(null);
  const [retroResult, setRetroResult] =
    useState<ProjectHandoverPackVyDraftRetrospectiveResult | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const activeSlugRef = useRef(slug ?? '');
  activeSlugRef.current = slug ?? '';
  const activePackIdRef = useRef(packId);
  activePackIdRef.current = packId;
  const requestSeqRef = useRef(0);

  useEffect(() => {
    requestSeqRef.current += 1;
    setClientResult(null);
    setRetroResult(null);
    setActionError(null);
  }, [slug, projectId, packId, mode]);

  const clientMutation = useMutation({
    mutationFn: () =>
      orpc.projects.handoverPack.vyDraftClientSummary.call({
        projectId,
        packId,
        locale,
      }),
    onMutate: () => {
      const seq = requestSeqRef.current + 1;
      requestSeqRef.current = seq;
      return {
        originOrg: captureCurrentOrg(),
        originSlug: activeSlugRef.current,
        originPackId: activePackIdRef.current,
        originEpoch: getCacheEpoch(queryClient),
        seq,
      };
    },
    onSuccess: (res, _vars, context) => {
      if (
        requestSeqRef.current !== (context?.seq ?? requestSeqRef.current) ||
        activePackIdRef.current !== (context?.originPackId ?? packId) ||
        !isSameOrgContext(context?.originOrg) ||
        ((context?.originSlug ?? '') !== '' && activeSlugRef.current !== context?.originSlug) ||
        getCacheEpoch(queryClient) !== (context?.originEpoch ?? getCacheEpoch(queryClient))
      ) {
        return;
      }
      setClientResult(res);
      setActionError(null);
    },
    onError: (err, _vars, context) => {
      if (
        requestSeqRef.current !== (context?.seq ?? requestSeqRef.current) ||
        activePackIdRef.current !== (context?.originPackId ?? packId) ||
        !isSameOrgContext(context?.originOrg) ||
        ((context?.originSlug ?? '') !== '' && activeSlugRef.current !== context?.originSlug) ||
        getCacheEpoch(queryClient) !== (context?.originEpoch ?? getCacheEpoch(queryClient))
      ) {
        return;
      }
      setActionError(errorMessage(err));
    },
  });

  const retroMutation = useMutation({
    mutationFn: () =>
      orpc.projects.handoverPack.vyDraftRetrospective.call({
        projectId,
        packId,
        locale,
      }),
    onMutate: () => {
      const seq = requestSeqRef.current + 1;
      requestSeqRef.current = seq;
      return {
        originOrg: captureCurrentOrg(),
        originSlug: activeSlugRef.current,
        originPackId: activePackIdRef.current,
        originEpoch: getCacheEpoch(queryClient),
        seq,
      };
    },
    onSuccess: (res, _vars, context) => {
      if (
        requestSeqRef.current !== (context?.seq ?? requestSeqRef.current) ||
        activePackIdRef.current !== (context?.originPackId ?? packId) ||
        !isSameOrgContext(context?.originOrg) ||
        ((context?.originSlug ?? '') !== '' && activeSlugRef.current !== context?.originSlug) ||
        getCacheEpoch(queryClient) !== (context?.originEpoch ?? getCacheEpoch(queryClient))
      ) {
        return;
      }
      setRetroResult(res);
      setActionError(null);
    },
    onError: (err, _vars, context) => {
      if (
        requestSeqRef.current !== (context?.seq ?? requestSeqRef.current) ||
        activePackIdRef.current !== (context?.originPackId ?? packId) ||
        !isSameOrgContext(context?.originOrg) ||
        ((context?.originSlug ?? '') !== '' && activeSlugRef.current !== context?.originSlug) ||
        getCacheEpoch(queryClient) !== (context?.originEpoch ?? getCacheEpoch(queryClient))
      ) {
        return;
      }
      setActionError(errorMessage(err));
    },
  });

  const isPending = mode === 'client' ? clientMutation.isPending : retroMutation.isPending;
  const activeResult = mode === 'client' ? clientResult : retroResult;

  const fallbackNotice = useMemo(() => {
    if (!activeResult || activeResult.source !== 'deterministic') return null;
    const key = resolveFallbackNoticeKey(activeResult.aiState);
    if (!key) return null;
    return key === 'fallbackUnavailable' ? t(key, { gm }) : t(key);
  }, [activeResult, gm, t]);

  const handleTrigger = () => {
    setActionError(null);
    if (mode === 'client') {
      clientMutation.mutate();
    } else {
      retroMutation.mutate();
    }
  };

  const handleDismiss = () => {
    requestSeqRef.current += 1;
    setClientResult(null);
    setRetroResult(null);
    setActionError(null);
  };

  const handleApply = () => {
    if (props.mode === 'client' && clientResult) {
      props.onApplyClientSummary({
        clientSummaryMd: clientResult.clientSummaryMd,
        highlights: clientResult.highlights,
      });
      toast(t('appliedClientToast'), 'success');
      return;
    }
    if (props.mode === 'retro' && retroResult) {
      props.onApplyRetrospective({
        retroWhatWentWell: retroResult.retroWentWell,
        retroWhatToImprove: retroResult.retroImprove,
        retroActionItems: retroResult.retroActionItems.map((item) => ({
          title: item.title,
          owner: item.owner,
          dueOn: item.dueDate,
          createSop: item.createSop,
        })),
      });
      toast(t('appliedRetroToast'), 'success');
    }
  };

  return (
    <div
      className="space-y-2.5 rounded-md border border-border bg-muted/20 p-3"
      data-testid={`project-handover-vy-bar-${mode}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">
          {mode === 'client' ? t('clientBoundaryHint') : t('retroBoundaryHint')}
        </p>

        <Button
          type="button"
          variant="outline"
          size="sm"
          loading={isPending}
          disabled={disabled}
          onClick={handleTrigger}
          data-testid={`project-handover-vy-trigger-${mode}`}
          className="min-h-11 max-w-full gap-1.5 text-xs md:min-h-8"
        >
          <ProjectIcon name="sparkles" className="size-3.5 shrink-0 text-primary" />
          <span className="truncate">
            {isPending
              ? t('loadingBtn')
              : mode === 'client'
                ? t('clientTriggerBtn')
                : t('retroTriggerBtn')}
          </span>
        </Button>
      </div>

      {actionError && (
        <div data-testid={`project-handover-vy-error-${mode}`}>
          <ErrorText>{actionError}</ErrorText>
        </div>
      )}

      {activeResult && (
        <ProposalSurface
          as="div"
          proposed={activeResult.source === 'ai'}
          data-testid={`project-handover-vy-proposal-${mode}`}
          className="space-y-3"
        >
          <CoworkerAttribution
            coworker="gm"
            title={
              mode === 'client'
                ? t('clientProposalTitle', { gm })
                : t('retroProposalTitle', { gm })
            }
            titleAs="h3"
            badgeLabel={
              activeResult.source === 'ai' ? t('badgeAi', { gm }) : t('badgeDeterministic')
            }
            badgeVariant={activeResult.source === 'ai' ? 'proposal' : 'secondary'}
            badgeTestId={`project-handover-vy-badge-${mode}`}
            source={fallbackNotice}
            sourceTestId={`project-handover-vy-fallback-${mode}`}
            aside={
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={handleDismiss}
                data-testid={`project-handover-vy-dismiss-${mode}`}
                className="min-h-11 px-2.5 text-xs md:min-h-8"
              >
                {t('dismissBtn')}
              </Button>
            }
          />

          {mode === 'client' && clientResult && (
            <div className="space-y-2" data-testid="project-handover-vy-client-preview">
              {clientResult.highlights.length > 0 && (
                <div className="space-y-1">
                  <p className="text-xs font-medium text-foreground">{t('clientHighlightsLabel')}</p>
                  <ul className="list-disc space-y-1 pl-4 text-xs text-muted-foreground">
                    {clientResult.highlights.map((item, idx) => (
                      <li key={idx}>{item}</li>
                    ))}
                  </ul>
                </div>
              )}
              <div className="rounded-md border border-border bg-card p-2.5">
                <p className="whitespace-pre-line break-words text-xs leading-relaxed text-foreground">
                  {clientResult.clientSummaryMd}
                </p>
              </div>
            </div>
          )}

          {mode === 'retro' && retroResult && (
            <div className="space-y-2.5" data-testid="project-handover-vy-retro-preview">
              <p className="text-xs text-muted-foreground" data-testid="project-handover-vy-margin-scope">
                {retroResult.includedInternalMargin
                  ? t('retroMarginIncluded')
                  : t('retroMarginRedacted')}
              </p>

              <div className="space-y-1 rounded-md border border-border bg-card p-2.5">
                <p className="text-xs font-medium text-foreground">{t('retroWentWellLabel')}</p>
                <p className="whitespace-pre-line break-words text-xs leading-relaxed text-foreground">
                  {retroResult.retroWentWell}
                </p>
              </div>

              <div className="space-y-1 rounded-md border border-border bg-card p-2.5">
                <p className="text-xs font-medium text-foreground">{t('retroImproveLabel')}</p>
                <p className="whitespace-pre-line break-words text-xs leading-relaxed text-foreground">
                  {retroResult.retroImprove}
                </p>
              </div>

              {retroResult.retroActionItems.length > 0 && (
                <div className="space-y-1 rounded-md border border-border bg-card p-2.5">
                  <p className="text-xs font-medium text-foreground">{t('retroActionItemsLabel')}</p>
                  <ul className="list-disc space-y-1 pl-4 text-xs text-foreground">
                    {retroResult.retroActionItems.map((item, idx) => (
                      <li key={idx}>
                        <span>{item.title}</span>
                        {item.createSop && (
                          <span className="ml-1.5 inline-block rounded bg-muted px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">
                            {t('retroSopTag')}
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <p className="text-xs text-muted-foreground">{t('reviewHint')}</p>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={handleDismiss}
                data-testid={`project-handover-vy-cancel-${mode}`}
                className="min-h-11 shrink-0 text-xs md:min-h-8"
              >
                {t('dismissBtn')}
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={disabled}
                onClick={handleApply}
                data-testid={`project-handover-vy-apply-${mode}`}
                className="min-h-11 shrink-0 text-xs md:min-h-8"
              >
                {t('applyBtn')}
              </Button>
            </div>
          </div>
        </ProposalSurface>
      )}
    </div>
  );
}
