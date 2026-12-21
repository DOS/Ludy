// SPDX-License-Identifier: AGPL-3.0-only
// Floating Pomodoro / Focus Timer bar and distraction-free Focus Overlay for /$slug/my-work (Wave 17C Slice 1, #8349, #8339).
import { useEffect, useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Switch } from '@ludy/ui/components/switch';
import {
  FOCUS_CUSTOM_MAX_MINUTES,
  FOCUS_CUSTOM_MIN_MINUTES,
  FOCUS_DURATION_PRESET_MINUTES,
  formatFocusCountdown,
  type MyWorkFocusMode,
  type MyWorkFocusSession,
} from '../../lib/my-work-focus-timer.ts';
import { useSuppressVyDock } from '../../lib/vy-floating-dock.ts';

export interface MyWorkFocusBarProps {
  session: MyWorkFocusSession;
  remainingSeconds: number;
  overlayOpen: boolean;
  onOverlayOpenChange: (open: boolean) => void;
  onToggleRunning: () => void;
  onReset: () => void;
  onSkipPhase: () => void;
  onSelectFocusMinutes: (minutes: number) => void;
  onSelectBreakMode: (mode: 'short_break' | 'long_break') => void;
  canCompleteTarget?: boolean | undefined;
  completePending?: boolean | undefined;
  onCompleteTarget?: (() => void) | undefined;
  canSyncProjectTime?: boolean | undefined;
  syncPending?: boolean | undefined;
  onToggleSyncProjectTime?: ((enabled: boolean) => void) | undefined;
  onClose: () => void;
}

function PauseGlyph() {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.75} aria-hidden="true" className="size-3.5 shrink-0">
      <path d="M5.5 3.5v9M10.5 3.5v9" strokeLinecap="round" />
    </svg>
  );
}

