// SPDX-License-Identifier: AGPL-3.0-only
// Granola-style Live Parallel Notes UI components (#12746):
// - MeetingLiveParallelNotesHeader: instant live template & 4E-2 playbook switcher (meetings.setTemplate)
//   with single-flight lock, stale-scope/epoch guard, cache invalidation, rollback on error, and 1-click
//   non-destructive heading insertion.
// - MeetingLiveNotesToolbar: 44px quick formatting toolbar (- [ ] , - , ## ).
// - MeetingLiveAutoSaveStatus: deterministic auto-save status pill with 1-click Retry on error.
// - MeetingLiveHandoffFooter: AI-off-safe stop-to-summary handoff indicator.
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale } from 'use-intl';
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
  formatAutoSaveClock,
  getLiveParallelNotesCopy,
  parseLiveSwitcherValue,
  resolveActiveStructureLabel,
  resolveLiveParallelNotesLocale,
  resolveTargetHeadings,
  type AutoSaveStatusKind,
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

export interface MeetingLiveParallelNotesHeaderProps {
  readonly orgSlug: string;
  readonly userId: string | null;
  readonly meetingId: string;
  readonly summaryTemplate: BuiltInSummaryTemplate;
  readonly selectedPlaybookId: string;
  readonly onSyncSelection: (next: {
    readonly summaryTemplate: BuiltInSummaryTemplate;
    readonly selectedPlaybookId: string;
    readonly tickedCues?: ReadonlySet<number> | undefined;
  }) => void;
  readonly onInsertHeadings: (headings: readonly string[], activeLabel: string) => void;
  readonly insertAnnouncement?: { readonly kind: 'status' | 'error'; readonly text: string } | null | undefined;
}

