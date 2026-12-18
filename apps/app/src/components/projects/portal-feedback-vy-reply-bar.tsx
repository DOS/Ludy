// SPDX-License-Identifier: AGPL-3.0-only
// Wave 29B Slice 3 (#9788, Refs #9785):
// Standalone @Vy Client-Safe Status Reply Drafter bar mounted per client portal feedback row.
// Strictly Vy (gm) only, zero DB writes, cross-org & cache-epoch guarded (#9331/#9364),
// >= 44px mobile touch targets, tone toggle (polite / concise), AI vs AI-off provenance badge,
// and 1-click prefill into the human reply input (never auto-sends).
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type {
  ProjectPortalFeedbackDraftReplyResult,
  ProjectPortalReplyDraftTone,
} from '@ludy/kernel-contract';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { errorMessage, orpc } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { toast } from '../../lib/toast.ts';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText } from '../ui.tsx';

export interface PortalFeedbackVyReplyBarProps {
  projectId: string;
  feedbackId: string;
  slug?: string | undefined;
  disabled?: boolean | undefined;
  onPrefillReply: (draftReply: string) => void;
}

export function PortalFeedbackVyReplyBar({
  projectId,
  feedbackId,
  slug,
  disabled = false,
  onPrefillReply,
}: PortalFeedbackVyReplyBarProps) {
  const t = useTranslations('projects.portal.admin');
  const locale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';
  const queryClient = useQueryClient();

  const [tone, setTone] = useState<ProjectPortalReplyDraftTone>('polite');
  const [result, setResult] = useState<ProjectPortalFeedbackDraftReplyResult | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const activeSlugRef = useRef(slug ?? '');
  activeSlugRef.current = slug ?? '';
  const activeFeedbackIdRef = useRef(feedbackId);
  activeFeedbackIdRef.current = feedbackId;
  const requestSeqRef = useRef(0);

  useEffect(() => {
    requestSeqRef.current += 1;
    setResult(null);
    setActionError(null);
  }, [slug, projectId, feedbackId]);

  const draftMutation = useMutation({
    mutationFn: (vars: { tone: ProjectPortalReplyDraftTone }) =>
      orpc.projects.portal.feedback.draftReplyWithVy.call({
        projectId,
        feedbackId,
        tone: vars.tone,
        locale,
      }),
    onMutate: () => {
      const seq = requestSeqRef.current + 1;
      requestSeqRef.current = seq;
      return {
        originOrg: captureCurrentOrg(),
        originSlug: activeSlugRef.current,
        originFeedbackId: activeFeedbackIdRef.current,
        originEpoch: getCacheEpoch(queryClient),
        seq,
      };
    },
    onSuccess: (res, _vars, context) => {
      const seq = context?.seq ?? requestSeqRef.current;
      const originSlug = context?.originSlug ?? '';
      const originFeedbackId = context?.originFeedbackId ?? feedbackId;
      const originEpoch = context?.originEpoch ?? getCacheEpoch(queryClient);
      if (
        requestSeqRef.current !== seq ||
        activeFeedbackIdRef.current !== originFeedbackId ||
        !isSameOrgContext(context?.originOrg) ||
        (originSlug !== '' && activeSlugRef.current !== originSlug) ||
        getCacheEpoch(queryClient) !== originEpoch
      ) {
        return;
      }
      setResult(res);
      setActionError(null);
    },
    onError: (err, _vars, context) => {
      const seq = context?.seq ?? requestSeqRef.current;
      const originSlug = context?.originSlug ?? '';
      const originFeedbackId = context?.originFeedbackId ?? feedbackId;
      const originEpoch = context?.originEpoch ?? getCacheEpoch(queryClient);
      if (
        requestSeqRef.current !== seq ||
        activeFeedbackIdRef.current !== originFeedbackId ||
        !isSameOrgContext(context?.originOrg) ||
        (originSlug !== '' && activeSlugRef.current !== originSlug) ||
        getCacheEpoch(queryClient) !== originEpoch
      ) {
        return;
      }
      setActionError(errorMessage(err));
    },
  });

  const fallbackNotice = useMemo(() => {
    if (!result || result.source !== 'deterministic') return null;
    switch (result.fallbackReason) {
      case 'ai_off':
        return t('feedbackVyReplyFallbackAiOff');
      case 'budget_exceeded':
        return t('feedbackVyReplyFallbackBudget');
      case 'leak_refused':
        return t('feedbackVyReplyFallbackLeakRefused');
      case 'unavailable':
        return t('feedbackVyReplyFallbackUnavailable');
      default:
        return null;
    }
  }, [result, t]);

  return (
    <div
      className="space-y-2 rounded-md border border-border bg-muted/20 p-2.5"
      data-testid={`portal-feedback-vy-reply-bar-${feedbackId}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div
          role="group"
          aria-label={t('feedbackVyReplyToneGroupLabel')}
          className="inline-flex items-center gap-1 rounded-md border border-border bg-background p-0.5"
        >
          <Button
            type="button"
            variant={tone === 'polite' ? 'secondary' : 'ghost'}
            size="sm"
            aria-pressed={tone === 'polite'}
            disabled={disabled || draftMutation.isPending}
            onClick={() => setTone('polite')}
            data-testid={`portal-feedback-vy-tone-polite-${feedbackId}`}
            className="min-h-11 px-2.5 text-xs md:min-h-8"
          >
            {t('feedbackVyReplyTonePolite')}
          </Button>
          <Button
            type="button"
            variant={tone === 'concise' ? 'secondary' : 'ghost'}
            size="sm"
            aria-pressed={tone === 'concise'}
            disabled={disabled || draftMutation.isPending}
            onClick={() => setTone('concise')}
            data-testid={`portal-feedback-vy-tone-concise-${feedbackId}`}
            className="min-h-11 px-2.5 text-xs md:min-h-8"
          >
            {t('feedbackVyReplyToneConcise')}
          </Button>
        </div>

        <Button
          type="button"
          variant="outline"
          size="sm"
          loading={draftMutation.isPending}
          disabled={disabled}
          onClick={() => {
            setActionError(null);
            draftMutation.mutate({ tone });
          }}
          data-testid={`portal-feedback-vy-draft-btn-${feedbackId}`}
          className="min-h-11 max-w-full gap-1.5 text-xs md:min-h-8"
        >
          <ProjectIcon name="sparkles" className="size-3.5 shrink-0 text-primary" />
          <span className="truncate">
            {draftMutation.isPending ? t('feedbackVyReplyLoading') : t('feedbackVyReplyTriggerBtn')}
          </span>
        </Button>
      </div>

      {actionError && (
        <div data-testid={`portal-feedback-vy-error-${feedbackId}`}>
          <ErrorText>{actionError}</ErrorText>
        </div>
      )}

      {result && (
        <ProposalSurface
          as="div"
          proposed={result.source === 'ai'}
          data-testid={`portal-feedback-vy-draft-card-${feedbackId}`}
          className="space-y-2.5"
        >
          <CoworkerAttribution
            coworker="gm"
            title={t('feedbackVyReplyDraftTitle')}
            titleAs="h3"
            badgeLabel={
              result.source === 'ai'
                ? t('feedbackVyReplyBadgeAi')
                : t('feedbackVyReplyBadgeDeterministic')
            }
            badgeVariant={result.source === 'ai' ? 'proposal' : 'secondary'}
            badgeTestId={`portal-feedback-vy-source-badge-${feedbackId}`}
            source={fallbackNotice}
            sourceTestId={`portal-feedback-vy-fallback-notice-${feedbackId}`}
            aside={
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  requestSeqRef.current += 1;
                  setResult(null);
                  setActionError(null);
                }}
                data-testid={`portal-feedback-vy-dismiss-${feedbackId}`}
                className="min-h-11 px-2 text-xs md:min-h-7"
              >
                {t('feedbackVyReplyDismissBtn')}
              </Button>
            }
          />

          <p
            className="break-words whitespace-pre-line rounded-md border border-border bg-card p-2.5 text-xs leading-relaxed text-foreground"
            data-testid={`portal-feedback-vy-draft-text-${feedbackId}`}
          >
            {result.draftReply}
          </p>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-muted-foreground">{t('feedbackVyReplyReviewHint')}</p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={disabled}
              onClick={() => {
                onPrefillReply(result.draftReply);
                toast(t('feedbackVyReplyPrefilledToast'), 'success');
              }}
              data-testid={`portal-feedback-vy-apply-btn-${feedbackId}`}
              className="min-h-11 shrink-0 text-xs md:min-h-8"
            >
              {t('feedbackVyReplyApplyBtn')}
            </Button>
          </div>
        </ProposalSurface>
      )}
    </div>
  );
}