function ExpandGlyph() {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true" className="size-3.5 shrink-0">
      <path d="M9.5 2.5h4v4M13.5 2.5L9 7M6.5 13.5h-4v-4M2.5 13.5L7 9" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function SkipGlyph() {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden="true" className="size-3.5 shrink-0">
      <path d="M3.5 3.5l5.5 4.5-5.5 4.5v-9zM12 3.5v9" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function phaseBadgeVariant(mode: MyWorkFocusMode): 'brand' | 'secondary' | 'outline' {
  if (mode === 'focus') return 'brand';
  if (mode === 'short_break') return 'secondary';
  return 'outline';
}

function phaseLabelKey(mode: MyWorkFocusMode): 'focus.phaseFocus' | 'focus.phaseShortBreak' | 'focus.phaseLongBreak' {
  if (mode === 'focus') return 'focus.phaseFocus';
  if (mode === 'short_break') return 'focus.phaseShortBreak';
  return 'focus.phaseLongBreak';
}

/** Pure overlay body exported for SSR unit testing alongside the Dialog wrapper. */
export function MyWorkFocusOverlayBody({
  session,
  remainingSeconds,
  onToggleRunning,
  onReset,
  onSkipPhase,
  onSelectFocusMinutes,
  onSelectBreakMode,
  canCompleteTarget = false,
  completePending = false,
  onCompleteTarget,
  canSyncProjectTime = false,
  syncPending = false,
  onToggleSyncProjectTime,
}: Omit<MyWorkFocusBarProps, 'overlayOpen' | 'onOverlayOpenChange' | 'onClose'>) {
  const t = useTranslations('myWork');
  const syncSwitchId = useId();
  const customInputId = useId();
  const currentFocusMinutes =
    session.mode === 'focus' ? Math.max(FOCUS_CUSTOM_MIN_MINUTES, Math.round(session.durationSeconds / 60)) : 25;
  const [customMinutesText, setCustomMinutesText] = useState(() => String(currentFocusMinutes));

  useEffect(() => {
    if (session.mode === 'focus') {
      setCustomMinutesText(String(Math.round(session.durationSeconds / 60)));
    }
  }, [session.mode, session.durationSeconds]);

  const countdown = formatFocusCountdown(remainingSeconds);

  const handleCustomSubmit = (e: FormEvent) => {
    e.preventDefault();
    const parsed = Number.parseInt(customMinutesText, 10);
    if (!Number.isFinite(parsed)) return;
    const clamped = Math.min(FOCUS_CUSTOM_MAX_MINUTES, Math.max(FOCUS_CUSTOM_MIN_MINUTES, parsed));
    setCustomMinutesText(String(clamped));
    onSelectFocusMinutes(clamped);
  };

  return (
    <div className="space-y-5" data-testid="my-work-focus-overlay-body">
      <div className="flex flex-col items-center gap-3 rounded-xl border border-border bg-muted/25 px-4 py-6 text-center">
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Badge variant={phaseBadgeVariant(session.mode)} data-testid="my-work-focus-overlay-phase">
            {t(phaseLabelKey(session.mode))}
          </Badge>
          <span className="text-xs text-subtle-foreground tabular-nums" data-testid="my-work-focus-completed-count">
            {t('focus.completedCount', { count: String(session.completedPomodoros) })}
          </span>
        </div>
        <p
          className="font-mono text-5xl font-semibold tracking-tight text-foreground tabular-nums"
          aria-live="off"
          data-testid="my-work-focus-overlay-countdown"
        >
          {countdown}
        </p>
        <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
          <Button
            type="button"
            variant={session.running ? 'secondary' : 'default'}
            size="sm"
            onClick={onToggleRunning}
            className="gap-1.5 max-md:min-h-11"
            data-testid="my-work-focus-overlay-toggle-btn"
          >
            {session.running ? <PauseGlyph /> : <ProjectIcon name="play" className="size-3.5" />}
            <span>{session.running ? t('focus.pause') : t('focus.resume')}</span>
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onReset}
            className="gap-1.5 max-md:min-h-11"
            data-testid="my-work-focus-overlay-reset-btn"
          >
            <ProjectIcon name="repeat" className="size-3.5" />
            <span>{t('focus.reset')}</span>
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={onSkipPhase}
            className="gap-1.5 max-md:min-h-11"
            data-testid="my-work-focus-overlay-skip-btn"
          >
            <SkipGlyph />
            <span>{session.mode === 'focus' ? t('focus.skipToBreak') : t('focus.skipToFocus')}</span>
          </Button>
          {canCompleteTarget && onCompleteTarget && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              loading={completePending}
              disabled={completePending}
              onClick={onCompleteTarget}
              className="gap-1.5 max-md:min-h-11"
              data-testid="my-work-focus-overlay-complete-btn"
            >
              <ProjectIcon name="check" className="size-3.5" />
              <span>{session.targetKind === 'todo' ? t('focus.completeTodo') : t('focus.openTask')}</span>
            </Button>
          )}
        </div>
      </div>

      <div className="space-y-2.5">
        <p className="text-xs font-medium text-muted-foreground">{t('focus.durationHeading')}</p>
        <div className="flex flex-wrap items-center gap-2">
          {FOCUS_DURATION_PRESET_MINUTES.map((minutes) => {
            const active = session.mode === 'focus' && session.durationSeconds === minutes * 60;
            return (
              <Button
                key={minutes}
                type="button"
                size="sm"
                variant={active ? 'secondary' : 'outline'}
                aria-pressed={active}
                onClick={() => onSelectFocusMinutes(minutes)}
                className="tabular-nums max-md:min-h-11"
                data-testid={`my-work-focus-preset-${minutes}`}
              >
                {t('focus.presetMinutes', { minutes: String(minutes) })}
              </Button>
            );
          })}
          <form onSubmit={handleCustomSubmit} className="flex items-center gap-1.5">
            <Label htmlFor={customInputId} className="sr-only">
              {t('focus.customMinutesLabel')}
            </Label>
            <Input
              id={customInputId}
              type="number"
              min={FOCUS_CUSTOM_MIN_MINUTES}
              max={FOCUS_CUSTOM_MAX_MINUTES}
              value={customMinutesText}
              onChange={(e) => setCustomMinutesText(e.target.value)}
              aria-label={t('focus.customMinutesLabel')}
              className="h-8 w-20 text-xs tabular-nums max-md:min-h-11"
              data-testid="my-work-focus-custom-minutes"
            />
            <Button
              type="submit"
              size="sm"
              variant="outline"
              className="max-md:min-h-11"
              data-testid="my-work-focus-custom-apply"
            >
              {t('focus.customMinutesApply')}
            </Button>
          </form>
        </div>
      </div>

      <div className="space-y-2">
        <p className="text-xs font-medium text-muted-foreground">{t('focus.breakHeading')}</p>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant={session.mode === 'short_break' ? 'secondary' : 'outline'}
            aria-pressed={session.mode === 'short_break'}
            onClick={() => onSelectBreakMode('short_break')}
            className="max-md:min-h-11"
            data-testid="my-work-focus-short-break-btn"
          >
            {t('focus.shortBreakButton')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant={session.mode === 'long_break' ? 'secondary' : 'outline'}
            aria-pressed={session.mode === 'long_break'}
            onClick={() => onSelectBreakMode('long_break')}
            className="max-md:min-h-11"
            data-testid="my-work-focus-long-break-btn"
          >
            {t('focus.longBreakButton')}
          </Button>
        </div>
      </div>

      {session.projectId !== null && (
        <div className="space-y-2 rounded-lg border border-border bg-muted/20 p-3">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0 space-y-0.5">
              <Label htmlFor={syncSwitchId} className="text-xs font-medium text-foreground">
                {t('focus.syncProjectTimeLabel')}
              </Label>
              <p className="text-xs text-subtle-foreground">
                {canSyncProjectTime ? t('focus.syncProjectTimeHint') : t('focus.syncProjectTimeReadOnly')}
              </p>
            </div>
            <Switch
              id={syncSwitchId}
              checked={session.syncProjectTime}
              disabled={!canSyncProjectTime || syncPending}
              onCheckedChange={(checked) => onToggleSyncProjectTime?.(checked)}
              data-testid="my-work-focus-sync-time"
            />
          </div>
          {session.activeTimeEntryId !== null && (
            <Badge variant="secondary" className="gap-1.5" data-testid="my-work-focus-sync-active">
              <ProjectIcon name="clock" className="size-3" />
              <span>{t('focus.syncProjectTimeActive')}</span>
            </Badge>
          )}
        </div>
      )}
    </div>
  );
}

export function MyWorkFocusBar({
  session,
  remainingSeconds,
  overlayOpen,
  onOverlayOpenChange,
  onToggleRunning,
  onReset,
  onSkipPhase,
  onSelectFocusMinutes,
  onSelectBreakMode,
  canCompleteTarget = false,
  completePending = false,
  onCompleteTarget,
  canSyncProjectTime = false,
  syncPending = false,
  onToggleSyncProjectTime,
  onClose,
}: MyWorkFocusBarProps) {
  const t = useTranslations('myWork');
  const common = useTranslations('common');
  useSuppressVyDock(true);
  const countdown = formatFocusCountdown(remainingSeconds);

  return (
    <>
      <section
        aria-label={t('focus.barRegionLabel')}
        data-testid="my-work-focus-bar"
        className="fixed right-4 bottom-4 left-4 z-40 rounded-xl border border-border bg-popover/95 p-3 text-popover-foreground shadow-sm backdrop-blur-sm sm:left-auto sm:w-[27rem] sm:max-w-[calc(100vw-2rem)]"
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant={phaseBadgeVariant(session.mode)} data-testid="my-work-focus-phase">
                {t(phaseLabelKey(session.mode))}
              </Badge>
              {session.activeTimeEntryId !== null && (
                <Badge variant="outline" className="gap-1" data-testid="my-work-focus-bar-sync-active">
                  <ProjectIcon name="clock" className="size-3" />
                  <span>{t('focus.syncProjectTimeActive')}</span>
                </Badge>
              )}
            </div>
            <p className="truncate text-sm font-medium text-foreground" data-testid="my-work-focus-title">
              {session.title}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={t('focus.expandOverlay')}
              onClick={() => onOverlayOpenChange(true)}
              className="text-muted-foreground hover:text-foreground max-md:min-h-11 max-md:min-w-11"
              data-testid="my-work-focus-expand-btn"
            >
              <ExpandGlyph />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={t('focus.close')}
              onClick={onClose}
              className="text-muted-foreground hover:text-foreground max-md:min-h-11 max-md:min-w-11"
              data-testid="my-work-focus-close-btn"
            >
              <ProjectIcon name="remove" className="size-3.5" />
            </Button>
          </div>
        </div>

        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2.5">
          <span
            className="font-mono text-xl font-semibold tracking-tight text-foreground tabular-nums"
            data-testid="my-work-focus-countdown"
          >
            {countdown}
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              variant={session.running ? 'secondary' : 'default'}
              onClick={onToggleRunning}
              className="gap-1 max-md:min-h-11"
              data-testid="my-work-focus-toggle-btn"
            >
              {session.running ? <PauseGlyph /> : <ProjectIcon name="play" className="size-3.5" />}
              <span>{session.running ? t('focus.pause') : t('focus.resume')}</span>
            </Button>
            <Button
              type="button"
              size="icon-xs"
              variant="outline"
              aria-label={t('focus.reset')}
              onClick={onReset}
              className="max-md:min-h-11 max-md:min-w-11"
              data-testid="my-work-focus-reset-btn"
            >
              <ProjectIcon name="repeat" className="size-3.5" />
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={onSkipPhase}
              className="gap-1 max-md:min-h-11"
              data-testid="my-work-focus-skip-btn"
            >
              <SkipGlyph />
              <span>{session.mode === 'focus' ? t('focus.skipToBreak') : t('focus.skipToFocus')}</span>
            </Button>
            {canCompleteTarget && onCompleteTarget && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                loading={completePending}
                disabled={completePending}
                onClick={onCompleteTarget}
                className="gap-1 max-md:min-h-11"
                data-testid="my-work-focus-complete-btn"
              >
                <ProjectIcon name="check" className="size-3.5" />
                <span>{session.targetKind === 'todo' ? t('focus.completeTodo') : t('focus.openTask')}</span>
              </Button>
            )}
          </div>
        </div>
      </section>

      <Dialog open={overlayOpen} onOpenChange={onOverlayOpenChange}>
        <DialogContent
          closeLabel={common('close')}
          className="max-h-[90vh] overflow-y-auto sm:max-w-lg"
          data-testid="my-work-focus-overlay"
        >
          <DialogHeader>
            <DialogTitle className="truncate">{session.title}</DialogTitle>
            <DialogDescription>{t('focus.overlaySubtitle')}</DialogDescription>
          </DialogHeader>
          <MyWorkFocusOverlayBody
            session={session}
            remainingSeconds={remainingSeconds}
            onToggleRunning={onToggleRunning}
            onReset={onReset}
            onSkipPhase={onSkipPhase}
            onSelectFocusMinutes={onSelectFocusMinutes}
            onSelectBreakMode={onSelectBreakMode}
            canCompleteTarget={canCompleteTarget}
            completePending={completePending}
            onCompleteTarget={onCompleteTarget}
            canSyncProjectTime={canSyncProjectTime}
            syncPending={syncPending}
            onToggleSyncProjectTime={onToggleSyncProjectTime}
          />
        </DialogContent>
      </Dialog>
    </>
  );
}
