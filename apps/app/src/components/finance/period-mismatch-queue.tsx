// SPDX-License-Identifier: AGPL-3.0-only
// Period-mismatch review queue for Universal Document Intake (Wave 39-2b, issue #13902).
// Surfaces items carrying period_mismatch / period_mismatch_locked / period_mismatch_ambiguous warnings
// and routes eligible moves through finance.intake.move_period with ConfirmDialog, Escape, and focus safety.
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { IntakeItemContract } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ConfirmDialog } from '../confirm-dialog.tsx';
import { ChecklistInfoPopover } from './checklist-info-popover.tsx';

export const PERIOD_MISMATCH_TAG = 'period_mismatch';
export const PERIOD_MISMATCH_LOCKED_TAG = 'period_mismatch_locked';
export const PERIOD_MISMATCH_AMBIGUOUS_TAG = 'period_mismatch_ambiguous';
export const PERIOD_MISMATCH_PROTECTED_TAG = 'period_mismatch_protected';

export type PeriodMismatchBadgeKind =
  | 'period_mismatch_locked'
  | 'period_mismatch_ambiguous'
  | 'period_mismatch';

export type PeriodMismatchBlockKind = 'posted' | 'protected' | 'ambiguous' | 'source_locked';

export interface CandidateTargetPeriodOption {
  readonly value: string;
  readonly locked: boolean;
  readonly suggested: boolean;
}

export interface PeriodMismatchQueueProps {
  readonly items: readonly IntakeItemContract[];
  readonly lockedThrough: string | null;
  readonly lockStateLoaded?: boolean | undefined;
  readonly canMove: boolean;
  readonly pendingItemId: string | null;
  readonly batchKey: string;
  readonly onMovePeriod: (input: { itemId: string; targetPeriod: string; reason?: string }) => Promise<void> | void;
  readonly onPreviewItem?: (item: IntakeItemContract) => void;
}

const PERIOD_YM_RE = /^(20\d{2})-(0[1-9]|1[0-2])$/;
const ADJACENT_MONTH_OFFSETS = [-3, -2, -1, 1, 2, 3] as const;

export function formatPeriodMmYyyy(periodYm: string): string {
  const match = PERIOD_YM_RE.exec(periodYm.trim());
  if (!match) return periodYm;
  return `${match[2]}/${match[1]}`;
}

export function shiftPeriodYm(periodYm: string, deltaMonths: number): string | null {
  const match = PERIOD_YM_RE.exec(periodYm.trim());
  if (!match) return null;
  const year = Number.parseInt(match[1]!, 10);
  const month = Number.parseInt(match[2]!, 10);
  const totalMonths = year * 12 + (month - 1) + deltaMonths;
  const nextYear = Math.floor(totalMonths / 12);
  const nextMonth = (totalMonths % 12) + 1;
  if (nextYear < 2000 || nextYear > 2099) return null;
  return `${String(nextYear).padStart(4, '0')}-${String(nextMonth).padStart(2, '0')}`;
}

export function isPeriodLockedByThroughUi(periodYm: string, lockedThrough: string | null): boolean {
  if (!lockedThrough) return false;
  const normalized = periodYm.trim();
  if (!PERIOD_YM_RE.test(normalized)) return false;
  const throughYm = lockedThrough.trim().slice(0, 7);
  if (!PERIOD_YM_RE.test(throughYm)) return false;
  return normalized <= throughYm;
}

export function getMismatchBadgeKind(
  item: Pick<IntakeItemContract, 'warnings' | 'extractedPreview'>,
  lockedThrough: string | null,
  lockStateLoaded = false,
): PeriodMismatchBadgeKind | null {
  const warnings = item.warnings ?? [];
  const preview = item.extractedPreview;
  const hasFlag =
    warnings.includes(PERIOD_MISMATCH_LOCKED_TAG) ||
    warnings.includes(PERIOD_MISMATCH_AMBIGUOUS_TAG) ||
    warnings.includes(PERIOD_MISMATCH_TAG) ||
    (preview?.mismatchedPeriods?.length ?? 0) > 0;
  if (!hasFlag) return null;

  const candidatePeriods = [
    ...(preview?.accountingPeriod ? [preview.accountingPeriod] : []),
    ...(preview?.mismatchedPeriods ?? []),
  ];
  const liveLocked = candidatePeriods.some((p) => isPeriodLockedByThroughUi(p, lockedThrough));
  const anyLocked = lockStateLoaded
    ? liveLocked
    : warnings.includes(PERIOD_MISMATCH_LOCKED_TAG) || liveLocked;
  if (anyLocked) return 'period_mismatch_locked';

  if (
    warnings.includes(PERIOD_MISMATCH_AMBIGUOUS_TAG) ||
    (preview?.detectedPeriods?.length ?? 0) > 1
  ) {
    return 'period_mismatch_ambiguous';
  }
  return 'period_mismatch';
}

