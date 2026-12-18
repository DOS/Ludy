// SPDX-License-Identifier: AGPL-3.0-only
// Wave 29D Slice 1 (#9791, Refs #9790) & Slice 2 (#9792, Refs #9790): Project Retainer Settings Drawer,
// Current Cycle Burn Meter, Manual Cycle Rollover Preview Dialog, and Materialized Cycle History table
// with direct Wave 28A <MilestoneBillingDrawer /> handoff.
// Enforces #9293 lazy-mount dialogs/drawers, #9331/#9364 org & cache-epoch guards, >= 44px mobile touch targets,
// semantic @ludy/ui tokens, and String(...) on numeric use-intl parameters.
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  PROJECT_BUDGET_CURRENCIES,
  PROJECT_RETAINER_CADENCES,
  PROJECT_RETAINER_ROLLOVER_MODES,
  PROJECT_RETAINER_TEMPLATE_IDS_MAX,
  type ProjectBudgetCurrency,
  type ProjectMilestone,
  type ProjectRetainerBurnStatus,
  type ProjectRetainerCadence,
  type ProjectRetainerConfig,
  type ProjectRetainerCycleHistoryItem,
  type ProjectRetainerRenewalStatus,
  type ProjectRetainerRolloverMode,
  type ProjectRetainerStatusResult,
} from '@ludy/kernel-contract';
import {
  Decimal,
  computeRetainerCarryInHours,
  money,
  resolveRetainerPeriodWindow,
  type RetainerPeriodWindow,
} from '@ludy/l10n-vn';
import { useId, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@ludy/ui/components/sheet';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { cn } from '@ludy/ui/lib/utils';
import type { ProjectAcceptanceCompletedTask } from '../project-acceptance-sign-handoff.tsx';
import { MilestoneBillingUpdateDialog } from '../project-milestones-panel.tsx';
import { ErrorText, RowsSkeleton } from '../ui.tsx';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { MILESTONE_BILLING_STATUS_VARIANT } from '../../lib/projects.ts';
import { formatDecimalHours, formatDecimalMoney } from '../../lib/projects-time.ts';
import { MilestoneBillingDrawer, type MilestoneBillingDrawerProject } from './milestone-billing-drawer.tsx';
import { ProjectRetainerAdvisorDialog } from './project-retainer-advisor-dialog.tsx';

const RETAINER_HOURS_PATTERN = /^\d{1,8}(\.\d{1,2})?$/;
const RETAINER_FEE_PATTERN = /^\d{1,14}(\.\d{1,4})?$/;
const ZERO = new Decimal(0);
const HUNDRED = new Decimal(100);

export function isValidRetainerHoursCapInput(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed === '') return true;
  if (!RETAINER_HOURS_PATTERN.test(trimmed)) return false;
  return /[1-9]/.test(trimmed);
}

export function isValidRetainerRolloverCapInput(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed === '') return true;
  return RETAINER_HOURS_PATTERN.test(trimmed);
}

export function isValidRetainerFeeAmountInput(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed === '') return true;
  if (!RETAINER_FEE_PATTERN.test(trimmed)) return false;
  return /[1-9]/.test(trimmed);
}

export function retainerBurnBarWidthPct(pct: string | null): string {
  if (pct === null) return '0';
  try {
    const d = money(pct);
    if (d.lessThanOrEqualTo(ZERO)) return '0';
    if (d.greaterThanOrEqualTo(HUNDRED)) return '100';
    return d.toDecimalPlaces(1, Decimal.ROUND_HALF_UP).toFixed(1);
  } catch {
    return '0';
  }
}

export function retainerBurnBarTone(status: ProjectRetainerBurnStatus): string {
  if (status === 'over_100') return 'bg-destructive';
  if (status === 'warning_80') return 'bg-warning';
  return 'bg-primary';
}

function burnStatusBadgeVariant(status: ProjectRetainerBurnStatus): 'destructive' | 'warning' | 'success' | 'outline' {
  if (status === 'over_100') return 'destructive';
  if (status === 'warning_80') return 'warning';
  if (status === 'healthy') return 'success';
  return 'outline';
}

function renewalBadgeVariant(status: ProjectRetainerRenewalStatus): 'destructive' | 'warning' | 'outline' {
  if (status === 'expired') return 'destructive';
  if (status === 'urgent_7' || status === 'upcoming_30') return 'warning';
  return 'outline';
}

