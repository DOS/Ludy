// SPDX-License-Identifier: AGPL-3.0-only
// Project Calendar Sync Popover (#9409, Refs #9407, ADR-0037):
// Lets project members configure a private-by-default read-only .ics / webcal:// subscription link,
// toggle milestone & task inclusion, copy webcal:// or https:// links, and rotate or revoke with confirmation.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@ludy/ui/components/popover';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Switch } from '@ludy/ui/components/switch';
import { serverOrigin } from '../../lib/api-base.ts';
import { client, errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { formatDateTime } from '../../lib/format.ts';
import {
  copyTextWithFallback,
  projectCalendarFeedHttpsUrl,
  projectCalendarFeedWebcalUrl,
} from '../../lib/project-calendar-ics.ts';
import { toast } from '../../lib/toast.ts';
import { ErrorText } from '../ui.tsx';

export interface ProjectCalendarSyncPopoverProps {
  projectId: string;
}

export function ProjectCalendarSyncPopover({ projectId }: ProjectCalendarSyncPopoverProps) {
  const t = useTranslations('projects');
  const rawLocale = useLocale();
  const locale = rawLocale === 'en' ? 'en' : 'vi';
  const privacySwitchId = useId();
  const milestonesSwitchId = useId();
  const tasksSwitchId = useId();

  const [open, setOpen] = useState(false);
  const [madeToken, setMadeToken] = useState<string | null>(null);
  const [copiedMode, setCopiedMode] = useState<'webcal' | 'https' | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [confirmAction, setConfirmAction] = useState<'rotate' | 'revoke' | null>(null);

  const clearCopyTimer = () => {
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  };

  useEffect(() => clearCopyTimer, []);
  const [draftPrivacyMasked, setDraftPrivacyMasked] = useState(true);
  const [draftIncludeMilestones, setDraftIncludeMilestones] = useState(true);
  const [draftIncludeTasks, setDraftIncludeTasks] = useState(true);

  const feedQueryOptions = orpc.projects.calendarFeed.get.queryOptions({ input: { projectId } });
  const feedQuery = useQuery({
    ...feedQueryOptions,
    enabled: open,
  });

  const live = feedQuery.data ?? null;

  const invalidateFeed = () =>
    void queryClient.invalidateQueries({
      queryKey: feedQueryOptions.queryKey,
    });

  const upsertMutation = useMutation({
    mutationFn: (input: {
      privacyMasked?: boolean;
      includeMilestones?: boolean;
      includeTasks?: boolean;
      isPreferenceUpdate?: boolean;
    }) =>
      client.projects.calendarFeed.upsert({
        projectId,
        ...(input.privacyMasked !== undefined ? { privacyMasked: input.privacyMasked } : {}),
        ...(input.includeMilestones !== undefined ? { includeMilestones: input.includeMilestones } : {}),
        ...(input.includeTasks !== undefined ? { includeTasks: input.includeTasks } : {}),
      }),
    onSuccess: (res, variables) => {
      if (res.token) {
        setMadeToken(res.token);
      }
      clearCopyTimer();
      setCopiedMode(null);
      setConfirmAction(null);
      setDraftPrivacyMasked(res.feed.privacyMasked);
      setDraftIncludeMilestones(res.feed.includeMilestones);
      setDraftIncludeTasks(res.feed.includeTasks);
      queryClient.setQueryData(feedQueryOptions.queryKey, res.feed);
      invalidateFeed();
      toast(
        variables.isPreferenceUpdate ? t('calendar.sync.updatedToast') : t('calendar.sync.createdToast'),
        'success',
      );
    },
  });

  const rotateMutation = useMutation({
    mutationFn: (input: { privacyMasked: boolean; includeMilestones: boolean; includeTasks: boolean }) =>
      client.projects.calendarFeed.rotate({
        projectId,
        privacyMasked: input.privacyMasked,
        includeMilestones: input.includeMilestones,
        includeTasks: input.includeTasks,
      }),
    onSuccess: (res) => {
      setMadeToken(res.token);
      clearCopyTimer();
      setCopiedMode(null);
      setConfirmAction(null);
      queryClient.setQueryData(feedQueryOptions.queryKey, res.feed);
      invalidateFeed();
      toast(t('calendar.sync.rotatedToast'), 'success');
    },
  });

  const revokeMutation = useMutation({
    mutationFn: () =>
      client.projects.calendarFeed.revoke({
        projectId,
        idempotencyKey: crypto.randomUUID(),
      }),
    onSuccess: () => {
      setMadeToken(null);
      clearCopyTimer();
      setCopiedMode(null);
      setConfirmAction(null);
      setDraftPrivacyMasked(true);
      setDraftIncludeMilestones(true);
      setDraftIncludeTasks(true);
      queryClient.setQueryData(feedQueryOptions.queryKey, null);
      invalidateFeed();
      toast(t('calendar.sync.revokedToast'), 'success');
    },
  });

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (!nextOpen) {
      clearCopyTimer();
      setMadeToken(null);
      setCopiedMode(null);
      setConfirmAction(null);
    }
  };

  const pendingVars = upsertMutation.isPending ? upsertMutation.variables : undefined;
  const privacyMasked =
    pendingVars?.privacyMasked !== undefined
      ? pendingVars.privacyMasked
      : live
        ? live.privacyMasked
        : draftPrivacyMasked;
  const includeMilestones =
    pendingVars?.includeMilestones !== undefined
      ? pendingVars.includeMilestones
      : live
        ? live.includeMilestones
        : draftIncludeMilestones;
  const includeTasks =
    pendingVars?.includeTasks !== undefined
      ? pendingVars.includeTasks
      : live
        ? live.includeTasks
        : draftIncludeTasks;

  const busy = upsertMutation.isPending || rotateMutation.isPending || revokeMutation.isPending;
  const controlsDisabled = busy || feedQuery.isPending;
  const httpsUrl = madeToken ? projectCalendarFeedHttpsUrl(serverOrigin(), madeToken) : null;
  const webcalUrl = httpsUrl ? projectCalendarFeedWebcalUrl(httpsUrl) : null;

  const handleToggle = (
    field: 'privacyMasked' | 'includeMilestones' | 'includeTasks',
    next: boolean,
  ) => {
    if (live) {
      upsertMutation.mutate({ [field]: next, isPreferenceUpdate: true });
      return;
    }
    if (field === 'privacyMasked') setDraftPrivacyMasked(next);
    if (field === 'includeMilestones') setDraftIncludeMilestones(next);
    if (field === 'includeTasks') setDraftIncludeTasks(next);
  };

  const handleCopy = async (value: string, mode: 'webcal' | 'https') => {
    clearCopyTimer();
    const ok = await copyTextWithFallback(value);
    setCopiedMode(ok ? mode : null);
    if (ok && typeof setTimeout === 'function') {
      copyTimerRef.current = setTimeout(() => {
        setCopiedMode((prev) => (prev === mode ? null : prev));
        copyTimerRef.current = null;
      }, 2000);
    }
  };

  const mutationError = upsertMutation.error ?? rotateMutation.error ?? revokeMutation.error;

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger
        data-testid="calendar-sync-popover-trigger"
        aria-expanded={open}
        render={
          <Button
            type="button"
            variant={open ? 'secondary' : 'outline'}
            size="sm"
            className="min-h-11 gap-1.5 px-2.5 text-xs md:min-h-8"
          />
        }
      >
        <ProjectIcon name="calendar" className="size-3.5" />
        <span>{t('calendar.sync.button')}</span>
      </PopoverTrigger>

      <PopoverContent
        align="end"
        data-testid="calendar-sync-popover"
        className="w-80 space-y-3 p-3.5 sm:w-96"
      >
        <div className="space-y-1">
          <div className="flex flex-wrap items-center justify-between gap-1.5">
            <PopoverTitle className="text-sm font-semibold">{t('calendar.sync.title')}</PopoverTitle>
            <Badge variant={live ? 'brand' : 'outline'} data-testid="calendar-sync-privacy-badge">
              {privacyMasked ? t('calendar.sync.badgeMasked') : t('calendar.sync.badgeVisible')}
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">{t('calendar.sync.description')}</p>
        </div>

        {feedQuery.error ? (
          <ErrorText>{errorMessage(feedQuery.error)}</ErrorText>
        ) : (
          <p className="rounded-md border border-border bg-muted/40 px-2.5 py-1.5 text-xs text-muted-foreground" data-testid="calendar-sync-status">
            {feedQuery.isPending
              ? t('calendar.sync.loading')
              : live
                ? t('calendar.sync.liveStatus', { at: formatDateTime(live.createdAt, locale) })
                : t('calendar.sync.noneStatus')}
          </p>
        )}

        <div className="space-y-2.5 rounded-md border border-border p-2.5">
          <div className="flex items-center justify-between gap-2">
            <Label
              htmlFor={privacySwitchId}
              className="cursor-pointer text-xs font-medium text-foreground"
            >
              {t('calendar.sync.privacyLabel')}
            </Label>
            <Switch
              id={privacySwitchId}
              data-testid="calendar-sync-privacy-switch"
              checked={privacyMasked}
              disabled={controlsDisabled}
              onCheckedChange={(checked) => handleToggle('privacyMasked', checked)}
            />
          </div>

          {privacyMasked && (
            <Alert className="py-1.5" data-testid="calendar-sync-privacy-hint">
              <AlertDescription className="text-xs">{t('calendar.sync.privacyHint')}</AlertDescription>
            </Alert>
          )}

          <div className="flex items-center justify-between gap-2 border-t border-border pt-2">
            <Label
              htmlFor={milestonesSwitchId}
              className="cursor-pointer text-xs font-medium text-foreground"
            >
              {t('calendar.sync.milestonesLabel')}
            </Label>
            <Switch
              id={milestonesSwitchId}
              data-testid="calendar-sync-milestones-switch"
              checked={includeMilestones}
              disabled={controlsDisabled}
              onCheckedChange={(checked) => handleToggle('includeMilestones', checked)}
            />
          </div>

          <div className="flex items-center justify-between gap-2">
            <Label
              htmlFor={tasksSwitchId}
              className="cursor-pointer text-xs font-medium text-foreground"
            >
              {t('calendar.sync.tasksLabel')}
            </Label>
            <Switch
              id={tasksSwitchId}
              data-testid="calendar-sync-tasks-switch"
              checked={includeTasks}
              disabled={controlsDisabled}
              onCheckedChange={(checked) => handleToggle('includeTasks', checked)}
            />
          </div>

          {!includeMilestones && !includeTasks && (
            <p className="text-xs text-muted-foreground" data-testid="calendar-sync-empty-filter-hint">
              {t('calendar.sync.includeAtLeastOne')}
            </p>
          )}
        </div>

        {mutationError !== null && mutationError !== undefined && (
          <ErrorText>{errorMessage(mutationError)}</ErrorText>
        )}

        {!live && (
          <Button
            type="button"
            size="sm"
            disabled={controlsDisabled || (!includeMilestones && !includeTasks)}
            data-testid="calendar-sync-create-btn"
            onClick={() =>
              upsertMutation.mutate({
                privacyMasked,
                includeMilestones,
                includeTasks,
              })
            }
            className="min-h-11 w-full gap-1.5 text-xs md:min-h-8"
          >
            <ProjectIcon name="link" className="size-3.5" />
            <span>
              {upsertMutation.isPending ? t('calendar.sync.creatingLink') : t('calendar.sync.createLink')}
            </span>
          </Button>
        )}

        {webcalUrl && httpsUrl && (
          <div
            className="space-y-2.5 rounded-lg border border-primary/40 bg-primary/5 p-2.5"
            data-testid="calendar-sync-links"
          >
            <p className="text-xs font-medium text-foreground">{t('calendar.sync.onceHint')}</p>

            <div className="space-y-1.5">
              <div className="flex items-center gap-1.5">
                <Input
                  readOnly
                  value={webcalUrl}
                  aria-label={t('calendar.sync.webcalUrlLabel')}
                  data-testid="calendar-sync-webcal-input"
                  onFocus={(e) => e.target.select()}
                  className="h-11 font-mono text-xs md:h-8"
                />
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="calendar-sync-copy-webcal"
                  onClick={() => void handleCopy(webcalUrl, 'webcal')}
                  className="min-h-11 shrink-0 text-xs md:min-h-8"
                >
                  {copiedMode === 'webcal' ? t('calendar.sync.copied') : t('calendar.sync.copyWebcal')}
                </Button>
              </div>
              <a
                href={webcalUrl}
                data-testid="calendar-sync-webcal-open"
                className="inline-flex min-h-11 w-full items-center justify-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none md:min-h-8"
              >
                <ProjectIcon name="calendar" className="size-3.5" />
                <span>{t('calendar.sync.webcalOpen')}</span>
              </a>
            </div>

            <div className="flex items-center gap-1.5 border-t border-border pt-2">
              <Input
                readOnly
                value={httpsUrl}
                aria-label={t('calendar.sync.httpsUrlLabel')}
                data-testid="calendar-sync-https-input"
                onFocus={(e) => e.target.select()}
                className="h-11 font-mono text-xs md:h-8"
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="calendar-sync-copy-https"
                onClick={() => void handleCopy(httpsUrl, 'https')}
                className="min-h-11 shrink-0 text-xs md:min-h-8"
              >
                {copiedMode === 'https' ? t('calendar.sync.copied') : t('calendar.sync.copyHttps')}
              </Button>
            </div>
          </div>
        )}

        {live && !madeToken && (
          <p className="text-xs text-muted-foreground" data-testid="calendar-sync-existing-hint">
            {t('calendar.sync.rotateNeedNewHint')}
          </p>
        )}

        {live && confirmAction === null && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={controlsDisabled}
              data-testid="calendar-sync-rotate-btn"
              onClick={() => setConfirmAction('rotate')}
              className="min-h-11 flex-1 gap-1.5 text-xs md:min-h-8"
            >
              <ProjectIcon name="repeat" className="size-3.5" />
              <span>{t('calendar.sync.rotateBtn')}</span>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={controlsDisabled}
              data-testid="calendar-sync-revoke-btn"
              onClick={() => setConfirmAction('revoke')}
              className="min-h-11 flex-1 gap-1.5 text-xs text-destructive hover:bg-destructive/10 md:min-h-8"
            >
              <ProjectIcon name="trash" className="size-3.5" />
              <span>{t('calendar.sync.revokeBtn')}</span>
            </Button>
          </div>
        )}

        {live && confirmAction !== null && (
          <div
            className="space-y-2 rounded-md border border-destructive/40 bg-destructive/5 p-2.5"
            data-testid="calendar-sync-confirm-box"
          >
            <p className="text-xs font-semibold text-foreground">
              {confirmAction === 'rotate'
                ? t('calendar.sync.rotateConfirmTitle')
                : t('calendar.sync.revokeConfirmTitle')}
            </p>
            <p className="text-xs text-muted-foreground">
              {confirmAction === 'rotate'
                ? t('calendar.sync.rotateConfirmBody')
                : t('calendar.sync.revokeConfirmBody')}
            </p>
            <div className="flex items-center justify-end gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={busy}
                data-testid="calendar-sync-cancel-confirm-btn"
                onClick={() => setConfirmAction(null)}
                className="min-h-11 px-2.5 text-xs md:min-h-8"
              >
                {t('calendar.sync.cancelAction')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={confirmAction === 'revoke' ? 'destructive' : 'default'}
                disabled={busy}
                data-testid="calendar-sync-confirm-btn"
                onClick={() => {
                  if (confirmAction === 'rotate') {
                    rotateMutation.mutate({
                      privacyMasked,
                      includeMilestones,
                      includeTasks,
                    });
                  } else {
                    revokeMutation.mutate();
                  }
                }}
                className="min-h-11 px-2.5 text-xs md:min-h-8"
              >
                {t('calendar.sync.confirmAction')}
              </Button>
            </div>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
