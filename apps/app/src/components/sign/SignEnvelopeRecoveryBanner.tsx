// SPDX-License-Identifier: AGPL-3.0-only
// Compact 1-click recovery banner for declined, expired, and voided eSign envelopes
// (Wave 41D, Slice 125, #12293). Always creates a new editable draft for human review (never auto-sends).
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import {
  buildRecoveryContext,
  buildRecoveryDraftInput,
  isEnvelopeRecoverable,
  type EnvelopeRecoveryDraftInput,
  type EnvelopeRecoveryLocale,
  type EnvelopeRecoverySignerLike,
} from '../../features/sign/envelope-recovery.ts';
import { useFormat } from '../../i18n/provider.tsx';

export interface SignEnvelopeRecoveryBannerProps {
  readonly orgSlug: string;
  readonly envelopeId: string;
  readonly envelopeTitle: string;
  readonly status: string;
  readonly sourceKind: string;
  readonly role?: string | null | undefined;
  readonly userId?: string | null | undefined;
  readonly createdBy?: string | null | undefined;
  readonly canDuplicate?: boolean | undefined;
  readonly hasSourceDocument?: boolean | undefined;
  readonly sourceFileId?: string | null | undefined;
  readonly documentCount?: number | null | undefined;
  readonly fieldCount?: number | null | undefined;
  readonly signers: readonly EnvelopeRecoverySignerLike[];
  readonly declinedAt?: string | null | undefined;
  readonly expiredAt?: string | null | undefined;
  readonly expiresAt?: string | null | undefined;
  readonly voidedAt?: string | null | undefined;
  readonly voidReason?: string | null | undefined;
  readonly isEnvelopeExpired?: boolean | undefined;
  readonly nowMs?: number | null | undefined;
  readonly onRecoverDraft: (input: EnvelopeRecoveryDraftInput) => void | Promise<void>;
  readonly onCustomizeRecipients?: (() => void) | undefined;
}

