// SPDX-License-Identifier: AGPL-3.0-only
// Wave 31B Slice 2 (Refs #10200): Lazy-loaded Project Playbooks Panel.
// Lists project-bound and org-wide SOP playbooks, shows cadence/next run/latest run/source note
// (cleanly masking null sourceNoteId), and supports 1-click Run Now, Sync from SOP, schedule edit,
// and archive. Exposes optional advisor slots for Wave 31B Slice 3 (#10201) with zero fake AI chrome.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  SOP_PLAYBOOK_LIST_LIMIT,
  type SopPlaybookCadence,
  type SopPlaybookRunNowResult,
  type SopPlaybookScheduleConfig,
  type SopPlaybookView,
} from '@ludy/kernel-contract';
import { computeNextSopPlaybookRunOn, isSopPlaybookRecurringCadence } from '@ludy/l10n-vn';
import { Suspense, lazy, useEffect, useId, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@ludy/ui/components/sheet';
import { useFormat } from '../../i18n/provider.tsx';
import { clientForOrg, errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { toast } from '../../lib/toast.ts';
import { ConfirmDialog } from '../confirm-dialog.tsx';
import { ErrorText, RowsSkeleton } from '../ui.tsx';

const LazySopPlaybookAdvisorDialog = lazy(() =>
  import('./sop-playbook-advisor-dialog.tsx').then((m) => ({
    default: m.SopPlaybookAdvisorDialog,
  })),
);

const EDITABLE_CADENCES: readonly SopPlaybookCadence[] = [
  'manual',
  'weekly',
  'monthly',
  'quarterly',
  'month_end',
];

const WEEKDAY_OPTIONS = [1, 2, 3, 4, 5, 6, 0] as const;

function vnTodayIso(): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(new Date());
  } catch {
    return new Date(Date.now() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
  }
}

function readIntConfig(raw: Record<string, unknown>, key: string, min: number, max: number, fallback: number): number {
  const val = raw[key];
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(val)));
}

function readStringConfig(raw: Record<string, unknown>, key: string): string {
  const val = raw[key];
  return typeof val === 'string' ? val : '';
}

export interface ProjectPlaybooksPanelProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  slug: string;
  projectId: string;
  projectName: string;
  projectArchived?: boolean | undefined;
  canManageProject: boolean;
  /** Optional Wave 31B Slice 3 (#10201) slot for top-level @Vy SOP telemetry/advisor summary. */
  advisorSlot?: ReactNode | undefined;
  /** Optional Wave 31B Slice 3 (#10201) per-playbook @Vy advisor trigger renderer. */
  renderAdvisorAction?: ((playbook: SopPlaybookView) => ReactNode) | undefined;
  /** Optional callback reserved for Wave 31B Slice 3 (#10201) advisor integration. */
  onOpenAdvisor?: ((playbook: SopPlaybookView) => void) | undefined;
  onRunSuccess?: ((result: SopPlaybookRunNowResult) => void) | undefined;
}

interface PlaybookCardProps {
  playbook: SopPlaybookView;
  slug: string;
  projectId: string;
  projectArchived: boolean;
  canManageProject: boolean;
  todayIso: string;
  renderAdvisorAction?: ((playbook: SopPlaybookView) => ReactNode) | undefined;
  onOpenAdvisor?: ((playbook: SopPlaybookView) => void) | undefined;
  onRunSuccess?: ((result: SopPlaybookRunNowResult) => void) | undefined;
}

