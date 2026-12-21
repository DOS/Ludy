// SPDX-License-Identifier: AGPL-3.0-only
// Privacy-preserving per-page signer engagement card + optional metered Vy follow-up draft (#11285, Wave 37C Slice 105).
// Displays per-page view counts, horizontal dwell bars, highlighted top-read page, and a 1-click Vy follow-up copy
// generator (100% AI-off parity, copy-only human review, never auto-sends).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useId, useMemo, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type {
  SignEnvelopeEngagementPageItem,
  SignEnvelopeEngagementResult,
  SignInviteDraftInput,
  SignInviteDraftResult,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { errorMessage, orpc } from '../../lib/api.ts';
import { isConfidentialAiDraftRefusal } from '../../lib/sign-expiring-links.ts';
import { toast } from '../../lib/toast.ts';
import { AiActionButton } from '../ai-action-button.tsx';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText } from '../ui.tsx';

const ALL_SIGNERS_KEY = '__all__';

export function formatEngagementDuration(dwellMs: number, locale: 'vi' | 'en'): string {
  const totalSeconds = Math.max(0, Math.round(dwellMs / 1000));
  if (totalSeconds < 60) {
    return locale === 'en' ? `${totalSeconds}s` : `${totalSeconds} giây`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (seconds === 0) {
    return locale === 'en' ? `${minutes}m` : `${minutes} phút`;
  }
  return locale === 'en' ? `${minutes}m ${seconds}s` : `${minutes} phút ${seconds} giây`;
}

export interface EnvelopeEngagementCardProps {
  envelopeId: string;
  docTitle: string;
  envelopeStatus: string;
  confidentialBlocked?: boolean | undefined;
  engagementOverride?: SignEnvelopeEngagementResult | null | undefined;
  onDraftOverride?: ((input: SignInviteDraftInput) => Promise<SignInviteDraftResult>) | undefined;
}

export function EnvelopeEngagementCard({
  envelopeId,
  docTitle,
  envelopeStatus,
  confidentialBlocked = false,
  engagementOverride,
  onDraftOverride,
}: EnvelopeEngagementCardProps) {
  const t = useTranslations('sign.engagement');
  const tComposer = useTranslations('sign.inviteComposer');
  const locale: 'vi' | 'en' = useLocale().startsWith('en') ? 'en' : 'vi';
  const selectId = useId();

  const [selectedSignerId, setSelectedSignerId] = useState<string>(ALL_SIGNERS_KEY);
  const [draftResult, setDraftResult] = useState<SignInviteDraftResult | null>(null);
  const [draftDismissed, setDraftDismissed] = useState(false);

  const engagementOrpc = (
    orpc as {
      sign?: {
        envelope?: {
          engagement?: typeof orpc.sign.envelope.engagement;
        };
      };
    } | undefined
  )?.sign?.envelope?.engagement;

  const draftOrpc = (
    orpc as {
      sign?: {
        ai?: {
          draft_invite?: typeof orpc.sign.ai.draft_invite;
        };
      };
    } | undefined
  )?.sign?.ai?.draft_invite;

  const queryEnabled = engagementOverride === undefined && envelopeStatus !== 'draft' && Boolean(engagementOrpc);

  const engagementQuery = useQuery(
    engagementOrpc
      ? {
          ...engagementOrpc.queryOptions({ input: { envelopeId } }),
          enabled: queryEnabled,
          staleTime: 30_000,
        }
      : {
          queryKey: ['sign', 'envelope', 'engagement', envelopeId, 'noop'],
          queryFn: async (): Promise<SignEnvelopeEngagementResult | null> => null,
          enabled: false,
        },
  );

  const data = engagementOverride !== undefined ? engagementOverride : (engagementQuery.data ?? null);

  const draftMutation = useMutation(
    onDraftOverride
      ? {
          mutationFn: onDraftOverride,
          onSuccess: (res) => {
            setDraftResult(res);
            setDraftDismissed(false);
          },
          onError: (err) => {
            if (isConfidentialAiDraftRefusal(err)) return;
            toast(errorMessage(err), 'error');
          },
        }
      : draftOrpc
        ? {
            ...draftOrpc.mutationOptions(),
            onSuccess: (res) => {
              setDraftResult(res);
              setDraftDismissed(false);
            },
            onError: (err) => {
              if (isConfidentialAiDraftRefusal(err)) return;
              toast(errorMessage(err), 'error');
            },
          }
        : {
            mutationFn: async (_input: SignInviteDraftInput): Promise<SignInviteDraftResult> => {
              throw new Error('sign.ai.draft_invite unavailable');
            },
          },
  );

  const activeScope = useMemo(() => {
    if (!data) {
      return {
        signerId: undefined as string | undefined,
        signerName: undefined as string | undefined,
        roleLabel: undefined as string | undefined,
        totalViewCount: 0,
        totalDwellMs: 0,
        topPageNumber: null as number | null,
        pages: [] as SignEnvelopeEngagementPageItem[],
      };
    }
    if (selectedSignerId !== ALL_SIGNERS_KEY) {
      const matched = data.signers.find((s) => s.signerId === selectedSignerId);
      if (matched) {
        return {
          signerId: matched.signerId,
          signerName: matched.signerName,
          roleLabel: matched.roleLabel,
          totalViewCount: matched.totalViewCount,
          totalDwellMs: matched.totalDwellMs,
          topPageNumber: matched.topPageNumber,
          pages: matched.pages,
        };
      }
    }
    const primarySigner = data.signers.find((s) => s.totalViewCount > 0) ?? data.signers[0];
    return {
      signerId: primarySigner?.signerId,
      signerName: primarySigner?.signerName,
      roleLabel: primarySigner?.roleLabel,
      totalViewCount: data.totalViewCount,
      totalDwellMs: data.totalDwellMs,
      topPageNumber: data.topPageNumber,
      pages: data.pages,
    };
  }, [data, selectedSignerId]);

  const maxDwellMs = useMemo(() => {
    let max = 0;
    for (const p of activeScope.pages) {
      if (p.dwellMs > max) max = p.dwellMs;
    }
    return max;
  }, [activeScope.pages]);

  const topPageDwellMs = useMemo(() => {
    if (activeScope.topPageNumber === null) return undefined;
    return activeScope.pages.find((p) => p.pageNumber === activeScope.topPageNumber)?.dwellMs;
  }, [activeScope.pages, activeScope.topPageNumber]);

  const canDraftFollowup =
    !confidentialBlocked &&
    Boolean(onDraftOverride || draftOrpc) &&
    activeScope.topPageNumber !== null &&
    !draftMutation.isPending;

  const handleDraftFollowup = () => {
    if (!canDraftFollowup || activeScope.topPageNumber === null) return;
    draftMutation.mutate({
      envelopeId,
      ...(activeScope.signerId ? { signerId: activeScope.signerId } : {}),
      docTitle: docTitle.trim().slice(0, 300) || undefined,
      ...(activeScope.signerName ? { recipientName: activeScope.signerName.slice(0, 200) } : {}),
      ...(activeScope.roleLabel ? { recipientRoleLabel: activeScope.roleLabel.slice(0, 120) } : {}),
      tone: 'friendly',
      language: locale,
      isReminder: true,
      focusPageNumber: activeScope.topPageNumber,
      ...(topPageDwellMs && topPageDwellMs >= 100 ? { focusPageDwellMs: topPageDwellMs } : {}),
    });
  };

  const handleCopyDraft = async () => {
    if (!draftResult) return;
    const text = `${draftResult.subject}\n\n${draftResult.message}`;
    try {
      await navigator.clipboard.writeText(text);
      toast(t('copiedToast'));
    } catch {
      toast(t('copyFailedToast'), 'error');
    }
  };

  if (envelopeStatus === 'draft') return null;

  return (
    <Card data-testid="sign-envelope-engagement-card">
      <CardHeader className="pb-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-sm">{t('heading')}</CardTitle>
          {activeScope.totalViewCount > 0 ? (
            <Badge variant="secondary" className="text-xs" data-testid="sign-engagement-total-views">
              {t('viewsBadge', { count: String(activeScope.totalViewCount) })}
            </Badge>
          ) : null}
        </div>
        <CardDescription className="text-xs">{t('subtitle')}</CardDescription>
      </CardHeader>

      <CardContent className="space-y-3 text-xs">
        {engagementQuery.isLoading && engagementOverride === undefined ? (
          <p className="text-muted-foreground">{t('loading')}</p>
        ) : engagementQuery.isError && engagementOverride === undefined ? (
          <ErrorText error={engagementQuery.error} />
        ) : !data || activeScope.pages.length === 0 ? (
          <p className="rounded-md border border-dashed border-border bg-muted/30 px-3 py-2.5 text-muted-foreground" data-testid="sign-engagement-empty">
            {t('empty')}
          </p>
        ) : (
          <>
            {data.signers.length > 1 ? (
              <div className="space-y-1">
                <Label htmlFor={selectId} className="text-xs">
                  {t('signerFilterLabel')}
                </Label>
                <NativeSelect
                  id={selectId}
                  className="min-h-11 w-full [&_select]:min-h-11"
                  value={selectedSignerId}
                  onChange={(e) => setSelectedSignerId(e.target.value)}
                  data-testid="sign-engagement-signer-select"
                >
                  <NativeSelectOption value={ALL_SIGNERS_KEY}>{t('allSigners')}</NativeSelectOption>
                  {data.signers.map((s) => (
                    <NativeSelectOption key={s.signerId} value={s.signerId}>
                      {s.signerName} ({s.roleLabel})
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            ) : null}

            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-2.5 py-2">
              <div className="space-y-0.5">
                <span className="text-muted-foreground">{t('totalTimeLabel')}: </span>
                <span className="font-medium text-foreground" data-testid="sign-engagement-total-time">
                  {formatEngagementDuration(activeScope.totalDwellMs, locale)}
                </span>
              </div>
              {activeScope.topPageNumber !== null ? (
                <Badge variant="outline" className="text-xs" data-testid="sign-engagement-top-page">
                  {t('topPageBadge', { page: String(activeScope.topPageNumber) })}
                </Badge>
              ) : null}
            </div>

            <ul className="space-y-2" aria-label={t('barsAriaLabel')} data-testid="sign-engagement-bars">
              {activeScope.pages.map((page) => {
                const isTop = page.pageNumber === activeScope.topPageNumber;
                const widthPct = maxDwellMs > 0 ? Math.max(8, Math.round((page.dwellMs / maxDwellMs) * 100)) : 8;
                return (
                  <li
                    key={page.pageNumber}
                    className="space-y-1"
                    data-testid={`sign-engagement-page-${page.pageNumber}`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className={isTop ? 'font-semibold text-foreground' : 'text-foreground'}>
                        {t('pageLabel', { page: String(page.pageNumber) })}
                        {isTop ? ` (${t('mostReadTag')})` : ''}
                      </span>
                      <span className="shrink-0 text-muted-foreground">
                        {t('pageStats', {
                          views: String(page.viewCount),
                          duration: formatEngagementDuration(page.dwellMs, locale),
                        })}
                      </span>
                    </div>
                    <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                      <div
                        className={isTop ? 'h-full rounded-full bg-primary' : 'h-full rounded-full bg-primary/50'}
                        style={{ width: `${widthPct}%` }}
                      />
                    </div>
                  </li>
                );
              })}
            </ul>

            {confidentialBlocked ? (
              <p className="text-muted-foreground" data-testid="sign-engagement-confidential-note">
                {t('confidentialNote')}
              </p>
            ) : (
              <div className="space-y-2 border-t border-border pt-2.5">
                <AiActionButton
                  aiModule="sign"
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11 w-full gap-1.5"
                  disabled={!canDraftFollowup}
                  loading={draftMutation.isPending}
                  onClick={handleDraftFollowup}
                  data-testid="sign-engagement-vy-followup-btn"
                >
                  <NavIcon name="appAi" className="text-proposal" />
                  <span>
                    {draftMutation.isPending
                      ? t('draftingFollowup')
                      : t('vyFollowupButton', { page: String(activeScope.topPageNumber ?? 1) })}
                  </span>
                </AiActionButton>

                {draftMutation.isError && !isConfidentialAiDraftRefusal(draftMutation.error) ? (
                  <ErrorText error={draftMutation.error} />
                ) : null}

                {draftResult && !draftDismissed ? (
                  <ProposalSurface
                    title={t('proposalTitle')}
                    attribution={<CoworkerAttribution coworker="vy" />}
                    data-testid="sign-engagement-vy-proposal"
                  >
                    <div className="space-y-2 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-1.5">
                        <Badge variant="outline" className="text-xs">
                          {tComposer(`statuses.${draftResult.ai}`)}
                        </Badge>
                        <span className="text-muted-foreground">{t('advisoryHint')}</span>
                      </div>
                      <div className="space-y-1 rounded border border-border bg-card p-2">
                        <p className="font-medium text-foreground [overflow-wrap:anywhere]" data-testid="sign-engagement-draft-subject">
                          {draftResult.subject}
                        </p>
                        <p className="whitespace-pre-line text-muted-foreground [overflow-wrap:anywhere]" data-testid="sign-engagement-draft-message">
                          {draftResult.message}
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          type="button"
                          size="sm"
                          variant="default"
                          className="min-h-11 flex-1"
                          onClick={() => void handleCopyDraft()}
                          data-testid="sign-engagement-copy-draft-btn"
                        >
                          {t('copyDraftButton')}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="min-h-11"
                          onClick={() => setDraftDismissed(true)}
                          data-testid="sign-engagement-dismiss-draft-btn"
                        >
                          {t('dismissDraftButton')}
                        </Button>
                      </div>
                    </div>
                  </ProposalSurface>
                ) : null}
              </div>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
