// SPDX-License-Identifier: AGPL-3.0-only
// External signer post-sign completion receipt and 375px download card (#12135, #12733).
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { cn } from '@ludy/ui/lib/utils';
import {
  buildPostSignReceiptModel,
  formatPostSignReceiptTimestamp,
  type PostSignReceiptInput,
  type PostSignReceiptLocale,
} from '../../features/sign/post-sign-receipt.ts';

export interface PostSignReceiptCardProps {
  readonly receipt: PostSignReceiptInput;
  readonly onDownloadSealed?: (() => void | Promise<void>) | undefined;
  readonly downloadingSealed?: boolean | undefined;
  readonly downloadDisabled?: boolean | undefined;
  readonly downloadError?: string | null | undefined;
  readonly onCopyHash?: ((hash: string) => void | Promise<void>) | undefined;
  readonly onPrint?: (() => void) | undefined;
  readonly className?: string | undefined;
}

export type SignPostSignReceiptCardProps = PostSignReceiptCardProps;

type CopyStatus = 'idle' | 'copied' | 'failed';

const COPY_FEEDBACK_RESET_MS = 2500;

export function PostSignReceiptCard({
  receipt,
  onDownloadSealed,
  downloadingSealed = false,
  downloadDisabled = false,
  downloadError,
  onCopyHash,
  onPrint,
  className,
}: PostSignReceiptCardProps) {
  const t = useTranslations('sign.ceremony.receipt');
  const rawLocale = useLocale();
  const locale: PostSignReceiptLocale = rawLocale === 'en' ? 'en' : 'vi';
  const headingId = useId();
  const hashLabelId = useId();
  const hashCodeId = useId();

  const [copyStatus, setCopyStatus] = useState<CopyStatus>('idle');
  const [copyAnnouncement, setCopyAnnouncement] = useState('');
  const lastAnnouncementRef = useRef('');
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (resetTimerRef.current !== null) {
        clearTimeout(resetTimerRef.current);
      }
    };
  }, []);

  const model = useMemo(() => buildPostSignReceiptModel(receipt), [receipt]);
  const timestampText = useMemo(
    () => formatPostSignReceiptTimestamp(model.timestampIso, locale),
    [model.timestampIso, locale],
  );
  const timestampLabel =
    model.timestampKind === 'signer_signed_at' ? t('labelSignedAt') : t('labelCompletedAt');

  const stageBadge =
    model.completionStage === 'sealed'
      ? { variant: 'success' as const, label: t('badgeSealed') }
      : model.completionStage === 'all_signed_sealing'
        ? { variant: 'success' as const, label: t('badgeAllSigned') }
        : { variant: 'warning' as const, label: t('badgeWaitingOthers') };

  const nextStepMessage = (() => {
    if (model.completionStage === 'sealed') {
      return t('nextStepSealed');
    }
    if (model.completionStage === 'all_signed_sealing') {
      return t('nextStepSealing');
    }
    if (model.remainingParties !== null && model.remainingParties > 0) {
      if (model.countersignerRoleLabel && model.remainingParties === 1) {
        return t('nextStepWaitingCountersigner', { role: model.countersignerRoleLabel });
      }
      if (model.remainingParties === 1) {
        return t('nextStepWaitingOne');
      }
      return t('nextStepWaitingCount', { count: String(model.remainingParties) });
    }
    return t('nextStepWaitingGeneric');
  })();

  const roleDisplay = (() => {
    const baseRole = model.signerRole === 'approver' ? t('roleApprover') : t('roleSigner');
    if (model.roleLabel && model.roleLabel.toLowerCase() !== baseRole.toLowerCase()) {
      return `${model.roleLabel} (${baseRole})`;
    }
    return model.roleLabel ?? baseRole;
  })();

  const statusSummary = (() => {
    if (model.completionStage === 'sealed') {
      return t('statusValueSealed');
    }
    if (model.completionStage === 'all_signed_sealing') {
      return t('statusValueSealing');
    }
    if (model.totalParties !== null && model.signedParties !== null && model.isMultiParty) {
      return t('statusValuePartialCount', {
        signed: String(model.signedParties),
        total: String(model.totalParties),
      });
    }
    return t('statusValueWaiting');
  })();

  const announceCopyResult = useCallback((nextStatus: 'copied' | 'failed', message: string) => {
    if (resetTimerRef.current !== null) {
      clearTimeout(resetTimerRef.current);
    }
    let nextAnnouncement = message;
    if (nextAnnouncement === lastAnnouncementRef.current) {
      nextAnnouncement += '\u00A0';
    }
    lastAnnouncementRef.current = nextAnnouncement;
    setCopyStatus(nextStatus);
    setCopyAnnouncement(nextAnnouncement);
    resetTimerRef.current = setTimeout(() => {
      setCopyStatus('idle');
      setCopyAnnouncement('');
      resetTimerRef.current = null;
    }, COPY_FEEDBACK_RESET_MS);
  }, []);

  const handleCopyHash = useCallback(async () => {
    const hash = model.verificationSha256;
    if (!hash) return;
    try {
      if (onCopyHash) {
        await onCopyHash(hash);
      } else if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(hash);
      } else {
        throw new Error('Clipboard API unavailable');
      }
      announceCopyResult('copied', t('copyHashCopied'));
    } catch {
      announceCopyResult('failed', t('copyHashFailed'));
    }
  }, [announceCopyResult, model.verificationSha256, onCopyHash, t]);

  const handlePrint = () => {
    if (onPrint) {
      onPrint();
      return;
    }
    if (typeof window !== 'undefined' && typeof window.print === 'function') {
      window.print();
    }
  };

  const canDownloadSealed = model.hasSealedPdf && typeof onDownloadSealed === 'function';

  return (
    <section
      aria-labelledby={headingId}
      className={cn('sign-post-sign-receipt-sheet mx-auto w-full min-w-0 max-w-lg', className)}
      data-testid="post-sign-receipt-card"
    >
      <Card className="min-w-0 overflow-hidden border-border bg-card shadow-sm print:border-foreground/30 print:shadow-none">
        <CardHeader className="space-y-2 pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle
              id={headingId}
              className="min-w-0 text-base font-semibold leading-snug text-foreground [overflow-wrap:anywhere]"
            >
              {t('title')}
            </CardTitle>
            <Badge
              variant={stageBadge.variant}
              className="shrink-0"
              data-testid="post-sign-receipt-stage-badge"
            >
              {stageBadge.label}
            </Badge>
          </div>
          <CardDescription className="text-xs leading-relaxed text-muted-foreground">
            {t('subtitle')}
          </CardDescription>
        </CardHeader>

        <CardContent className="space-y-4 border-t border-border pt-4">
          <div
            role="status"
            className={cn(
              'min-w-0 rounded-lg border px-3.5 py-3 text-sm leading-relaxed',
              model.completionStage === 'waiting_other_parties'
                ? 'border-warning/40 bg-warning/10 text-foreground'
                : 'border-success/30 bg-success/10 text-foreground',
            )}
            data-testid="post-sign-receipt-next-step"
          >
            <p className="text-xs font-semibold text-muted-foreground">{t('nextStepHeading')}</p>
            <p className="mt-1 font-medium text-foreground [overflow-wrap:anywhere]">{nextStepMessage}</p>
          </div>

          <dl
            className="grid min-w-0 grid-cols-1 gap-3 text-sm sm:grid-cols-2"
            data-testid="post-sign-receipt-details"
          >
            <div className="min-w-0 space-y-0.5 sm:col-span-2">
              <dt className="text-xs text-muted-foreground">{t('labelDocument')}</dt>
              <dd
                className="font-medium text-foreground [overflow-wrap:anywhere]"
                data-testid="post-sign-receipt-document"
              >
                {model.documentTitle}
              </dd>
            </div>

            {model.orgName ? (
              <div className="min-w-0 space-y-0.5">
                <dt className="text-xs text-muted-foreground">{t('labelOrganization')}</dt>
                <dd
                  className="font-medium text-foreground [overflow-wrap:anywhere]"
                  data-testid="post-sign-receipt-org"
                >
                  {model.orgName}
                </dd>
              </div>
            ) : null}

            {model.signerName ? (
              <div className="min-w-0 space-y-0.5">
                <dt className="text-xs text-muted-foreground">{t('labelSigner')}</dt>
                <dd
                  className="font-medium text-foreground [overflow-wrap:anywhere]"
                  data-testid="post-sign-receipt-signer"
                >
                  {model.signerName}
                </dd>
              </div>
            ) : null}

            <div className="min-w-0 space-y-0.5">
              <dt className="text-xs text-muted-foreground">{t('labelRole')}</dt>
              <dd
                className="font-medium text-foreground [overflow-wrap:anywhere]"
                data-testid="post-sign-receipt-role"
              >
                {roleDisplay}
              </dd>
            </div>

            {timestampText ? (
              <div className="min-w-0 space-y-0.5">
                <dt className="text-xs text-muted-foreground" data-testid="post-sign-receipt-timestamp-label">
                  {timestampLabel}
                </dt>
                <dd
                  className="font-medium text-foreground tabular-nums"
                  data-testid="post-sign-receipt-timestamp"
                >
                  {timestampText} (GMT+7)
                </dd>
              </div>
            ) : null}

            <div className="min-w-0 space-y-0.5 sm:col-span-2">
              <dt className="text-xs text-muted-foreground">{t('labelStatus')}</dt>
              <dd
                className="font-medium text-foreground tabular-nums"
                data-testid="post-sign-receipt-status"
              >
                {statusSummary}
              </dd>
            </div>
          </dl>

          {model.verificationSha256 ? (
            <div
              className="min-w-0 space-y-2 rounded-lg border border-border bg-muted/40 p-3"
              data-testid="post-sign-receipt-hash-section"
            >
              <div className="space-y-0.5">
                <p
                  id={hashLabelId}
                  className="text-xs font-semibold text-foreground"
                  data-testid="post-sign-receipt-hash-label"
                >
                  {model.verificationSha256Source === 'downloaded'
                    ? t('labelDownloadedHash')
                    : t('labelVerificationHash')}
                </p>
                <p
                  className="text-xs leading-relaxed text-muted-foreground"
                  data-testid="post-sign-receipt-hash-hint"
                >
                  {model.verificationSha256Source === 'downloaded'
                    ? t('downloadedHashHint')
                    : t('verificationHashHint')}
                </p>
              </div>
              <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <code
                  id={hashCodeId}
                  className="block min-w-0 flex-1 break-all rounded-md border border-border bg-card px-2.5 py-2 font-mono text-xs leading-relaxed text-foreground select-all"
                  data-testid="post-sign-receipt-hash-value"
                >
                  {model.verificationSha256}
                </code>
                <div className="flex shrink-0 flex-col items-stretch gap-1 print:hidden sm:items-end">
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11 w-full shrink-0 gap-2 sm:w-auto"
                    aria-describedby={hashLabelId}
                    data-copied={copyStatus === 'copied' ? '' : undefined}
                    data-failed={copyStatus === 'failed' ? '' : undefined}
                    onClick={() => void handleCopyHash()}
                    data-testid="post-sign-receipt-copy-hash-btn"
                  >
                    {copyStatus === 'copied' ? (
                      <svg
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        className="size-4 shrink-0"
                        aria-hidden="true"
                      >
                        <polyline points="20 6 9 17 4 12" />
                      </svg>
                    ) : (
                      <svg
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.75"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        className="size-4 shrink-0"
                        aria-hidden="true"
                      >
                        <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
                        <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
                      </svg>
                    )}
                    <span>{copyStatus === 'copied' ? t('copyHashCopied') : t('copyHashButton')}</span>
                  </Button>
                  <span
                    role="status"
                    aria-live="polite"
                    className={cn(
                      'min-h-4 text-xs font-medium transition-opacity',
                      copyStatus === 'idle' ? 'opacity-0' : 'opacity-100',
                      copyStatus === 'failed' ? 'text-destructive' : 'text-muted-foreground',
                    )}
                    data-testid="post-sign-receipt-copy-status"
                  >
                    {copyAnnouncement}
                  </span>
                </div>
              </div>
            </div>
          ) : null}

          <div className="space-y-2 border-t border-border pt-3 print:hidden">
            <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
              {canDownloadSealed ? (
                <Button
                  type="button"
                  className="min-h-11 w-full gap-2 sm:flex-1"
                  disabled={downloadingSealed || downloadDisabled}
                  loading={downloadingSealed}
                  onClick={() => void onDownloadSealed()}
                  data-testid="post-sign-receipt-download-btn"
                >
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.75"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className="size-4 shrink-0"
                    aria-hidden="true"
                  >
                    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                    <polyline points="7 10 12 15 17 10" />
                    <line x1="12" x2="12" y1="15" y2="3" />
                  </svg>
                  <span>{downloadingSealed ? t('downloadingSealed') : t('downloadSealedButton')}</span>
                </Button>
              ) : null}
              <Button
                type="button"
                variant="outline"
                className="min-h-11 w-full gap-2 sm:w-auto"
                onClick={handlePrint}
                data-testid="post-sign-receipt-print-btn"
              >
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="size-4 shrink-0"
                  aria-hidden="true"
                >
                  <polyline points="6 9 6 2 18 2 18 9" />
                  <path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2" />
                  <rect x="6" y="14" width="12" height="8" />
                </svg>
                <span>{t('printButton')}</span>
              </Button>
            </div>
            {downloadError ? (
              <p
                role="alert"
                className="text-xs font-medium text-destructive [overflow-wrap:anywhere]"
                data-testid="post-sign-receipt-download-error"
              >
                {downloadError}
              </p>
            ) : null}
            <p className="text-xs leading-relaxed text-muted-foreground" data-testid="post-sign-receipt-privacy-note">
              {t('privacyNote')}
            </p>
          </div>

          <p className="hidden border-t border-border pt-2 text-xs text-muted-foreground print:block">
            {t('printFooterNote')}
          </p>
        </CardContent>
      </Card>
    </section>
  );
}

export const SignPostSignReceiptCard = PostSignReceiptCard;
