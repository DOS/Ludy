// SPDX-License-Identifier: AGPL-3.0-only
// Wave 31B Slice 2 (Refs #10200): 1-Click SOP-to-Playbook Converter Dialog.
// Deterministically previews parsed Markdown steps and Vietnam working-day offsets via
// projects.sop_playbook.preview_from_note and creates a manual or recurring playbook via
// projects.sop_playbook.create (100% functional with AI off).
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  SOP_PLAYBOOK_NAME_MAX,
  type SopPlaybookCadence,
  type SopPlaybookMutateResult,
  type SopPlaybookScheduleConfig,
} from '@ludy/kernel-contract';
import { computeNextSopPlaybookRunOn, isSopPlaybookRecurringCadence } from '@ludy/l10n-vn';
import { useEffect, useId, useMemo, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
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
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { useFormat } from '../../i18n/provider.tsx';
import { clientForOrg, errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { toast } from '../../lib/toast.ts';
import { ErrorText, RowsSkeleton } from '../ui.tsx';

const CONVERTER_CADENCES: readonly SopPlaybookCadence[] = [
  'manual',
  'weekly',
  'monthly',
  'quarterly',
  'month_end',
];

const WEEKDAY_OPTIONS = [1, 2, 3, 4, 5, 6, 0] as const;

export interface SopPlaybookConverterDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  slug: string;
  noteId: string;
  noteTitle: string;
  todayIso: string;
  isOrgManager: boolean;
  onCreated?: ((result: SopPlaybookMutateResult) => void) | undefined;
}

export function SopPlaybookConverterDialog({
  open,
  onOpenChange,
  slug,
  noteId,
  noteTitle,
  todayIso,
  isOrgManager,
  onCreated,
}: SopPlaybookConverterDialogProps) {
  const t = useTranslations('notes.sop.playbookConverter');
  const tc = useTranslations('common');
  const f = useFormat();
  const fieldId = useId();
  const api = useMemo(() => clientForOrg(slug), [slug]);

  const [name, setName] = useState(() => noteTitle.trim().slice(0, SOP_PLAYBOOK_NAME_MAX));
  const [nameEdited, setNameEdited] = useState(false);
  const [selectedProjectId, setSelectedProjectId] = useState<string>('');
  const [projectChosen, setProjectChosen] = useState(false);
  const [cadence, setCadence] = useState<SopPlaybookCadence>('monthly');
  const [weekday, setWeekday] = useState<number>(1);
  const [dayOfMonth, setDayOfMonth] = useState<number>(1);
  const [monthEndLead, setMonthEndLead] = useState<number>(0);
  const [autoRun, setAutoRun] = useState<boolean>(true);
  const [nextRunOn, setNextRunOn] = useState<string>(() =>
    computeNextSopPlaybookRunOn('monthly', { dayOfMonth: 1, autoRun: true }, todayIso, { strictAfter: false }) ?? '',
  );
  const [nextRunEdited, setNextRunEdited] = useState(false);
  const [milestonePrefix, setMilestonePrefix] = useState<string>('');

  const previewQuery = useQuery({
    ...orpc.projects.sopPlaybooks.previewFromNote.queryOptions({
      input: { noteId, baseDateOn: todayIso },
    }),
    enabled: open && Boolean(noteId),
  });

  const projectsQuery = useQuery({
    ...orpc.projects.list.queryOptions({
      input: { status: ['active', 'on_hold'] },
    }),
    enabled: open,
  });

  const manageableProjects = useMemo(
    () => (projectsQuery.data?.projects ?? []).filter((p) => p.canManage && p.status !== 'archived'),
    [projectsQuery.data?.projects],
  );

  // Sync default name from preview/note title until user edits it.
  const previewTitle = previewQuery.data?.title;
  useEffect(() => {
    if (!open || nameEdited) return;
    const candidate = (previewTitle ?? noteTitle).trim().slice(0, SOP_PLAYBOOK_NAME_MAX);
    if (candidate) setName(candidate);
  }, [open, nameEdited, previewTitle, noteTitle]);

  // Pick the first manageable project by default when loaded (unless user picked a scope already).
  useEffect(() => {
    if (!open || projectChosen) return;
    const first = manageableProjects[0];
    if (first) {
      setSelectedProjectId(first.id);
    }
  }, [open, projectChosen, manageableProjects]);

  const scheduleConfigPreview = useMemo<SopPlaybookScheduleConfig>(() => {
    const trimmedPrefix = milestonePrefix.trim();
    const base: SopPlaybookScheduleConfig = trimmedPrefix ? { defaultMilestonePrefix: trimmedPrefix } : {};
    if (!isSopPlaybookRecurringCadence(cadence)) {
      return { ...base, autoRun: false };
    }
    return {
      ...base,
      autoRun,
      ...(cadence === 'weekly' ? { weekday } : {}),
      ...(cadence === 'monthly' || cadence === 'quarterly' ? { dayOfMonth } : {}),
      ...(cadence === 'month_end' ? { monthEndLeadWorkingDays: monthEndLead } : {}),
    };
  }, [cadence, weekday, dayOfMonth, monthEndLead, autoRun, milestonePrefix]);

  const previewAnchorDate = previewQuery.data?.baseDateOn ?? todayIso;
  const computedNextRunOn = useMemo(
    () => computeNextSopPlaybookRunOn(cadence, scheduleConfigPreview, previewAnchorDate, { strictAfter: false }),
    [cadence, scheduleConfigPreview, previewAnchorDate],
  );

  useEffect(() => {
    if (!open || nextRunEdited) return;
    setNextRunOn(computedNextRunOn ?? '');
  }, [open, nextRunEdited, computedNextRunOn]);

  const createMutation = useMutation({
    mutationFn: async () => {
      const originOrg = captureCurrentOrg();
      const epoch = getCacheEpoch(queryClient);
      const preview = previewQuery.data;
      if (!preview || preview.steps.length === 0) {
        throw new Error(t('noStepsTitle'));
      }
      const trimmedName = name.trim();
      const recurring = isSopPlaybookRecurringCadence(cadence);
      const resolvedNextRunOn =
        recurring && autoRun ? (nextRunOn.trim() || computedNextRunOn || null) : null;
      const result = await api.projects.sopPlaybooks.create({
        idempotencyKey: crypto.randomUUID(),
        name: trimmedName,
        sourceNoteId: noteId,
        projectId: selectedProjectId ? selectedProjectId : null,
        cadence,
        scheduleConfig: scheduleConfigPreview,
        nextRunOn: resolvedNextRunOn,
        steps: preview.steps.map((s) => ({
          title: s.title,
          description: s.description,
          relativeWorkingDays: s.relativeWorkingDays,
          checklistItems: s.checklistItems,
          defaultAssigneePositionId: s.defaultAssigneePositionId,
        })),
      });
      return { result, originOrg, epoch };
    },
    onSuccess: ({ result, originOrg, epoch }) => {
      if (!isSameOrgContext(originOrg) || epoch !== getCacheEpoch(queryClient)) return;
      void queryClient.invalidateQueries({ queryKey: orpc.projects.sopPlaybooks.list.key() });
      toast(
        t('createdToast', {
          name: result.playbook.name,
          count: String(result.playbook.steps.length),
        }),
        'success',
      );
      onCreated?.(result);
      onOpenChange(false);
    },
  });

  const preview = previewQuery.data;
  const isRecurring = isSopPlaybookRecurringCadence(cadence);
  const selectedProject = manageableProjects.find((p) => p.id === selectedProjectId) ?? null;
  const showPrivateNoteNotice =
    Boolean(preview?.isPrivateNote) && (selectedProject === null || selectedProject.visibility !== 'private');
  const scopeValid = Boolean(selectedProject) || (selectedProjectId === '' && isOrgManager);
  const canSubmit =
    !createMutation.isPending &&
    !previewQuery.isLoading &&
    !projectsQuery.isLoading &&
    Boolean(preview && preview.steps.length > 0) &&
    name.trim().length > 0 &&
    scopeValid;

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!canSubmit) return;
    createMutation.mutate();
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[90vh] overflow-y-auto sm:max-w-2xl"
        closeLabel={tc('close')}
        data-testid="sop-playbook-converter-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>

        <form className="space-y-4" onSubmit={handleSubmit}>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={`${fieldId}-name`}>{t('nameLabel')}</Label>
              <Input
                id={`${fieldId}-name`}
                value={name}
                maxLength={SOP_PLAYBOOK_NAME_MAX}
                placeholder={t('namePlaceholder')}
                required
                disabled={createMutation.isPending}
                onChange={(e) => {
                  setName(e.target.value);
                  setNameEdited(true);
                }}
                className="max-md:min-h-11"
                data-testid="sop-playbook-name-input"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${fieldId}-project`}>{t('scopeLabel')}</Label>
              <NativeSelect
                id={`${fieldId}-project`}
                value={selectedProjectId}
                disabled={createMutation.isPending || projectsQuery.isLoading}
                onChange={(e) => {
                  setSelectedProjectId(e.target.value);
                  setProjectChosen(true);
                }}
                className="w-full max-md:min-h-11"
                data-testid="sop-playbook-project-select"
              >
                {manageableProjects.map((project) => (
                  <NativeSelectOption key={project.id} value={project.id}>
                    {project.name}
                  </NativeSelectOption>
                ))}
                {isOrgManager && (
                  <NativeSelectOption value="">{t('orgWideOption')}</NativeSelectOption>
                )}
              </NativeSelect>
              {!projectsQuery.isLoading && !scopeValid && (
                <p className="text-xs text-muted-foreground">{t('noManageableProjectHint')}</p>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={`${fieldId}-cadence`}>{t('cadenceLabel')}</Label>
              <NativeSelect
                id={`${fieldId}-cadence`}
                value={cadence}
                disabled={createMutation.isPending}
                onChange={(e) => {
                  const next = e.target.value as SopPlaybookCadence;
                  setCadence(next);
                  setNextRunEdited(false);
                }}
                className="w-full max-md:min-h-11"
                data-testid="sop-playbook-cadence-select"
              >
                {CONVERTER_CADENCES.map((c) => (
                  <NativeSelectOption key={c} value={c}>
                    {t(`cadences.${c}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${fieldId}-prefix`}>{t('milestonePrefixLabel')}</Label>
              <Input
                id={`${fieldId}-prefix`}
                value={milestonePrefix}
                maxLength={80}
                placeholder={t('milestonePrefixPlaceholder')}
                disabled={createMutation.isPending}
                onChange={(e) => setMilestonePrefix(e.target.value)}
                className="max-md:min-h-11"
                data-testid="sop-playbook-prefix-input"
              />
            </div>
          </div>

          {isRecurring && (
            <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-3">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {cadence === 'weekly' && (
                  <div className="space-y-1.5">
                    <Label htmlFor={`${fieldId}-weekday`}>{t('weekdayLabel')}</Label>
                    <NativeSelect
                      id={`${fieldId}-weekday`}
                      value={String(weekday)}
                      disabled={createMutation.isPending}
                      onChange={(e) => {
                        setWeekday(Number(e.target.value));
                        setNextRunEdited(false);
                      }}
                      className="w-full max-md:min-h-11"
                      data-testid="sop-playbook-weekday-select"
                    >
                      {WEEKDAY_OPTIONS.map((dow) => (
                        <NativeSelectOption key={dow} value={String(dow)}>
                          {t(`weekdays.d${dow}`)}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </div>
                )}

                {(cadence === 'monthly' || cadence === 'quarterly') && (
                  <div className="space-y-1.5">
                    <Label htmlFor={`${fieldId}-dom`}>{t('dayOfMonthLabel')}</Label>
                    <Input
                      id={`${fieldId}-dom`}
                      type="number"
                      min={1}
                      max={28}
                      value={String(dayOfMonth)}
                      disabled={createMutation.isPending}
                      onChange={(e) => {
                        const parsed = Number.parseInt(e.target.value, 10);
                        if (Number.isFinite(parsed)) {
                          setDayOfMonth(Math.max(1, Math.min(28, parsed)));
                          setNextRunEdited(false);
                        }
                      }}
                      className="max-md:min-h-11"
                      data-testid="sop-playbook-dom-input"
                    />
                  </div>
                )}

                {cadence === 'month_end' && (
                  <div className="space-y-1.5">
                    <Label htmlFor={`${fieldId}-lead`}>{t('monthEndLeadLabel')}</Label>
                    <Input
                      id={`${fieldId}-lead`}
                      type="number"
                      min={0}
                      max={10}
                      value={String(monthEndLead)}
                      disabled={createMutation.isPending}
                      onChange={(e) => {
                        const parsed = Number.parseInt(e.target.value, 10);
                        if (Number.isFinite(parsed)) {
                          setMonthEndLead(Math.max(0, Math.min(10, parsed)));
                          setNextRunEdited(false);
                        }
                      }}
                      className="max-md:min-h-11"
                      data-testid="sop-playbook-month-end-lead-input"
                    />
                  </div>
                )}

                {autoRun && (
                  <div className="space-y-1.5">
                    <Label htmlFor={`${fieldId}-next-run`}>{t('nextRunOnLabel')}</Label>
                    <Input
                      id={`${fieldId}-next-run`}
                      type="date"
                      value={nextRunOn}
                      disabled={createMutation.isPending}
                      onChange={(e) => {
                        setNextRunOn(e.target.value);
                        setNextRunEdited(true);
                      }}
                      className="max-md:min-h-11"
                      data-testid="sop-playbook-next-run-input"
                    />
                  </div>
                )}
              </div>

              <div className="flex items-start gap-2.5">
                <Checkbox
                  id={`${fieldId}-autorun`}
                  checked={autoRun}
                  disabled={createMutation.isPending}
                  onCheckedChange={(checked) => {
                    setAutoRun(checked === true);
                    setNextRunEdited(false);
                  }}
                  className="mt-0.5"
                  data-testid="sop-playbook-autorun-checkbox"
                />
                <div className="space-y-0.5 text-xs">
                  <Label htmlFor={`${fieldId}-autorun`} className="cursor-pointer font-medium text-foreground">
                    {t('autoRunLabel')}
                  </Label>
                  <p className="text-muted-foreground">{t('autoRunHint')}</p>
                </div>
              </div>
            </div>
          )}

          {showPrivateNoteNotice && (
            <Alert data-testid="sop-playbook-private-note-notice">
              <AlertDescription className="text-xs">{t('privateNoteNotice')}</AlertDescription>
            </Alert>
          )}

          <div className="space-y-2 rounded-lg border border-border bg-card p-3" data-testid="sop-playbook-preview-section">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-semibold text-foreground">
                {t('previewHeading', { count: String(preview?.steps.length ?? 0) })}
              </span>
              {preview && (
                <Badge variant="outline" data-testid="sop-playbook-parse-strategy-badge">
                  {t(`strategyBadge.${preview.strategy}`)}
                </Badge>
              )}
            </div>

            {previewQuery.isLoading ? (
              <RowsSkeleton rows={3} />
            ) : previewQuery.error ? (
              <ErrorText>{errorMessage(previewQuery.error)}</ErrorText>
            ) : !preview || preview.steps.length === 0 ? (
              <div className="space-y-1 rounded-md border border-dashed border-border p-3 text-xs" data-testid="sop-playbook-preview-empty">
                <p className="font-medium text-foreground">{t('noStepsTitle')}</p>
                <p className="text-muted-foreground">{t('noStepsHint')}</p>
              </div>
            ) : (
              <div className="space-y-2">
                {preview.truncated && (
                  <p className="text-xs text-warning">{t('previewTruncated')}</p>
                )}
                <ol className="max-h-60 space-y-1.5 overflow-y-auto pr-1" data-testid="sop-playbook-preview-steps">
                  {preview.steps.map((step, index) => {
                    const offsetLabel =
                      step.relativeWorkingDays === 0
                        ? t('stepDueOffsetZero', { date: f.date(step.dueOn) })
                        : step.relativeWorkingDays > 0
                          ? t('stepDueOffsetPlus', {
                              days: String(step.relativeWorkingDays),
                              date: f.date(step.dueOn),
                            })
                          : t('stepDueOffsetMinus', {
                              days: String(step.relativeWorkingDays),
                              date: f.date(step.dueOn),
                            });
                    return (
                      <li
                        key={`${index}-${step.title}`}
                        className="rounded-md border border-border/70 bg-muted/20 px-2.5 py-2 text-xs"
                        data-testid="sop-playbook-preview-step-item"
                      >
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-medium text-foreground">
                                {index + 1}. {step.title}
                              </span>
                              {step.sectionTitle && (
                                <Badge variant="secondary" className="text-xs">
                                  {step.sectionTitle}
                                </Badge>
                              )}
                            </div>
                            {step.checklistItems.length > 0 && (
                              <p className="text-muted-foreground">
                                {t('stepChecklistCount', { count: String(step.checklistItems.length) })}
                              </p>
                            )}
                          </div>
                          <Badge variant="outline" className="shrink-0 tabular-nums">
                            {offsetLabel}
                          </Badge>
                        </div>
                      </li>
                    );
                  })}
                </ol>
              </div>
            )}
          </div>

          {createMutation.error && <ErrorText>{errorMessage(createMutation.error)}</ErrorText>}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              className="max-md:min-h-11"
            >
              {tc('cancel')}
            </Button>
            <Button
              type="submit"
              loading={createMutation.isPending}
              disabled={!canSubmit}
              className="gap-1.5 max-md:min-h-11"
              data-testid="sop-playbook-create-submit"
            >
              <ProjectIcon name="checklist" className="size-3.5" />
              <span>{t('submitButton')}</span>
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
