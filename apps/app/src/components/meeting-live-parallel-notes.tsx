// SPDX-License-Identifier: AGPL-3.0-only
// Granola-style Live Parallel Notes UI components (#12746):
// - useLiveTemplatePlaybookSync: shared single-flight controller for live template & 4E-2 playbook switching
//   (meetings.setTemplate) across both LiveScratchpad header switcher and MeetingRecordPlaybookChecklist,
//   with stale-scope/epoch guard, meetings.get cache invalidation, full rollback (including ticked cues),
//   and sign-out eviction.
// - MeetingLiveParallelNotesHeader: instant live template/playbook switcher + 1-click non-destructive heading insertion.
// - MeetingLiveNotesToolbar: 44px quick formatting toolbar (- [ ] , - , ## ).
// - MeetingLiveAutoSaveStatus: deterministic auto-save status pill with 1-click Retry on error.
// - MeetingLiveHandoffFooter: AI-off-safe stop-to-summary handoff indicator.
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  MEETING_SUMMARY_TEMPLATES,
  type BuiltInSummaryTemplate,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import {
  buildLiveSwitcherValue,
  clearLiveRecordingTemplateState,
  confirmLiveRecordingTemplateState,
  formatAutoSaveClock,
  getLiveParallelNotesCopy,
  getLiveRecordingTemplateState,
  isLiveRecordingTemplatePending,
  parseLiveSwitcherValue,
  resolveActiveStructureLabel,
  resolveLiveParallelNotesLocale,
  resolveTargetHeadings,
  rollbackLiveRecordingTemplateState,
  setLiveRecordingTemplateState,
  subscribeLiveRecordingTemplateState,
  type AutoSaveStatusKind,
  type LiveSwitcherSelection,
  type QuickFormatAction,
} from '../lib/meeting-live-parallel-notes.ts';
import {
  buildMeetingPlaybooksStorageKey,
  getBuiltInPlaybooks,
  getLiveRecordingPlaybookState,
  readCustomMeetingPlaybooks,
  setLiveRecordingPlaybookState,
  subscribeMeetingPlaybooksSignOut,
  type MeetingPlaybook,
} from '../lib/meeting-playbooks.ts';
import { ErrorText } from './ui.tsx';

export interface LiveTemplatePlaybookCommit {
  readonly summaryTemplate: BuiltInSummaryTemplate;
  readonly selectedPlaybookId: string;
  readonly tickedCues?: ReadonlySet<number> | undefined;
}

export interface LiveTemplatePlaybookSyncController {
  readonly builtInPlaybooks: readonly MeetingPlaybook[];
  readonly customPlaybooks: readonly MeetingPlaybook[];
  readonly allPlaybooks: readonly MeetingPlaybook[];
  readonly activePlaybook: MeetingPlaybook | null;
  readonly isSwitching: boolean;
  readonly switchError: string | null;
  readonly switchStatus: string;
  readonly switchBySwitcherValue: (rawValue: string) => void;
  readonly switchByPlaybookId: (nextPlaybookId: string) => void;
}

export interface UseLiveTemplatePlaybookSyncParams {
  readonly orgSlug: string;
  readonly userId: string | null;
  readonly meetingId: string | null;
  readonly summaryTemplate: BuiltInSummaryTemplate;
  readonly selectedPlaybookId: string;
  readonly tickedPlaybookCues: ReadonlySet<number>;
  readonly serverIsCustomTemplate?: boolean | undefined;
  readonly onCommitSelection: (next: LiveTemplatePlaybookCommit) => void;
}

/**
 * Shared single-flight controller for live template & 4E-2 playbook switching during recording.
 * Routes both `MeetingLiveParallelNotesHeader` and `MeetingRecordPlaybookChecklist` through one lock,
 * one `meetings.setTemplate` RPC path, stale-scope/epoch guard, cache invalidation, and clean rollback.
 */