export function getQueueBlockKind(
  item: Pick<IntakeItemContract, 'status' | 'routedEntityId' | 'warnings' | 'extractedPreview'>,
  lockedThrough: string | null,
): PeriodMismatchBlockKind | null {
  if (item.status === 'approved' || item.status === 'routed' || item.routedEntityId != null) {
    return 'posted';
  }
  if (
    item.status === 'rejected' ||
    item.status === 'failed' ||
    item.warnings.includes(PERIOD_MISMATCH_PROTECTED_TAG)
  ) {
    return 'protected';
  }
  if (
    item.warnings.includes(PERIOD_MISMATCH_AMBIGUOUS_TAG) ||
    (item.extractedPreview?.detectedPeriods?.length ?? 0) > 1
  ) {
    return 'ambiguous';
  }
  const sourcePeriod = item.extractedPreview?.accountingPeriod;
  if (sourcePeriod && isPeriodLockedByThroughUi(sourcePeriod, lockedThrough)) {
    return 'source_locked';
  }
  return null;
}

export function buildCandidateTargetPeriods(
  item: Pick<IntakeItemContract, 'extractedPreview'>,
  lockedThrough: string | null,
): CandidateTargetPeriodOption[] {
  const sourcePeriod = item.extractedPreview?.accountingPeriod ?? null;
  const mismatched = item.extractedPreview?.mismatchedPeriods ?? [];
  const suggestedSet = new Set<string>(mismatched);
  const periodSet = new Set<string>();

  for (const p of mismatched) {
    if (PERIOD_YM_RE.test(p) && p !== sourcePeriod) {
      periodSet.add(p);
    }
  }
  const anchor = sourcePeriod && PERIOD_YM_RE.test(sourcePeriod) ? sourcePeriod : mismatched[0] ?? null;
  if (anchor) {
    for (const offset of ADJACENT_MONTH_OFFSETS) {
      const shifted = shiftPeriodYm(anchor, offset);
      if (shifted && shifted !== sourcePeriod) {
        periodSet.add(shifted);
      }
    }
  }

  return Array.from(periodSet)
    .sort()
    .map((value) => ({
      value,
      locked: isPeriodLockedByThroughUi(value, lockedThrough),
      suggested: suggestedSet.has(value),
    }));
}

function badgeVariantForMismatch(kind: PeriodMismatchBadgeKind): 'destructive' | 'warning' | 'brand' {
  if (kind === 'period_mismatch_locked') return 'destructive';
  if (kind === 'period_mismatch_ambiguous') return 'warning';
  return 'brand';
}

