// SPDX-License-Identifier: AGPL-3.0-only
// Calm 1-glance sent-envelope progress hero with visual signer timeline, 1-tap action bar,
// and deterministic Vy next-step nudge (Slice 90, #8934).
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { COWORKER_ROSTER } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent } from '@ludy/ui/components/card';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import type { SignEnvelopeStatus, SignRoutingMode } from '../../lib/sign-fields.ts';
import { copyTextToClipboard } from '../../lib/sign-hash.ts';
import {
  buildSentProgressSummary,
  buildSentVyNudge,
  isSentDetailHeroStatus,
  resolveSentPrimaryActions,
  type SignSentDeadlineInfo,
  type SignSentSignerInput,
  type SignSentSignerStage,
} from '../../lib/sign-sent-detail-summary.ts';

export interface SignSentProgressHeroProps {
  readonly orgSlug: string;
  readonly envelopeId: string;
  readonly envelopeTitle: string;
  readonly status: SignEnvelopeStatus;
  readonly routingMode: SignRoutingMode;
  readonly sourceKind?: string | null | undefined;
  readonly expiresAt: string | null | undefined;
  readonly signers: readonly SignSentSignerInput[];
  readonly canWriteSign: boolean;
  readonly canRemindViaZalo: boolean;
  readonly canCopyZaloReminder: boolean;
  readonly canCopyLink: boolean;
  readonly canExtendExpiry: boolean;
  readonly hasDownloadablePdf: boolean;
  readonly hasSealedPdf: boolean;
  readonly downloadingDossier?: boolean | undefined;
  readonly onRemindZalo?: ((signerId?: string) => void | Promise<void>) | undefined;
  readonly onCopyLink?: ((signerId: string) => void | Promise<void>) | undefined;
  readonly onExtendExpiry?: (() => void) | undefined;
  readonly onDownloadPdf?: (() => void | Promise<void>) | undefined;
  readonly onDownloadDossier?: (() => void | Promise<void>) | undefined;
  readonly nowMs?: number | undefined;
}

type HeroBusyAction = 'remind' | 'copy_link' | 'download_pdf' | 'download_dossier' | null;

function stageBadgeVariant(stage: SignSentSignerStage): 'success' | 'brand' | 'warning' | 'destructive' {
  if (stage === 'signed') return 'success';
  if (stage === 'viewed') return 'brand';
  if (stage === 'declined') return 'destructive';
  return 'warning';
}

function stageStepCircleClass(stage: SignSentSignerStage, isCurrentTurn: boolean): string {
  if (stage === 'signed') {
    return 'border-primary/40 bg-primary/15 text-primary';
  }
  if (stage === 'declined') {
    return 'border-destructive/40 bg-destructive/15 text-destructive';
  }
  if (stage === 'viewed' || isCurrentTurn) {
    return 'border-primary/50 bg-card text-foreground ring-2 ring-primary/20';
  }
  return 'border-border bg-muted text-muted-foreground';
}

function deadlineBadgeVariant(deadline: SignSentDeadlineInfo): 'success' | 'warning' | 'destructive' | 'outline' {
  if (deadline.kind === 'completed') return 'success';
  if (deadline.kind === 'expired') return 'destructive';
  if (deadline.kind === 'soon_hours' || deadline.kind === 'soon_days') return 'warning';
  return 'outline';
}

