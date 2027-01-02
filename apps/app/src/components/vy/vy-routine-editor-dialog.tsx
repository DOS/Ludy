// SPDX-License-Identifier: AGPL-3.0-only
// Create / Edit modal dialog for Vy Routines (#13543, Refs #13366).
// Validates schedule via @ludy/kernel-contract validateRoutineSchedule and previews next run in org timezone.
import { useEffect, useId, useMemo, useState, type FormEvent } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import {
  VY_ROUTINE_MAX_PLAN_STEPS,
  VY_ROUTINE_MAX_PROPOSALS_PER_RUN,
  VY_ROUTINE_SCHEDULE_KINDS,
  VY_ROUTINE_UNHIRED_POLICIES,
  computeNextRoutineRunAt,
  validateRoutineSchedule,
  type CoworkerKey,
  type VyRoutinePlanStep,
  type VyRoutineScheduleKind,
  type VyRoutineUnhiredPolicy,
  type VyRoutineView,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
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
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { useLocaleSetting } from '../../i18n/provider.tsx';
import { errorMessage, orpc } from '../../lib/api.ts';
import { toast } from '../../lib/toast.ts';
import { PHONE_TARGET } from '../../lib/touch-target.ts';
import {
  COMMON_ROUTINE_TIMEZONES,
  DEFAULT_ROUTINE_TIMEZONE,
  ROUTINE_STEP_PRESETS,
  buildScheduleCronFromPreset,
  formatRoutineDateTimeInTimezone,
  parseSchedulePresetFromRoutine,
  resolveCoworkerDisplayName,
} from '../../lib/vy-routines.ts';
import { ErrorText } from '../ui.tsx';

export interface VyRoutineEditorDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  routine: VyRoutineView | null;
  coworkerNames: Partial<Record<CoworkerKey, string>>;
  onSaved?: (saved: VyRoutineView) => void;
}

const WEEKDAY_VALUES = [1, 2, 3, 4, 5, 6, 0] as const;