function PlaybookCard({
  playbook,
  slug,
  projectId,
  projectArchived,
  canManageProject,
  todayIso,
  renderAdvisorAction,
  onOpenAdvisor,
  onRunSuccess,
}: PlaybookCardProps) {
  const t = useTranslations('projects.playbooks');
  const tAdvisor = useTranslations('projects.sopAdvisor');
  const tc = useTranslations('common');
  const f = useFormat();
  const fieldId = useId();
  const api = useMemo(() => clientForOrg(slug), [slug]);

  const [stepsOpen, setStepsOpen] = useState(false);
  const [runOptionsOpen, setRunOptionsOpen] = useState(false);
  const [runMilestoneName, setRunMilestoneName] = useState('');
  const [runBaseDateOn, setRunBaseDateOn] = useState(todayIso);
  const [editOpen, setEditOpen] = useState(false);
  const [archiveConfirmOpen, setArchiveConfirmOpen] = useState(false);

  const [editCadence, setEditCadence] = useState<SopPlaybookCadence>(playbook.cadence);
  const [editWeekday, setEditWeekday] = useState<number>(() =>
    readIntConfig(playbook.scheduleConfig, 'weekday', 0, 6, 1),
  );
  const [editDayOfMonth, setEditDayOfMonth] = useState<number>(() =>
    readIntConfig(playbook.scheduleConfig, 'dayOfMonth', 1, 28, 1),
  );
  const [editMonthEndLead, setEditMonthEndLead] = useState<number>(() =>
    readIntConfig(playbook.scheduleConfig, 'monthEndLeadWorkingDays', 0, 10, 0),
  );
  const [editAutoRun, setEditAutoRun] = useState<boolean>(
    () => isSopPlaybookRecurringCadence(playbook.cadence) && playbook.scheduleConfig.autoRun !== false,
  );
  const [editNextRunOn, setEditNextRunOn] = useState<string>(() => playbook.nextRunOn ?? '');
  const [editPrefix, setEditPrefix] = useState<string>(() =>
    readStringConfig(playbook.scheduleConfig, 'defaultMilestonePrefix'),
  );

  const canRunHere = playbook.active && !projectArchived && playbook.canManage && canManageProject;
  const canEditPlaybook = playbook.active && !projectArchived && playbook.canManage;

  const invalidatePlaybookLists = () => {
    void queryClient.invalidateQueries({ queryKey: orpc.projects.sopPlaybooks.list.key() });
  };

  const runMutation = useMutation({
    mutationFn: async (opts: { milestoneName?: string | undefined; baseDateOn?: string | undefined }) => {
      const originOrg = captureCurrentOrg();
      const epoch = getCacheEpoch(queryClient);
      const effectiveBaseDate = opts.baseDateOn?.trim() || todayIso;
      const customLabel = opts.milestoneName?.trim() || undefined;
      const runKey = customLabel
        ? `manual:${effectiveBaseDate}:${crypto.randomUUID().slice(0, 8)}`
        : undefined;
      const result = await api.projects.sopPlaybooks.runNow({
        idempotencyKey: crypto.randomUUID(),
        playbookId: playbook.id,
        baseDateOn: effectiveBaseDate,
        ...(runKey ? { runKey } : {}),
        ...(customLabel ? { milestoneName: customLabel } : {}),
        ...(playbook.projectId === null ? { targetProjectId: projectId } : {}),
      });
      return { result, originOrg, epoch };
    },
    onSuccess: ({ result, originOrg, epoch }) => {
      if (!isSameOrgContext(originOrg) || epoch !== getCacheEpoch(queryClient)) return;
      invalidatePlaybookLists();
      void queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.tasks.key() });
      if (result.deduplicated) {
        toast(t('runDeduplicatedToast'), 'success');
      } else {
        toast(t('runSuccessToast', { count: String(result.taskIds.length) }), 'success');
      }
      setRunOptionsOpen(false);
      setRunMilestoneName('');
      onRunSuccess?.(result);
    },
  });

  const syncMutation = useMutation({
    mutationFn: async () => {
      const originOrg = captureCurrentOrg();
      const epoch = getCacheEpoch(queryClient);
      const result = await api.projects.sopPlaybooks.update({
        idempotencyKey: crypto.randomUUID(),
        playbookId: playbook.id,
        syncFromSourceNote: true,
      });
      return { result, originOrg, epoch };
    },
    onSuccess: ({ result, originOrg, epoch }) => {
      if (!isSameOrgContext(originOrg) || epoch !== getCacheEpoch(queryClient)) return;
      invalidatePlaybookLists();
      toast(t('syncSuccessToast', { count: String(result.playbook.steps.length) }), 'success');
    },
  });

  const updateScheduleMutation = useMutation({
    mutationFn: async () => {
      const originOrg = captureCurrentOrg();
      const epoch = getCacheEpoch(queryClient);
      const recurring = isSopPlaybookRecurringCadence(editCadence);
      const trimmedPrefix = editPrefix.trim();
      const scheduleConfig: SopPlaybookScheduleConfig = {
        ...(trimmedPrefix ? { defaultMilestonePrefix: trimmedPrefix } : {}),
        autoRun: recurring ? editAutoRun : false,
        ...(editCadence === 'weekly' ? { weekday: editWeekday } : {}),
        ...(editCadence === 'monthly' || editCadence === 'quarterly' ? { dayOfMonth: editDayOfMonth } : {}),
        ...(editCadence === 'month_end' ? { monthEndLeadWorkingDays: editMonthEndLead } : {}),
      };
      const resolvedNextRunOn =
        recurring && editAutoRun
          ? editNextRunOn.trim() ||
            computeNextSopPlaybookRunOn(editCadence, scheduleConfig, todayIso, { strictAfter: false })
          : null;
      const result = await api.projects.sopPlaybooks.update({
        idempotencyKey: crypto.randomUUID(),
        playbookId: playbook.id,
        cadence: editCadence,
        scheduleConfig,
        nextRunOn: resolvedNextRunOn,
      });
      return { result, originOrg, epoch };
    },
    onSuccess: ({ originOrg, epoch }) => {
      if (!isSameOrgContext(originOrg) || epoch !== getCacheEpoch(queryClient)) return;
      invalidatePlaybookLists();
      setEditOpen(false);
      toast(t('scheduleSavedToast'), 'success');
    },
  });

  const archiveMutation = useMutation({
    mutationFn: async () => {
      const originOrg = captureCurrentOrg();
      const epoch = getCacheEpoch(queryClient);
      const result = await api.projects.sopPlaybooks.archive({
        idempotencyKey: crypto.randomUUID(),
        playbookId: playbook.id,
      });
      return { result, originOrg, epoch };
    },
    onSuccess: ({ result, originOrg, epoch }) => {
      if (!isSameOrgContext(originOrg) || epoch !== getCacheEpoch(queryClient)) return;
      invalidatePlaybookLists();
      toast(t('archivedToast', { name: result.playbook.name }), 'success');
    },
  });

  const openScheduleEditor = () => {
    setEditCadence(playbook.cadence);
    setEditWeekday(readIntConfig(playbook.scheduleConfig, 'weekday', 0, 6, 1));
    setEditDayOfMonth(readIntConfig(playbook.scheduleConfig, 'dayOfMonth', 1, 28, 1));
    setEditMonthEndLead(readIntConfig(playbook.scheduleConfig, 'monthEndLeadWorkingDays', 0, 10, 0));
    const recurring = isSopPlaybookRecurringCadence(playbook.cadence);
    setEditAutoRun(
      recurring &&
        (playbook.scheduleConfig.autoRun === true ||
          (playbook.scheduleConfig.autoRun !== false && playbook.nextRunOn !== null)),
    );
    setEditNextRunOn(
      playbook.nextRunOn ??
        computeNextSopPlaybookRunOn(
          playbook.cadence,
          { ...playbook.scheduleConfig, autoRun: true },
          todayIso,
          { strictAfter: false },
        ) ??
        '',
    );
    setEditPrefix(readStringConfig(playbook.scheduleConfig, 'defaultMilestonePrefix'));
    setEditOpen((prev) => !prev);
  };

  const handleScheduleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (updateScheduleMutation.isPending) return;
    updateScheduleMutation.mutate();
  };

  const handleCustomRunSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (runMutation.isPending) return;
    runMutation.mutate({ milestoneName: runMilestoneName, baseDateOn: runBaseDateOn });
  };

  const busy =
    runMutation.isPending ||
    syncMutation.isPending ||
    updateScheduleMutation.isPending ||
    archiveMutation.isPending;

  const isRecurring = isSopPlaybookRecurringCadence(playbook.cadence);
  const autoRunPaused = isRecurring && (playbook.scheduleConfig.autoRun === false || playbook.nextRunOn === null);
  const actionError =
    runMutation.error ?? syncMutation.error ?? updateScheduleMutation.error ?? archiveMutation.error;

  return (
    <Card
      padding="sm"
      className="space-y-2.5"
      data-testid="project-playbook-card"
      data-playbook-id={playbook.id}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <h4 className="truncate text-sm font-semibold text-foreground">{playbook.name}</h4>
            <Badge variant={playbook.active ? 'default' : 'outline'}>
              {playbook.active ? t('statusActive') : t('statusArchived')}
            </Badge>
            <Badge variant="secondary">{t(`cadences.${playbook.cadence}`)}</Badge>
            <Badge variant="outline" className="tabular-nums">
              {t('stepsCount', { count: String(playbook.steps.length) })}
            </Badge>
          </div>

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
            {playbook.active && playbook.nextRunOn ? (
              <span className="inline-flex items-center gap-1" data-testid="playbook-next-run">
                <ProjectIcon name="calendar" className="size-3.5" />
                <span>{t('nextRunLabel', { date: f.date(playbook.nextRunOn) })}</span>
              </span>
            ) : autoRunPaused && playbook.active ? (
              <span data-testid="playbook-next-run">{t('schedulePausedLabel')}</span>
            ) : (
              <span data-testid="playbook-next-run">{t('manualOnlyLabel')}</span>
            )}

            {playbook.lastRunAt ? (
              <span data-testid="playbook-last-run">
                {t('lastRunLabel', { date: f.date(playbook.lastRunAt) })}
              </span>
            ) : (
              <span data-testid="playbook-last-run">{t('noRunYetLabel')}</span>
            )}
          </div>

          {playbook.latestRun && (
            <div className="flex flex-wrap items-center gap-1.5 text-xs" data-testid="playbook-latest-run-summary">
              <Badge variant="outline">{t(`runStatus.${playbook.latestRun.status}`)}</Badge>
              <span className="text-muted-foreground tabular-nums">
                {t('runProgress', {
                  done: String(playbook.latestRun.doneTaskCount),
                  total: String(playbook.latestRun.taskCount),
                })}
              </span>
              {playbook.latestRun.lateTaskCount > 0 && (
                <Badge variant="warning" className="tabular-nums">
                  {t('runLateBadge', { count: String(playbook.latestRun.lateTaskCount) })}
                </Badge>
              )}
            </div>
          )}

          <div className="text-xs">
            {playbook.sourceNoteId ? (
              <Link
                to="/$slug/notes"
                params={{ slug }}
                search={{ note: playbook.sourceNoteId }}
                className="inline-flex items-center gap-1 text-link underline underline-offset-2 hover:text-foreground max-md:min-h-11"
                data-testid="playbook-source-note-link"
              >
                <ProjectIcon name="file" className="size-3.5" />
                <span>{t('sourceNoteLink', { rev: String(playbook.sourceNoteRevision ?? 1) })}</span>
              </Link>
            ) : (
              <span className="text-muted-foreground" data-testid="playbook-source-note-hidden">
                {t('sourceNoteHidden')}
              </span>
            )}
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {canRunHere && (
          <Button
            type="button"
            size="sm"
            loading={runMutation.isPending}
            disabled={busy}
            onClick={() => runMutation.mutate({})}
            className="gap-1.5 max-md:min-h-11"
            data-testid="playbook-run-now-btn"
          >
            <ProjectIcon name="play" className="size-3.5" />
            <span>{t('runNowButton')}</span>
          </Button>
        )}

        {canRunHere && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            aria-expanded={runOptionsOpen}
            onClick={() => setRunOptionsOpen((prev) => !prev)}
            className="max-md:min-h-11"
            data-testid="playbook-run-options-toggle"
          >
            {t('runOptionsToggle')}
          </Button>
        )}

        {canEditPlaybook && playbook.sourceNoteId && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            loading={syncMutation.isPending}
            disabled={busy}
            onClick={() => syncMutation.mutate()}
            className="gap-1.5 max-md:min-h-11"
            data-testid="playbook-sync-sop-btn"
          >
            <ProjectIcon name="repeat" className="size-3.5" />
            <span>{t('syncFromSopButton')}</span>
          </Button>
        )}

        {canEditPlaybook && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            aria-expanded={editOpen}
            onClick={openScheduleEditor}
            className="gap-1.5 max-md:min-h-11"
            data-testid="playbook-edit-schedule-btn"
          >
            <ProjectIcon name="edit" className="size-3.5" />
            <span>{t('editScheduleButton')}</span>
          </Button>
        )}

        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-expanded={stepsOpen}
          onClick={() => setStepsOpen((prev) => !prev)}
          className="max-md:min-h-11"
          data-testid="playbook-toggle-steps-btn"
        >
          {stepsOpen ? t('toggleStepsHide') : t('toggleStepsShow', { count: String(playbook.steps.length) })}
        </Button>

        {renderAdvisorAction ? (
          renderAdvisorAction(playbook)
        ) : (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => onOpenAdvisor?.(playbook)}
            className="gap-1.5 max-md:min-h-11"
            data-testid="playbook-open-advisor-btn"
          >
            <ProjectIcon name="target" className="size-3.5" />
            <span>{tAdvisor('openAdvisorBtn')}</span>
          </Button>
        )}

        {canEditPlaybook && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => setArchiveConfirmOpen(true)}
            className="ml-auto gap-1 text-muted-foreground hover:text-destructive max-md:min-h-11"
            data-testid="playbook-archive-btn"
          >
            <ProjectIcon name="archive" className="size-3.5" />
            <span>{t('archiveButton')}</span>
          </Button>
        )}
      </div>

      {runOptionsOpen && canRunHere && (
        <form
          onSubmit={handleCustomRunSubmit}
          className="space-y-2.5 rounded-lg border border-border bg-muted/20 p-3"
          data-testid="playbook-run-options-form"
        >
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`${fieldId}-run-milestone`} className="text-xs">
                {t('runMilestoneNameLabel')}
              </Label>
              <Input
                id={`${fieldId}-run-milestone`}
                value={runMilestoneName}
                maxLength={120}
                placeholder={t('runMilestoneNamePlaceholder')}
                disabled={busy}
                onChange={(e) => setRunMilestoneName(e.target.value)}
                className="max-md:min-h-11"
                data-testid="playbook-run-milestone-input"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${fieldId}-run-base-date`} className="text-xs">
                {t('runBaseDateLabel')}
              </Label>
              <Input
                id={`${fieldId}-run-base-date`}
                type="date"
                value={runBaseDateOn}
                disabled={busy}
                onChange={(e) => setRunBaseDateOn(e.target.value)}
                className="max-md:min-h-11"
                data-testid="playbook-run-base-date-input"
              />
            </div>
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setRunOptionsOpen(false)}
              className="max-md:min-h-11"
            >
              {tc('cancel')}
            </Button>
            <Button
              type="submit"
              size="sm"
              loading={runMutation.isPending}
              disabled={busy}
              className="max-md:min-h-11"
              data-testid="playbook-run-confirm-btn"
            >
              {t('runConfirmButton')}
            </Button>
          </div>
        </form>
      )}

      {editOpen && canEditPlaybook && (
        <form
          onSubmit={handleScheduleSubmit}
          className="space-y-3 rounded-lg border border-border bg-muted/20 p-3"
          data-testid="playbook-schedule-editor"
        >
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`${fieldId}-edit-cadence`} className="text-xs">
                {t('cadenceLabel')}
              </Label>
              <NativeSelect
                id={`${fieldId}-edit-cadence`}
                value={editCadence}
                disabled={busy}
                onChange={(e) => {
                  const next = e.target.value as SopPlaybookCadence;
                  setEditCadence(next);
                  const recurring = isSopPlaybookRecurringCadence(next);
                  setEditAutoRun(recurring);
                  const computed = recurring
                    ? computeNextSopPlaybookRunOn(
                        next,
                        {
                          weekday: editWeekday,
                          dayOfMonth: editDayOfMonth,
                          monthEndLeadWorkingDays: editMonthEndLead,
                          autoRun: true,
                        },
                        todayIso,
                        { strictAfter: false },
                      )
                    : null;
                  setEditNextRunOn(computed ?? '');
                }}
                className="w-full max-md:min-h-11"
                data-testid="playbook-edit-cadence-select"
              >
                {EDITABLE_CADENCES.map((c) => (
                  <NativeSelectOption key={c} value={c}>
                    {t(`cadences.${c}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1">
              <Label htmlFor={`${fieldId}-edit-prefix`} className="text-xs">
                {t('milestonePrefixLabel')}
              </Label>
              <Input
                id={`${fieldId}-edit-prefix`}
                value={editPrefix}
                maxLength={80}
                placeholder={t('milestonePrefixPlaceholder')}
                disabled={busy}
                onChange={(e) => setEditPrefix(e.target.value)}
                className="max-md:min-h-11"
                data-testid="playbook-edit-prefix-input"
              />
            </div>
          </div>

          {isSopPlaybookRecurringCadence(editCadence) && (
            <div className="space-y-2.5">
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                {editCadence === 'weekly' && (
                  <div className="space-y-1">
                    <Label htmlFor={`${fieldId}-edit-weekday`} className="text-xs">
                      {t('weekdayLabel')}
                    </Label>
                    <NativeSelect
                      id={`${fieldId}-edit-weekday`}
                      value={String(editWeekday)}
                      disabled={busy}
                      onChange={(e) => {
                        const nextDow = Number(e.target.value);
                        setEditWeekday(nextDow);
                        setEditNextRunOn(
                          computeNextSopPlaybookRunOn('weekly', { weekday: nextDow, autoRun: true }, todayIso, {
                            strictAfter: false,
                          }) ?? '',
                        );
                      }}
                      className="w-full max-md:min-h-11"
                    >
                      {WEEKDAY_OPTIONS.map((dow) => (
                        <NativeSelectOption key={dow} value={String(dow)}>
                          {t(`weekdays.d${dow}`)}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </div>
                )}

                {(editCadence === 'monthly' || editCadence === 'quarterly') && (
                  <div className="space-y-1">
                    <Label htmlFor={`${fieldId}-edit-dom`} className="text-xs">
                      {t('dayOfMonthLabel')}
                    </Label>
                    <Input
                      id={`${fieldId}-edit-dom`}
                      type="number"
                      min={1}
                      max={28}
                      value={String(editDayOfMonth)}
                      disabled={busy}
                      onChange={(e) => {
                        const parsed = Number.parseInt(e.target.value, 10);
                        if (Number.isFinite(parsed)) {
                          const clamped = Math.max(1, Math.min(28, parsed));
                          setEditDayOfMonth(clamped);
                          setEditNextRunOn(
                            computeNextSopPlaybookRunOn(
                              editCadence,
                              { dayOfMonth: clamped, autoRun: true },
                              todayIso,
                              { strictAfter: false },
                            ) ?? '',
                          );
                        }
                      }}
                      className="max-md:min-h-11"
                    />
                  </div>
                )}

                {editCadence === 'month_end' && (
                  <div className="space-y-1">
                    <Label htmlFor={`${fieldId}-edit-lead`} className="text-xs">
                      {t('monthEndLeadLabel')}
                    </Label>
                    <Input
                      id={`${fieldId}-edit-lead`}
                      type="number"
                      min={0}
                      max={10}
                      value={String(editMonthEndLead)}
                      disabled={busy}
                      onChange={(e) => {
                        const parsed = Number.parseInt(e.target.value, 10);
                        if (Number.isFinite(parsed)) {
                          const clamped = Math.max(0, Math.min(10, parsed));
                          setEditMonthEndLead(clamped);
                          setEditNextRunOn(
                            computeNextSopPlaybookRunOn(
                              'month_end',
                              { monthEndLeadWorkingDays: clamped, autoRun: true },
                              todayIso,
                              { strictAfter: false },
                            ) ?? '',
                          );
                        }
                      }}
                      className="max-md:min-h-11"
                    />
                  </div>
                )}

                {editAutoRun && (
                  <div className="space-y-1">
                    <Label htmlFor={`${fieldId}-edit-next-run`} className="text-xs">
                      {t('nextRunOnInputLabel')}
                    </Label>
                    <Input
                      id={`${fieldId}-edit-next-run`}
                      type="date"
                      value={editNextRunOn}
                      disabled={busy}
                      onChange={(e) => setEditNextRunOn(e.target.value)}
                      className="max-md:min-h-11"
                      data-testid="playbook-edit-next-run-input"
                    />
                  </div>
                )}
              </div>

              <div className="flex items-center gap-2">
                <Checkbox
                  id={`${fieldId}-edit-autorun`}
                  checked={editAutoRun}
                  disabled={busy}
                  onCheckedChange={(checked) => {
                    const nextAutoRun = checked === true;
                    setEditAutoRun(nextAutoRun);
                    if (nextAutoRun && !editNextRunOn.trim()) {
                      const suggested = computeNextSopPlaybookRunOn(
                        editCadence,
                        {
                          autoRun: true,
                          ...(editCadence === 'weekly' ? { weekday: editWeekday } : {}),
                          ...(editCadence === 'monthly' || editCadence === 'quarterly'
                            ? { dayOfMonth: editDayOfMonth }
                            : {}),
                          ...(editCadence === 'month_end' ? { monthEndLeadWorkingDays: editMonthEndLead } : {}),
                        },
                        todayIso,
                        { strictAfter: false },
                      );
                      if (suggested) setEditNextRunOn(suggested);
                    }
                  }}
                  data-testid="playbook-edit-autorun-checkbox"
                />
                <Label htmlFor={`${fieldId}-edit-autorun`} className="cursor-pointer text-xs font-medium">
                  {t('autoRunToggleLabel')}
                </Label>
              </div>
            </div>
          )}

          <div className="flex flex-wrap justify-end gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setEditOpen(false)}
              className="max-md:min-h-11"
            >
              {tc('cancel')}
            </Button>
            <Button
              type="submit"
              size="sm"
              loading={updateScheduleMutation.isPending}
              disabled={busy}
              className="max-md:min-h-11"
              data-testid="playbook-edit-save-btn"
            >
              {t('saveScheduleButton')}
            </Button>
          </div>
        </form>
      )}

      {stepsOpen && (
        <ol className="space-y-1 border-t border-border pt-2 text-xs" data-testid="playbook-steps-list">
          {playbook.steps.map((step, index) => {
            const offsetLabel =
              step.relativeWorkingDays === 0
                ? t('stepDueOffsetZero')
                : step.relativeWorkingDays > 0
                  ? t('stepDueOffsetPlus', { days: String(step.relativeWorkingDays) })
                  : t('stepDueOffsetMinus', { days: String(step.relativeWorkingDays) });
            return (
              <li
                key={`${index}-${step.title}`}
                className="flex items-center justify-between gap-2 rounded-md bg-muted/20 px-2 py-1.5"
              >
                <span className="min-w-0 flex-1 text-foreground">
                  {index + 1}. {step.title}
                </span>
                <Badge variant="outline" className="shrink-0 tabular-nums">
                  {offsetLabel}
                </Badge>
              </li>
            );
          })}
        </ol>
      )}

      {actionError ? <ErrorText>{errorMessage(actionError)}</ErrorText> : null}

      <ConfirmDialog
        open={archiveConfirmOpen}
        onOpenChange={setArchiveConfirmOpen}
        title={t('archiveConfirmTitle')}
        description={t('archiveConfirmDesc', { name: playbook.name })}
        confirm={t('archiveConfirmAction')}
        destructive
        onConfirm={() => archiveMutation.mutate()}
      />
    </Card>
  );
}

