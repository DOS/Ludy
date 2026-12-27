// SPDX-License-Identifier: AGPL-3.0-only
// Structured Declined & Voided Envelope Recovery Helper Card for eSign Envelope Detail
// (Wave 49C, Slice 166, #12812). Shows actor, ICT timestamp, sanitized reason, 1-click
// Copy Zalo/Email clarification note, and permission-gated CTA to re-issue a fresh draft.
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import {
  buildDeclinedRecoverySummary,
  type DeclinedRecoveryAuditEventLike,
  type DeclinedRecoveryLocale,
  type DeclinedRecoverySignerLike,
} from '../../features/sign/declined-recovery-helper.ts';
import { copyTextToClipboard } from '../../lib/sign-hash.ts';

export interface DeclinedRecoveryCardProps {
  readonly orgSlug?: string | undefined;
  readonly envelopeId: string;
  readonly envelopeTitle: string;
  readonly status: string;
  readonly sourceKind?: string | null | undefined;
  readonly declinedAt?: string | null | undefined;
  readonly voidedAt?: string | null | undefined;
  readonly voidReason?: string | null | undefined;
  readonly signers?: readonly DeclinedRecoverySignerLike[] | undefined;
  readonly events?: readonly DeclinedRecoveryAuditEventLike[] | undefined;
  readonly canDuplicate: boolean;
  readonly isDuplicating?: boolean | undefined;
  readonly onReissueDraft?: (() => void | Promise<void>) | undefined;
  readonly onCopyText?: ((text: string) => Promise<boolean>) | undefined;
}

const COPY_FEEDBACK_RESET_MS = 3000;

