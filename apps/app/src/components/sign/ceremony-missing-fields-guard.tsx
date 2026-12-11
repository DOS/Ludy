// SPDX-License-Identifier: AGPL-3.0-only
// Compact live missing-required-fields inline guard bar with per-page and per-field 1-tap jump chips (#8054, Slice 52).
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { cn } from '@ludy/ui/lib/utils';
import type { MissingFieldsSummary } from '../../lib/sign-ceremony-validation.ts';

const MAX_COLLAPSED_FIELD_CHIPS = 4;

export interface CeremonyMissingFieldsGuardProps {
  summary: MissingFieldsSummary;
  consentChecked: boolean;
  validationTriggered: boolean;
  activeFieldId?: string | null | undefined;
  hasMultipleDocs?: boolean | undefined;
  onJumpToField: (fieldId: string) => void;
  onJumpToNextMissing: () => void;
  onJumpToConsent: () => void;
}

export function CeremonyMissingFieldsGuard({
  summary,
  consentChecked,
  validationTriggered,
  activeFieldId,
  hasMultipleDocs = false,
  onJumpToField,
  onJumpToNextMissing,
  onJumpToConsent,
}: CeremonyMissingFieldsGuardProps) {
  const t = useTranslations('sign.ceremony');
  const tField = useTranslations('sign.fields');
  const [expanded, setExpanded] = useState(false);

  if (summary.totalMissing === 0 && (consentChecked || !validationTriggered)) {
    return null;
  }

  if (summary.totalMissing === 0 && !consentChecked && validationTriggered) {
    return (
      <div
        role="status"
        aria-live="polite"
        className="flex flex-col gap-2.5 rounded-xl border border-destructive bg-destructive/10 p-3 text-destructive sm:flex-row sm:items-center sm:justify-between sm:px-4"
        data-testid="ceremony-missing-fields-guard"
      >
        <p className="min-w-0 text-sm font-medium [overflow-wrap:anywhere]" data-testid="ceremony-missing-consent-reminder">
          {t('missingGuardConsentReminder')}
        </p>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="min-h-11 shrink-0 border-destructive/50 bg-background text-destructive hover:bg-destructive/10 sm:min-h-9"
          onClick={onJumpToConsent}
          data-testid="ceremony-missing-consent-jump-btn"
        >
          {t('missingGuardConsentJump')}
        </Button>
      </div>
    );
  }

  const visibleItems = expanded ? summary.items : summary.items.slice(0, MAX_COLLAPSED_FIELD_CHIPS);
  const hiddenCount = Math.max(0, summary.items.length - MAX_COLLAPSED_FIELD_CHIPS);

  return (
    <div
      role="status"
      aria-live="polite"
      className="space-y-2.5 overflow-x-clip rounded-xl border border-destructive bg-destructive/10 p-3 text-destructive sm:px-4"
      data-testid="ceremony-missing-fields-guard"
    >
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Badge
            variant="destructive"
            className="shrink-0 tabular-nums"
            data-testid="ceremony-missing-count"
          >
            {t('missingGuardCount', { count: String(summary.totalMissing) })}
          </Badge>
          {summary.byPage.map((group) => {
            const pageLabel = t('missingGuardPageChip', {
              page: String(group.pageNumber),
              count: String(group.count),
            });
            return (
              <Button
                key={`${group.docKey}:${group.pageNumber}`}
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11 max-w-full border-destructive/40 bg-background px-2.5 text-xs text-destructive hover:bg-destructive/10 sm:min-h-8"
                onClick={() => onJumpToField(group.firstFieldId)}
                data-testid={`ceremony-missing-page-chip-${group.docKey}-${group.pageNumber}`}
              >
                <span className="truncate">
                  {hasMultipleDocs ? `#${group.docIndex} · ${pageLabel}` : pageLabel}
                </span>
              </Button>
            );
          })}
        </div>

        <Button
          type="button"
          size="sm"
          variant="destructive"
          className="min-h-11 w-full shrink-0 sm:min-h-9 sm:w-auto"
          onClick={onJumpToNextMissing}
          data-testid="ceremony-missing-jump-btn"
        >
          {t('missingGuardJumpNext')}
        </Button>
      </div>

      <div className="flex flex-wrap items-center gap-1.5" data-testid="ceremony-missing-field-chips">
        {visibleItems.map((item) => {
          const chipLabel = item.label || tField(`types.${item.fieldType}`);
          const isActive = activeFieldId === item.fieldId;
          return (
            <Button
              key={item.fieldId}
              type="button"
              size="sm"
              variant="outline"
              className={cn(
                'min-h-11 max-w-full border-destructive/40 bg-background px-2.5 text-xs text-foreground hover:bg-destructive/10 sm:min-h-8',
                isActive ? 'ring-2 ring-destructive/50' : '',
              )}
              onClick={() => onJumpToField(item.fieldId)}
              data-testid={`ceremony-missing-field-chip-${item.fieldId}`}
            >
              <span className="truncate">{chipLabel}</span>
            </Button>
          );
        })}
        {hiddenCount > 0 ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="min-h-11 px-2.5 text-xs font-medium text-destructive hover:bg-destructive/10 sm:min-h-8"
            onClick={() => setExpanded((prev) => !prev)}
            data-testid="ceremony-missing-expand-btn"
          >
            {expanded
              ? t('missingGuardShowLess')
              : t('missingGuardShowMore', { count: String(hiddenCount) })}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