export function useLiveTemplatePlaybookSync({
  orgSlug,
  userId,
  meetingId,
  summaryTemplate,
  selectedPlaybookId,
  tickedPlaybookCues,
  serverIsCustomTemplate = false,
  onCommitSelection,
}: UseLiveTemplatePlaybookSyncParams): LiveTemplatePlaybookSyncController {
  const locale = resolveLiveParallelNotesLocale(useLocale());
  const copy = getLiveParallelNotesCopy(locale);

  const storageKey = useMemo(() => buildMeetingPlaybooksStorageKey(orgSlug, userId), [orgSlug, userId]);
  const refreshKey = `${storageKey ?? ''}:${meetingId ?? ''}:${selectedPlaybookId}`;
  const [trackedRefreshKey, setTrackedRefreshKey] = useState<string>(refreshKey);
  const [customPlaybooks, setCustomPlaybooks] = useState<readonly MeetingPlaybook[]>(() =>
    storageKey !== null ? readCustomMeetingPlaybooks(orgSlug, userId) : [],
  );

  if (trackedRefreshKey !== refreshKey) {
    setTrackedRefreshKey(refreshKey);
    setCustomPlaybooks(storageKey !== null ? readCustomMeetingPlaybooks(orgSlug, userId) : []);
  }

  useEffect(() => {
    if (storageKey === null || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== storageKey) return;
      setCustomPlaybooks(readCustomMeetingPlaybooks(orgSlug, userId));
    };
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener('storage', onStorage);
    };
  }, [orgSlug, storageKey, userId]);

  useEffect(() => {
    if (meetingId === null) {
      setRemotePending(false);
      return;
    }
    setRemotePending(isLiveRecordingTemplatePending(orgSlug, userId, meetingId));
    return subscribeLiveRecordingTemplateState(() => {
      setRemotePending(isLiveRecordingTemplatePending(orgSlug, userId, meetingId));
      if (inFlightRef.current) return;
      const storedTemplate = getLiveRecordingTemplateState(orgSlug, userId, meetingId);
      if (storedTemplate === null) return;
      const storedPlaybook = getLiveRecordingPlaybookState(orgSlug, userId, meetingId);
      const nextPlaybookId = storedPlaybook?.playbookId ?? '';
      const cur = latestStateRef.current;
      if (cur.summaryTemplate === storedTemplate && cur.selectedPlaybookId === nextPlaybookId) {
        return;
      }
      onCommitRef.current({
        summaryTemplate: storedTemplate,
        selectedPlaybookId: nextPlaybookId,
        tickedCues: storedPlaybook?.tickedCues ?? new Set<number>(),
      });
    });
  }, [meetingId, orgSlug, userId]);

  const scopeKey = `${orgSlug}:${userId ?? ''}:${meetingId ?? ''}`;
  const mountedRef = useRef(true);
  const activeScopeRef = useRef(scopeKey);
  activeScopeRef.current = scopeKey;
  const activeOrgRef = useRef(orgSlug);
  activeOrgRef.current = orgSlug;
  const scopeEpochRef = useRef(0);
  const inFlightRef = useRef(false);
  const prevScopeRef = useRef(scopeKey);

  const [isSwitching, setIsSwitching] = useState(false);
  const [remotePending, setRemotePending] = useState<boolean>(
    () => meetingId !== null && isLiveRecordingTemplatePending(orgSlug, userId, meetingId),
  );
  const [switchError, setSwitchError] = useState<string | null>(null);
  const [switchStatus, setSwitchStatus] = useState<string>('');

  const onCommitRef = useRef(onCommitSelection);
  onCommitRef.current = onCommitSelection;
  const latestStateRef = useRef({ summaryTemplate, selectedPlaybookId, tickedPlaybookCues });
  latestStateRef.current = { summaryTemplate, selectedPlaybookId, tickedPlaybookCues };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      scopeEpochRef.current += 1;
      inFlightRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (prevScopeRef.current === scopeKey) return;
    prevScopeRef.current = scopeKey;
    scopeEpochRef.current += 1;
    inFlightRef.current = false;
    setIsSwitching(false);
    setRemotePending(meetingId !== null && isLiveRecordingTemplatePending(orgSlug, userId, meetingId));
    setSwitchError(null);
    setSwitchStatus('');
  }, [meetingId, orgSlug, scopeKey, userId]);

  useEffect(
    () =>
      subscribeMeetingPlaybooksSignOut(
        () => {
          scopeEpochRef.current += 1;
          inFlightRef.current = false;
          clearLiveRecordingTemplateState();
          setIsSwitching(false);
          setSwitchError(null);
          setSwitchStatus('');
          setCustomPlaybooks([]);
          const cur = latestStateRef.current;
          if (cur.selectedPlaybookId !== '') {
            onCommitRef.current({
              summaryTemplate: cur.summaryTemplate,
              selectedPlaybookId: '',
              tickedCues: new Set<number>(),
            });
          }
        },
        {
          loadSubscriber: () =>
            import('../lib/ceremony-boot.ts').then((mod) => mod.subscribeCeremonySignedOut),
        },
      ),
    [],
  );

  const builtInPlaybooks = useMemo(() => getBuiltInPlaybooks(locale), [locale]);
  const allPlaybooks = useMemo(
    () => [...builtInPlaybooks, ...customPlaybooks],
    [builtInPlaybooks, customPlaybooks],
  );
  const activePlaybook = useMemo(
    () => (selectedPlaybookId !== '' ? (allPlaybooks.find((pb) => pb.id === selectedPlaybookId) ?? null) : null),
    [allPlaybooks, selectedPlaybookId],
  );

  const runSwitch = (selection: LiveSwitcherSelection) => {
    if (meetingId === null || inFlightRef.current || isLiveRecordingTemplatePending(orgSlug, userId, meetingId)) return;

    const nextTemplate = selection.template;
    const nextPlaybookId = selection.playbook ? selection.playbook.id : '';
    const cur = latestStateRef.current;
    const previous = {
      summaryTemplate: cur.summaryTemplate,
      selectedPlaybookId: cur.selectedPlaybookId,
      tickedCues: new Set(cur.tickedPlaybookCues),
    };
    if (
      !serverIsCustomTemplate &&
      nextTemplate === previous.summaryTemplate &&
      nextPlaybookId === previous.selectedPlaybookId
    ) {
      return;
    }

    const requestScope = scopeKey;
    const requestOrgSlug = orgSlug;
    const requestUserId = userId;
    const requestMeetingId = meetingId;
    const requestEpoch = scopeEpochRef.current;
    const requestCacheEpoch = getCacheEpoch(queryClient);
    const previousLivePlaybook = getLiveRecordingPlaybookState(requestOrgSlug, requestUserId, requestMeetingId);
    const previousCues =
      previousLivePlaybook?.playbookId === previous.selectedPlaybookId && previousLivePlaybook.tickedCues.size > 0
        ? new Set(previousLivePlaybook.tickedCues)
        : previous.tickedCues;
    const nextLabel = resolveActiveStructureLabel({
      summaryTemplate: nextTemplate,
      activePlaybook: selection.playbook,
      locale,
    });

    inFlightRef.current = true;
    setIsSwitching(true);
    setSwitchError(null);
    setSwitchStatus(copy.switcherUpdating);

    // Sync local recording state and live template/playbook persistence optimistically; roll back cleanly on failure.
    const emptyCues = new Set<number>();
    onCommitRef.current({
      summaryTemplate: nextTemplate,
      selectedPlaybookId: nextPlaybookId,
      tickedCues: emptyCues,
    });
    const optimisticToken = setLiveRecordingTemplateState(
      requestOrgSlug,
      requestUserId,
      requestMeetingId,
      nextTemplate,
      { pending: true },
    );
    setLiveRecordingPlaybookState(
      requestOrgSlug,
      requestUserId,
      requestMeetingId,
      nextPlaybookId === '' ? null : { playbookId: nextPlaybookId, tickedCues: emptyCues },
    );

    void (async () => {
      try {
        await orpc.meetings.setTemplate.call({
          meetingId: requestMeetingId,
          summaryTemplate: nextTemplate,
        });
        const meetingQueryKey = orpc.meetings.get.queryKey({ input: { meetingId: requestMeetingId } });
        if (activeOrgRef.current === requestOrgSlug && getCacheEpoch(queryClient) === requestCacheEpoch) {
          // Cancel any older in-flight meetings.get read and patch cached summaryTemplate before clearing pending
          // so remounting or refetching never reverts a confirmed switch or wipes the selected playbook.
          await queryClient.cancelQueries({ queryKey: meetingQueryKey });
          if (activeOrgRef.current === requestOrgSlug && getCacheEpoch(queryClient) === requestCacheEpoch) {
            queryClient.setQueryData(meetingQueryKey, (prev: Record<string, unknown> | undefined) =>
              prev && typeof prev === 'object' ? { ...prev, summaryTemplate: nextTemplate } : prev,
            );
            confirmLiveRecordingTemplateState(requestOrgSlug, requestUserId, requestMeetingId, optimisticToken);
            void queryClient.invalidateQueries({
              queryKey: orpc.meetings.get.key({ input: { meetingId: requestMeetingId } }),
            });
          } else {
            // Token guard ensures we only clear our own pending entry even if cache epoch changed (e.g. org switch).
            confirmLiveRecordingTemplateState(requestOrgSlug, requestUserId, requestMeetingId, optimisticToken);
          }
        } else {
          // Always settle our own optimistic entry by token so returning from another org never leaves isSwitching stuck.
          confirmLiveRecordingTemplateState(requestOrgSlug, requestUserId, requestMeetingId, optimisticToken);
        }
        if (!mountedRef.current || activeScopeRef.current !== requestScope || scopeEpochRef.current !== requestEpoch) {
          return;
        }
        setSwitchStatus(copy.switcherSwitched(nextLabel));
      } catch (err) {
        // Always roll back both module-level template and playbook persistence atomically by token BEFORE notifying
        // subscribers (even across unmount or temporary org switches; sign-out clears the entry so token mismatch no-ops).
        rollbackLiveRecordingTemplateState(
          requestOrgSlug,
          requestUserId,
          requestMeetingId,
          optimisticToken,
          previous.summaryTemplate,
          () => {
            const currentStoredPlaybookId =
              getLiveRecordingPlaybookState(requestOrgSlug, requestUserId, requestMeetingId)?.playbookId ?? '';
            if (currentStoredPlaybookId === nextPlaybookId) {
              setLiveRecordingPlaybookState(
                requestOrgSlug,
                requestUserId,
                requestMeetingId,
                previous.selectedPlaybookId === ''
                  ? null
                  : { playbookId: previous.selectedPlaybookId, tickedCues: previousCues },
              );
            }
          },
        );
        if (!mountedRef.current || activeScopeRef.current !== requestScope || scopeEpochRef.current !== requestEpoch) {
          return;
        }
        onCommitRef.current({
          summaryTemplate: previous.summaryTemplate,
          selectedPlaybookId: previous.selectedPlaybookId,
          tickedCues: previousCues,
        });
        setSwitchStatus('');
        setSwitchError(`${copy.switcherFailedPrefix} ${errorMessage(err)}`);
      } finally {
        if (activeScopeRef.current === requestScope && scopeEpochRef.current === requestEpoch) {
          inFlightRef.current = false;
          if (mountedRef.current) setIsSwitching(false);
        }
      }
    })();
  };

  const switchBySwitcherValue = (rawValue: string) => {
    if (inFlightRef.current) return;
    const parsed = parseLiveSwitcherValue(rawValue, allPlaybooks);
    if (parsed === null) return;
    runSwitch(parsed);
  };

  const switchByPlaybookId = (nextPlaybookId: string) => {
    if (inFlightRef.current) return;
    if (nextPlaybookId === '') {
      const cur = latestStateRef.current;
      if (cur.selectedPlaybookId === '') return;
      const emptyCues = new Set<number>();
      onCommitRef.current({
        summaryTemplate: cur.summaryTemplate,
        selectedPlaybookId: '',
        tickedCues: emptyCues,
      });
      if (meetingId !== null) {
        setLiveRecordingPlaybookState(orgSlug, userId, meetingId, null);
      }
      setSwitchError(null);
      setSwitchStatus('');
      return;
    }
    let found = allPlaybooks.find((pb) => pb.id === nextPlaybookId) ?? null;
    if (found === null && storageKey !== null) {
      const freshCustom = readCustomMeetingPlaybooks(orgSlug, userId);
      setCustomPlaybooks(freshCustom);
      found = freshCustom.find((pb) => pb.id === nextPlaybookId) ?? null;
    }
    if (found === null) return;
    runSwitch({
      kind: 'playbook',
      template: found.baseTemplate,
      playbook: found,
    });
  };

  return {
    builtInPlaybooks,
    customPlaybooks,
    allPlaybooks,
    activePlaybook,
    isSwitching: isSwitching || remotePending,
    switchError,
    switchStatus,
    switchBySwitcherValue,
    switchByPlaybookId,
  };
}

