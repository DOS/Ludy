// SPDX-License-Identifier: AGPL-3.0-only
// Compact bilingual Pre-Send Preflight Checklist rendered inside the eSign Send Confirmation modal (#12290).
import { useId } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { cn } from '@ludy/ui/lib/utils';
import {
  formatPreflightExpiry,
  type SendPreflightCheck,
  type SendPreflightJumpTarget,
  type SendPreflightReport,
} from '../../features/sign/send-preflight.ts';

export interface SignSendPreflightChecklistProps {
  readonly report: SendPreflightReport;
  readonly onJumpToFix?: ((target: SendPreflightJumpTarget) => void) | undefined;
  readonly className?: string | undefined;
}

function renderCheckText(
  t: ReturnType<typeof useTranslations<'sign.sendConfirm.preflight'>>,
  check: SendPreflightCheck,
  locale: 'vi' | 'en',
): string {
  const params = check.params ?? {};
  switch (check.code) {
    case 'NO_RECIPIENTS':
      return t('checks.NO_RECIPIENTS');
    case 'SIGNER_MISSING_FIELD':
      return t('checks.SIGNER_MISSING_FIELD', { name: params.name ?? '' });
    case 'EMAIL_MODE_MISSING_EMAIL':
      return t('checks.EMAIL_MODE_MISSING_EMAIL', { name: params.name ?? '' });
    case 'EMAIL_OTP_MISSING_EMAIL':
      return t('checks.EMAIL_OTP_MISSING_EMAIL', { name: params.name ?? '' });
    case 'EXPIRY_IN_PAST': {
      const formatted = formatPreflightExpiry(params.expiresAt, locale) ?? params.expiresAt ?? '';
      return t('checks.EXPIRY_IN_PAST', { time: formatted });
    }
    case 'NO_EXPIRY_SET':
      return t('checks.NO_EXPIRY_SET');
    case 'LINK_MODE_PRIVATE_SHARE':
      return t('checks.LINK_MODE_PRIVATE_SHARE', {
        count: params.count ?? '1',
        names: params.names ?? '',
      });
    case 'FIELDS_ASSIGNED': {
      const signerCount = Number(params.signers ?? '0');
      if (signerCount === 0) {
        return t('checks.FIELDS_ASSIGNED_NO_SIGNERS', {
          approvers: params.approvers ?? '0',
        });
      }
      return t('checks.FIELDS_ASSIGNED', {
        signers: params.signers ?? '0',
        fields: params.fields ?? '0',
      });
    }
    case 'DELIVERY_EMAIL_READY':
      return t('checks.DELIVERY_EMAIL_READY', { count: params.count ?? '0' });
    case 'EXPIRY_SET': {
      const formatted = formatPreflightExpiry(params.expiresAt, locale) ?? params.expiresAt ?? '';
      return t('checks.EXPIRY_SET', { time: formatted });
    }
    case 'DEPOSIT_CONFIGURED': {
      const dueDays = params.dueDays;
      if (params.mode === 'formula' && params.percent) {
        return dueDays
          ? t('checks.DEPOSIT_CONFIGURED_FORMULA_DUE', { percent: params.percent, dueDays })
          : t('checks.DEPOSIT_CONFIGURED_FORMULA', { percent: params.percent });
      }
      const amount = params.amount ?? '';
      return dueDays
        ? t('checks.DEPOSIT_CONFIGURED_FIXED_DUE', { amount, dueDays })
        : t('checks.DEPOSIT_CONFIGURED_FIXED', { amount });
    }
    case 'REMINDER_CONFIGURED': {
      if (params.mode === 'both') {
        return t('checks.REMINDER_CONFIGURED_BOTH', {
          firstDays: params.firstDays ?? '3',
          repeatDays: params.repeatDays ?? '3',
        });
      }
      if (params.mode === 'cadence') {
        return t('checks.REMINDER_CONFIGURED_CADENCE', {
          firstDays: params.firstDays ?? '3',
          repeatDays: params.repeatDays ?? '3',
        });
      }
      return t('checks.REMINDER_CONFIGURED_EXPIRY');
    }
  }
}