export function SignSentProgressHero({
  orgSlug,
  envelopeId,
  envelopeTitle,
  status,
  routingMode,
  sourceKind,
  expiresAt,
  signers,
  canWriteSign,
  canRemindViaZalo,
  canCopyZaloReminder,
  canCopyLink,
  canExtendExpiry,
  hasDownloadablePdf,
  hasSealedPdf,
  downloadingDossier = false,
  onRemindZalo,
  onCopyLink,
  onExtendExpiry,
  onDownloadPdf,
  onDownloadDossier,
  nowMs,
}: SignSentProgressHeroProps) {
  const t = useTranslations('sign.sentDetailV2');
  const locale = useLocale();
  const f = useFormat();

  const [busyAction, setBusyAction] = useState<HeroBusyAction>(null);
  const [announcement, setAnnouncement] = useState('');
  const [vyCopied, setVyCopied] = useState(false);
  const busyActionRef = useRef<HeroBusyAction>(null);
  const scopeKeyRef = useRef(`${orgSlug}\0${envelopeId}`);

  // Reset local UI, Vy copy state, and live announcements cleanly on org or envelope change.
  useEffect(() => {
    scopeKeyRef.current = `${orgSlug}\0${envelopeId}`;
    busyActionRef.current = null;
    setBusyAction(null);
    setAnnouncement('');
    setVyCopied(false);
  }, [orgSlug, envelopeId]);

  const summary = useMemo(
    () =>
      buildSentProgressSummary({
        status,
        routingMode,
        expiresAt,
        signers,
        nowMs,
      }),
    [status, routingMode, expiresAt, signers, nowMs],
  );

  const actions = useMemo(
    () =>
      resolveSentPrimaryActions({
        status,
        canWriteSign,
        canRemindViaZalo,
        canCopyZaloReminder,
        canCopyLink: Boolean(canCopyLink && summary.nextPendingSigner),
        canExtendExpiry,
        hasDownloadablePdf,
      }),
    [
      status,
      canWriteSign,
      canRemindViaZalo,
      canCopyZaloReminder,
      canCopyLink,
      summary.nextPendingSigner,
      canExtendExpiry,
      hasDownloadablePdf,
    ],
  );

  const nudge = useMemo(
    () =>
      buildSentVyNudge({
        status,
        envelopeTitle,
        sourceKind,
        summary,
        canWriteSign,
        canExtendExpiry,
        locale: locale === 'en' ? 'en' : 'vi',
      }),
    [status, envelopeTitle, sourceKind, summary, canWriteSign, canExtendExpiry, locale],
  );

  if (!isSentDetailHeroStatus(status)) {
    return null;
  }

  const headline =
    status === 'completed'
      ? t('headlineCompleted', {
          signed: String(summary.signedCount),
          total: String(summary.totalActionableCount),
        })
      : status === 'declined'
        ? t('headlineDeclined')
        : status === 'expired'
          ? t('headlineExpired')
          : status === 'voided'
            ? t('headlineVoided')
            : t('headlineInProgress', {
                signed: String(summary.signedCount),
                total: String(summary.totalActionableCount),
              });

  const deadlineLabel =
    summary.deadline.kind === 'completed'
      ? t('deadlineCompleted')
      : summary.deadline.kind === 'expired'
        ? t('deadlineExpired')
        : summary.deadline.kind === 'soon_hours'
          ? t('deadlineHoursLeft', { count: String(summary.deadline.value) })
          : summary.deadline.kind === 'soon_days' || summary.deadline.kind === 'normal_days'
            ? t('deadlineDaysLeft', { count: String(summary.deadline.value) })
            : null;

  const nudgeText =
    nudge.kind === 'confidential_guard'
      ? t('vyNudgeConfidential')
      : nudge.kind === 'expiring_soon'
        ? nudge.deadlineUnit === 'hours'
          ? t('vyNudgeExpiringHours', {
              name: nudge.targetSignerName ?? t('signerFallback'),
              count: String(nudge.deadlineHoursOrDays),
            })
          : t('vyNudgeExpiringDays', {
              name: nudge.targetSignerName ?? t('signerFallback'),
              count: String(nudge.deadlineHoursOrDays),
            })
        : nudge.kind === 'remind_viewed'
          ? t('vyNudgeViewed', { name: nudge.targetSignerName ?? t('signerFallback') })
          : nudge.kind === 'remind_waiting'
            ? t('vyNudgeWaiting', { name: nudge.targetSignerName ?? t('signerFallback') })
            : nudge.kind === 'completed_download'
              ? t('vyNudgeCompleted')
              : nudge.kind === 'declined_review'
                ? t('vyNudgeDeclined', { name: nudge.targetSignerName ?? t('signerFallback') })
                : nudge.kind === 'expired_extend'
                  ? t('vyNudgeExpiredExtend')
                  : null;

  const runAction = async (kind: Exclude<HeroBusyAction, null>, fn: () => void | Promise<void>, announceText: string) => {
    if (busyActionRef.current !== null) return;
    const actionScope = scopeKeyRef.current;
    busyActionRef.current = kind;
    setBusyAction(kind);
    try {
      await fn();
      if (scopeKeyRef.current === actionScope) {
        setAnnouncement(announceText);
      }
    } finally {
      if (scopeKeyRef.current === actionScope) {
        busyActionRef.current = null;
        setBusyAction(null);
      }
    }
  };

  const handleCopyVyNudge = async () => {
    if (!nudge.copyText) return;
    const actionScope = scopeKeyRef.current;
    const copied = await copyTextToClipboard(nudge.copyText);
    if (copied && scopeKeyRef.current === actionScope) {
      setVyCopied(true);
      setAnnouncement(t('announceVyCopied', { name: COWORKER_ROSTER.gm }));
    }
  };

  const isDossierBusy = downloadingDossier || busyAction === 'download_dossier';

  return (
    <Card className="border-border/80 bg-card shadow-sm" data-testid="sign-sent-progress-hero">
      <CardContent className="space-y-4 p-4 sm:p-5">
        <div role="status" aria-live="polite" className="sr-only" data-testid="sign-sent-hero-live">
          {announcement}
        </div>

        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold text-foreground sm:text-base" data-testid="sign-sent-hero-headline">
                {headline}
              </h2>
              <Badge variant="outline" className="text-xs">
                {routingMode === 'sequential' ? t('routingSequential') : t('routingParallel')}
              </Badge>
              {summary.ccCount > 0 ? (
                <Badge variant="secondary" className="text-xs">
                  {t('ccCountBadge', { count: String(summary.ccCount) })}
                </Badge>
              ) : null}
              {deadlineLabel ? (
                <Badge
                  variant={deadlineBadgeVariant(summary.deadline)}
                  className="text-xs"
                  data-testid="sign-sent-deadline-badge"
                >
                  {deadlineLabel}
                </Badge>
              ) : null}
            </div>

            <div className="flex items-center gap-3">
              <div
                role="progressbar"
                aria-valuenow={summary.progressPercent}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-label={t('progressAria', {
                  signed: String(summary.signedCount),
                  total: String(summary.totalActionableCount),
                })}
                className="h-2 flex-1 overflow-hidden rounded-full bg-muted"
                data-testid="sign-sent-progress-bar"
              >
                <div
                  className={cn(
                    'h-full rounded-full transition-all',
                    status === 'declined' || status === 'expired' || status === 'voided'
                      ? 'bg-destructive/70'
                      : 'bg-primary',
                  )}
                  style={{ width: `${summary.progressPercent}%` }}
                />
              </div>
              <span className="shrink-0 text-xs font-medium text-muted-foreground tabular-nums">
                {summary.progressPercent}%
              </span>
            </div>
          </div>
        </div>

        {summary.steps.length > 0 ? (
          <ol
            aria-label={t('timelineAria')}
            className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3"
            data-testid="sign-sent-progress-strip"
          >
            {summary.steps.map((step) => (
              <li
                key={step.id}
                className={cn(
                  'flex items-start gap-2.5 rounded-lg border px-3 py-2.5 text-xs transition-colors',
                  step.isCurrentTurn
                    ? 'border-primary/40 bg-primary/5'
                    : 'border-border/70 bg-muted/20',
                )}
                data-testid={`sign-sent-signer-step-${step.id}`}
                data-stage={step.stage}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    'mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full border text-xs font-semibold tabular-nums',
                    stageStepCircleClass(step.stage, step.isCurrentTurn),
                  )}
                >
                  {step.routingOrder}
                </span>
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="min-w-0 truncate font-medium text-foreground">{step.name}</span>
                    <Badge variant={stageBadgeVariant(step.stage)} className="shrink-0 text-xs">
                      {t(`stages.${step.stage}`)}
                    </Badge>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                    {step.roleLabel ? <span className="truncate">{step.roleLabel}</span> : null}
                    {step.timestamp ? (
                      <span className="tabular-nums">{f.dateTime(step.timestamp)}</span>
                    ) : step.isCurrentTurn ? (
                      <span>{t('currentTurnHint')}</span>
                    ) : null}
                  </div>
                </div>
              </li>
            ))}
          </ol>
        ) : null}

        <div
          className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-3"
          data-testid="sign-sent-action-bar"
        >
          {actions.showRemindZalo && onRemindZalo ? (
            <Button
              type="button"
              size="sm"
              className="min-h-11"
              aria-disabled={busyAction !== null || undefined}
              onClick={() =>
                void runAction(
                  'remind',
                  () => onRemindZalo(summary.nextPendingSigner?.id),
                  t('announceRemindZalo'),
                )
              }
              data-testid="sign-sent-action-remind-zalo"
            >
              {t('actionRemindZalo')}
            </Button>
          ) : null}

          {actions.showCopyLink && onCopyLink && summary.nextPendingSigner ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11"
              aria-disabled={busyAction !== null || undefined}
              onClick={() =>
                void runAction(
                  'copy_link',
                  () => onCopyLink(summary.nextPendingSigner!.id),
                  t('announceCopyLink'),
                )
              }
              data-testid="sign-sent-action-copy-link"
            >
              {t('actionCopyLink')}
            </Button>
          ) : null}

          {actions.showExtendExpiry && onExtendExpiry ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11"
              onClick={() => {
                onExtendExpiry();
                setAnnouncement(t('announceExtendOpened'));
              }}
              data-testid="sign-sent-action-extend-expiry"
            >
              {t('actionExtendExpiry')}
            </Button>
          ) : null}

          {actions.showDownloadPdf && onDownloadPdf ? (
            <Button
              type="button"
              size="sm"
              variant={status === 'completed' ? 'default' : 'outline'}
              className="min-h-11"
              aria-disabled={busyAction !== null || undefined}
              onClick={() =>
                void runAction('download_pdf', () => onDownloadPdf(), t('announceDownloadPdf'))
              }
              data-testid="sign-sent-action-download-pdf"
            >
              {hasSealedPdf ? t('actionDownloadSealedPdf') : t('actionDownloadPdf')}
            </Button>
          ) : null}

          {actions.showDownloadDossier && onDownloadDossier ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11"
              aria-disabled={isDossierBusy || undefined}
              onClick={() => {
                if (isDossierBusy) return;
                void runAction('download_dossier', () => onDownloadDossier(), t('announceDownloadDossier'));
              }}
              data-testid="sign-sent-action-download-dossier"
            >
              {t('actionDownloadDossier')}
            </Button>
          ) : null}
        </div>

        {nudgeText ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-muted/30 px-3 py-2 text-xs"
            data-testid="sign-sent-vy-nudge"
            data-nudge-kind={nudge.kind}
          >
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <Badge variant="secondary" className="shrink-0 text-xs">
                {t('vyBadge', { name: COWORKER_ROSTER.gm })}
              </Badge>
              <span className="min-w-0 text-foreground">{nudgeText}</span>
            </div>
            {nudge.kind === 'confidential_guard' ? (
              <Badge
                variant="outline"
                className="shrink-0 text-xs"
                data-testid="sign-sent-vy-confidential-badge"
              >
                {t('vyConfidentialTag')}
              </Badge>
            ) : nudge.copyText ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="min-h-11 shrink-0 text-xs"
                onClick={() => void handleCopyVyNudge()}
                data-testid="sign-sent-vy-copy-btn"
              >
                {vyCopied ? t('vyCopiedButton') : t('vyCopyButton')}
              </Button>
            ) : null}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