export function SignEnvelopeRecoveryBanner({
  orgSlug,
  envelopeId,
  envelopeTitle,
  status,
  sourceKind,
  role,
  userId,
  createdBy,
  canDuplicate,
  hasSourceDocument,
  sourceFileId,
  documentCount,
  fieldCount,
  signers,
  declinedAt,
  expiredAt,
  expiresAt,
  voidedAt,
  voidReason,
  isEnvelopeExpired,
  nowMs,
  onRecoverDraft,
  onCustomizeRecipients,
}: SignEnvelopeRecoveryBannerProps) {
  const t = useTranslations('sign.recoveryBanner');
  const rawLocale = useLocale();
  const locale: EnvelopeRecoveryLocale = rawLocale === 'en' ? 'en' : 'vi';
  const f = useFormat();

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');

  const scopeKeyRef = useRef(`${orgSlug}\0${envelopeId}`);
  const submittingRef = useRef(false);

  useEffect(() => {
    scopeKeyRef.current = `${orgSlug}\0${envelopeId}`;
    submittingRef.current = false;
    setSubmitting(false);
    setSubmitError(null);
    setAnnouncement('');
  }, [orgSlug, envelopeId]);

  const recoverable = useMemo(
    () =>
      isEnvelopeRecoverable({
        status,
        sourceKind,
        role,
        userId,
        createdBy,
        canDuplicate,
        hasSourceDocument,
        sourceFileId,
        documentCount,
        isEnvelopeExpired,
        expiresAt,
        nowMs,
      }),
    [
      status,
      sourceKind,
      role,
      userId,
      createdBy,
      canDuplicate,
      hasSourceDocument,
      sourceFileId,
      documentCount,
      isEnvelopeExpired,
      expiresAt,
      nowMs,
    ],
  );

  const context = useMemo(
    () =>
      buildRecoveryContext({
        status,
        envelopeTitle,
        documentCount,
        fieldCount,
        signers,
        declinedAt,
        expiredAt,
        expiresAt,
        voidedAt,
        voidReason,
        isEnvelopeExpired,
        nowMs,
      }),
    [
      status,
      envelopeTitle,
      documentCount,
      fieldCount,
      signers,
      declinedAt,
      expiredAt,
      expiresAt,
      voidedAt,
      voidReason,
      isEnvelopeExpired,
      nowMs,
    ],
  );

  if (!recoverable || !context) {
    return null;
  }

  const stoppedTimeText = context.stoppedAt ? f.dateTime(context.stoppedAt) : null;

  const statusBadgeLabel =
    context.stoppedReasonKind === 'declined'
      ? t('badgeDeclined')
      : context.stoppedReasonKind === 'expired'
        ? t('badgeExpired')
        : t('badgeVoided');

  const statusBadgeVariant: 'destructive' | 'outline' =
    context.stoppedReasonKind === 'voided' ? 'outline' : 'destructive';

  const titleText =
    context.stoppedReasonKind === 'declined'
      ? t('titleDeclined')
      : context.stoppedReasonKind === 'expired'
        ? t('titleExpired')
        : t('titleVoided');

  let reasonSummaryText: string;
  if (context.stoppedReasonKind === 'declined') {
    if (context.declinedByName && context.reasonText) {
      reasonSummaryText = t('summaryDeclinedByWithReason', {
        name: context.declinedByName,
        reason: context.reasonText,
      });
    } else if (context.reasonText) {
      reasonSummaryText = t('summaryDeclinedWithReason', { reason: context.reasonText });
    } else if (context.declinedByName) {
      reasonSummaryText = t('summaryDeclinedBy', { name: context.declinedByName });
    } else {
      reasonSummaryText = t('summaryDeclinedGeneric');
    }
  } else if (context.stoppedReasonKind === 'expired') {
    reasonSummaryText = stoppedTimeText
      ? t('summaryExpiredAt', { time: stoppedTimeText })
      : t('summaryExpiredGeneric');
  } else if (context.reasonText) {
    const localizedVoidReason =
      context.reasonText === 'bulk_send_cancelled'
        ? t('voidReasonBulkSendCancelled')
        : context.reasonText === 'Superseded by revision'
          ? t('voidReasonSupersededByRevision')
          : context.reasonText;
    reasonSummaryText = t('summaryVoidedWithReason', { reason: localizedVoidReason });
  } else if (stoppedTimeText) {
    reasonSummaryText = t('summaryVoidedAt', { time: stoppedTimeText });
  } else {
    reasonSummaryText = t('summaryVoidedGeneric');
  }

  const recipientSummaryText =
    context.recipientCount === 0
      ? t('noRecipientsCarryForward')
      : context.extraRecipientCount > 0
        ? t('recipientsPreviewWithMore', {
            names: context.recipientPreviewNames.join(', '),
            more: String(context.extraRecipientCount),
          })
        : t('recipientsPreview', {
            names: context.recipientPreviewNames.join(', '),
          });

  const handleRecoverClick = async () => {
    if (submittingRef.current) return;
    const actionScope = scopeKeyRef.current;
    submittingRef.current = true;
    setSubmitting(true);
    setSubmitError(null);
    setAnnouncement(t('announceCreating'));
    try {
      const draftInput = buildRecoveryDraftInput({
        envelopeId,
        title: envelopeTitle,
        locale,
      });
      await onRecoverDraft(draftInput);
      if (scopeKeyRef.current === actionScope) {
        setAnnouncement(t('announceCreated'));
      }
    } catch (err) {
      if (scopeKeyRef.current === actionScope) {
        const msg = err instanceof Error && err.message ? err.message : t('recoverFailedFallback');
        setSubmitError(msg);
        setAnnouncement(msg);
      }
    } finally {
      if (scopeKeyRef.current === actionScope) {
        submittingRef.current = false;
        setSubmitting(false);
      }
    }
  };

  return (
    <Card
      className="border-destructive/30 bg-card shadow-sm"
      data-testid="sign-envelope-recovery-banner"
    >
      <div
        role="status"
        aria-live="polite"
        className="sr-only"
        data-testid="sign-envelope-recovery-live"
      >
        {announcement}
      </div>

      <CardHeader className="pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={statusBadgeVariant} data-testid="sign-recovery-status-badge">
              {statusBadgeLabel}
            </Badge>
            <CardTitle className="text-sm font-semibold sm:text-base">{titleText}</CardTitle>
          </div>
          {stoppedTimeText && context.stoppedReasonKind !== 'expired' ? (
            <span
              className="text-xs text-muted-foreground"
              data-testid="sign-recovery-stopped-time"
            >
              {t('stoppedAtLabel', { time: stoppedTimeText })}
            </span>
          ) : null}
        </div>
        <CardDescription
          className="text-sm text-foreground/90"
          data-testid="sign-recovery-reason-summary"
        >
          {reasonSummaryText}
        </CardDescription>
      </CardHeader>

      <CardContent className="space-y-3">
        <div
          className="space-y-2 rounded-md border border-border/70 bg-muted/40 p-3"
          data-testid="sign-recovery-preview"
        >
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="secondary" data-testid="sign-recovery-doc-count">
              {t('docsCarryForward', { count: String(context.documentCount) })}
            </Badge>
            <Badge variant="outline" data-testid="sign-recovery-field-count">
              {t('fieldsCarryForward', { count: String(context.fieldCount) })}
            </Badge>
            <Badge variant="outline" data-testid="sign-recovery-recipient-count">
              {t('recipientsCountBadge', { count: String(context.recipientCount) })}
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground" data-testid="sign-recovery-recipients-text">
            {recipientSummaryText}
          </p>
          <p className="text-xs font-medium text-foreground" data-testid="sign-recovery-reminder">
            {t('reviewReminder')}
          </p>
        </div>

        {submitError ? (
          <Alert
            variant="destructive"
            className="border-destructive/30 bg-destructive/10"
            data-testid="sign-recovery-error"
          >
            {submitError}
          </Alert>
        ) : null}

        <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
          <Button
            type="button"
            className="h-auto min-h-11 whitespace-normal px-4 py-2 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
            loading={submitting}
            focusableWhenDisabled
            aria-disabled={submitting || undefined}
            onClick={() => void handleRecoverClick()}
            data-testid="sign-recovery-create-draft-btn"
          >
            {t('recoverButton')}
          </Button>
          {onCustomizeRecipients ? (
            <Button
              type="button"
              variant="outline"
              className="h-auto min-h-11 whitespace-normal px-4 py-2 aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
              aria-disabled={submitting || undefined}
              onClick={() => {
                if (submitting) return;
                onCustomizeRecipients();
              }}
              data-testid="sign-recovery-customize-btn"
            >
              {t('customizeRecipientsButton')}
            </Button>
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
}