export function VyRoutineEditorDialog({
  open,
  onOpenChange,
  routine,
  coworkerNames,
  onSaved,
}: VyRoutineEditorDialogProps) {
  const t = useTranslations('vyWorkspace.routines');
  const tc = useTranslations('common');
  const { locale } = useLocaleSetting();
  const qc = useQueryClient();
  const idBase = useId();

  const isEdit = routine !== null;

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [instruction, setInstruction] = useState('');
  const [scheduleKind, setScheduleKind] = useState<VyRoutineScheduleKind>('weekdays');
  const [hour, setHour] = useState(8);
  const [minute, setMinute] = useState(0);
  const [weekday, setWeekday] = useState(1);
  const [dayOfMonth, setDayOfMonth] = useState(1);
  const [customCron, setCustomCron] = useState('0 8 * * 1-5');
  const [timezone, setTimezone] = useState(DEFAULT_ROUTINE_TIMEZONE);
  const [unhiredPolicy, setUnhiredPolicy] = useState<VyRoutineUnhiredPolicy>('deterministic_fallback');
  const [maxProposalsPerRun, setMaxProposalsPerRun] = useState(15);
  const [selectedStepKeys, setSelectedStepKeys] = useState<string[]>(['vy_today', 'ly_finance', 'dy_sales']);
  const [customSteps, setCustomSteps] = useState<VyRoutinePlanStep[]>([]);
  const [scheduleDirty, setScheduleDirty] = useState(false);
  const [stepsDirty, setStepsDirty] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setFormError(null);
    setScheduleDirty(false);
    setStepsDirty(false);
    if (routine) {
      const parsed = parseSchedulePresetFromRoutine(routine);
      setName(routine.name);
      setDescription(routine.description);
      setInstruction(routine.instruction);
      setScheduleKind(parsed.scheduleKind);
      setHour(parsed.hour);
      setMinute(parsed.minute);
      setWeekday(parsed.weekday);
      setDayOfMonth(parsed.dayOfMonth);
      setCustomCron(parsed.customCron);
      setTimezone(routine.timezone || DEFAULT_ROUTINE_TIMEZONE);
      setUnhiredPolicy(routine.unhiredPolicy);
      setMaxProposalsPerRun(routine.maxProposalsPerRun);
      const keys = routine.coworkerPlan
        .map((step) => {
          const matched = ROUTINE_STEP_PRESETS.find(
            (p) => p.stepKey === step.stepKey || (p.coworkerKey === step.coworkerKey && p.domainRead === step.domainRead),
          );
          return matched?.stepKey ?? null;
        })
        .filter((k): k is string => k !== null);
      setSelectedStepKeys(Array.from(new Set(keys)).slice(0, VY_ROUTINE_MAX_PLAN_STEPS));
      setCustomSteps(
        routine.coworkerPlan.filter(
          (step) =>
            !ROUTINE_STEP_PRESETS.some(
              (p) => p.stepKey === step.stepKey || (p.coworkerKey === step.coworkerKey && p.domainRead === step.domainRead),
            ),
        ),
      );
    } else {
      setName('');
      setDescription('');
      setInstruction('');
      setScheduleKind('weekdays');
      setHour(8);
      setMinute(0);
      setWeekday(1);
      setDayOfMonth(1);
      setCustomCron('0 8 * * 1-5');
      setTimezone(DEFAULT_ROUTINE_TIMEZONE);
      setUnhiredPolicy('deterministic_fallback');
      setMaxProposalsPerRun(15);
      setSelectedStepKeys(['vy_today', 'ly_finance', 'dy_sales']);
      setCustomSteps([]);
    }
  }, [open, routine]);

  const builtSchedule = useMemo(
    () =>
      buildScheduleCronFromPreset({
        scheduleKind,
        hour,
        minute,
        weekday,
        dayOfMonth,
        customCron,
      }),
    [scheduleKind, hour, minute, weekday, dayOfMonth, customCron],
  );

  const scheduleValidation = useMemo(
    () => validateRoutineSchedule(builtSchedule.scheduleKind, builtSchedule.scheduleCron, timezone),
    [builtSchedule.scheduleKind, builtSchedule.scheduleCron, timezone],
  );

  const nextRunPreview = useMemo(() => {
    if (!scheduleValidation.ok || builtSchedule.scheduleKind === 'manual') return null;
    const nextDate = computeNextRoutineRunAt(builtSchedule.scheduleKind, scheduleValidation.normalizedCron, timezone);
    return nextDate ? formatRoutineDateTimeInTimezone(nextDate.toISOString(), timezone, locale) : null;
  }, [scheduleValidation, builtSchedule.scheduleKind, timezone, locale]);

  const scheduleValid =
    scheduleValidation.ok && (builtSchedule.scheduleKind === 'manual' || nextRunPreview !== null);

  const unmatchedCustomSteps = customSteps;

  const totalSelectedSteps = selectedStepKeys.length + unmatchedCustomSteps.length;

  const removeCustomStep = (stepKey: string) => {
    setStepsDirty(true);
    setCustomSteps((prev) => {
      if (selectedStepKeys.length + prev.length <= 1) return prev;
      return prev.filter((step) => step.stepKey !== stepKey);
    });
  };

  const timezoneOptions = useMemo(() => {
    if (COMMON_ROUTINE_TIMEZONES.includes(timezone)) return COMMON_ROUTINE_TIMEZONES;
    return [timezone, ...COMMON_ROUTINE_TIMEZONES];
  }, [timezone]);

  const createMutation = useMutation(
    orpc.vy.routines.create.mutationOptions({
      onSuccess: (created) => {
        void qc.invalidateQueries({ queryKey: orpc.vy.routines.list.key() });
        toast(t('toasts.created'), 'success');
        onSaved?.(created);
        onOpenChange(false);
      },
      onError: (err) => {
        setFormError(errorMessage(err));
      },
    }),
  );

  const updateMutation = useMutation(
    orpc.vy.routines.update.mutationOptions({
      onSuccess: (updated) => {
        void qc.invalidateQueries({ queryKey: orpc.vy.routines.list.key() });
        toast(t('toasts.updated'), 'success');
        onSaved?.(updated);
        onOpenChange(false);
      },
      onError: (err) => {
        setFormError(errorMessage(err));
      },
    }),
  );

  const isSubmitting = createMutation.isPending || updateMutation.isPending;

  const toggleStepKey = (stepKey: string) => {
    setStepsDirty(true);
    setSelectedStepKeys((prev) => {
      if (prev.includes(stepKey)) {
        return prev.length + unmatchedCustomSteps.length > 1 ? prev.filter((k) => k !== stepKey) : prev;
      }
      if (prev.length + unmatchedCustomSteps.length >= VY_ROUTINE_MAX_PLAN_STEPS) return prev;
      return [...prev, stepKey];
    });
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setFormError(null);
    const trimmedName = name.trim();
    const trimmedInstruction = instruction.trim();
    if (!trimmedName) {
      setFormError(t('editor.errors.nameRequired'));
      return;
    }
    if (!trimmedInstruction) {
      setFormError(t('editor.errors.instructionRequired'));
      return;
    }
    if (!scheduleValid || !scheduleValidation.ok) {
      setFormError(t('editor.errors.invalidSchedule'));
      return;
    }

    const existingSteps = routine?.coworkerPlan ?? [];
    const presetSteps: VyRoutinePlanStep[] = ROUTINE_STEP_PRESETS.filter((preset) =>
      selectedStepKeys.includes(preset.stepKey),
    ).map((preset) => {
      const existingMatch = existingSteps.find(
        (step) =>
          step.stepKey === preset.stepKey ||
          (step.coworkerKey === preset.coworkerKey && step.domainRead === preset.domainRead),
      );
      return {
        stepKey: existingMatch?.stepKey ?? preset.stepKey,
        coworkerKey: preset.coworkerKey,
        domainRead: preset.domainRead,
        actionKind: existingMatch?.actionKind ?? preset.actionKind,
      };
    });
    const coworkerPlan: VyRoutinePlanStep[] = [...unmatchedCustomSteps, ...presetSteps].slice(
      0,
      VY_ROUTINE_MAX_PLAN_STEPS,
    );

    const clampedProposals = Math.min(
      VY_ROUTINE_MAX_PROPOSALS_PER_RUN,
      Math.max(1, Number.isFinite(maxProposalsPerRun) ? Math.trunc(maxProposalsPerRun) : 15),
    );

    if (isEdit && routine) {
      updateMutation.mutate({
        routineId: routine.id,
        name: trimmedName,
        description: description.trim(),
        instruction: trimmedInstruction,
        ...(scheduleDirty
          ? {
              scheduleKind: builtSchedule.scheduleKind,
              scheduleCron: scheduleValidation.normalizedCron,
              timezone,
            }
          : {}),
        ...(stepsDirty ? { coworkerPlan } : {}),
        unhiredPolicy,
        maxProposalsPerRun: clampedProposals,
      });
    } else {
      createMutation.mutate({
        name: trimmedName,
        description: description.trim(),
        instruction: trimmedInstruction,
        starterKind: 'custom',
        scheduleKind: builtSchedule.scheduleKind,
        scheduleCron: scheduleValidation.normalizedCron,
        timezone,
        coworkerPlan,
        unhiredPolicy,
        maxProposalsPerRun: clampedProposals,
      });
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={tc('close')}
        data-testid="vy-routine-editor-dialog"
        className="sm:max-w-xl"
      >
        <DialogHeader>
          <DialogTitle>{isEdit ? t('editor.editTitle') : t('editor.createTitle')}</DialogTitle>
          <DialogDescription>{t('editor.description')}</DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} data-testid="vy-routine-editor-form" className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor={`${idBase}-name`}>{t('editor.nameLabel')}</Label>
            <Input
              id={`${idBase}-name`}
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={120}
              required
              placeholder={t('editor.namePlaceholder')}
              data-testid="vy-routine-editor-name"
              className={PHONE_TARGET}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`${idBase}-desc`}>{t('editor.descriptionLabel')}</Label>
            <Input
              id={`${idBase}-desc`}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              maxLength={500}
              placeholder={t('editor.descriptionPlaceholder')}
              data-testid="vy-routine-editor-description"
              className={PHONE_TARGET}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`${idBase}-instruction`}>{t('editor.instructionLabel')}</Label>
            <Textarea
              id={`${idBase}-instruction`}
              value={instruction}
              onChange={(e) => setInstruction(e.target.value)}
              maxLength={4000}
              rows={3}
              required
              placeholder={t('editor.instructionPlaceholder')}
              data-testid="vy-routine-editor-instruction"
            />
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={`${idBase}-schedule-kind`}>{t('editor.scheduleKindLabel')}</Label>
              <NativeSelect
                id={`${idBase}-schedule-kind`}
                value={scheduleKind}
                onChange={(e) => {
                  setScheduleDirty(true);
                  setScheduleKind(e.target.value as VyRoutineScheduleKind);
                }}
                data-testid="vy-routine-editor-schedule-kind"
                className="w-full"
              >
                {VY_ROUTINE_SCHEDULE_KINDS.map((kind) => (
                  <NativeSelectOption key={kind} value={kind}>
                    {t(`scheduleKinds.${kind}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${idBase}-timezone`}>{t('editor.timezoneLabel')}</Label>
              <NativeSelect
                id={`${idBase}-timezone`}
                value={timezone}
                onChange={(e) => {
                  setScheduleDirty(true);
                  setTimezone(e.target.value);
                }}
                data-testid="vy-routine-editor-timezone"
                className="w-full"
              >
                {timezoneOptions.map((tz) => (
                  <NativeSelectOption key={tz} value={tz}>
                    {tz}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>

          {scheduleKind === 'daily' ||
          scheduleKind === 'weekdays' ||
          scheduleKind === 'weekly' ||
          scheduleKind === 'monthly' ? (
            <div className="grid gap-3 sm:grid-cols-3">
              <div className="space-y-1.5">
                <Label htmlFor={`${idBase}-hour`}>{t('editor.hourLabel')}</Label>
                <Input
                  id={`${idBase}-hour`}
                  type="number"
                  min={0}
                  max={23}
                  value={hour}
                  onChange={(e) => {
                    setScheduleDirty(true);
                    setHour(Number(e.target.value));
                  }}
                  data-testid="vy-routine-editor-hour"
                  className={cn('tabular-nums', PHONE_TARGET)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={`${idBase}-minute`}>{t('editor.minuteLabel')}</Label>
                <Input
                  id={`${idBase}-minute`}
                  type="number"
                  min={0}
                  max={59}
                  value={minute}
                  onChange={(e) => {
                    setScheduleDirty(true);
                    setMinute(Number(e.target.value));
                  }}
                  data-testid="vy-routine-editor-minute"
                  className={cn('tabular-nums', PHONE_TARGET)}
                />
              </div>
              {scheduleKind === 'weekly' ? (
                <div className="space-y-1.5">
                  <Label htmlFor={`${idBase}-weekday`}>{t('editor.weekdayLabel')}</Label>
                  <NativeSelect
                    id={`${idBase}-weekday`}
                    value={String(weekday)}
                    onChange={(e) => {
                      setScheduleDirty(true);
                      setWeekday(Number(e.target.value));
                    }}
                    data-testid="vy-routine-editor-weekday"
                    className="w-full"
                  >
                    {WEEKDAY_VALUES.map((day) => (
                      <NativeSelectOption key={day} value={String(day)}>
                        {t(`weekdays.${day}`)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
              ) : scheduleKind === 'monthly' ? (
                <div className="space-y-1.5">
                  <Label htmlFor={`${idBase}-dom`}>{t('editor.dayOfMonthLabel')}</Label>
                  <Input
                    id={`${idBase}-dom`}
                    type="number"
                    min={1}
                    max={28}
                    value={dayOfMonth}
                    onChange={(e) => {
                      setScheduleDirty(true);
                      setDayOfMonth(Number(e.target.value));
                    }}
                    data-testid="vy-routine-editor-dom"
                    className={cn('tabular-nums', PHONE_TARGET)}
                  />
                </div>
              ) : null}
            </div>
          ) : null}

          {scheduleKind === 'custom_cron' ? (
            <div className="space-y-1.5">
              <Label htmlFor={`${idBase}-cron`}>{t('editor.customCronLabel')}</Label>
              <Input
                id={`${idBase}-cron`}
                value={customCron}
                onChange={(e) => {
                  setScheduleDirty(true);
                  setCustomCron(e.target.value);
                }}
                placeholder="0 8 * * 1-5"
                data-testid="vy-routine-editor-cron"
                className={cn('font-mono', PHONE_TARGET)}
              />
              <p className="text-xs text-muted-foreground">{t('editor.customCronHint')}</p>
            </div>
          ) : null}

          {nextRunPreview ? (
            <p data-testid="vy-routine-editor-next-preview" className="text-xs text-muted-foreground tabular-nums">
              {t('editor.nextRunPreview', { time: nextRunPreview, timezone })}
            </p>
          ) : !scheduleValid ? (
            <p role="alert" className="text-xs text-destructive">
              {t('editor.errors.invalidSchedule')}
            </p>
          ) : null}

          <fieldset className="space-y-2">
            <legend className="text-sm font-medium text-foreground">
              {t('editor.stepsLabel', { count: String(totalSelectedSteps), max: String(VY_ROUTINE_MAX_PLAN_STEPS) })}
            </legend>
            <div className="grid gap-2 sm:grid-cols-2">
              {unmatchedCustomSteps.map((step) => {
                const disabled = totalSelectedSteps <= 1;
                const coworkerLabel = resolveCoworkerDisplayName(step.coworkerKey, coworkerNames);
                const checkId = `${idBase}-custom-step-${step.stepKey}`;
                return (
                  <label
                    key={step.stepKey}
                    htmlFor={checkId}
                    data-testid={`vy-routine-editor-custom-step-${step.stepKey}`}
                    className={cn(
                      'flex cursor-pointer items-center gap-2 rounded-lg border border-border/80 bg-background px-2.5 py-2 text-xs transition-colors motion-reduce:transition-none hover:bg-muted/40',
                      PHONE_TARGET,
                      disabled && 'cursor-not-allowed opacity-60',
                    )}
                  >
                    <Checkbox
                      id={checkId}
                      checked={true}
                      disabled={disabled}
                      onCheckedChange={() => removeCustomStep(step.stepKey)}
                    />
                    <span className="min-w-0 flex-1 truncate text-foreground">
                      {t(`domainReads.${step.domainRead}`)}
                    </span>
                    <Badge variant="outline" className="shrink-0">
                      {coworkerLabel}
                    </Badge>
                  </label>
                );
              })}
              {ROUTINE_STEP_PRESETS.map((preset) => {
                const checked = selectedStepKeys.includes(preset.stepKey);
                const disabled = !checked && totalSelectedSteps >= VY_ROUTINE_MAX_PLAN_STEPS;
                const coworkerLabel = resolveCoworkerDisplayName(preset.coworkerKey, coworkerNames);
                const checkId = `${idBase}-step-${preset.stepKey}`;
                return (
                  <label
                    key={preset.stepKey}
                    htmlFor={checkId}
                    className={cn(
                      'flex cursor-pointer items-center gap-2 rounded-lg border border-border/80 bg-background px-2.5 py-2 text-xs transition-colors motion-reduce:transition-none hover:bg-muted/40',
                      PHONE_TARGET,
                      disabled && 'cursor-not-allowed opacity-60',
                    )}
                  >
                    <Checkbox
                      id={checkId}
                      checked={checked}
                      disabled={disabled}
                      onCheckedChange={() => toggleStepKey(preset.stepKey)}
                    />
                    <span className="min-w-0 flex-1 truncate text-foreground">
                      {t(`domainReads.${preset.domainRead}`)}
                    </span>
                    <Badge variant="outline" className="shrink-0">
                      {coworkerLabel}
                    </Badge>
                  </label>
                );
              })}
            </div>
          </fieldset>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={`${idBase}-unhired-policy`}>{t('editor.unhiredPolicyLabel')}</Label>
              <NativeSelect
                id={`${idBase}-unhired-policy`}
                value={unhiredPolicy}
                onChange={(e) => setUnhiredPolicy(e.target.value as VyRoutineUnhiredPolicy)}
                data-testid="vy-routine-editor-unhired-policy"
                className="w-full"
              >
                {VY_ROUTINE_UNHIRED_POLICIES.map((policy) => (
                  <NativeSelectOption key={policy} value={policy}>
                    {t(`unhiredPolicies.${policy}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${idBase}-max-proposals`}>{t('editor.maxProposalsLabel')}</Label>
              <Input
                id={`${idBase}-max-proposals`}
                type="number"
                min={1}
                max={VY_ROUTINE_MAX_PROPOSALS_PER_RUN}
                value={maxProposalsPerRun}
                onChange={(e) => setMaxProposalsPerRun(Number(e.target.value))}
                data-testid="vy-routine-editor-max-proposals"
                className={cn('tabular-nums', PHONE_TARGET)}
              />
            </div>
          </div>

          {formError ? (
            <div data-testid="vy-routine-editor-error">
              <ErrorText>{formError}</ErrorText>
            </div>
          ) : null}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={isSubmitting}
              onClick={() => onOpenChange(false)}
              className={PHONE_TARGET}
            >
              {tc('cancel')}
            </Button>
            <Button
              type="submit"
              disabled={isSubmitting || !scheduleValid}
              data-testid="vy-routine-editor-submit"
              className={PHONE_TARGET}
            >
              {isSubmitting ? t('editor.saving') : isEdit ? t('editor.saveChanges') : t('editor.createSubmit')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