export function ProjectPlaybooksPanel({
  open,
  onOpenChange,
  slug,
  projectId,
  projectName,
  projectArchived = false,
  canManageProject,
  advisorSlot,
  renderAdvisorAction,
  onOpenAdvisor,
  onRunSuccess,
}: ProjectPlaybooksPanelProps) {
  const t = useTranslations('projects.playbooks');
  const tc = useTranslations('common');
  const toggleId = useId();
  const [showArchived, setShowArchived] = useState(false);
  const [advisorPlaybook, setAdvisorPlaybook] = useState<{ id: string; name: string } | null>(null);
  const todayIso = useMemo(() => vnTodayIso(), []);

  useEffect(() => {
    setAdvisorPlaybook(null);
  }, [open, slug, projectId]);

  const handleOpenAdvisor = (playbook: SopPlaybookView) => {
    if (onOpenAdvisor) {
      onOpenAdvisor(playbook);
      return;
    }
    setAdvisorPlaybook({ id: playbook.id, name: playbook.name });
  };

  const projectPlaybooksQuery = useQuery({
    ...orpc.projects.sopPlaybooks.list.queryOptions({
      input: { projectId, includeArchived: showArchived },
    }),
    enabled: open && Boolean(projectId),
  });

  const allPlaybooksQuery = useQuery({
    ...orpc.projects.sopPlaybooks.list.queryOptions({
      input: { includeArchived: showArchived, limit: SOP_PLAYBOOK_LIST_LIMIT },
    }),
    enabled: open,
  });

  const projectPlaybooks = projectPlaybooksQuery.data?.playbooks ?? [];
  const orgWidePlaybooks = useMemo(
    () => (allPlaybooksQuery.data?.playbooks ?? []).filter((p) => p.projectId === null),
    [allPlaybooksQuery.data?.playbooks],
  );

  const isLoading =
    projectPlaybooksQuery.isLoading || (projectPlaybooks.length === 0 && allPlaybooksQuery.isLoading);
  const queryError = projectPlaybooksQuery.error ?? allPlaybooksQuery.error;

  return (
    <>
      <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        closeLabel={tc('close')}
        className="sm:max-w-2xl"
        data-testid="project-playbooks-panel"
      >
        <SheetHeader>
          <SheetTitle className="flex items-center gap-2">
            <ProjectIcon name="checklist" className="size-4" />
            <span>{t('panelTitle')}</span>
          </SheetTitle>
          <SheetDescription>{t('panelDescription', { project: projectName })}</SheetDescription>
        </SheetHeader>

        <SheetBody className="space-y-4 p-4">
          {advisorSlot}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Checkbox
                id={`${toggleId}-archived`}
                checked={showArchived}
                onCheckedChange={(checked) => setShowArchived(checked === true)}
                data-testid="playbooks-show-archived-checkbox"
              />
              <Label htmlFor={`${toggleId}-archived`} className="cursor-pointer text-xs text-muted-foreground">
                {t('showArchivedLabel')}
              </Label>
            </div>
          </div>

          {queryError && <ErrorText>{errorMessage(queryError)}</ErrorText>}

          {isLoading ? (
            <RowsSkeleton rows={3} />
          ) : projectPlaybooks.length === 0 && orgWidePlaybooks.length === 0 ? (
            <div
              className="space-y-1.5 rounded-xl border border-dashed border-border bg-muted/15 p-6 text-center"
              data-testid="project-playbooks-empty"
            >
              <p className="text-sm font-medium text-foreground">{t('emptyTitle')}</p>
              <p className="text-xs text-muted-foreground">{t('emptyHint')}</p>
            </div>
          ) : (
            <div className="space-y-5">
              {projectPlaybooks.length > 0 && (
                <section className="space-y-2.5" aria-label={t('projectSectionHeading', { count: String(projectPlaybooks.length) })}>
                  <h3 className="text-xs font-semibold text-muted-foreground">
                    {t('projectSectionHeading', { count: String(projectPlaybooks.length) })}
                  </h3>
                  <div className="space-y-2.5">
                    {projectPlaybooks.map((playbook) => (
                      <PlaybookCard
                        key={playbook.id}
                        playbook={playbook}
                        slug={slug}
                        projectId={projectId}
                        projectArchived={projectArchived}
                        canManageProject={canManageProject}
                        todayIso={todayIso}
                        renderAdvisorAction={renderAdvisorAction}
                        onOpenAdvisor={handleOpenAdvisor}
                        onRunSuccess={onRunSuccess}
                      />
                    ))}
                  </div>
                </section>
              )}

              {orgWidePlaybooks.length > 0 && (
                <section className="space-y-2.5" aria-label={t('orgTemplatesSectionHeading', { count: String(orgWidePlaybooks.length) })}>
                  <h3 className="text-xs font-semibold text-muted-foreground">
                    {t('orgTemplatesSectionHeading', { count: String(orgWidePlaybooks.length) })}
                  </h3>
                  <div className="space-y-2.5">
                    {orgWidePlaybooks.map((playbook) => (
                      <PlaybookCard
                        key={playbook.id}
                        playbook={playbook}
                        slug={slug}
                        projectId={projectId}
                        projectArchived={projectArchived}
                        canManageProject={canManageProject}
                        todayIso={todayIso}
                        renderAdvisorAction={renderAdvisorAction}
                        onOpenAdvisor={handleOpenAdvisor}
                        onRunSuccess={onRunSuccess}
                      />
                    ))}
                  </div>
                </section>
              )}
            </div>
          )}
        </SheetBody>
      </SheetContent>
    </Sheet>
    <Suspense fallback={null}>
      {advisorPlaybook ? (
        <LazySopPlaybookAdvisorDialog
          slug={slug}
          playbookId={advisorPlaybook.id}
          playbookName={advisorPlaybook.name}
          open={advisorPlaybook !== null}
          onOpenChange={(next) => {
            if (!next) setAdvisorPlaybook(null);
          }}
          onApplied={() => {
            void queryClient.invalidateQueries({ queryKey: orpc.projects.sopPlaybooks.list.key() });
          }}
        />
      ) : null}
    </Suspense>
    </>
  );
}
