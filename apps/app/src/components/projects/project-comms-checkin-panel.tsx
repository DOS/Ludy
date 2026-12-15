// SPDX-License-Identifier: AGPL-3.0-only
// Wave 18D Slice 3 (Refs #8657, #8654): 3-Question Async Check-in composer, message card,
// and dedicated filter/summary panel for Project Comms.
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  PROJECT_COMMS_CHECKIN_CADENCES,
  PROJECT_COMMS_CHECKIN_MOODS,
  PROJECT_COMMS_CHECKIN_TEXT_MAX,
  PROJECT_COMMS_DEFAULT_CHANNEL_NAME,
  PROJECT_COMMS_DEFAULT_CHANNEL_SLUG,
  type ProjectCommsChannelItem,
  type ProjectCommsCheckin,
  type ProjectCommsCheckinCadence,
  type ProjectCommsCheckinCreateResult,
  type ProjectCommsCheckinListItem,
  type ProjectCommsCheckinMood,
  type ProjectTaskCard,
} from '@ludy/kernel-contract';
import { Link } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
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
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat, useLocaleSetting } from '../../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { formatRelativeNotificationTime } from '../../lib/notifications.ts';
import { toast } from '../../lib/toast.ts';
import { Empty, ErrorText, ListSkeleton, LoadError } from '../ui.tsx';

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function formatLocalDailyPeriodKey(now = new Date()): string {
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
}