export function SignSendPreflightChecklist({
  report,
  onJumpToFix,
  className,
}: SignSendPreflightChecklistProps) {
  const t = useTranslations('sign.sendConfirm.preflight');
  const rawLocale = useLocale();
  const locale: 'vi' | 'en' = rawLocale === 'en' ? 'en' : 'vi';
  const headingId = useId();

  const statusBadge = report.hasBlockers
    ? { variant: 'destructive' as const, label: t('badgeBlockers', { count: String(report.blockerCount) }) }
    : report.warningCount > 0
      ? { variant: 'warning' as const, label: t('badgeWarnings', { count: String(report.warningCount) }) }
      : { variant: 'success' as const, label: t('badgeReady') };

  const liveSummary = report.hasBlockers
    ? t('liveBlockers', { count: String(report.blockerCount) })
    : report.warningCount > 0
      ? t('liveWarnings', { count: String(report.warningCount) })
      : t('liveReady');

  return (
    <section
      aria-labelledby={headingId}
      className={cn('space-y-3 rounded-lg border border-border bg-muted/30 p-3.5', className)}
      data-testid="sign-send-preflight-checklist"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id={headingId} className="text-sm font-semibold text-foreground">
          {t('title')}
        </h3>
        <Badge variant={statusBadge.variant} data-testid="sign-send-preflight-badge">
          {statusBadge.label}
        </Badge>
      </div>

      <p
        role="status"
        aria-live="polite"
        className={cn(
          'text-xs leading-relaxed',
          report.hasBlockers ? 'font-medium text-destructive' : 'text-muted-foreground',
        )}
        data-testid="sign-send-preflight-live"
      >
        {liveSummary}
      </p>

      <ul className="space-y-2" data-testid="sign-send-preflight-list">
        {report.checks.map((check) => {
          const isBlocker = check.severity === 'blocker';
          const isWarning = check.severity === 'warning';
          const showJump = Boolean(onJumpToFix && check.jumpTarget && (isBlocker || isWarning));
          const jumpLabel = isBlocker ? t('fixAction') : t('reviewAction');

          return (
            <li
              key={check.id}
              className={cn(
                'flex flex-col gap-2 rounded-md border px-3 py-2 text-xs sm:flex-row sm:items-center sm:justify-between',
                isBlocker
                  ? 'border-destructive/40 bg-destructive/10 text-foreground'
                  : isWarning
                    ? 'border-warning/40 bg-warning/10 text-foreground'
                    : 'border-border bg-background text-foreground',
              )}
              data-testid={`sign-send-preflight-item-${check.code}`}
              data-severity={check.severity}
            >
              <div className="flex min-w-0 items-start gap-2">
                <span
                  aria-hidden="true"
                  className={cn(
                    'mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full text-xs font-bold',
                    isBlocker
                      ? 'bg-destructive text-destructive-foreground'
                      : isWarning
                        ? 'bg-warning text-warning-foreground'
                        : 'bg-success text-success-foreground',
                  )}
                >
                  {isBlocker ? '!' : isWarning ? 'i' : '✓'}
                </span>
                <span className="leading-relaxed [overflow-wrap:anywhere]">
                  {renderCheckText(t, check, locale)}
                </span>
              </div>

              {showJump && check.jumpTarget ? (
                <Button
                  type="button"
                  variant={isBlocker ? 'destructive' : 'outline'}
                  size="sm"
                  className="min-h-11 shrink-0 px-3 text-xs"
                  onClick={() => onJumpToFix?.(check.jumpTarget as SendPreflightJumpTarget)}
                  data-testid={`sign-send-preflight-jump-${check.code}`}
                >
                  {jumpLabel}
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
