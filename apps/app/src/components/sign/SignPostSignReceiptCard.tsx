// SPDX-License-Identifier: AGPL-3.0-only
// Printable post-sign receipt card with single-party vs multi-party next-step clarity for /-/sign and /-/sign/d (#12135).
import { useId, useMemo } from 'react';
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

export interface SignPostSignReceiptCardProps {
  readonly receipt: PostSignReceiptInput;
  readonly onPrint?: (() => void) | undefined;
  readonly className?: string | undefined;
}

export function SignPostSignReceiptCard({
  receipt,
  onPrint,
  className,
}: SignPostSignReceiptCardProps) {
  const t = useTranslations('sign.ceremony.receipt');
  const rawLocale = useLocale();
  const locale: PostSignReceiptLocale = rawLocale === 'en' ? 'en' : 'vi';
  const headingId = useId();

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

  const handlePrint = () => {
    if (onPrint) {
      onPrint();
      return;
    }
    if (typeof window !== 'undefined' && typeof window.print === 'function') {
      window.print();
    }
  };

  return (
    <section
      aria-labelledby={headingId}
      className={cn('sign-post-sign-receipt-sheet mx-auto w-full max-w-lg', className)}
      data-testid="post-sign-receipt-card"
    >
      <Card className="border-border bg-card shadow-sm print:border-foreground/30 print:shadow-none">
        <CardHeader className="space-y-2 pb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle id={headingId} className="text-base font-semibold leading-snug text-foreground">
              {t('title')}
            </CardTitle>
            <Badge variant={stageBadge.variant} data-testid="post-sign-receipt-stage-badge">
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
              'rounded-lg border px-3.5 py-3 text-sm leading-relaxed',
              model.completionStage === 'waiting_other_parties'
                ? 'border-warning/40 bg-warning/10 text-foreground'
                : 'border-success/30 bg-success/10 text-foreground',
            )}
            data-testid="post-sign-receipt-next-step"
          >
            <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {t('nextStepHeading')}
            </p>
            <p className="mt-1 font-medium text-foreground [overflow-wrap:anywhere]">{nextStepMessage}</p>
          </div>

          <dl
            className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2"
            data-testid="post-sign-receipt-details"
          >
            <div className="space-y-0.5 sm:col-span-2">
              <dt className="text-xs text-muted-foreground">{t('labelDocument')}</dt>
              <dd
                className="font-medium text-foreground [overflow-wrap:anywhere]"
                data-testid="post-sign-receipt-document"
              >
                {model.documentTitle}
              </dd>
            </div>

            {model.orgName ? (
              <div className="space-y-0.5">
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
              <div className="space-y-0.5">
                <dt className="text-xs text-muted-foreground">{t('labelSigner')}</dt>
                <dd
                  className="font-medium text-foreground [overflow-wrap:anywhere]"
                  data-testid="post-sign-receipt-signer"
                >
                  {model.signerName}
                </dd>
              </div>
            ) : null}

            <div className="space-y-0.5">
              <dt className="text-xs text-muted-foreground">{t('labelRole')}</dt>
              <dd
                className="font-medium text-foreground [overflow-wrap:anywhere]"
                data-testid="post-sign-receipt-role"
              >
                {roleDisplay}
              </dd>
            </div>

            {timestampText ? (
              <div className="space-y-0.5">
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

            <div className="space-y-0.5 sm:col-span-2">
              <dt className="text-xs text-muted-foreground">{t('labelStatus')}</dt>
              <dd
                className="font-medium text-foreground tabular-nums"
                data-testid="post-sign-receipt-status"
              >
                {statusSummary}
              </dd>
            </div>
          </dl>

          <div className="flex flex-col gap-2 border-t border-border pt-3 print:hidden sm:flex-row sm:items-center sm:justify-between">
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