export function formatIsoWeekPeriodKey(now = new Date()): string {
  const utc = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
  const dayNum = utc.getUTCDay() || 7; // Mon=1 .. Sun=7
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum); // Nearest Thursday determines ISO week year
  const isoYear = utc.getUTCFullYear();
  const yearStart = new Date(Date.UTC(isoYear, 0, 1));
  const weekNo = Math.ceil(((utc.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${isoYear}-W${pad2(weekNo)}`;
}

export function defaultCheckinPeriodKey(cadence: ProjectCommsCheckinCadence, now = new Date()): string {
  return cadence === 'weekly' ? formatIsoWeekPeriodKey(now) : formatLocalDailyPeriodKey(now);
}

export function isValidCheckinPeriodKey(cadence: ProjectCommsCheckinCadence, value: string): boolean {
  const trimmed = value.trim();
  if (cadence === 'weekly') {
    const match = /^([0-9]{4})-W([0-9]{2})$/.exec(trimmed);
    const week = match ? Number(match[2]) : NaN;
    return Boolean(match && week >= 1 && week <= 53);
  }
  const match = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(trimmed);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() + 1 === month &&
    parsed.getUTCDate() === day
  );
}

export function checkinMoodBadgeVariant(
  mood: ProjectCommsCheckinMood,
): 'success' | 'warning' | 'destructive' {
  switch (mood) {
    case 'on_track':
      return 'success';
    case 'need_help':
      return 'warning';
    case 'blocked':
      return 'destructive';
  }
}

function moodLabelKey(mood: ProjectCommsCheckinMood): 'comms.checkinMoodOnTrack' | 'comms.checkinMoodNeedHelp' | 'comms.checkinMoodBlocked' {
  switch (mood) {
    case 'on_track':
      return 'comms.checkinMoodOnTrack';
    case 'need_help':
      return 'comms.checkinMoodNeedHelp';
    case 'blocked':
      return 'comms.checkinMoodBlocked';
  }
}

export function ProjectCommsCheckinMessageCard({
  messageId,
  checkin,
}: {
  messageId: string;
  checkin: ProjectCommsCheckin;
}) {
  const t = useTranslations('projects');
  const hasBlocker = checkin.blockerText.trim().length > 0;

  return (
    <div
      data-testid={`comms-checkin-card-${messageId}`}
      className="space-y-2.5 rounded-lg bg-muted/25 p-3"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge variant="brand">{t('comms.checkinBadge')}</Badge>
        <Badge variant="outline">
          {checkin.cadence === 'weekly' ? t('comms.checkinCadenceWeekly') : t('comms.checkinCadenceDaily')}
        </Badge>
        <Badge variant="outline" className="tabular-nums">
          {checkin.periodKey}
        </Badge>
        <Badge
          variant={checkinMoodBadgeVariant(checkin.mood)}
          className={checkin.mood === 'blocked' ? 'border-destructive/40 bg-background text-destructive' : undefined}
          data-testid={`comms-checkin-mood-${messageId}`}
        >
          {t(moodLabelKey(checkin.mood))}
        </Badge>
      </div>

      <dl className="space-y-2 text-xs">
        {checkin.doneText.trim().length > 0 && (
          <div className="space-y-0.5">
            <dt className="font-semibold text-muted-foreground">{t('comms.checkinDoneShort')}</dt>
            <dd className="whitespace-pre-wrap break-words text-sm leading-relaxed text-foreground">
              {checkin.doneText}
            </dd>
          </div>
        )}
        {checkin.nextText.trim().length > 0 && (
          <div className="space-y-0.5">
            <dt className="font-semibold text-muted-foreground">{t('comms.checkinNextShort')}</dt>
            <dd className="whitespace-pre-wrap break-words text-sm leading-relaxed text-foreground">
              {checkin.nextText}
            </dd>
          </div>
        )}
        {hasBlocker && (
          <div className="space-y-0.5 border-l-2 border-destructive/60 py-0.5 pl-2.5">
            <dt className="font-semibold text-destructive">{t('comms.checkinBlockerShort')}</dt>
            <dd className="whitespace-pre-wrap break-words text-sm leading-relaxed text-foreground">
              {checkin.blockerText}
            </dd>
          </div>
        )}
      </dl>
    </div>
  );
}

export function ProjectCommsCheckinDialog({
  open,
  onOpenChange,
  projectId,
  channels,
  defaultChannelId,
  activeThreadId,
  activeThreadTitle,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  channels: readonly ProjectCommsChannelItem[];
  defaultChannelId: string | null;
  activeThreadId: string | null;
  activeThreadTitle: string | null;
  onCreated?: ((res: ProjectCommsCheckinCreateResult) => void) | undefined;
}) {
  const t = useTranslations('projects');
  const tc = useTranslations('common');

  const [cadence, setCadence] = useState<ProjectCommsCheckinCadence>('daily');
  const [periodKey, setPeriodKey] = useState(() => defaultCheckinPeriodKey('daily'));
  const [mood, setMood] = useState<ProjectCommsCheckinMood>('on_track');
  const [doneText, setDoneText] = useState('');
  const [nextText, setNextText] = useState('');
  const [blockerText, setBlockerText] = useState('');
  const [postTarget, setPostTarget] = useState<'auto_thread' | 'active_thread'>('auto_thread');
  const [channelId, setChannelId] = useState('');

  const createCheckinMutation = useMutation(
    orpc.projects.comms.checkins.create.mutationOptions({
      onSuccess: async (res) => {
        onOpenChange(false);
        onCreated?.(res);
        await queryClient.invalidateQueries({ queryKey: orpc.projects.comms.key() });
        toast(t('comms.checkinCreatedToast'), 'success');
      },
    }),
  );

  const resetMutation = createCheckinMutation.reset;
  const prevOpenRef = useRef(false);

  useEffect(() => {
    const justOpened = open && !prevOpenRef.current;
    prevOpenRef.current = open;
    if (!justOpened) return;
    resetMutation();
    setCadence('daily');
    setPeriodKey(defaultCheckinPeriodKey('daily'));
    setMood('on_track');
    setDoneText('');
    setNextText('');
    setBlockerText('');
    setPostTarget('auto_thread');
    const defaultCh = channels.find((ch) => ch.isDefault) ?? channels[0];
    setChannelId(defaultChannelId ?? defaultCh?.id ?? '');
  }, [open, channels, defaultChannelId, resetMutation]);

  useEffect(() => {
    if (!open || channelId !== '' || channels.length === 0) return;
    const defaultCh = channels.find((ch) => ch.isDefault) ?? channels[0];
    if (defaultChannelId || defaultCh?.id) {
      setChannelId(defaultChannelId ?? defaultCh?.id ?? '');
    }
  }, [open, channelId, channels, defaultChannelId]);

  const periodValid = isValidCheckinPeriodKey(cadence, periodKey);
  const hasAnyContent =
    doneText.trim().length > 0 || nextText.trim().length > 0 || blockerText.trim().length > 0;

  const handleCadenceChange = (nextCadence: ProjectCommsCheckinCadence) => {
    setCadence(nextCadence);
    setPeriodKey(defaultCheckinPeriodKey(nextCadence));
  };

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!periodValid || !hasAnyContent || createCheckinMutation.isPending) return;
    const useActiveThread = postTarget === 'active_thread' && Boolean(activeThreadId);
    createCheckinMutation.mutate({
      projectId,
      ...(useActiveThread && activeThreadId
        ? { threadId: activeThreadId }
        : channelId
          ? { channelId }
          : {}),
      cadence,
      periodKey: periodKey.trim(),
      mood,
      doneText: doneText.trim(),
      nextText: nextText.trim(),
      blockerText: blockerText.trim(),
      idempotencyKey: crypto.randomUUID(),
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[90vh] overflow-y-auto sm:max-w-lg"
        closeLabel={tc('close')}
        data-testid="comms-new-checkin-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('comms.checkinDialogTitle')}</DialogTitle>
          <DialogDescription>{t('comms.checkinDialogDesc')}</DialogDescription>
        </DialogHeader>

        <form className="space-y-3" onSubmit={handleSubmit}>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <span className="block text-xs font-medium text-foreground">
                {t('comms.checkinCadenceLabel')}
              </span>
              <div
                role="group"
                aria-label={t('comms.checkinCadenceLabel')}
                className="grid grid-cols-2 gap-1.5"
              >
                {PROJECT_COMMS_CHECKIN_CADENCES.map((option) => (
                  <button
                    key={option}
                    type="button"
                    aria-pressed={cadence === option}
                    onClick={() => handleCadenceChange(option)}
                    data-testid={`comms-checkin-cadence-${option}`}
                    className={cn(
                      'inline-flex min-h-11 items-center justify-center rounded-md border px-2.5 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8',
                      cadence === option
                        ? 'border-primary/40 bg-primary/15 text-primary'
                        : 'border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground',
                    )}
                  >
                    {option === 'weekly'
                      ? t('comms.checkinCadenceWeekly')
                      : t('comms.checkinCadenceDaily')}
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="comms-checkin-period">{t('comms.checkinPeriodLabel')}</Label>
              <Input
                id="comms-checkin-period"
                value={periodKey}
                onChange={(e) => setPeriodKey(e.target.value)}
                aria-invalid={!periodValid}
                data-testid="comms-checkin-period-input"
                className="tabular-nums max-md:min-h-11"
              />
              {!periodValid ? (
                <p role="alert" className="text-xs text-destructive">
                  {t('comms.checkinPeriodInvalid')}
                </p>
              ) : (
                <p className="text-xs text-muted-foreground">
                  {cadence === 'weekly'
                    ? t('comms.checkinPeriodWeeklyHint')
                    : t('comms.checkinPeriodDailyHint')}
                </p>
              )}
            </div>
          </div>

          <div className="space-y-1.5">
            <span className="block text-xs font-medium text-foreground">
              {t('comms.checkinMoodLabel')}
            </span>
            <div
              role="group"
              aria-label={t('comms.checkinMoodLabel')}
              className="grid grid-cols-1 gap-1.5 sm:grid-cols-3"
            >
              {PROJECT_COMMS_CHECKIN_MOODS.map((option) => {
                const selected = mood === option;
                return (
                  <button
                    key={option}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => setMood(option)}
                    data-testid={`comms-checkin-mood-select-${option}`}
                    className={cn(
                      'inline-flex min-h-11 items-center justify-center rounded-md border px-2.5 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-9',
                      selected
                        ? option === 'blocked'
                          ? 'border-destructive bg-background font-semibold text-destructive ring-1 ring-destructive/40'
                          : option === 'need_help'
                            ? 'border-warning bg-background font-semibold text-warning ring-1 ring-warning/40'
                            : 'border-success bg-background font-semibold text-success ring-1 ring-success/40'
                        : 'border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground',
                    )}
                  >
                    {t(moodLabelKey(option))}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="comms-checkin-done">
              {cadence === 'weekly' ? t('comms.checkinDoneLabelWeekly') : t('comms.checkinDoneLabelDaily')}
            </Label>
            <Textarea
              id="comms-checkin-done"
              rows={2}
              maxLength={PROJECT_COMMS_CHECKIN_TEXT_MAX}
              placeholder={t('comms.checkinDonePlaceholder')}
              value={doneText}
              onChange={(e) => setDoneText(e.target.value)}
              data-testid="comms-checkin-done-input"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="comms-checkin-next">
              {cadence === 'weekly' ? t('comms.checkinNextLabelWeekly') : t('comms.checkinNextLabelDaily')}
            </Label>
            <Textarea
              id="comms-checkin-next"
              rows={2}
              maxLength={PROJECT_COMMS_CHECKIN_TEXT_MAX}
              placeholder={t('comms.checkinNextPlaceholder')}
              value={nextText}
              onChange={(e) => setNextText(e.target.value)}
              data-testid="comms-checkin-next-input"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="comms-checkin-blocker">{t('comms.checkinBlockerLabel')}</Label>
            <Textarea
              id="comms-checkin-blocker"
              rows={2}
              maxLength={PROJECT_COMMS_CHECKIN_TEXT_MAX}
              placeholder={t('comms.checkinBlockerPlaceholder')}
              value={blockerText}
              onChange={(e) => setBlockerText(e.target.value)}
              data-testid="comms-checkin-blocker-input"
            />
          </div>

          {activeThreadId && activeThreadTitle && (
            <div className="space-y-1.5">
              <span className="block text-xs font-medium text-foreground">
                {t('comms.checkinTargetLabel')}
              </span>
              <div
                role="group"
                aria-label={t('comms.checkinTargetLabel')}
                className="flex flex-col gap-1.5"
              >
                <button
                  type="button"
                  aria-pressed={postTarget === 'auto_thread'}
                  onClick={() => setPostTarget('auto_thread')}
                  data-testid="comms-checkin-target-auto"
                  className={cn(
                    'flex min-h-11 items-center rounded-md border px-3 py-2 text-left text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8',
                    postTarget === 'auto_thread'
                      ? 'border-primary/40 bg-primary/15 font-medium text-primary'
                      : 'border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground',
                  )}
                >
                  <span>{t('comms.checkinTargetAutoThread')}</span>
                </button>
                <button
                  type="button"
                  aria-pressed={postTarget === 'active_thread'}
                  onClick={() => setPostTarget('active_thread')}
                  data-testid="comms-checkin-target-active"
                  className={cn(
                    'flex min-h-11 items-center rounded-md border px-3 py-2 text-left text-xs transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8',
                    postTarget === 'active_thread'
                      ? 'border-primary/40 bg-primary/15 font-medium text-primary'
                      : 'border-border bg-background text-muted-foreground hover:bg-muted hover:text-foreground',
                  )}
                >
                  <span className="truncate">
                    {t('comms.checkinTargetActiveThread', { title: activeThreadTitle })}
                  </span>
                </button>
              </div>
            </div>
          )}

          {postTarget === 'auto_thread' &&
            (channels.length > 0 ? (
              <div className="space-y-1.5">
                <Label htmlFor="comms-checkin-channel">{t('comms.threadChannelLabel')}</Label>
                <NativeSelect
                  id="comms-checkin-channel"
                  value={channelId}
                  onChange={(e) => setChannelId(e.target.value)}
                  className="w-full max-md:[&>select]:min-h-11"
                >
                  {channels.map((ch) => (
                    <NativeSelectOption key={ch.id} value={ch.id}>
                      #{ch.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            ) : (
              <p className="rounded-md bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                {t('comms.checkinDefaultChannelNotice', {
                  slug: PROJECT_COMMS_DEFAULT_CHANNEL_SLUG,
                  name: PROJECT_COMMS_DEFAULT_CHANNEL_NAME,
                })}
              </p>
            ))}

          {createCheckinMutation.error && <ErrorText>{errorMessage(createCheckinMutation.error)}</ErrorText>}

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
              loading={createCheckinMutation.isPending}
              disabled={!periodValid || !hasAnyContent}
              data-testid="comms-checkin-submit"
              className="max-md:min-h-11"
            >
              {t('comms.checkinSubmit')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function ProjectCommsCheckinPanel({
  slug,
  projectId,
  selectedChannelId,
  canWrite,
  tasks,
  onOpenCompose,
  onJumpToMessage,
  onConvertToTask,
  convertingMessageId,
  convertedTaskByMessageId,
  onOpenTask,
  headerSlot,
}: {
  slug: string;
  projectId: string;
  selectedChannelId: string | null;
  canWrite: boolean;
  tasks: readonly ProjectTaskCard[];
  onOpenCompose: () => void;
  onJumpToMessage: (target: { channelId: string; threadId: string; messageId: string }) => void;
  onConvertToTask?: ((item: ProjectCommsCheckinListItem) => void) | undefined;
  convertingMessageId?: string | null | undefined;
  convertedTaskByMessageId?: Readonly<Record<string, string>> | undefined;
  onOpenTask?: ((taskId: string) => void) | undefined;
  headerSlot?: ReactNode | undefined;
}) {
  const t = useTranslations('projects');
  const f = useFormat();
  const { locale } = useLocaleSetting();

  const [cadenceFilter, setCadenceFilter] = useState<'all' | ProjectCommsCheckinCadence>('all');
  const [moodFilter, setMoodFilter] = useState<'all' | ProjectCommsCheckinMood>('all');
  const [onlyWithBlockers, setOnlyWithBlockers] = useState(false);

  const taskById = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]);

  const checkinsQuery = useQuery(
    orpc.projects.comms.checkins.list.queryOptions({
      input: {
        projectId,
        ...(selectedChannelId ? { channelId: selectedChannelId } : {}),
        ...(cadenceFilter !== 'all' ? { cadence: cadenceFilter } : {}),
        ...(moodFilter !== 'all' ? { mood: moodFilter } : {}),
        ...(onlyWithBlockers ? { onlyWithBlockers: true } : {}),
        sinceDays: 30,
        limit: 50,
      },
    }),
  );

  const items = checkinsQuery.data?.items ?? [];
  const summary = checkinsQuery.data?.summary ?? {
    total: 0,
    onTrackCount: 0,
    needHelpCount: 0,
    blockedCount: 0,
  };
  const hasActiveFilters = cadenceFilter !== 'all' || moodFilter !== 'all' || onlyWithBlockers;

  const resetFilters = () => {
    setCadenceFilter('all');
    setMoodFilter('all');
    setOnlyWithBlockers(false);
  };

  const cadenceSelectId = `comms-checkins-cadence-${projectId}`;
  const moodSelectId = `comms-checkins-mood-${projectId}`;

  return (
    <section
      aria-label={t('comms.checkinsHeading')}
      data-testid="comms-checkins-panel"
      className="space-y-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-0.5">
          <h2 className="text-sm font-semibold text-foreground">{t('comms.checkinsHeading')}</h2>
          <p className="text-xs text-muted-foreground">{t('comms.checkinsSubtitle')}</p>
        </div>
        {canWrite && (
          <Button
            type="button"
            size="sm"
            onClick={onOpenCompose}
            data-testid="comms-checkins-panel-compose"
            className="min-h-11 gap-1.5 text-xs md:min-h-8"
          >
            <ProjectIcon name="plus" className="size-3.5" />
            <span>{t('comms.newCheckinButton')}</span>
          </Button>
        )}
      </div>

      {/* Unified compact inline summary strip + @Vy Weekly Blocker Summary */}
      <div
        data-testid="comms-checkins-summary-strip"
        className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-xl border border-border bg-muted/20 px-3 py-2"
      >
        <div
          role="group"
          aria-label={t('comms.checkinsSummaryLabel')}
          data-testid="comms-checkins-summary"
          className="flex flex-wrap items-center gap-x-3.5 gap-y-1 text-xs"
        >
          <span
            data-testid="comms-checkins-summary-total"
            className="inline-flex items-center gap-1 text-muted-foreground tabular-nums"
          >
            <strong className="font-semibold text-foreground">{summary.total}</strong>
            <span>{t('comms.checkinsSummaryTotal')}</span>
          </span>
          <span
            data-testid="comms-checkins-summary-on-track"
            className="inline-flex items-center gap-1.5 font-medium text-success tabular-nums"
          >
            <span aria-hidden="true" className="size-1.5 rounded-full bg-success" />
            <strong className="font-semibold">{summary.onTrackCount}</strong>
            <span>{t('comms.checkinsSummaryOnTrack')}</span>
          </span>
          <span
            data-testid="comms-checkins-summary-need-help"
            className="inline-flex items-center gap-1.5 font-medium text-warning tabular-nums"
          >
            <span aria-hidden="true" className="size-1.5 rounded-full bg-warning" />
            <strong className="font-semibold">{summary.needHelpCount}</strong>
            <span>{t('comms.checkinsSummaryNeedHelp')}</span>
          </span>
          <span
            data-testid="comms-checkins-summary-blocked"
            className="inline-flex items-center gap-1.5 font-medium text-destructive tabular-nums"
          >
            <span aria-hidden="true" className="size-1.5 rounded-full bg-destructive" />
            <strong className="font-semibold">{summary.blockedCount}</strong>
            <span>{t('comms.checkinsSummaryBlocked')}</span>
          </span>
        </div>

        {headerSlot && (
          <div
            data-testid="comms-checkins-vy-slot"
            className="min-w-0 max-w-full has-[[data-testid='comms-blocker-summary-panel']]:w-full has-[[data-testid='comms-blocker-summary-panel']]:basis-full has-[[data-slot='alert']]:w-full has-[[data-slot='alert']]:basis-full"
          >
            {headerSlot}
          </div>
        )}
      </div>

      {/* Compact Filter bar (2 selects + blocker toggle) */}
      <div
        role="group"
        aria-label={t('comms.checkinsFiltersLabel')}
        className="flex flex-wrap items-center gap-2 border-b border-border pb-3"
        data-testid="comms-checkins-filters"
      >
        <Label htmlFor={cadenceSelectId} className="sr-only">
          {t('comms.checkinsCadenceFilterLabel')}
        </Label>
        <NativeSelect
          id={cadenceSelectId}
          size="sm"
          aria-label={t('comms.checkinsCadenceFilterLabel')}
          value={cadenceFilter}
          onChange={(e) => setCadenceFilter(e.target.value as 'all' | ProjectCommsCheckinCadence)}
          data-testid="comms-checkins-filter-cadence"
          className="w-auto max-w-full text-xs"
        >
          <NativeSelectOption value="all">{t('comms.checkinCadenceAll')}</NativeSelectOption>
          <NativeSelectOption value="daily">{t('comms.checkinCadenceDaily')}</NativeSelectOption>
          <NativeSelectOption value="weekly">{t('comms.checkinCadenceWeekly')}</NativeSelectOption>
        </NativeSelect>

        <Label htmlFor={moodSelectId} className="sr-only">
          {t('comms.checkinsMoodFilterLabel')}
        </Label>
        <NativeSelect
          id={moodSelectId}
          size="sm"
          aria-label={t('comms.checkinsMoodFilterLabel')}
          value={moodFilter}
          onChange={(e) => setMoodFilter(e.target.value as 'all' | ProjectCommsCheckinMood)}
          data-testid="comms-checkins-filter-mood"
          className="w-auto max-w-full text-xs"
        >
          <NativeSelectOption value="all">{t('comms.checkinMoodAll')}</NativeSelectOption>
          <NativeSelectOption value="on_track">{t('comms.checkinMoodOnTrack')}</NativeSelectOption>
          <NativeSelectOption value="need_help">{t('comms.checkinMoodNeedHelp')}</NativeSelectOption>
          <NativeSelectOption value="blocked">{t('comms.checkinMoodBlocked')}</NativeSelectOption>
        </NativeSelect>

        <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-md border border-border bg-background px-2.5 text-xs text-foreground md:min-h-7">
          <Checkbox
            checked={onlyWithBlockers}
            onCheckedChange={(checked) => setOnlyWithBlockers(checked === true)}
            data-testid="comms-checkins-filter-blockers"
          />
          <span>{t('comms.checkinsOnlyBlockers')}</span>
        </label>

        {hasActiveFilters && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={resetFilters}
            data-testid="comms-checkins-clear-filters"
            className="min-h-11 px-2 text-xs text-muted-foreground md:min-h-7"
          >
            {t('comms.checkinsClearFilters')}
          </Button>
        )}
      </div>

      {/* Check-in list (flat divider rows, zero outer Card nesting) */}
      {checkinsQuery.isPending ? (
        <ListSkeleton rows={3} />
      ) : checkinsQuery.error ? (
        <LoadError
          error={checkinsQuery.error}
          refetch={checkinsQuery.refetch}
          isFetching={checkinsQuery.isFetching}
        />
      ) : items.length === 0 ? (
        <div data-testid="comms-checkins-empty">
          <Empty
            compact
            title={hasActiveFilters ? t('comms.checkinsEmptyFiltered') : t('comms.checkinsEmpty')}
            hint={hasActiveFilters ? t('comms.checkinsEmptyFilteredHint') : t('comms.checkinsEmptyHint')}
            action={
              hasActiveFilters ? (
                <Button type="button" variant="outline" size="sm" onClick={resetFilters} className="min-h-11 md:min-h-8">
                  {t('comms.checkinsClearFilters')}
                </Button>
              ) : canWrite ? (
                <Button type="button" size="sm" onClick={onOpenCompose} className="min-h-11 md:min-h-8">
                  <ProjectIcon name="plus" className="size-3.5" />
                  <span>{t('comms.newCheckinButton')}</span>
                </Button>
              ) : undefined
            }
          />
        </div>
      ) : (
        <ul className="divide-y divide-border" data-testid="comms-checkins-list">
          {items.map((item) => {
            const effectiveLinkedTaskId =
              item.linkedTaskId ?? convertedTaskByMessageId?.[item.messageId] ?? null;
            const linkedTask = effectiveLinkedTaskId ? taskById.get(effectiveLinkedTaskId) : undefined;
            const relativeCreated = formatRelativeNotificationTime(item.createdAt, locale);
            return (
              <li
                key={item.messageId}
                data-testid={`comms-checkin-list-item-${item.messageId}`}
                className="space-y-2 py-3.5 first:pt-1"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-semibold text-foreground">{item.authorName}</span>
                    <span aria-hidden="true" className="text-muted-foreground">·</span>
                    <span className="text-muted-foreground">#{item.channelSlug}</span>
                    <span aria-hidden="true" className="text-muted-foreground">·</span>
                    <time
                      dateTime={item.createdAt}
                      className="text-muted-foreground tabular-nums"
                    >
                      {relativeCreated ? (
                        <>
                          <span>{relativeCreated}</span>
                          <span className="sr-only"> ({f.dateTime(item.createdAt)})</span>
                        </>
                      ) : (
                        f.dateTime(item.createdAt)
                      )}
                    </time>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() =>
                      onJumpToMessage({
                        channelId: item.channelId,
                        threadId: item.threadId,
                        messageId: item.messageId,
                      })
                    }
                    data-testid={`comms-checkin-jump-${item.messageId}`}
                    className="min-h-11 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground md:min-h-7"
                  >
                    <ProjectIcon name="cornerDownRight" className="size-3" />
                    <span>{t('comms.checkinsJumpToThread')}</span>
                  </Button>
                </div>

                <ProjectCommsCheckinMessageCard
                  messageId={item.messageId}
                  checkin={item.checkin}
                />

                <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-xs">
                  <span className="min-w-0 truncate text-muted-foreground">{item.threadTitle}</span>
                  {effectiveLinkedTaskId ? (
                    onOpenTask && linkedTask ? (
                      <button
                        type="button"
                        onClick={() => onOpenTask(effectiveLinkedTaskId)}
                        data-testid={`comms-checkin-linked-task-${item.messageId}`}
                        className="inline-flex min-h-11 max-w-full items-center gap-1.5 rounded-full border border-primary/35 bg-primary/10 px-2.5 text-xs font-medium text-primary hover:bg-primary/15 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8"
                      >
                        <ProjectIcon name="checklist" className="size-3 shrink-0" />
                        {linkedTask?.taskKey && (
                          <span className="shrink-0 font-mono text-xs font-semibold">
                            {linkedTask.taskKey}
                          </span>
                        )}
                        <span className="truncate">
                          {linkedTask?.title ?? t('comms.linkedTaskFallback')}
                        </span>
                      </button>
                    ) : (
                      <Link
                        to="/$slug/tasks/$id"
                        params={{ slug, id: effectiveLinkedTaskId }}
                        data-testid={`comms-checkin-linked-task-${item.messageId}`}
                        className="inline-flex min-h-11 max-w-full items-center gap-1.5 rounded-full border border-primary/35 bg-primary/10 px-2.5 text-xs font-medium text-primary hover:bg-primary/15 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8"
                      >
                        <ProjectIcon name="checklist" className="size-3 shrink-0" />
                        {linkedTask?.taskKey && (
                          <span className="shrink-0 font-mono text-xs font-semibold">
                            {linkedTask.taskKey}
                          </span>
                        )}
                        <span className="truncate">
                          {linkedTask?.title ?? t('comms.linkedTaskFallback')}
                        </span>
                      </Link>
                    )
                  ) : canWrite && onConvertToTask ? (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      loading={convertingMessageId === item.messageId}
                      disabled={Boolean(convertingMessageId)}
                      onClick={() => onConvertToTask(item)}
                      data-testid={`comms-checkin-convert-task-${item.messageId}`}
                      className="min-h-11 gap-1 px-2.5 text-xs md:min-h-7"
                    >
                      <ProjectIcon name="checklist" className="size-3.5" />
                      <span>{t('comms.convertToTask')}</span>
                    </Button>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