export function MeetingLiveParallelNotesHeader({
  orgSlug,
  userId,
  meetingId,
  summaryTemplate,
  selectedPlaybookId,
  onSyncSelection,
  onInsertHeadings,
  insertAnnouncement,
}: MeetingLiveParallelNotesHeaderProps) {
  const locale = resolveLiveParallelNotesLocale(useLocale());
  const copy = getLiveParallelNotesCopy(locale);
  const selectId = useId();

  const storageKey = useMemo(() => buildMeetingPlaybooksStorageKey(orgSlug, userId), [orgSlug, userId]);
  const [trackedStorageKey, setTrackedStorageKey] = useState<string | null>(storageKey);
  const [customPlaybooks, setCustomPlaybooks] = useState<readonly MeetingPlaybook[]>(() =>
    storageKey !== null ? readCustomMeetingPlaybooks(orgSlug, userId) : [],
  );

  if (trackedStorageKey !== storageKey) {
    setTrackedStorageKey(storageKey);
    setCustomPlaybooks(storageKey !== null ? readCustomMeetingPlaybooks(orgSlug, userId) : []);
  }

  const scopeKey = `${orgSlug}:${userId ?? ''}:${meetingId}`;
  const mountedRef = useRef(true);
  const activeScopeRef = useRef(scopeKey);
  activeScopeRef.current = scopeKey;
  const activeOrgRef = useRef(orgSlug);
  activeOrgRef.current = orgSlug;
  const scopeEpochRef = useRef(0);
  const inFlightRef = useRef(false);
  const prevScopeRef = useRef(scopeKey);

  const [isSwitching, setIsSwitching] = useState(false);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const [switchStatus, setSwitchStatus] = useState<string>('');

  const onSyncSelectionRef = useRef(onSyncSelection);
  onSyncSelectionRef.current = onSyncSelection;
  const latestSelectionRef = useRef({ summaryTemplate, selectedPlaybookId });
  latestSelectionRef.current = { summaryTemplate, selectedPlaybookId };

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
    setSwitchError(null);
    setSwitchStatus('');
  }, [scopeKey]);

  // Clear in-memory custom playbooks immediately on sign-out, invalidate any in-flight switch, and drop stale custom selection.
  useEffect(
    () =>
      subscribeMeetingPlaybooksSignOut(
        () => {
          scopeEpochRef.current += 1;
          inFlightRef.current = false;
          setIsSwitching(false);
          setSwitchError(null);
          setSwitchStatus('');
          setCustomPlaybooks([]);
          const cur = latestSelectionRef.current;
          if (cur.selectedPlaybookId !== '') {
            onSyncSelectionRef.current({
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

  const switcherValue = buildLiveSwitcherValue(summaryTemplate, selectedPlaybookId, allPlaybooks);
  const activeLabel = resolveActiveStructureLabel({ summaryTemplate, activePlaybook, locale });

  const handleSwitcherChange = (rawValue: string) => {
    if (inFlightRef.current) return;
    const parsed = parseLiveSwitcherValue(rawValue, allPlaybooks);
    if (parsed === null) return;

    const nextTemplate = parsed.template;
    const nextPlaybookId = parsed.playbook ? parsed.playbook.id : '';
    const previous = { summaryTemplate, selectedPlaybookId };
    if (nextTemplate === previous.summaryTemplate && nextPlaybookId === previous.selectedPlaybookId) {
      return;
    }

    const requestScope = scopeKey;
    const requestOrgSlug = orgSlug;
    const requestEpoch = scopeEpochRef.current;
    const requestCacheEpoch = getCacheEpoch(queryClient);
    const previousLiveState = getLiveRecordingPlaybookState(orgSlug, userId, meetingId);
    const nextLabel = resolveActiveStructureLabel({
      summaryTemplate: nextTemplate,
      activePlaybook: parsed.playbook,
      locale,
    });

    inFlightRef.current = true;
    setIsSwitching(true);
    setSwitchError(null);
    setSwitchStatus(copy.switcherUpdating);

    // Sync local recording state and live playbook store optimistically; roll back cleanly on failure.
    onSyncSelection({ summaryTemplate: nextTemplate, selectedPlaybookId: nextPlaybookId });
    setLiveRecordingPlaybookState(
      orgSlug,
      userId,
      meetingId,
      nextPlaybookId === '' ? null : { playbookId: nextPlaybookId, tickedCues: new Set<number>() },
    );

    void (async () => {
      try {
        await orpc.meetings.setTemplate.call({
          meetingId,
          summaryTemplate: nextTemplate,
        });
        if (activeOrgRef.current === requestOrgSlug && getCacheEpoch(queryClient) === requestCacheEpoch) {
          void queryClient.invalidateQueries({
            queryKey: orpc.meetings.get.key({ input: { meetingId } }),
          });
        }
        if (!mountedRef.current || activeScopeRef.current !== requestScope || scopeEpochRef.current !== requestEpoch) {
          return;
        }
        setSwitchStatus(copy.switcherSwitched(nextLabel));
      } catch (err) {
        if (!mountedRef.current || activeScopeRef.current !== requestScope || scopeEpochRef.current !== requestEpoch) {
          return;
        }
        // Clean rollback of both parent selection (including ticked cues) and live playbook persistence.
        const restoredCues =
          previousLiveState?.playbookId === previous.selectedPlaybookId
            ? new Set(previousLiveState.tickedCues)
            : new Set<number>();
        onSyncSelectionRef.current({
          summaryTemplate: previous.summaryTemplate,
          selectedPlaybookId: previous.selectedPlaybookId,
          tickedCues: restoredCues,
        });
        setLiveRecordingPlaybookState(
          orgSlug,
          userId,
          meetingId,
          previous.selectedPlaybookId === ''
            ? null
            : {
                playbookId: previous.selectedPlaybookId,
                tickedCues: restoredCues,
              },
        );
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

  const handleInsertClick = () => {
    const headings = resolveTargetHeadings({
      template: summaryTemplate,
      playbook: activePlaybook,
      locale,
    });
    onInsertHeadings(headings, activeLabel);
  };

  const liveAnnouncement =
    insertAnnouncement && insertAnnouncement.kind === 'status'
      ? insertAnnouncement.text
      : switchStatus;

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
            disabled={isSwitching}
            onChange={(e) => handleSwitcherChange(e.target.value)}
            data-testid="scratchpad-template-switcher"
          >
            {MEETING_SUMMARY_TEMPLATES.map((code) => (
              <NativeSelectOption key={`template:${code}`} value={`template:${code}`}>
                {`${copy.switcherTemplatePrefix}: ${copy.templateNames[code]}`}
              </NativeSelectOption>
            ))}
            {builtInPlaybooks.map((pb) => (
              <NativeSelectOption key={`playbook:${pb.id}`} value={`playbook:${pb.id}`}>
                {`${copy.switcherBuiltInPrefix}: ${pb.title}`}
              </NativeSelectOption>
            ))}
            {customPlaybooks.map((pb) => (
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
          disabled={isSwitching}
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
      {switchError && (
        <div data-testid="scratchpad-template-error">
          <ErrorText>{switchError}</ErrorText>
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
  readonly orgSlug: string;
  readonly userId: string | null;
  readonly summaryTemplate: BuiltInSummaryTemplate;
  readonly selectedPlaybookId: string;
}

export function MeetingLiveHandoffFooter({
  orgSlug,
  userId,
  summaryTemplate,
  selectedPlaybookId,
}: MeetingLiveHandoffFooterProps) {
  const locale = resolveLiveParallelNotesLocale(useLocale());
  const copy = getLiveParallelNotesCopy(locale);
  const storageKey = useMemo(() => buildMeetingPlaybooksStorageKey(orgSlug, userId), [orgSlug, userId]);
  const [trackedStorageKey, setTrackedStorageKey] = useState<string | null>(storageKey);
  const [customPlaybooks, setCustomPlaybooks] = useState<readonly MeetingPlaybook[]>(() =>
    storageKey !== null ? readCustomMeetingPlaybooks(orgSlug, userId) : [],
  );

  if (trackedStorageKey !== storageKey) {
    setTrackedStorageKey(storageKey);
    setCustomPlaybooks(storageKey !== null ? readCustomMeetingPlaybooks(orgSlug, userId) : []);
  }

  useEffect(
    () =>
      subscribeMeetingPlaybooksSignOut(
        () => {
          setCustomPlaybooks([]);
        },
        {
          loadSubscriber: () =>
            import('../lib/ceremony-boot.ts').then((mod) => mod.subscribeCeremonySignedOut),
        },
      ),
    [],
  );

  const activePlaybook = useMemo(() => {
    if (selectedPlaybookId === '') return null;
    const builtIn = getBuiltInPlaybooks(locale);
    const foundBuiltIn = builtIn.find((pb) => pb.id === selectedPlaybookId);
    if (foundBuiltIn) return foundBuiltIn;
    return customPlaybooks.find((pb) => pb.id === selectedPlaybookId) ?? null;
  }, [locale, customPlaybooks, selectedPlaybookId]);

  const activeLabel = resolveActiveStructureLabel({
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