export function PeriodMismatchQueue({
  items,
  lockedThrough,
  lockStateLoaded = false,
  canMove,
  pendingItemId,
  batchKey,
  onMovePeriod,
  onPreviewItem,
}: PeriodMismatchQueueProps) {
  const t = useTranslations('financeIntake.periodMismatch');
  const tIntake = useTranslations('financeIntake');
  const triggerRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const lastTriggerItemIdRef = useRef<string | null>(null);
  const [selectedTargets, setSelectedTargets] = useState<Record<string, string>>({});
  const [confirmState, setConfirmState] = useState<{
    item: IntakeItemContract;
    targetPeriod: string;
  } | null>(null);

  const flaggedItems = useMemo(
    () =>
      items
        .map((item) => {
          const badgeKind = getMismatchBadgeKind(item, lockedThrough, lockStateLoaded);
          if (!badgeKind) return null;
          return {
            item,
            badgeKind,
            blockKind: getQueueBlockKind(item, lockedThrough),
            options: buildCandidateTargetPeriods(item, lockedThrough),
          };
        })
        .filter((entry): entry is NonNullable<typeof entry> => entry !== null),
    [items, lockedThrough, lockStateLoaded],
  );

  useEffect(() => {
    setSelectedTargets({});
    setConfirmState(null);
    lastTriggerItemIdRef.current = null;
  }, [batchKey]);

  if (flaggedItems.length === 0) {
    return null;
  }

  const hasLocked = flaggedItems.some((entry) => entry.badgeKind === 'period_mismatch_locked');
  const getDefaultTarget = (options: readonly CandidateTargetPeriodOption[]): string => {
    const suggestedOpen = options.find((opt) => opt.suggested && !opt.locked);
    return suggestedOpen?.value ?? '';
  };

  const confirmFrom = confirmState?.item.extractedPreview?.accountingPeriod
    ? formatPeriodMmYyyy(confirmState.item.extractedPreview.accountingPeriod)
    : t('unknownPeriod');
  const confirmTo = confirmState ? formatPeriodMmYyyy(confirmState.targetPeriod) : '';

  return (
    <Card
      className={hasLocked ? 'border-destructive/40' : 'border-warning/40'}
      data-testid="period-mismatch-queue"
    >
      <CardHeader className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <CardTitle className="min-w-0 break-words text-base">{t('title')}</CardTitle>
            <Badge
              variant={hasLocked ? 'destructive' : 'warning'}
              className="h-auto max-w-full whitespace-normal py-0.5 text-left"
              data-testid="period-mismatch-count"
            >
              {t('countBadge', { count: String(flaggedItems.length) })}
            </Badge>
          </div>
          <ChecklistInfoPopover
            label={t('infoLabel')}
            title={t('infoTitle')}
            side="bottom"
            align="end"
            testId="period-mismatch-info-btn"
          >
            <p className="text-xs leading-relaxed text-foreground">{t('infoBody')}</p>
          </ChecklistInfoPopover>
        </div>
        <p className="text-xs leading-relaxed text-subtle-foreground">{t('subtitle')}</p>
      </CardHeader>
      <CardContent className="min-w-0 space-y-3">
        <ul className="divide-y divide-border rounded-lg border border-border bg-card">
          {flaggedItems.map(({ item, badgeKind, blockKind, options }) => {
            const sourcePeriod = item.extractedPreview?.accountingPeriod ?? null;
            const detected = item.extractedPreview?.detectedPeriods ?? [];
            const mismatched = item.extractedPreview?.mismatchedPeriods ?? [];
            const storedTarget = selectedTargets[item.id];
            const hasStoredTarget =
              storedTarget !== undefined &&
              (storedTarget === '' || options.some((opt) => opt.value === storedTarget));
            const selectedRaw = hasStoredTarget ? storedTarget : getDefaultTarget(options);
            const selectedOption = options.find((opt) => opt.value === selectedRaw);
            const selectedTarget = selectedOption && !selectedOption.locked ? selectedOption.value : '';
            const isMoving = pendingItemId === item.id;
            const controlsDisabled = !canMove || blockKind !== null || pendingItemId !== null;
            const moveDisabled = controlsDisabled || !selectedTarget;

            const badgeLabel =
              badgeKind === 'period_mismatch_locked'
                ? t('badges.locked')
                : badgeKind === 'period_mismatch_ambiguous'
                  ? t('badges.ambiguous')
                  : t('badges.mismatch');

            const detectedLabel = (mismatched.length > 0 ? mismatched : detected)
              .map(formatPeriodMmYyyy)
              .join(', ');

            const blockHint =
              blockKind === 'source_locked'
                ? t('blocked.sourceLocked')
                : blockKind === 'ambiguous'
                  ? t('blocked.ambiguous')
                  : blockKind === 'posted'
                    ? t('blocked.posted')
                    : blockKind === 'protected'
                      ? t('blocked.protected')
                      : null;

            return (
              <li
                key={item.id}
                data-testid={`period-mismatch-row-${item.id}`}
                className="min-w-0 p-3 sm:p-4"
              >
                <div className="flex min-w-0 flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <span className="min-w-0 break-words text-sm font-medium text-foreground">
                        {item.filename}
                      </span>
                      <Badge
                        variant={badgeVariantForMismatch(badgeKind)}
                        className="h-auto max-w-full whitespace-normal py-0.5 text-left"
                        data-testid={`period-mismatch-badge-${badgeKind}`}
                      >
                        {badgeLabel}
                      </Badge>
                      {blockKind === 'posted' || blockKind === 'protected' ? (
                        <Badge
                          variant="outline"
                          className="h-auto max-w-full whitespace-normal py-0.5 text-left"
                        >
                          {blockKind === 'posted' ? t('badges.posted') : t('badges.protected')}
                        </Badge>
                      ) : null}
                    </div>
                    <p className="min-w-0 break-words text-xs leading-relaxed text-subtle-foreground">
                      {sourcePeriod
                        ? t('summaryWithSource', {
                            source: formatPeriodMmYyyy(sourcePeriod),
                            detected: detectedLabel || t('unknownPeriod'),
                          })
                        : t('summaryWithoutSource', {
                            detected: detectedLabel || t('unknownPeriod'),
                          })}
                    </p>
                    {blockHint ? (
                      <p className="min-w-0 break-words text-xs leading-relaxed text-foreground/80" role="note">
                        {blockHint}
                      </p>
                    ) : !canMove ? (
                      <p className="min-w-0 break-words text-xs text-muted-foreground">
                        {t('blocked.readOnly')}
                      </p>
                    ) : null}
                  </div>

                  <div className="flex w-full min-w-0 flex-col gap-2 sm:w-auto sm:flex-row sm:flex-wrap sm:items-center">
                    {onPreviewItem ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-11 w-full sm:w-auto"
                        onClick={() => onPreviewItem(item)}
                      >
                        {tIntake('previewBtn')}
                      </Button>
                    ) : null}
                    {canMove ? (
                      <>
                        <NativeSelect
                          aria-label={t('targetSelectAria', { filename: item.filename })}
                          data-testid={`period-mismatch-select-${item.id}`}
                          value={selectedRaw}
                          disabled={controlsDisabled || options.length === 0}
                          onChange={(e) => {
                            const nextVal = e.target.value;
                            setSelectedTargets((prev) => ({ ...prev, [item.id]: nextVal }));
                          }}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape') {
                              e.stopPropagation();
                              (e.currentTarget as HTMLSelectElement).blur();
                            }
                          }}
                          className="max-md:min-h-11 w-full sm:w-48"
                        >
                          <NativeSelectOption value="">{t('selectPlaceholder')}</NativeSelectOption>
                          {options.map((opt) => {
                            const base = formatPeriodMmYyyy(opt.value);
                            const label = opt.locked
                              ? t('optionLocked', { period: base })
                              : opt.suggested
                                ? t('optionSuggested', { period: base })
                                : t('optionPlain', { period: base });
                            return (
                              <NativeSelectOption key={opt.value} value={opt.value} disabled={opt.locked}>
                                {label}
                              </NativeSelectOption>
                            );
                          })}
                        </NativeSelect>
                        <Button
                          ref={(node) => {
                            triggerRefs.current[item.id] = node;
                          }}
                          type="button"
                          size="sm"
                          className="min-h-11 w-full sm:w-auto"
                          loading={isMoving}
                          disabled={moveDisabled}
                          data-testid={`period-mismatch-move-btn-${item.id}`}
                          onClick={() => {
                            if (!moveDisabled && selectedTarget) {
                              lastTriggerItemIdRef.current = item.id;
                              setConfirmState({ item, targetPeriod: selectedTarget });
                            }
                          }}
                        >
                          {isMoving ? t('movingBtn') : t('moveBtn')}
                        </Button>
                      </>
                    ) : null}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      </CardContent>

      <ConfirmDialog
        open={confirmState !== null}
        disabled={pendingItemId !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setConfirmState(null);
        }}
        finalFocus={() => {
          const id = lastTriggerItemIdRef.current;
          const el = id ? triggerRefs.current[id] : null;
          return el && el.isConnected ? el : true;
        }}
        title={t('confirmTitle', { to: confirmTo })}
        description={t('confirmDesc', {
          filename: confirmState?.item.filename ?? '',
          from: confirmFrom,
          to: confirmTo,
        })}
        confirm={t('confirmBtn')}
        onConfirm={() => {
          const snapshot = confirmState;
          setConfirmState(null);
          if (snapshot && !pendingItemId) {
            void onMovePeriod({
              itemId: snapshot.item.id,
              targetPeriod: snapshot.targetPeriod,
            });
          }
        }}
      />
    </Card>
  );
}