export interface MeetingLiveParallelNotesHeaderProps {
  readonly summaryTemplate: BuiltInSummaryTemplate;
  readonly selectedPlaybookId: string;
  readonly isServerCustomTemplate?: boolean | undefined;
  readonly sync: LiveTemplatePlaybookSyncController;
  readonly onBeforeSwitch?: (() => void) | undefined;
  readonly onInsertHeadings: (headings: readonly string[], activeLabel: string) => void;
  readonly insertAnnouncement?: { readonly kind: 'status' | 'error'; readonly text: string } | null | undefined;
}

export function MeetingLiveParallelNotesHeader({
  summaryTemplate,
  selectedPlaybookId,
  isServerCustomTemplate = false,
  sync,
  onBeforeSwitch,
  onInsertHeadings,
  insertAnnouncement,
}: MeetingLiveParallelNotesHeaderProps) {
  const locale = resolveLiveParallelNotesLocale(useLocale());
  const tm = useTranslations('meetings');
  const copy = getLiveParallelNotesCopy(locale);
  const selectId = useId();

  const switcherValue = isServerCustomTemplate
    ? 'custom'
    : buildLiveSwitcherValue(summaryTemplate, selectedPlaybookId, sync.allPlaybooks);
  const activeLabel = isServerCustomTemplate
    ? copy.switcherOrgCustomOption
    : resolveActiveStructureLabel({
        summaryTemplate,
        activePlaybook: sync.activePlaybook,
        locale,
      });

  const handleInsertClick = () => {
    const headings = resolveTargetHeadings({
      template: summaryTemplate,
      playbook: sync.activePlaybook,
      locale,
      resolveSectionTitle: (template, key) => tm(`templates.sections.${template}.${key}` as never),
    });
    onInsertHeadings(headings, activeLabel);
  };

  const liveAnnouncement =
    insertAnnouncement && insertAnnouncement.kind === 'status'
      ? insertAnnouncement.text
      : sync.switchStatus;

  return (
    <div className="space-y-2 pt-2" data-testid="scratchpad-parallel-header">
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-0 flex-1 space-y-1">
          <Label htmlFor={selectId} className="text-xs font-medium">
            {copy.switcherLabel}
          </Label>
          <NativeSelect
            id={selectId}
            className="w-full min-w-0 max-md:min-h-11"
            value={switcherValue}
            disabled={sync.isSwitching}
            onChange={(e) => {
              onBeforeSwitch?.();
              sync.switchBySwitcherValue(e.target.value);
            }}
            data-testid="scratchpad-template-switcher"
          >
            {isServerCustomTemplate && (
              <NativeSelectOption value="custom" disabled>
                {copy.switcherOrgCustomOption}
              </NativeSelectOption>
            )}
            {MEETING_SUMMARY_TEMPLATES.map((code) => (
              <NativeSelectOption key={`template:${code}`} value={`template:${code}`}>
                {`${copy.switcherTemplatePrefix}: ${copy.templateNames[code]}`}
              </NativeSelectOption>
            ))}
            {sync.builtInPlaybooks.map((pb) => (
              <NativeSelectOption key={`playbook:${pb.id}`} value={`playbook:${pb.id}`}>
                {`${copy.switcherBuiltInPrefix}: ${pb.title}`}
              </NativeSelectOption>
            ))}
            {sync.customPlaybooks.map((pb) => (
              <NativeSelectOption key={`playbook:${pb.id}`} value={`playbook:${pb.id}`}>
                {`${copy.switcherCustomPrefix}: ${pb.title}`}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>

        <Button
          type="button"
          size="sm"
          variant="outline"
          className="min-h-11 shrink-0"
          disabled={sync.isSwitching}
          aria-label={copy.insertHeadingsAria(activeLabel)}
          onClick={handleInsertClick}
          data-testid="scratchpad-insert-headings"
        >
          {copy.insertHeadingsButton}
        </Button>
      </div>

      <p
        role="status"
        aria-live="polite"
        className={liveAnnouncement !== '' ? 'text-xs text-muted-foreground' : 'sr-only'}
        data-testid="scratchpad-headings-status"
      >
        {liveAnnouncement}
      </p>

      {insertAnnouncement && insertAnnouncement.kind === 'error' && (
        <div data-testid="scratchpad-headings-error">
          <ErrorText>{insertAnnouncement.text}</ErrorText>
        </div>
      )}
      {sync.switchError && (
        <div data-testid="scratchpad-template-error">
          <ErrorText>{sync.switchError}</ErrorText>
        </div>
      )}
    </div>
  );
}

export interface MeetingLiveNotesToolbarProps {
  readonly onFormat: (action: QuickFormatAction) => void;
  readonly disabled?: boolean | undefined;
}

export function MeetingLiveNotesToolbar({ onFormat, disabled = false }: MeetingLiveNotesToolbarProps) {
  const locale = resolveLiveParallelNotesLocale(useLocale());
  const copy = getLiveParallelNotesCopy(locale);

  return (
    <div
      role="group"
      aria-label={copy.toolbarAriaLabel}
      className="flex flex-wrap items-center gap-2"
      data-testid="scratchpad-format-toolbar"
    >
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="min-h-11"
        disabled={disabled}
        aria-label={copy.formatTodoAria}
        onClick={() => onFormat('todo')}
        data-testid="scratchpad-format-todo"
      >
        {copy.formatTodoLabel}
      </Button>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="min-h-11"
        disabled={disabled}
        aria-label={copy.formatBulletAria}
        onClick={() => onFormat('bullet')}
        data-testid="scratchpad-format-bullet"
      >
        {copy.formatBulletLabel}
      </Button>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="min-h-11"
        disabled={disabled}
        aria-label={copy.formatHeadingAria}
        onClick={() => onFormat('heading')}
        data-testid="scratchpad-format-heading"
      >
        {copy.formatHeadingLabel}
      </Button>
    </div>
  );
}

export interface MeetingLiveAutoSaveStatusProps {
  readonly status: AutoSaveStatusKind;
  readonly lastSavedAt: string | null;
  readonly onRetry: () => void;
}

export function MeetingLiveAutoSaveStatus({
  status,
  lastSavedAt,
  onRetry,
}: MeetingLiveAutoSaveStatusProps) {
  const locale = resolveLiveParallelNotesLocale(useLocale());
  const copy = getLiveParallelNotesCopy(locale);
  const clock = status === 'saved' ? formatAutoSaveClock(lastSavedAt, locale) : null;

  const label =
    status === 'saving'
      ? copy.autoSaveSaving
      : status === 'saved'
        ? copy.autoSaveSaved(clock)
        : status === 'unsaved'
          ? copy.autoSaveUnsaved
          : status === 'error'
            ? copy.autoSaveError
            : status === 'stale'
              ? copy.autoSaveStale
              : copy.autoSaveIdle;

  const badgeVariant =
    status === 'error'
      ? 'destructive'
      : status === 'stale' || status === 'unsaved'
        ? 'warning'
        : status === 'saved'
          ? 'success'
          : status === 'saving'
            ? 'outline'
            : 'secondary';

  return (
    <div className="flex flex-wrap items-center gap-2">
      <Badge
        variant={badgeVariant}
        role="status"
        aria-live="polite"
        className="tabular-nums text-xs"
        data-status={status}
        data-testid="scratchpad-autosave-status"
      >
        {label}
      </Badge>
      {status === 'error' && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="min-h-11"
          onClick={onRetry}
          data-testid="scratchpad-autosave-retry"
        >
          {copy.autoSaveRetry}
        </Button>
      )}
    </div>
  );
}

export interface MeetingLiveHandoffFooterProps {
  readonly summaryTemplate: BuiltInSummaryTemplate;
  readonly activePlaybook: MeetingPlaybook | null;
  readonly isServerCustomTemplate?: boolean | undefined;
}

export function MeetingLiveHandoffFooter({
  summaryTemplate,
  activePlaybook,
  isServerCustomTemplate = false,
}: MeetingLiveHandoffFooterProps) {
  const locale = resolveLiveParallelNotesLocale(useLocale());
  const copy = getLiveParallelNotesCopy(locale);

  const activeLabel = isServerCustomTemplate
    ? copy.switcherOrgCustomOption
    : resolveActiveStructureLabel({
        summaryTemplate,
        activePlaybook,
        locale,
      });

  return (
    <p
      className="border-t border-border/60 pt-2 text-xs text-muted-foreground"
      data-testid="scratchpad-handoff-footer"
    >
      {copy.handoffFooter(activeLabel)}
    </p>
  );
}