export function DeclinedRecoveryCard({
  orgSlug,
  envelopeId,
  envelopeTitle,
  status,
  sourceKind,
  declinedAt,
  voidedAt,
  voidReason,
  signers,
  events,
  canDuplicate,
  isDuplicating = false,
  onReissueDraft,
  onCopyText = copyTextToClipboard,
}: DeclinedRecoveryCardProps) {
  const t = useTranslations('sign.declinedRecovery');
  const rawLocale = useLocale();
  const locale: DeclinedRecoveryLocale = rawLocale.startsWith('en') ? 'en' : 'vi';

  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [reissuing, setReissuing] = useState(false);
  const [reissueError, setReissueError] = useState<string | null>(null);
  const [liveMessage, setLiveMessage] = useState('');

  const scopeKey = `${orgSlug ?? ''}\0${envelopeId}`;
  const scopeRef = useRef(scopeKey);
  const reissuingRef = useRef(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    scopeRef.current = scopeKey;
    reissuingRef.current = false;
    setCopyState('idle');
    setReissuing(false);
    setReissueError(null);
    setLiveMessage('');
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    return () => {
      scopeRef.current = '';
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, [scopeKey]);

  const summary = useMemo(
    () =>
      buildDeclinedRecoverySummary({
        status,
        sourceKind,
        envelopeTitle,
        declinedAt,
        voidedAt,
        voidReason,
        signers,
        events,
        locale,
      }),
    [status, sourceKind, envelopeTitle, declinedAt, voidedAt, voidReason, signers, events, locale],
  );

  if (!summary) {
    return null;
  }

  const isDeclined = summary.status === 'declined';
  const badgeVariant: 'destructive' | 'outline' = isDeclined ? 'destructive' : 'outline';
  const badgeLabel = isDeclined ? t('badgeDeclined') : t('badgeVoided');
  const headingText = isDeclined ? t('titleDeclined') : t('titleVoided');
  const subtitleText = isDeclined ? t('subtitleDeclined') : t('subtitleVoided');
  const actorHeading = isDeclined ? t('actorLabelDeclined') : t('actorLabelVoided');

  const actorDisplay = summary.actorName
    ? summary.actorRole
      ? `${summary.actorName} (${summary.actorRole})`
      : summary.actorName
    : summary.actorRole ?? t('actorUnknown');

  const reasonDisplay =
    summary.voidReasonCode === 'bulk_send_cancelled'
      ? t('voidReasonBulkSendCancelled')
      : summary.voidReasonCode === 'superseded_by_revision'
        ? t('voidReasonSupersededByRevision')
        : summary.reason ?? t('reasonEmpty');

  const busy = reissuing || isDuplicating;

  const handleCopyClarification = async () => {
    const activeScope = scopeRef.current;
    let ok = false;
    try {
      ok = await onCopyText(summary.clarificationMessage);
    } catch {
      ok = false;
    }
    if (scopeRef.current !== activeScope) return;

    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    if (ok) {
      setCopyState('copied');
      setLiveMessage(t('copyNoteSuccess'));
      copyTimerRef.current = setTimeout(() => {
        if (scopeRef.current === activeScope) {
          setCopyState('idle');
        }
        copyTimerRef.current = null;
      }, COPY_FEEDBACK_RESET_MS);
    } else {
      setCopyState('failed');
      setLiveMessage(t('copyNoteFailed'));
    }
  };

  const handleReissueClick = async () => {
    if (!canDuplicate || !onReissueDraft || busy || reissuingRef.current) return;
    const activeScope = scopeRef.current;
    reissuingRef.current = true;
    setReissuing(true);
    setReissueError(null);
    try {
      await onReissueDraft();
    } catch (err) {
      if (scopeRef.current === activeScope) {
        const msg = err instanceof Error && err.message ? err.message : t('reissueFailed');
        setReissueError(msg);
        setLiveMessage(msg);
      }
    } finally {
      if (scopeRef.current === activeScope) {
        reissuingRef.current = false;
        setReissuing(false);
      }
    }
  };

  return (
    <Card
      className="min-w-0 border-destructive/30 bg-card shadow-sm"
      role="region"
      aria-label={t('sectionAria')}
      data-testid="declined-recovery-card"
    >
      <div
        role="status"
        aria-live="polite"
        className="sr-only"
        data-testid="declined-recovery-live"
      >
        {liveMessage}
      </div>

      <CardHeader className="min-w-0 pb-3">
        <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Badge variant={badgeVariant} data-testid="declined-recovery-status-badge">
              {badgeLabel}
            </Badge>
            <CardTitle className="min-w-0 text-sm font-semibold [overflow-wrap:anywhere] sm:text-base">
              {headingText}
            </CardTitle>
          </div>
          {summary.occurredAtIct ? (
            <span
              className="shrink-0 text-xs text-muted-foreground [overflow-wrap:anywhere]"
              data-testid="declined-recovery-timestamp-header"
            >
              {summary.occurredAtIct}
            </span>
          ) : null}
        </div>
        <CardDescription className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere] sm:text-sm">
          {subtitleText}
        </CardDescription>
      </CardHeader>

      <CardContent className="min-w-0 space-y-3">
        <dl className="grid min-w-0 grid-cols-1 gap-2 rounded-md border border-border/70 bg-muted/40 p-3 text-xs sm:grid-cols-2">
          <div className="min-w-0 space-y-0.5">
            <dt className="font-medium text-muted-foreground">{actorHeading}</dt>
            <dd
              className="font-medium text-foreground [overflow-wrap:anywhere]"
              data-testid="declined-recovery-actor"
            >
              {actorDisplay}
            </dd>
          </div>
          <div className="min-w-0 space-y-0.5">
            <dt className="font-medium text-muted-foreground">{t('timestampLabel')}</dt>
            <dd
              className="font-medium text-foreground [overflow-wrap:anywhere]"
              data-testid="declined-recovery-timestamp"
            >
              {summary.occurredAtIct ?? t('timestampUnknown')}
            </dd>
          </div>
          <div className="min-w-0 space-y-0.5 sm:col-span-2">
            <dt className="font-medium text-muted-foreground">{t('reasonLabel')}</dt>
            <dd
              className="text-foreground [overflow-wrap:anywhere]"
              data-testid="declined-recovery-reason"
            >
              {reasonDisplay}
            </dd>
          </div>
        </dl>

        <div className="min-w-0 space-y-1.5 rounded-md border border-border/70 bg-muted/20 p-3">
          <p className="text-xs font-medium text-muted-foreground">{t('noteHeading')}</p>
          <p
            className="whitespace-pre-wrap text-xs leading-relaxed text-foreground [overflow-wrap:anywhere]"
            data-testid="declined-recovery-note-preview"
          >
            {summary.clarificationMessage}
          </p>
        </div>

        {copyState === 'failed' ? (
          <Alert variant="destructive" data-testid="declined-recovery-copy-error">
            <AlertDescription className="text-xs [overflow-wrap:anywhere]">
              {t('copyNoteFailed')}
            </AlertDescription>
          </Alert>
        ) : null}

        {reissueError ? (
          <Alert variant="destructive" data-testid="declined-recovery-error">
            <AlertDescription className="text-xs [overflow-wrap:anywhere]">
              {reissueError}
            </AlertDescription>
          </Alert>
        ) : null}

        <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
          <Button
            type="button"
            variant="outline"
            className="h-auto min-h-11 whitespace-normal px-4 py-2 [overflow-wrap:anywhere]"
            onClick={() => void handleCopyClarification()}
            data-testid="declined-recovery-copy-btn"
          >
            {copyState === 'copied' ? t('copiedNoteButton') : t('copyNoteButton')}
          </Button>

          {canDuplicate && onReissueDraft ? (
            <Button
              type="button"
              className="h-auto min-h-11 whitespace-normal px-4 py-2 [overflow-wrap:anywhere] aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
              loading={busy}
              focusableWhenDisabled
              aria-disabled={busy || undefined}
              onClick={() => void handleReissueClick()}
              data-testid="declined-recovery-reissue-btn"
            >
              {busy ? t('reissuingButton') : t('reissueButton')}
            </Button>
          ) : null}
        </div>

        {!canDuplicate ? (
          <p
            className="text-xs text-muted-foreground [overflow-wrap:anywhere]"
            data-testid="declined-recovery-readonly-hint"
          >
            {t('readOnlyHint')}
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}
