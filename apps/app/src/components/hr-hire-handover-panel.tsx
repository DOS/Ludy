// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 22 (S22-2, #8390):
// 1-click Offer & Pre-boarding handover readiness panel rendered inside Candidate Hire form.
import { useId } from 'react';
import { useTranslations } from 'use-intl';
import type { HrCandidateHirePreviewResult } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { useFormat } from '../i18n/provider.tsx';

export interface HrHireHandoverPanelProps {
  preview: HrCandidateHirePreviewResult | null | undefined;
  isLoading?: boolean;
  syncPreboarding: boolean;
  onSyncPreboardingChange: (checked: boolean) => void;
  onQuickHire?: () => void;
  canQuickHire?: boolean;
  isHiring?: boolean;
  isGlobalOrg?: boolean;
}

export function HrHireHandoverPanel({
  preview,
  isLoading = false,
  syncPreboarding,
  onSyncPreboardingChange,
  onQuickHire,
  canQuickHire = false,
  isHiring = false,
  isGlobalOrg = false,
}: HrHireHandoverPanelProps) {
  const t = useTranslations('hrRecruiting.hireHandover');
  const f = useFormat();
  const checkboxId = useId();

  if (isLoading) {
    return (
      <div
        className="mb-3 space-y-2 rounded-md bg-muted/30 p-3"
        aria-busy="true"
        data-testid="hr-hire-handover-loading"
      >
        <span className="sr-only">{t('loading')}</span>
        <div className="flex items-center justify-between gap-2">
          <Skeleton className="h-4 w-44" />
          <Skeleton className="h-8 w-32 rounded-md" />
        </div>
        <div className="space-y-1.5 rounded-md bg-background/70 p-2.5">
          <Skeleton className="h-3.5 w-32" />
          <Skeleton className="h-3.5 w-56 max-w-full" />
        </div>
        <div className="space-y-2 rounded-md bg-background/70 p-2.5">
          <Skeleton className="h-3.5 w-36" />
          <div className="flex flex-wrap gap-1.5">
            <Skeleton className="h-5 w-14 rounded-full" />
            <Skeleton className="h-5 w-14 rounded-full" />
            <Skeleton className="h-5 w-14 rounded-full" />
            <Skeleton className="h-5 w-20 rounded-full" />
          </div>
        </div>
      </div>
    );
  }

  const offer = preview?.acceptedOffer ?? null;
  const preboarding = preview?.preboarding ?? null;

  if (!offer && !preboarding) {
    return (
      <div
        className="mb-3 space-y-1 rounded-md bg-muted/30 p-3"
        data-testid="hr-hire-handover-empty"
      >
        <p className="text-xs font-medium text-foreground">{t('title')}</p>
        <p className="text-xs text-muted-foreground">{t('empty')}</p>
      </div>
    );
  }

  return (
    <div
      className="mb-3 space-y-3 rounded-md bg-muted/30 p-3"
      data-testid="hr-hire-handover-panel"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs font-semibold text-foreground">{t('title')}</p>
        {onQuickHire && (
          <Button
            type="button"
            size="sm"
            className="min-h-11"
            disabled={!canQuickHire}
            loading={isHiring}
            onClick={onQuickHire}
            data-testid="hr-hire-handover-submit"
          >
            {t('submitSync')}
          </Button>
        )}
      </div>

      {offer && (
        <div className="space-y-1.5 rounded-md bg-background/70 p-2.5" data-testid="hr-hire-handover-offer">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium text-foreground">{t('offerTitle')}</span>
            <Badge variant={offer.status === 'accepted' ? 'success' : 'brand'}>
              {t(`offerStatuses.${offer.status}`)}
            </Badge>
            <span className="text-xs text-muted-foreground tabular-nums">
              {f.date(offer.startOn)}
            </span>
          </div>
          <p className="text-xs text-foreground tabular-nums">
            {t('offerSummary', {
              jobTitle: offer.jobTitle,
              baseWage: f.money(offer.offeredBaseWage),
            })}
          </p>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground tabular-nums">
            {offer.allowancesWage !== '0' && offer.allowancesWage !== '0.00' && (
              <span>{t('allowances', { amount: f.money(offer.allowancesWage) })}</span>
            )}
            {offer.probationWage && (
              <span>{t('probationWage', { amount: f.money(offer.probationWage) })}</span>
            )}
          </div>
          {offer.suggestedProbationEndOn && offer.probationMonths !== null && (
            <p className="text-xs text-muted-foreground tabular-nums" data-testid="hr-hire-handover-probation-hint">
              {t(isGlobalOrg ? 'probationNoteGlobal' : 'probationCapNote', {
                months: String(offer.probationMonths),
                endOn: f.date(offer.suggestedProbationEndOn),
              })}
            </p>
          )}
        </div>
      )}

      {preboarding && (
        <div className="space-y-2 rounded-md bg-background/70 p-2.5" data-testid="hr-hire-handover-preboarding">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium text-foreground">{t('preboardingTitle')}</span>
            <Badge variant={preboarding.status === 'approved' ? 'success' : 'brand'}>
              {t(`preboardingStatuses.${preboarding.status}`)}
            </Badge>
            <Badge variant="outline">
              {preboarding.linkedEmployeeId ? t('reusingEmployee') : t('creatingFromInvite')}
            </Badge>
          </div>

          <div className="flex flex-wrap items-center gap-1.5" data-testid="hr-hire-handover-badges">
            <Badge variant={preboarding.hasNationalId ? 'success' : 'warning'}>
              {t(isGlobalOrg ? 'badges.nationalIdGlobal' : 'badges.nationalId')}
            </Badge>
            <Badge variant={preboarding.hasTaxCode ? 'success' : 'warning'}>
              {t(isGlobalOrg ? 'badges.taxCodeGlobal' : 'badges.taxCode')}
            </Badge>
            {!isGlobalOrg && (
              <Badge variant={preboarding.hasInsuranceNumber ? 'success' : 'warning'}>
                {t('badges.insuranceNumber')}
              </Badge>
            )}
            <Badge variant={preboarding.hasBankAccount ? 'success' : 'warning'}>
              {preboarding.bankCode ? `${t('badges.bankAccount')} (${preboarding.bankCode})` : t('badges.bankAccount')}
            </Badge>
            <Badge variant={preboarding.pdplConsented ? 'success' : 'destructive'}>
              {t(isGlobalOrg ? 'badges.privacyGlobal' : 'badges.pdpl')}
            </Badge>
            {preboarding.dependentsCount > 0 && (
              <Badge variant="secondary" className="tabular-nums">
                {t('dependentsCount', { count: String(preboarding.dependentsCount) })}
              </Badge>
            )}
          </div>

          <label
            htmlFor={checkboxId}
            className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground"
          >
            <Checkbox
              id={checkboxId}
              checked={syncPreboarding}
              onCheckedChange={(checked) => onSyncPreboardingChange(Boolean(checked))}
              data-testid="hr-hire-sync-preboarding"
            />
            <span>{t('syncPreboardingLabel')}</span>
          </label>
        </div>
      )}
    </div>
  );
}
