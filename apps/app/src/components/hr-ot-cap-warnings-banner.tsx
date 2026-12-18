// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 38A S38A-3 (#9863): Reusable inline Vietnam Labor Code 2019 Art. 107 overtime cap warning banner.
// Surfaces daily 12h combined, monthly 40h, and annual 200h/300h warnings from backend contracts using semantic tokens only.
import { useTranslations } from 'use-intl';
import type { HrOtCapWarning } from '@ludy/kernel-contract';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';

export interface HrOtCapWarningsBannerProps {
  warnings: readonly HrOtCapWarning[] | undefined;
  title?: string;
  compact?: boolean;
  testId?: string;
}

export function HrOtCapWarningsBanner({
  warnings,
  title,
  compact = false,
  testId = 'hr-ot-cap-warnings-banner',
}: HrOtCapWarningsBannerProps) {
  const t = useTranslations('hrAttendance.shifts.otCapWarnings');

  if (!warnings || warnings.length === 0) return null;

  const hasCritical = warnings.some((w) => w.severity === 'critical');

  const formatWarningMessage = (w: HrOtCapWarning): string => {
    const percent = String(Math.round(w.percentOfCap));
    switch (w.code) {
      case 'daily_combined_12h_exceeded':
        return t('messages.daily_combined_12h_exceeded', {
          actual: w.actualHours,
          limit: w.limitHours,
        });
      case 'monthly_ot_near_cap':
        return t('messages.monthly_ot_near_cap', {
          actual: w.actualHours,
          limit: w.limitHours,
          percent,
        });
      case 'monthly_ot_exceeded':
        return t('messages.monthly_ot_exceeded', {
          actual: w.actualHours,
          limit: w.limitHours,
          percent,
        });
      case 'annual_ot_near_cap':
        return t('messages.annual_ot_near_cap', {
          actual: w.actualHours,
          limit: w.limitHours,
          percent,
        });
      case 'annual_ot_exceeded':
        return t('messages.annual_ot_exceeded', {
          actual: w.actualHours,
          limit: w.limitHours,
          percent,
        });
    }
  };

  return (
    <Alert
      variant={hasCritical ? 'destructive' : 'default'}
      role={hasCritical ? 'alert' : 'status'}
      className={
        hasCritical
          ? 'border-destructive/40 bg-destructive/10'
          : 'border-warning/40 bg-warning/10 text-foreground'
      }
      data-testid={testId}
      data-severity={hasCritical ? 'critical' : 'warn'}
    >
      <AlertTitle className={hasCritical ? 'text-destructive' : 'text-warning'}>
        {title ?? (hasCritical ? t('criticalTitle') : t('warnTitle'))}
      </AlertTitle>
      <AlertDescription className={hasCritical ? 'text-destructive/90' : 'text-foreground'}>
        <ul className={compact ? 'mt-1 space-y-1 text-xs' : 'mt-1.5 space-y-1.5 text-xs'}>
          {warnings.map((w, idx) => (
            <li
              key={`${w.code}-${w.actualHours}-${idx}`}
              className="flex flex-wrap items-center gap-1.5"
              data-testid={`${testId}-item-${w.code}`}
            >
              <Badge variant={w.severity === 'critical' ? 'destructive' : 'warning'} className="text-xs">
                {t(`badges.${w.code}`)}
              </Badge>
              <span className="tabular-nums">{formatWarningMessage(w)}</span>
              {w.ruleRef && (
                <span className="text-muted-foreground">({w.ruleRef})</span>
              )}
            </li>
          ))}
        </ul>
      </AlertDescription>
    </Alert>
  );
}