function addOneCalendarDay(isoDate: string): string {
  const [yStr, mStr, dStr] = isoDate.split('-');
  const dt = new Date(Date.UTC(Number(yStr), Number(mStr) - 1, Number(dStr) + 1));
  const y = String(dt.getUTCFullYear()).padStart(4, '0');
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export interface RetainerRolloverPreview {
  window: RetainerPeriodWindow;
  hoursCap: string | null;
  carryInHours: string;
  feeAmount: string | null;
  feeCurrency: ProjectBudgetCurrency | null;
  templateCount: number;
  alreadyExists: boolean;
  overlapsExisting: boolean;
  renewalBlocked: boolean;
}

/** Resolves the default target date for manual 1-click cycle rollover. */
export function resolveDefaultRolloverTargetDate(status: ProjectRetainerStatusResult): string {
  if (status.currentCycle && status.currentCycle.milestoneId === null) {
    return status.currentCycle.startOn;
  }
  if (status.config.nextCycleOn) {
    return status.config.nextCycleOn;
  }
  if (status.currentCycle) {
    return status.currentCycle.nextCycleOn;
  }
  const nowVn = new Date(Date.now() + 7 * 60 * 60 * 1000);
  const y = String(nowVn.getUTCFullYear()).padStart(4, '0');
  const m = String(nowVn.getUTCMonth() + 1).padStart(2, '0');
  const d = String(nowVn.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** Pure decimal.js rollover preview used by the manual "Tạo kỳ mới" dialog. */
export function buildRetainerRolloverPreview(
  status: ProjectRetainerStatusResult,
  targetDateOn: string,
): RetainerRolloverPreview | null {
  const cadence = status.config.cadence;
  if (!cadence || !targetDateOn.trim()) return null;
  let window: RetainerPeriodWindow;
  try {
    window = resolveRetainerPeriodWindow(targetDateOn, cadence);
  } catch {
    return null;
  }

  let carryInHours = '0.00';
  if (status.config.rolloverMode === 'carry_unused') {
    if (status.currentCycle && status.currentCycle.periodKey === window.periodKey) {
      carryInHours = status.currentCycle.carryInHours;
    } else if (
      status.currentCycle &&
      status.currentCycle.milestoneId !== null &&
      addOneCalendarDay(status.currentCycle.endOn) === window.startOn
    ) {
      carryInHours = computeRetainerCarryInHours({
        rolloverMode: status.config.rolloverMode,
        previousEffectiveCapHours: status.currentCycle.effectiveCapHours,
        previousUsedHours: status.currentCycle.usedBillableHours,
        rolloverCapHours: status.config.rolloverCapHours,
      });
    } else {
      const priorCycle = status.cycles.find(
        (c) => c.endOn !== null && addOneCalendarDay(c.endOn) === window.startOn,
      );
      if (priorCycle) {
        const priorBaseCap = priorCycle.hoursCapSnapshot ?? status.config.hoursCap;
        if (priorBaseCap !== null) {
          const priorEffectiveCap = money(priorBaseCap)
            .plus(priorCycle.carryInHours !== null ? money(priorCycle.carryInHours) : ZERO)
            .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
            .toFixed(2);
          carryInHours = computeRetainerCarryInHours({
            rolloverMode: status.config.rolloverMode,
            previousEffectiveCapHours: priorEffectiveCap,
            previousUsedHours: priorCycle.usedBillableHours,
            rolloverCapHours: status.config.rolloverCapHours,
          });
        }
      }
    }
  }

  const alreadyExists = status.cycles.some((c) => c.periodKey === window.periodKey);
  const overlapsExisting =
    !alreadyExists &&
    status.cycles.some(
      (c) => c.startOn !== null && c.endOn !== null && c.startOn <= window.endOn && c.endOn >= window.startOn,
    );
  const renewalBlocked = status.config.renewalOn !== null && window.startOn > status.config.renewalOn;

  return {
    window,
    hoursCap: status.config.hoursCap,
    carryInHours,
    feeAmount: status.config.feeAmount,
    feeCurrency: status.config.feeCurrency,
    templateCount: status.config.templateIds.length,
    alreadyExists,
    overlapsExisting,
    renewalBlocked,
  };
}

interface RetainerConfigDraft {
  cadence: '' | ProjectRetainerCadence;
  hoursCap: string;
  feeAmount: string;
  feeCurrency: ProjectBudgetCurrency;
  rolloverMode: ProjectRetainerRolloverMode;
  rolloverCapHours: string;
  autoRollover: boolean;
  nextCycleOn: string;
  renewalOn: string;
  templateIds: string[];
}

function draftFromConfig(config: ProjectRetainerConfig): RetainerConfigDraft {
  return {
    cadence: config.cadence ?? '',
    hoursCap: config.hoursCap ?? '',
    feeAmount: config.feeAmount ?? '',
    feeCurrency: config.feeCurrency ?? 'VND',
    rolloverMode: config.rolloverMode,
    rolloverCapHours: config.rolloverCapHours ?? '',
    autoRollover: config.autoRollover,
    nextCycleOn: config.nextCycleOn ?? '',
    renewalOn: config.renewalOn ?? '',
    templateIds: [...config.templateIds],
  };
}

interface RetainerConfigDrawerProps {
  projectId: string;
  config: ProjectRetainerConfig;
  onClose: () => void;
}

/** Lazy-mounted retainer configuration drawer (zero template queries while closed, #9293). */
function RetainerConfigDrawerContent({ projectId, config, onClose }: RetainerConfigDrawerProps) {
  const t = useTranslations('projects.budget');
  const tc = useTranslations('common');
  const idPrefix = useId();
  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;
  const [draft, setDraft] = useState<RetainerConfigDraft>(() => draftFromConfig(config));
  const [hoursCapError, setHoursCapError] = useState(false);
  const [feeError, setFeeError] = useState(false);
  const [rolloverCapError, setRolloverCapError] = useState(false);
  const [autoCadenceError, setAutoCadenceError] = useState(false);

  const templatesQuery = useQuery(
    orpc.projects.issueTemplates.list.queryOptions({
      input: { projectId },
    }),
  );

  const updateConfig = useMutation(
    orpc.projects.retainer.updateConfig.mutationOptions({
      onMutate: () => ({
        originOrg: captureCurrentOrg(),
        originProjectId: projectIdRef.current,
        originEpoch: getCacheEpoch(queryClient),
      }),
      onSuccess: (res, _vars, context) => {
        if (
          !isSameOrgContext(context?.originOrg) ||
          context?.originProjectId !== projectIdRef.current ||
          context?.originEpoch !== getCacheEpoch(queryClient)
        ) {
          return;
        }
        queryClient.setQueryData(
          orpc.projects.retainer.getStatus.queryOptions({ input: { projectId } }).queryKey,
          res,
        );
        void queryClient.invalidateQueries({ queryKey: orpc.projects.retainer.getStatus.key() });
        onClose();
      },
    }),
  );

  const handleToggleTemplate = (templateId: string, checked: boolean) => {
    setDraft((prev) => {
      if (checked) {
        if (prev.templateIds.includes(templateId) || prev.templateIds.length >= PROJECT_RETAINER_TEMPLATE_IDS_MAX) {
          return prev;
        }
        return { ...prev, templateIds: [...prev.templateIds, templateId] };
      }
      return { ...prev, templateIds: prev.templateIds.filter((id) => id !== templateId) };
    });
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (updateConfig.isPending) return;
    const validHoursCap = isValidRetainerHoursCapInput(draft.hoursCap);
    const validFee = isValidRetainerFeeAmountInput(draft.feeAmount);
    const validRolloverCap =
      draft.rolloverMode === 'none' || isValidRetainerRolloverCapInput(draft.rolloverCapHours);
    const validAutoCadence = !draft.autoRollover || draft.cadence !== '';

    setHoursCapError(!validHoursCap);
    setFeeError(!validFee);
    setRolloverCapError(!validRolloverCap);
    setAutoCadenceError(!validAutoCadence);
    if (!validHoursCap || !validFee || !validRolloverCap || !validAutoCadence) return;

    const loadedTemplates = templatesQuery.data?.templates;
    const submitTemplateIds =
      templatesQuery.isSuccess && loadedTemplates
        ? draft.templateIds.filter((id) => loadedTemplates.some((tpl) => tpl.id === id))
        : draft.templateIds;

    updateConfig.mutate({
      projectId,
      cadence: draft.cadence === '' ? null : draft.cadence,
      hoursCap: draft.hoursCap.trim() === '' ? null : draft.hoursCap.trim(),
      feeAmount: draft.feeAmount.trim() === '' ? null : draft.feeAmount.trim(),
      feeCurrency: draft.feeCurrency,
      rolloverMode: draft.rolloverMode,
      rolloverCapHours:
        draft.rolloverMode === 'none' || draft.rolloverCapHours.trim() === ''
          ? null
          : draft.rolloverCapHours.trim(),
      autoRollover: draft.autoRollover,
      nextCycleOn: draft.nextCycleOn.trim() === '' ? null : draft.nextCycleOn.trim(),
      renewalOn: draft.renewalOn.trim() === '' ? null : draft.renewalOn.trim(),
      templateIds: submitTemplateIds,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const templates = templatesQuery.data?.templates ?? [];

  return (
    <Sheet open onOpenChange={(nextOpen) => !nextOpen && onClose()}>
      <SheetContent closeLabel={tc('close')} side="right" className="w-full sm:max-w-lg" data-testid="retainer-config-drawer">
        <SheetHeader>
          <SheetTitle>{t('retainerConfigDrawerTitle')}</SheetTitle>
          <SheetDescription>{t('retainerConfigDrawerDesc')}</SheetDescription>
        </SheetHeader>

        <form id={`${idPrefix}-retainer-form`} onSubmit={handleSubmit} noValidate className="flex min-h-0 flex-1 flex-col">
          <SheetBody className="space-y-4">
            {updateConfig.error && <ErrorText>{errorMessage(updateConfig.error)}</ErrorText>}

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-cadence`} className="text-xs">
                  {t('retainerCadenceLabel')}
                </Label>
                <NativeSelect
                  id={`${idPrefix}-cadence`}
                  disabled={updateConfig.isPending}
                  value={draft.cadence}
                  aria-invalid={autoCadenceError}
                  aria-describedby={autoCadenceError ? `${idPrefix}-auto-cadence-error` : undefined}
                  onChange={(e) => {
                    const val = e.target.value as '' | ProjectRetainerCadence;
                    setDraft((prev) => ({
                      ...prev,
                      cadence: val,
                      nextCycleOn: val !== prev.cadence ? '' : prev.nextCycleOn,
                    }));
                    if (autoCadenceError && val !== '') setAutoCadenceError(false);
                  }}
                  className="min-h-11 w-full"
                  data-testid="retainer-cadence-select"
                >
                  <NativeSelectOption value="">{t('retainerCadenceUnset')}</NativeSelectOption>
                  {PROJECT_RETAINER_CADENCES.map((c) => (
                    <NativeSelectOption key={c} value={c}>
                      {c === 'monthly' ? t('retainerCadenceMonthly') : t('retainerCadenceQuarterly')}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-hours-cap`} className="text-xs">
                  {t('retainerHoursCapLabel')}
                </Label>
                <Input
                  id={`${idPrefix}-hours-cap`}
                  type="text"
                  inputMode="decimal"
                  disabled={updateConfig.isPending}
                  placeholder={t('retainerHoursCapPlaceholder')}
                  value={draft.hoursCap}
                  aria-invalid={hoursCapError}
                  aria-describedby={hoursCapError ? `${idPrefix}-hours-cap-error` : undefined}
                  className="min-h-11 tabular-nums"
                  onChange={(e) => {
                    setDraft((prev) => ({ ...prev, hoursCap: e.target.value }));
                    if (hoursCapError && isValidRetainerHoursCapInput(e.target.value)) setHoursCapError(false);
                  }}
                  data-testid="retainer-hours-cap-input"
                />
                {hoursCapError && (
                  <p id={`${idPrefix}-hours-cap-error`} className="text-xs text-destructive">
                    {t('retainerHoursCapInvalid')}
                  </p>
                )}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-fee-amount`} className="text-xs">
                  {t('retainerFeeAmountLabel')}
                </Label>
                <Input
                  id={`${idPrefix}-fee-amount`}
                  type="text"
                  inputMode="decimal"
                  disabled={updateConfig.isPending}
                  placeholder={t('retainerFeeAmountPlaceholder')}
                  value={draft.feeAmount}
                  aria-invalid={feeError}
                  aria-describedby={feeError ? `${idPrefix}-fee-amount-error` : undefined}
                  className="min-h-11 tabular-nums"
                  onChange={(e) => {
                    setDraft((prev) => ({ ...prev, feeAmount: e.target.value }));
                    if (feeError && isValidRetainerFeeAmountInput(e.target.value)) setFeeError(false);
                  }}
                  data-testid="retainer-fee-amount-input"
                />
                {feeError && (
                  <p id={`${idPrefix}-fee-amount-error`} className="text-xs text-destructive">
                    {t('retainerFeeAmountInvalid')}
                  </p>
                )}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-fee-currency`} className="text-xs">
                  {t('retainerFeeCurrencyLabel')}
                </Label>
                <NativeSelect
                  id={`${idPrefix}-fee-currency`}
                  disabled={updateConfig.isPending}
                  value={draft.feeCurrency}
                  onChange={(e) =>
                    setDraft((prev) => ({ ...prev, feeCurrency: e.target.value as ProjectBudgetCurrency }))
                  }
                  className="min-h-11 w-full"
                  data-testid="retainer-fee-currency-select"
                >
                  {PROJECT_BUDGET_CURRENCIES.map((code) => (
                    <NativeSelectOption key={code} value={code}>
                      {code}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-rollover-mode`} className="text-xs">
                  {t('retainerRolloverModeLabel')}
                </Label>
                <NativeSelect
                  id={`${idPrefix}-rollover-mode`}
                  disabled={updateConfig.isPending}
                  value={draft.rolloverMode}
                  onChange={(e) => {
                    const mode = e.target.value as ProjectRetainerRolloverMode;
                    setDraft((prev) => ({
                      ...prev,
                      rolloverMode: mode,
                      rolloverCapHours: mode === 'none' ? '' : prev.rolloverCapHours,
                    }));
                    if (mode === 'none') setRolloverCapError(false);
                  }}
                  className="min-h-11 w-full"
                  data-testid="retainer-rollover-mode-select"
                >
                  {PROJECT_RETAINER_ROLLOVER_MODES.map((m) => (
                    <NativeSelectOption key={m} value={m}>
                      {m === 'carry_unused' ? t('retainerRolloverModeCarryUnused') : t('retainerRolloverModeNone')}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>

              {draft.rolloverMode === 'carry_unused' && (
                <div className="space-y-1.5">
                  <Label htmlFor={`${idPrefix}-rollover-cap`} className="text-xs">
                    {t('retainerRolloverCapLabel')}
                  </Label>
                  <Input
                    id={`${idPrefix}-rollover-cap`}
                    type="text"
                    inputMode="decimal"
                    disabled={updateConfig.isPending}
                    placeholder={t('retainerRolloverCapPlaceholder')}
                    value={draft.rolloverCapHours}
                    aria-invalid={rolloverCapError}
                    aria-describedby={rolloverCapError ? `${idPrefix}-rollover-cap-error` : undefined}
                    className="min-h-11 tabular-nums"
                    onChange={(e) => {
                      setDraft((prev) => ({ ...prev, rolloverCapHours: e.target.value }));
                      if (rolloverCapError && isValidRetainerRolloverCapInput(e.target.value)) {
                        setRolloverCapError(false);
                      }
                    }}
                    data-testid="retainer-rollover-cap-input"
                  />
                  {rolloverCapError && (
                    <p id={`${idPrefix}-rollover-cap-error`} className="text-xs text-destructive">
                      {t('retainerRolloverCapInvalid')}
                    </p>
                  )}
                </div>
              )}
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-renewal-on`} className="text-xs">
                  {t('retainerRenewalOnLabel')}
                </Label>
                <Input
                  id={`${idPrefix}-renewal-on`}
                  type="date"
                  disabled={updateConfig.isPending}
                  value={draft.renewalOn}
                  className="min-h-11 tabular-nums"
                  onChange={(e) => setDraft((prev) => ({ ...prev, renewalOn: e.target.value }))}
                  data-testid="retainer-renewal-on-input"
                />
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-next-cycle-on`} className="text-xs">
                  {t('retainerNextCycleOnLabel')}
                </Label>
                <Input
                  id={`${idPrefix}-next-cycle-on`}
                  type="date"
                  disabled={updateConfig.isPending}
                  value={draft.nextCycleOn}
                  className="min-h-11 tabular-nums"
                  onChange={(e) => setDraft((prev) => ({ ...prev, nextCycleOn: e.target.value }))}
                  data-testid="retainer-next-cycle-on-input"
                />
              </div>
            </div>

            <div className="space-y-1">
              <label
                htmlFor={`${idPrefix}-auto-rollover`}
                className="flex min-h-11 cursor-pointer items-center gap-2.5 text-xs text-foreground"
              >
                <Checkbox
                  id={`${idPrefix}-auto-rollover`}
                  checked={draft.autoRollover}
                  disabled={updateConfig.isPending}
                  onCheckedChange={(checked) => {
                    const next = checked === true;
                    setDraft((prev) => ({ ...prev, autoRollover: next }));
                    if (!next) setAutoCadenceError(false);
                  }}
                  data-testid="retainer-auto-rollover-checkbox"
                />
                <span>{t('retainerAutoRolloverLabel')}</span>
              </label>
              {autoCadenceError && (
                <p id={`${idPrefix}-auto-cadence-error`} className="text-xs text-destructive">
                  {t('retainerAutoRolloverCadenceRequired')}
                </p>
              )}
            </div>

            <div className="space-y-2 border-t border-border/60 pt-3">
              <p className="text-xs font-medium text-foreground">{t('retainerTemplatesLabel')}</p>
              {templatesQuery.isPending ? (
                <RowsSkeleton rows={2} />
              ) : templatesQuery.error ? (
                <ErrorText>{errorMessage(templatesQuery.error)}</ErrorText>
              ) : templates.length === 0 ? (
                <p className="text-xs text-muted-foreground">{t('retainerTemplatesEmpty')}</p>
              ) : (
                <ul className="space-y-1">
                  {templates.map((tpl) => {
                    const checked = draft.templateIds.includes(tpl.id);
                    return (
                      <li key={tpl.id}>
                        <label
                          htmlFor={`${idPrefix}-tpl-${tpl.id}`}
                          className="flex min-h-11 cursor-pointer items-center gap-2.5 rounded-md border border-border/60 px-3 text-xs text-foreground"
                        >
                          <Checkbox
                            id={`${idPrefix}-tpl-${tpl.id}`}
                            checked={checked}
                            disabled={
                              updateConfig.isPending ||
                              (!checked && draft.templateIds.length >= PROJECT_RETAINER_TEMPLATE_IDS_MAX)
                            }
                            onCheckedChange={(val) => handleToggleTemplate(tpl.id, val === true)}
                            data-testid={`retainer-template-checkbox-${tpl.id}`}
                          />
                          <span className="truncate">{tpl.name}</span>
                        </label>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </SheetBody>

          <SheetFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={updateConfig.isPending}
              onClick={onClose}
              className="min-h-11"
            >
              {t('retainerCancelBtn')}
            </Button>
            <Button
              type="submit"
              loading={updateConfig.isPending}
              className="min-h-11"
              data-testid="retainer-config-save-btn"
            >
              {t('retainerSaveConfigBtn')}
            </Button>
          </SheetFooter>
        </form>
      </SheetContent>
    </Sheet>
  );
}

interface RetainerRolloverDialogProps {
  projectId: string;
  status: ProjectRetainerStatusResult;
  onClose: () => void;
  onRolledOver: (notice: { kind: 'created' | 'already_exists'; periodKey: string; tasksCreated: number }) => void;
}

/** Lazy-mounted manual cycle rollover preview dialog (#9293, #9792). */
function RetainerRolloverDialogContent({
  projectId,
  status,
  onClose,
  onRolledOver,
}: RetainerRolloverDialogProps) {
  const t = useTranslations('projects.budget');
  const tc = useTranslations('common');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const idPrefix = useId();
  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;

  const [targetDateOn, setTargetDateOn] = useState(() => resolveDefaultRolloverTargetDate(status));
  const [spawnTasks, setSpawnTasks] = useState(status.config.templateIds.length > 0);
  const [inlineNotice, setInlineNotice] = useState<string | null>(null);

  const preview = buildRetainerRolloverPreview(status, targetDateOn);

  const rollover = useMutation(
    orpc.projects.retainer.rolloverCycle.mutationOptions({
      onMutate: () => ({
        originOrg: captureCurrentOrg(),
        originProjectId: projectIdRef.current,
        originEpoch: getCacheEpoch(queryClient),
      }),
      onSuccess: async (res, _vars, context) => {
        if (
          !isSameOrgContext(context?.originOrg) ||
          context?.originProjectId !== projectIdRef.current ||
          context?.originEpoch !== getCacheEpoch(queryClient)
        ) {
          return;
        }
        await queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
        if (
          !isSameOrgContext(context?.originOrg) ||
          context?.originProjectId !== projectIdRef.current ||
          context?.originEpoch !== getCacheEpoch(queryClient)
        ) {
          return;
        }
        if (res.reason === 'renewal_expired') {
          setInlineNotice(
            t('retainerRolloverRenewalBlocked', { date: status.config.renewalOn ?? targetDateOn }),
          );
          return;
        }
        if (res.reason === 'overlaps_existing' && res.periodKey) {
          setInlineNotice(t('retainerRolloverOverlapsExisting', { periodKey: res.periodKey }));
          return;
        }
        if (res.reason === 'already_exists' && res.periodKey) {
          onRolledOver({ kind: 'already_exists', periodKey: res.periodKey, tasksCreated: 0 });
          onClose();
          return;
        }
        if (res.created && res.periodKey) {
          onRolledOver({ kind: 'created', periodKey: res.periodKey, tasksCreated: res.tasksCreated });
          onClose();
        }
      },
    }),
  );

  const handleConfirm = (e: FormEvent) => {
    e.preventDefault();
    if (rollover.isPending || !preview || preview.renewalBlocked || preview.overlapsExisting) return;
    setInlineNotice(null);
    rollover.mutate({
      projectId,
      targetDateOn,
      spawnTasks,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  return (
    <Dialog open onOpenChange={(nextOpen) => !nextOpen && onClose()}>
      <DialogContent closeLabel={tc('close')} className="sm:max-w-md" data-testid="retainer-rollover-dialog">
        <DialogHeader>
          <DialogTitle>{t('retainerRolloverDialogTitle')}</DialogTitle>
          <DialogDescription>{t('retainerRolloverDialogDesc')}</DialogDescription>
        </DialogHeader>

        <form onSubmit={handleConfirm} noValidate className="space-y-4">
          {rollover.error && <ErrorText>{errorMessage(rollover.error)}</ErrorText>}
          {inlineNotice && (
            <Alert className="border-warning/40 bg-warning/10" data-testid="retainer-rollover-inline-notice">
              <AlertDescription className="text-xs text-foreground">{inlineNotice}</AlertDescription>
            </Alert>
          )}

          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-target-date`} className="text-xs">
              {t('retainerRolloverTargetDateLabel')}
            </Label>
            <Input
              id={`${idPrefix}-target-date`}
              type="date"
              disabled={rollover.isPending}
              value={targetDateOn}
              onChange={(e) => {
                setTargetDateOn(e.target.value);
                setInlineNotice(null);
              }}
              className="min-h-11 tabular-nums"
              data-testid="retainer-rollover-target-date-input"
            />
          </div>

          {preview && (
            <div
              className="space-y-2 rounded-lg border border-border/60 bg-muted/25 p-3 text-xs"
              data-testid="retainer-rollover-preview"
            >
              <dl className="grid grid-cols-2 gap-x-3 gap-y-2">
                <div>
                  <dt className="text-muted-foreground">{t('retainerRolloverPreviewPeriod')}</dt>
                  <dd className="font-semibold text-foreground tabular-nums" data-testid="retainer-rollover-preview-period">
                    {preview.window.periodKey}
                  </dd>
                  <dd className="text-muted-foreground tabular-nums">
                    {t('retainerRolloverPreviewRange', {
                      startOn: preview.window.startOn,
                      endOn: preview.window.endOn,
                    })}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">{t('retainerRolloverPreviewFee')}</dt>
                  <dd className="font-semibold text-foreground tabular-nums" data-testid="retainer-rollover-preview-fee">
                    {preview.feeAmount && preview.feeCurrency
                      ? `${formatDecimalMoney(preview.feeAmount, locale)} ${preview.feeCurrency}`
                      : t('retainerRolloverPreviewFeeUnset')}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">{t('retainerRolloverPreviewHoursCap')}</dt>
                  <dd className="text-foreground tabular-nums">
                    {preview.hoursCap !== null
                      ? `${formatDecimalHours(preview.hoursCap, locale)} h`
                      : t('retainerRolloverPreviewHoursUnset')}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">{t('retainerRolloverPreviewCarryIn')}</dt>
                  <dd className="text-foreground tabular-nums" data-testid="retainer-rollover-preview-carry-in">
                    +{formatDecimalHours(preview.carryInHours, locale)} h
                  </dd>
                </div>
              </dl>

              <div className="border-t border-border/60 pt-2">
                {preview.templateCount > 0 ? (
                  <label
                    htmlFor={`${idPrefix}-spawn-tasks`}
                    className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground"
                  >
                    <Checkbox
                      id={`${idPrefix}-spawn-tasks`}
                      checked={spawnTasks}
                      disabled={rollover.isPending}
                      onCheckedChange={(checked) => setSpawnTasks(checked === true)}
                      data-testid="retainer-rollover-spawn-tasks-checkbox"
                    />
                    <span>
                      {t('retainerRolloverPreviewTemplates', { count: String(preview.templateCount) })}
                    </span>
                  </label>
                ) : (
                  <p className="text-muted-foreground">{t('retainerRolloverPreviewTemplatesNone')}</p>
                )}
              </div>
            </div>
          )}

          {preview?.renewalBlocked && status.config.renewalOn && (
            <Alert className="border-destructive/40 bg-destructive/10" data-testid="retainer-rollover-renewal-warning">
              <AlertDescription className="text-xs text-destructive">
                {t('retainerRolloverRenewalBlocked', { date: status.config.renewalOn })}
              </AlertDescription>
            </Alert>
          )}

          {preview?.overlapsExisting && !preview.renewalBlocked && (
            <Alert className="border-destructive/40 bg-destructive/10" data-testid="retainer-rollover-overlap-warning">
              <AlertDescription className="text-xs text-destructive">
                {t('retainerRolloverOverlapsExisting', { periodKey: preview.window.periodKey })}
              </AlertDescription>
            </Alert>
          )}

          {preview?.alreadyExists && !preview.renewalBlocked && (
            <Alert className="border-warning/40 bg-warning/10" data-testid="retainer-rollover-exists-warning">
              <AlertDescription className="text-xs text-foreground">
                {t('retainerRolloverAlreadyExists', { periodKey: preview.window.periodKey })}
              </AlertDescription>
            </Alert>
          )}

          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={rollover.isPending}
              onClick={onClose}
              className="min-h-11"
            >
              {t('retainerCancelBtn')}
            </Button>
            <Button
              type="submit"
              disabled={!preview || preview.renewalBlocked || preview.overlapsExisting}
              loading={rollover.isPending}
              className="min-h-11"
              data-testid="retainer-rollover-confirm-btn"
            >
              {t('retainerRolloverConfirmBtn')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

interface RetainerCycleBillingDrawerHostProps {
  projectId: string;
  slug: string;
  project: MilestoneBillingDrawerProject;
  cycle: ProjectRetainerCycleHistoryItem;
  completedTasks: readonly ProjectAcceptanceCompletedTask[];
  canManage: boolean;
  onClose: () => void;
  onUpdated: () => Promise<void>;
}

/** Lazy-mounted host connecting a retainer cycle directly to Wave 28A <MilestoneBillingDrawer /> (#9293, #9792). */
function RetainerCycleBillingDrawerHost({
  projectId,
  slug,
  project,
  cycle,
  completedTasks,
  canManage,
  onClose,
  onUpdated,
}: RetainerCycleBillingDrawerHostProps) {
  const tc = useTranslations('common');
  const [manualBillingMilestone, setManualBillingMilestone] = useState<ProjectMilestone | null>(null);
  const milestonesQuery = useQuery(
    orpc.projects.milestones.list.queryOptions({
      input: { projectId },
    }),
  );

  const liveMilestone = milestonesQuery.data?.milestones.find((m) => m.id === cycle.milestoneId) ?? null;

  const handleUpdated = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: orpc.projects.key() }),
      onUpdated(),
    ]);
  };

  if (milestonesQuery.isPending || milestonesQuery.error || liveMilestone === null) {
    return (
      <Sheet open onOpenChange={(nextOpen) => !nextOpen && onClose()}>
        <SheetContent closeLabel={tc('close')} side="right" className="w-full sm:max-w-lg" data-testid="milestone-billing-drawer">
          <SheetHeader>
            <SheetTitle>{cycle.name}</SheetTitle>
            <SheetDescription>{cycle.periodKey}</SheetDescription>
          </SheetHeader>
          <SheetBody className="space-y-3">
            {milestonesQuery.error ? (
              <ErrorText>{errorMessage(milestonesQuery.error)}</ErrorText>
            ) : (
              <RowsSkeleton rows={4} />
            )}
          </SheetBody>
        </SheetContent>
      </Sheet>
    );
  }

  return (
    <>
      <MilestoneBillingDrawer
        open={manualBillingMilestone === null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) onClose();
        }}
        project={project}
        slug={slug}
        milestone={liveMilestone}
        completedTasks={completedTasks}
        canManage={canManage}
        onUpdated={handleUpdated}
        onOpenManualBilling={(ms) => setManualBillingMilestone(ms)}
      />

      {manualBillingMilestone !== null && (
        <MilestoneBillingUpdateDialog
          projectId={projectId}
          slug={slug}
          milestone={manualBillingMilestone}
          onClose={() => {
            setManualBillingMilestone(null);
            onClose();
          }}
          onSaved={handleUpdated}
        />
      )}
    </>
  );
}

export interface ProjectRetainerPanelProps {
  projectId: string;
  slug?: string | undefined;
  project?: MilestoneBillingDrawerProject | undefined;
  completedTasks?: readonly ProjectAcceptanceCompletedTask[] | undefined;
  canManage: boolean;
  initialStatus?: ProjectRetainerStatusResult | undefined;
}

export function ProjectRetainerPanel({
  projectId,
  slug,
  project,
  completedTasks,
  canManage,
  initialStatus,
}: ProjectRetainerPanelProps) {
  const t = useTranslations('projects.budget');
  const tm = useTranslations('projects.softwareMeta');
  const tra = useTranslations('projects.retainerAdvisor');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [rolloverDialogOpen, setRolloverDialogOpen] = useState(false);
  const [advisorOpen, setAdvisorOpen] = useState(false);
  const [billingCycleId, setBillingCycleId] = useState<string | null>(null);
  const [rolloverNotice, setRolloverNotice] = useState<{
    kind: 'created' | 'already_exists';
    periodKey: string;
    tasksCreated: number;
  } | null>(null);

  const statusQuery = useQuery({
    ...orpc.projects.retainer.getStatus.queryOptions({
      input: { projectId },
    }),
    initialData: initialStatus,
  });

  const data = statusQuery.data;
  const allowManage = canManage && (data?.canManage ?? true);
  const isArchivedProject = project?.status === 'archived';
  const canRollover = allowManage && !isArchivedProject && data !== undefined && data.config.cadence !== null;
  const currentCycle = data?.currentCycle ?? null;
  const selectedBillingCycle =
    billingCycleId !== null ? (data?.cycles.find((c) => c.milestoneId === billingCycleId) ?? null) : null;
  const resolvedProject: MilestoneBillingDrawerProject | null = data
    ? (project ?? {
        id: projectId,
        name: data.projectName,
        status: 'active',
        visibility: 'org',
        clientPartyId: null,
      })
    : null;
  const hasCarryIn = currentCycle !== null && money(currentCycle.carryInHours).greaterThan(ZERO);
  const hasNonBillable = currentCycle !== null && currentCycle.nonBillableMinutes > 0;
  const hasOverage = currentCycle !== null && money(currentCycle.overageHours).greaterThan(ZERO);

  const renewalLabel = (() => {
    if (!currentCycle || !data?.config.renewalOn || currentCycle.daysUntilRenewal === null) return null;
    const days = currentCycle.daysUntilRenewal;
    const date = data.config.renewalOn;
    if (currentCycle.renewalStatus === 'expired') {
      return t('retainerRenewalExpired', { days: String(Math.abs(days)), date });
    }
    if (currentCycle.renewalStatus === 'urgent_7') {
      return days === 0
        ? t('retainerRenewalToday', { date })
        : t('retainerRenewalUrgent', { days: String(days), date });
    }
    if (currentCycle.renewalStatus === 'upcoming_30') {
      return t('retainerRenewalUpcoming', { days: String(days), date });
    }
    return null;
  })();

  const burnStatusLabel = (status: ProjectRetainerBurnStatus): string | null => {
    if (status === 'over_100') return t('retainerBurnStatusOver');
    if (status === 'warning_80') return t('retainerBurnStatusWarning');
    if (status === 'healthy') return t('retainerBurnStatusHealthy');
    return null;
  };

  return (
    <Card padding="sm" className="space-y-3" data-testid="project-retainer-panel">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold text-foreground">{t('retainerPanelTitle')}</h3>
            {data?.config.cadence && (
              <Badge variant="outline" className="text-xs" data-testid="retainer-cadence-badge">
                {data.config.cadence === 'monthly' ? t('retainerCadenceMonthly') : t('retainerCadenceQuarterly')}
              </Badge>
            )}
            {data?.config.feeAmount !== null && data?.config.feeAmount !== undefined && data.config.feeCurrency && (
              <Badge variant="secondary" className="text-xs tabular-nums" data-testid="retainer-fee-badge">
                {t('retainerFeeBadge', {
                  amount: formatDecimalMoney(data.config.feeAmount, locale),
                  currency: data.config.feeCurrency,
                })}
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground">{t('retainerPanelDesc')}</p>
        </div>

        {data && (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => setAdvisorOpen(true)}
              className="min-h-11 text-xs md:min-h-9"
              data-testid="retainer-panel-vy-advisor-btn"
            >
              <ProjectIcon name="sparkles" />
              {tra('triggerBtn')}
            </Button>
            {allowManage && canRollover && (
              <Button
                type="button"
                variant="default"
                size="sm"
                onClick={() => {
                  setRolloverNotice(null);
                  setRolloverDialogOpen(true);
                }}
                className="min-h-11 text-xs md:min-h-9"
                data-testid="retainer-rollover-open-btn"
              >
                {t('retainerRolloverBtn')}
              </Button>
            )}
            {allowManage && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setDrawerOpen(true)}
                className="min-h-11 text-xs md:min-h-9"
                data-testid="retainer-edit-config-btn"
              >
                {data.configured ? t('retainerEditConfigBtn') : t('retainerConfigureBtn')}
              </Button>
            )}
          </div>
        )}
      </div>

      {rolloverNotice && (
        <Alert
          className={
            rolloverNotice.kind === 'created'
              ? 'border-primary/40 bg-primary/10'
              : 'border-warning/40 bg-warning/10'
          }
          data-testid="retainer-rollover-feedback"
        >
          <AlertDescription className="text-xs text-foreground">
            {rolloverNotice.kind === 'created'
              ? t('retainerRolloverCreatedNotice', {
                  periodKey: rolloverNotice.periodKey,
                  tasks: String(rolloverNotice.tasksCreated),
                })
              : t('retainerRolloverAlreadyExists', { periodKey: rolloverNotice.periodKey })}
          </AlertDescription>
        </Alert>
      )}

      {statusQuery.isPending && !data ? (
        <RowsSkeleton rows={3} />
      ) : statusQuery.error ? (
        <ErrorText>
          {t('retainerPanelLoadError')} {errorMessage(statusQuery.error)}
        </ErrorText>
      ) : !data ? null : (
        <>
          {!data.configured && (
            <p className="text-xs text-muted-foreground" data-testid="retainer-unconfigured-hint">
              {t('retainerUnconfiguredHint')}
            </p>
          )}

          {currentCycle && (
            <div
              className="space-y-2 rounded-lg border border-border/60 bg-muted/20 p-3"
              data-testid="retainer-current-cycle-card"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="space-y-0.5">
                  <h4 className="text-xs font-semibold text-foreground tabular-nums" data-testid="retainer-period-key">
                    {t('retainerCurrentCycleHeading', { periodKey: currentCycle.periodKey })}
                  </h4>
                  <p className="text-xs text-muted-foreground tabular-nums">
                    {t('retainerCycleDateRange', {
                      startOn: currentCycle.startOn,
                      endOn: currentCycle.endOn,
                    })}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {hasCarryIn && (
                    <Badge variant="brand" className="text-xs tabular-nums" data-testid="retainer-carry-in-badge">
                      {t('retainerCarryInBadge', {
                        hours: formatDecimalHours(currentCycle.carryInHours, locale),
                      })}
                    </Badge>
                  )}
                  {burnStatusLabel(currentCycle.burnStatus) && (
                    <Badge
                      variant={burnStatusBadgeVariant(currentCycle.burnStatus)}
                      className="text-xs"
                      data-testid="retainer-burn-status-badge"
                    >
                      {burnStatusLabel(currentCycle.burnStatus)}
                    </Badge>
                  )}
                  {renewalLabel && (
                    <Badge
                      variant={renewalBadgeVariant(currentCycle.renewalStatus)}
                      className="text-xs tabular-nums"
                      data-testid="retainer-renewal-badge"
                    >
                      {renewalLabel}
                    </Badge>
                  )}
                </div>
              </div>

              {currentCycle.effectiveCapHours !== null && currentCycle.burnPct !== null ? (
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
                    <span className="font-medium text-foreground tabular-nums" data-testid="retainer-burn-ratio">
                      {t('retainerBurnSummary', {
                        used: formatDecimalHours(currentCycle.usedBillableHours, locale),
                        cap: formatDecimalHours(currentCycle.effectiveCapHours, locale),
                        pct: formatDecimalMoney(currentCycle.burnPct, locale, false),
                      })}
                    </span>
                    <span
                      className={cn(
                        'text-xs tabular-nums',
                        hasOverage ? 'font-medium text-destructive' : 'text-muted-foreground',
                      )}
                      data-testid="retainer-remaining-label"
                    >
                      {hasOverage
                        ? t('retainerOverageLabel', { hours: formatDecimalHours(currentCycle.overageHours, locale) })
                        : currentCycle.remainingHours !== null
                          ? t('retainerRemainingLabel', {
                              hours: formatDecimalHours(currentCycle.remainingHours, locale),
                            })
                          : null}
                    </span>
                  </div>
                  <div
                    role="progressbar"
                    aria-label={t('retainerBurnProgressAria')}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={Math.min(100, Math.max(0, Math.round(Number(retainerBurnBarWidthPct(currentCycle.burnPct)))))}
                    className="h-2 w-full overflow-hidden rounded-full bg-muted"
                  >
                    <div
                      className={cn('h-full rounded-full transition-all', retainerBurnBarTone(currentCycle.burnStatus))}
                      style={{ width: `${retainerBurnBarWidthPct(currentCycle.burnPct)}%` }}
                      data-testid="retainer-burn-bar-fill"
                    />
                  </div>
                </div>
              ) : (
                <p className="text-xs text-muted-foreground tabular-nums" data-testid="retainer-burn-no-cap">
                  {t('retainerBurnNoCap', {
                    used: formatDecimalHours(currentCycle.usedBillableHours, locale),
                  })}
                </p>
              )}

              {hasNonBillable && (
                <p className="text-xs text-muted-foreground tabular-nums">
                  {t('retainerNonBillableNote', {
                    hours: formatDecimalHours(currentCycle.usedNonBillableHours, locale),
                  })}
                </p>
              )}

              {currentCycle.burnStatus === 'over_100' && (
                <Alert className="border-destructive/40 bg-destructive/10" data-testid="retainer-burn-over-alert">
                  <AlertDescription className="text-xs text-destructive">
                    {hasOverage
                      ? t('retainerOverageLabel', { hours: formatDecimalHours(currentCycle.overageHours, locale) })
                      : t('retainerBurnStatusOver')}
                  </AlertDescription>
                </Alert>
              )}
            </div>
          )}

          <div className="space-y-2">
            <h4 className="text-xs font-semibold text-foreground">{t('retainerHistoryHeading')}</h4>
            {data.cycles.length === 0 ? (
              <p className="text-xs text-muted-foreground" data-testid="retainer-history-empty">
                {t('retainerHistoryEmpty')}
              </p>
            ) : (
              <>
                <ul className="space-y-2 sm:hidden" data-testid="retainer-history-mobile-list">
                  {data.cycles.map((cycle) => {
                    const effectiveCap =
                      cycle.hoursCapSnapshot !== null
                        ? money(cycle.hoursCapSnapshot)
                            .plus(cycle.carryInHours !== null ? money(cycle.carryInHours) : ZERO)
                            .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
                            .toFixed(2)
                        : null;
                    return (
                      <li
                        key={cycle.milestoneId}
                        className="space-y-1.5 rounded-lg border border-border/60 bg-muted/20 p-3 text-xs"
                        data-testid={`retainer-cycle-card-${cycle.periodKey}`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="font-semibold text-foreground tabular-nums">{cycle.periodKey}</span>
                          {cycle.billingStatus ? (
                            <Badge
                              variant={MILESTONE_BILLING_STATUS_VARIANT[cycle.billingStatus]}
                              className="text-xs"
                              data-testid={`retainer-cycle-billing-${cycle.periodKey}`}
                            >
                              {tm(`milestoneBillingStatuses.${cycle.billingStatus}`)}
                            </Badge>
                          ) : (
                            <span className="text-xs text-muted-foreground">{t('retainerHistoryRedacted')}</span>
                          )}
                        </div>
                        <p className="truncate text-xs text-muted-foreground">{cycle.name}</p>
                        <dl className="grid grid-cols-2 gap-x-3 gap-y-1">
                          <div>
                            <dt className="text-muted-foreground">{t('retainerHistoryColHours')}</dt>
                            <dd className="text-foreground tabular-nums">
                              {formatDecimalHours(cycle.usedBillableHours, locale)}
                              {effectiveCap !== null ? ` / ${formatDecimalHours(effectiveCap, locale)} h` : ' h'}
                            </dd>
                          </div>
                          <div>
                            <dt className="text-muted-foreground">{t('retainerHistoryColTasks')}</dt>
                            <dd className="text-foreground tabular-nums">
                              {t('retainerHistoryTasksRatio', {
                                done: String(cycle.doneTaskCount),
                                total: String(cycle.taskCount),
                              })}
                            </dd>
                          </div>
                        </dl>
                        {allowManage && (
                          <div className="pt-1">
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              onClick={() => setBillingCycleId(cycle.milestoneId)}
                              className="min-h-11 w-full text-xs"
                              data-testid={`retainer-cycle-mobile-billing-open-btn-${cycle.periodKey}`}
                            >
                              {t('retainerCycleAcceptanceBillingBtn')}
                            </Button>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>

                <div className="hidden rounded-lg border border-border/60 sm:block">
                  <Table container={{ tabIndex: 0 }} className="min-w-[32rem] text-xs" data-testid="retainer-history-table">
                    <TableHeader className="bg-muted/40 text-muted-foreground">
                      <TableRow>
                        <TableHead scope="col">{t('retainerHistoryColPeriod')}</TableHead>
                        <TableHead scope="col" className="text-right">
                          {t('retainerHistoryColHours')}
                        </TableHead>
                        <TableHead scope="col" className="text-right">
                          {t('retainerHistoryColTasks')}
                        </TableHead>
                        <TableHead scope="col" className="text-right">
                          {t('retainerHistoryColBilling')}
                        </TableHead>
                        {allowManage && (
                          <TableHead scope="col" className="text-right">
                            {t('retainerHistoryColActions')}
                          </TableHead>
                        )}
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {data.cycles.map((cycle) => {
                        const effectiveCap =
                          cycle.hoursCapSnapshot !== null
                            ? money(cycle.hoursCapSnapshot)
                                .plus(cycle.carryInHours !== null ? money(cycle.carryInHours) : ZERO)
                                .toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
                                .toFixed(2)
                            : null;
                        return (
                          <TableRow key={cycle.milestoneId} data-testid={`retainer-cycle-row-${cycle.periodKey}`}>
                            <TableCell className="text-xs font-medium text-foreground">
                              <span className="tabular-nums">{cycle.periodKey}</span>
                              <span className="block truncate text-xs font-normal text-muted-foreground">
                                {cycle.name}
                              </span>
                            </TableCell>
                            <TableCell className="text-right text-xs text-foreground tabular-nums">
                              {formatDecimalHours(cycle.usedBillableHours, locale)}
                              {effectiveCap !== null ? ` / ${formatDecimalHours(effectiveCap, locale)} h` : ' h'}
                            </TableCell>
                            <TableCell className="text-right text-xs text-foreground tabular-nums">
                              {t('retainerHistoryTasksRatio', {
                                done: String(cycle.doneTaskCount),
                                total: String(cycle.taskCount),
                              })}
                            </TableCell>
                            <TableCell className="text-right">
                              {cycle.billingStatus ? (
                                <div className="inline-flex flex-col items-end gap-0.5">
                                  <Badge
                                    variant={MILESTONE_BILLING_STATUS_VARIANT[cycle.billingStatus]}
                                    className="text-xs"
                                    data-testid={`retainer-cycle-billing-badge-${cycle.periodKey}`}
                                  >
                                    {tm(`milestoneBillingStatuses.${cycle.billingStatus}`)}
                                  </Badge>
                                  {cycle.billableAmount && cycle.billingCurrency && (
                                    <span className="text-xs text-muted-foreground tabular-nums">
                                      {formatDecimalMoney(cycle.billableAmount, locale)} {cycle.billingCurrency}
                                    </span>
                                  )}
                                </div>
                              ) : (
                                <span className="text-xs text-muted-foreground">{t('retainerHistoryRedacted')}</span>
                              )}
                            </TableCell>
                            {allowManage && (
                              <TableCell className="text-right">
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  onClick={() => setBillingCycleId(cycle.milestoneId)}
                                  className="min-h-11 text-xs md:min-h-8"
                                  data-testid={`retainer-cycle-billing-open-btn-${cycle.periodKey}`}
                                >
                                  {t('retainerCycleAcceptanceBillingBtn')}
                                </Button>
                              </TableCell>
                            )}
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </div>
              </>
            )}
          </div>
        </>
      )}

      {drawerOpen && allowManage && data && (
        <RetainerConfigDrawerContent
          key={projectId}
          projectId={projectId}
          config={data.config}
          onClose={() => setDrawerOpen(false)}
        />
      )}

      {rolloverDialogOpen && canRollover && data && (
        <RetainerRolloverDialogContent
          key={projectId}
          projectId={projectId}
          status={data}
          onClose={() => setRolloverDialogOpen(false)}
          onRolledOver={(notice) => setRolloverNotice(notice)}
        />
      )}

      {selectedBillingCycle && allowManage && resolvedProject && (
        <RetainerCycleBillingDrawerHost
          key={selectedBillingCycle.milestoneId}
          projectId={projectId}
          slug={slug ?? ''}
          project={resolvedProject}
          cycle={selectedBillingCycle}
          completedTasks={completedTasks ?? []}
          canManage={allowManage}
          onClose={() => setBillingCycleId(null)}
          onUpdated={async () => {
            await statusQuery.refetch();
          }}
        />
      )}

      <ProjectRetainerAdvisorDialog
        slug={slug ?? ''}
        projectId={projectId}
        open={advisorOpen}
        onOpenChange={setAdvisorOpen}
      />
    </Card>
  );
}
