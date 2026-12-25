// SPDX-License-Identifier: AGPL-3.0-only
// Calm Granola/Fathom-style collapsible Smart Pre-Meeting Prep & 1-click Carryover Agenda card (Initiative 4J-1, #12886).
// Works 100% deterministically with AI off: aggregates overdue/open actions, commercial/operational risk signals,
// and recent decisions across recurring series, Customer/Project/Deal context, and upcoming 30-min prep.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale } from 'use-intl';
import {
  NOTES_BODY_MAX,
  type AgendaPrepItem,
  type BriefFacts,
  type MeetingContextHistory,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Label } from '@ludy/ui/components/label';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import {
  allCarryoverItems,
  appendCarryoverBlockToNotes,
  buildCarryoverPrepModel,
  formatCarryoverAgendaMarkdown,
  formatCarryoverDay,
  getCarryoverNotesInserter,
  getCarryoverPrepCopy,
  resolveCarryoverPrepLocale,
  resolveCarryoverTodayDay,
  savePendingCarryoverAgenda,
  type CarryoverActionItem,
  type CarryoverDecisionItem,
  type CarryoverNotesInsertResult,
  type CarryoverRiskSignal,
} from '../lib/meeting-carryover-prep.ts';
import { copyPlainText, type OpenActionMemberLike } from '../lib/open-actions-filters.ts';
import { hasErrorCode } from './meeting-notes.tsx';
import { ChevronRightIcon } from './meeting-ux-icons.tsx';

const COPY_RESET_MS = 2_000;
const EMPTY_MEMBERS: readonly OpenActionMemberLike[] = [];
const RECORD_TITLE_MAX_CODE_POINTS = 200;

export interface MeetingCarryoverPrepCardProps {
  slug: string;
  meetingId?: string | null | undefined;
  agendaId?: string | null | undefined;
  isRecorder?: boolean | undefined;
  brief?: BriefFacts | null | undefined;
  contextHistory?: MeetingContextHistory | null | undefined;
  agendaPrep?: AgendaPrepItem | null | undefined;
  eventTitle?: string | undefined;
  members?: readonly OpenActionMemberLike[] | undefined;
  userId?: string | null | undefined;
  compact?: boolean | undefined;
  defaultOpen?: boolean | undefined;
  nowMs?: number | undefined;
  describedBy?: string | undefined;
}

type NotesSaveFeedback =
  | { readonly kind: 'idle' }
  | { readonly kind: 'added' }
  | { readonly kind: 'already' }
  | { readonly kind: 'full' }
  | { readonly kind: 'stale' }
  | { readonly kind: 'dirty_notes' }
  | { readonly kind: 'not_ready' }
  | { readonly kind: 'error'; readonly message: string };

/**
 * Checks whether the MeetingDetailPage `MeetingNotes` editor is currently mounted with unsaved edits
 * so direct `notesSave` never advances `updatedAt` behind a dirty draft and forces `NOTES_STALE`.
 */
function hasDirtyDetailNotesEditor(serverBody?: string): boolean {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return false;
  const notesCard = document.querySelector('[data-testid="meeting-notes"]');
  if (!notesCard) return false;
  if (notesCard.querySelector('[data-testid="meeting-notes-discard"]') !== null) return true;
  if (typeof serverBody === 'string') {
    const textarea = notesCard.querySelector('textarea') as { value?: unknown } | null;
    if (textarea && typeof textarea.value === 'string' && textarea.value.trim() !== serverBody.trim()) {
      return true;
    }
  }
  return false;
}

function safeRouteSegment(value: string | null | undefined): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (
    trimmed === '' ||
    trimmed === '.' ||
    trimmed === '..' ||
    /[\s/?#%\\\p{Cc}\p{Cf}]/u.test(trimmed)
  ) {
    return '';
  }
  return trimmed;
}

function sanitizeRecordTitle(raw: string | undefined): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(/\p{Cs}+/gu, '')
    .normalize('NFC')
    .replace(/[\r\n\t\v\f\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(/[\p{Cc}\p{Cf}]+/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  if (cleaned === '') return '';
  const points = Array.from(cleaned);
  return points.length > RECORD_TITLE_MAX_CODE_POINTS
    ? points.slice(0, RECORD_TITLE_MAX_CODE_POINTS).join('').trim()
    : cleaned;
}

export function MeetingCarryoverPrepCard({
  slug,
  meetingId = null,
  agendaId = null,
  isRecorder = false,
  brief = null,
  contextHistory = null,
  agendaPrep = null,
  eventTitle,
  members: explicitMembers,
  userId: explicitUserId,
  compact = false,
  defaultOpen,
  nowMs,
  describedBy,
}: MeetingCarryoverPrepCardProps) {
  const rawLocale = useLocale();
  const locale = resolveCarryoverPrepLocale(rawLocale);
  const copy = getCarryoverPrepCopy(locale);
  const instanceId = useId();
  const panelId = `${instanceId}-panel`;

  // Passive cache observers (enabled: false) so mounting in Today/Upcoming/Detail issues zero extra RPCs.
  const orgQuery = useQuery({ ...orpc.org.get.queryOptions(), enabled: false });
  const meQuery = useQuery({ ...orpc.me.get.queryOptions(), enabled: false });
  const members =
    explicitMembers ?? ((orgQuery.data?.members ?? EMPTY_MEMBERS) as readonly OpenActionMemberLike[]);
  const resolvedUserId = explicitUserId ?? (meQuery.data?.userId ?? null);

  const todayDay = resolveCarryoverTodayDay(nowMs);
  const model = useMemo(
    () =>
      buildCarryoverPrepModel({
        brief,
        contextHistory,
        agendaPrep,
        todayDay,
        members,
        locale,
      }),
    [brief, contextHistory, agendaPrep, todayDay, members, locale],
  );

  const allItems = useMemo(() => allCarryoverItems(model), [model]);
  const cleanSlug = safeRouteSegment(slug);
  const cleanMeetingId = safeRouteSegment(meetingId);
  const cleanAgendaId = safeRouteSegment(agendaId);
  const scopeKey = `${cleanSlug}:${cleanMeetingId}:${cleanAgendaId}`;
  const itemIdsSignature = useMemo(() => allItems.map((item) => item.id).join('|'), [allItems]);
  const selectionResetKey = `${scopeKey}:${itemIdsSignature}`;

  const [open, setOpen] = useState<boolean>(() => defaultOpen ?? true);
  const [trackedScopeKey, setTrackedScopeKey] = useState(scopeKey);
  const [trackedResetKey, setTrackedResetKey] = useState(selectionResetKey);
  const [knownItemIds, setKnownItemIds] = useState<ReadonlySet<string>>(
    () => new Set(allItems.map((item) => item.id)),
  );
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(
    () => new Set(model.defaultSelectedIds),
  );
  const [notesFeedback, setNotesFeedback] = useState<NotesSaveFeedback>({ kind: 'idle' });
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'failed'>('idle');

  const mountedRef = useRef(true);
  const scopeEpochRef = useRef(0);
  const notesInFlightRef = useRef(false);
  const copySeqRef = useRef(0);
  const copyInFlightRef = useRef(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  if (trackedScopeKey !== scopeKey) {
    setTrackedScopeKey(scopeKey);
    setTrackedResetKey(selectionResetKey);
    setOpen(defaultOpen ?? true);
    setKnownItemIds(new Set(allItems.map((item) => item.id)));
    setSelectedIds(new Set(model.defaultSelectedIds));
    setNotesFeedback({ kind: 'idle' });
    setCopyStatus('idle');
  } else if (trackedResetKey !== selectionResetKey) {
    // Same meeting/event scope, but additional items arrived asynchronously (e.g. contextHistory after brief):
    // preserve the user's tick/untick choices for existing items and apply defaults only to newly arrived IDs.
    setTrackedResetKey(selectionResetKey);
    const currentIdSet = new Set(allItems.map((item) => item.id));
    const defaultSet = new Set(model.defaultSelectedIds);
    const merged = new Set<string>();
    for (const id of currentIdSet) {
      if (knownItemIds.has(id)) {
        if (selectedIds.has(id)) merged.add(id);
      } else if (defaultSet.has(id)) {
        merged.add(id);
      }
    }
    setKnownItemIds(currentIdSet);
    setSelectedIds(merged);
  }

  useEffect(() => {
    scopeEpochRef.current += 1;
    notesInFlightRef.current = false;
    copySeqRef.current += 1;
    copyInFlightRef.current = false;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, [scopeKey]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      scopeEpochRef.current += 1;
      notesInFlightRef.current = false;
      copySeqRef.current += 1;
      copyInFlightRef.current = false;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const selectedItems = useMemo(
    () => allItems.filter((item) => selectedIds.has(item.id)),
    [allItems, selectedIds],
  );

  const markdown = useMemo(
    () =>
      formatCarryoverAgendaMarkdown(selectedItems, {
        locale,
        eventTitle,
        previousTitle: model.previousTitle,
      }),
    [selectedItems, locale, eventTitle, model.previousTitle],
  );

  const saveNotesMutation = useMutation({
    mutationFn: async (vars: {
      meetingId: string;
      markdown: string;
      epoch: number;
      cacheEpoch: number;
      orgSlug: string;
    }): Promise<CarryoverNotesInsertResult> => {
      // When LiveScratchpad is mounted for this meeting, route directly through its serialized draft + flush inserter
      // so trailing whitespace or mid-save typing can never produce NOTES_STALE or lose user input.
      const inserter = getCarryoverNotesInserter(vars.meetingId);
      if (inserter) {
        return await inserter(vars.markdown);
      }

      // On MeetingDetailPage, refuse to advance server updatedAt behind a dirty MeetingNotes editor.
      if (hasDirtyDetailNotesEditor()) {
        return { kind: 'dirty_notes' };
      }

      const notes = await orpc.meetings.results.notesGet.call({ meetingId: vars.meetingId });
      if (hasDirtyDetailNotesEditor(notes.body)) {
        return { kind: 'dirty_notes' };
      }
      const appended = appendCarryoverBlockToNotes(notes.body, vars.markdown, NOTES_BODY_MAX);
      if (appended.kind === 'already') {
        return { kind: 'already' };
      }
      if (appended.kind === 'full') {
        return { kind: 'full' };
      }
      await orpc.meetings.results.notesSave.call({
        meetingId: vars.meetingId,
        body: appended.nextBody,
        basedOn: notes.updatedAt,
      });
      return { kind: 'added' };
    },
    onSuccess: (res, vars) => {
      const currentOrg = getCurrentOrg();
      const sameCacheScope =
        getCacheEpoch(queryClient) === vars.cacheEpoch &&
        (currentOrg === null || vars.orgSlug === '' || currentOrg === vars.orgSlug);
      // Always refresh the meeting's notes queries on successful write within the same org/cache epoch,
      // even if the user collapsed or unmounted the prep card while the request was in flight.
      if (res.kind === 'added' && sameCacheScope) {
        void queryClient.invalidateQueries({
          queryKey: orpc.meetings.results.notesGet.key({ input: { meetingId: vars.meetingId } }),
        });
        void queryClient.invalidateQueries({
          queryKey: orpc.meetings.notesMinutes.status.key({ input: { meetingId: vars.meetingId } }),
        });
      }
      if (!mountedRef.current || scopeEpochRef.current !== vars.epoch || !sameCacheScope) return;
      if (res.kind === 'added') {
        setNotesFeedback({ kind: 'added' });
      } else if (res.kind === 'already') {
        setNotesFeedback({ kind: 'already' });
      } else if (res.kind === 'full') {
        setNotesFeedback({ kind: 'full' });
      } else if (res.kind === 'dirty_notes') {
        setNotesFeedback({ kind: 'dirty_notes' });
      } else if (res.kind === 'stale') {
        setNotesFeedback({ kind: 'stale' });
      } else if (res.kind === 'cancelled') {
        setNotesFeedback({ kind: 'not_ready' });
      } else if (res.kind === 'error') {
        setNotesFeedback({ kind: 'error', message: res.message });
      }
    },
    onError: (err, vars) => {
      if (!mountedRef.current || scopeEpochRef.current !== vars.epoch) return;
      if (hasErrorCode(err, 'NOTES_STALE')) {
        setNotesFeedback({ kind: 'stale' });
        return;
      }
      setNotesFeedback({ kind: 'error', message: errorMessage(err) });
    },
    onSettled: (_data, _error, vars) => {
      if (scopeEpochRef.current === vars.epoch) {
        notesInFlightRef.current = false;
      }
    },
  });

  if (model.isEmpty) return null;

  const canAddToNotes = cleanMeetingId !== '' && isRecorder === true;
  const canBuildAndRecord = cleanMeetingId === '' && cleanAgendaId !== '' && cleanSlug !== '';
  const allSelected = allItems.length > 0 && selectedItems.length === allItems.length;
  const recordTitle = sanitizeRecordTitle(eventTitle);

  const toggleItem = (id: string) => {
    setNotesFeedback({ kind: 'idle' });
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleToggleAll = () => {
    setNotesFeedback({ kind: 'idle' });
    if (allSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(allItems.map((item) => item.id)));
    }
  };

  const handleAddToNotes = () => {
    if (!canAddToNotes || markdown === '' || notesInFlightRef.current || saveNotesMutation.isPending) {
      return;
    }
    notesInFlightRef.current = true;
    setNotesFeedback({ kind: 'idle' });
    saveNotesMutation.mutate({
      meetingId: cleanMeetingId,
      markdown,
      epoch: scopeEpochRef.current,
      cacheEpoch: getCacheEpoch(queryClient),
      orgSlug: cleanSlug,
    });
  };

  const handlePrepareRecordHandoff = () => {
    if (!canBuildAndRecord || markdown === '') return;
    let effectiveUserId = resolvedUserId;
    if (!effectiveUserId) {
      try {
        const meKey = orpc.me.get.queryOptions().queryKey;
        const cachedMe = queryClient.getQueryData<{ userId?: string }>(meKey);
        effectiveUserId = cachedMe?.userId ?? null;
      } catch {
        effectiveUserId = null;
      }
    }
    if (!effectiveUserId) return;
    savePendingCarryoverAgenda({
      orgSlug: cleanSlug,
      userId: effectiveUserId,
      agendaId: cleanAgendaId,
      eventTitle: recordTitle || undefined,
      markdown,
      itemCount: selectedItems.length,
      nowMs,
    });
  };

  const handleCopyAgenda = () => {
    if (markdown === '' || copyInFlightRef.current) return;
    copyInFlightRef.current = true;
    const seq = ++copySeqRef.current;
    void (async () => {
      let ok = false;
      try {
        const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
        ok = await copyPlainText(markdown, clipboard);
      } catch {
        ok = false;
      } finally {
        if (mountedRef.current && copySeqRef.current === seq) {
          copyInFlightRef.current = false;
        }
      }
      if (!mountedRef.current || copySeqRef.current !== seq) return;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      if (ok) {
        setCopyStatus('copied');
        copyTimerRef.current = setTimeout(() => {
          if (!mountedRef.current || copySeqRef.current !== seq) return;
          setCopyStatus('idle');
          copyTimerRef.current = null;
        }, COPY_RESET_MS);
      } else {
        setCopyStatus('failed');
      }
    })();
  };

  const renderActionRow = (item: CarryoverActionItem) => {
    const checkboxId = `${instanceId}-item-${item.id}`;
    const checked = selectedIds.has(item.id);
    const formattedDue = item.dueDay ? formatCarryoverDay(item.dueDay, locale) : '';
    return (
      <div
        key={item.id}
        className="flex items-start gap-2.5 rounded-md px-1.5 py-1 hover:bg-muted/40"
        data-testid={`carryover-prep-row-${item.kind}`}
      >
        <Checkbox
          id={checkboxId}
          checked={checked}
          onCheckedChange={() => toggleItem(item.id)}
          className="mt-0.5 shrink-0"
          data-testid="carryover-prep-checkbox"
        />
        <Label
          htmlFor={checkboxId}
          className="min-w-0 flex-1 cursor-pointer text-xs leading-relaxed font-normal max-md:min-h-11 max-md:py-1.5"
        >
          <span className="flex flex-wrap items-center gap-1.5">
            <span className="min-w-0 break-words font-medium text-foreground">{item.title}</span>
            {item.kind === 'overdue_action' && item.daysOverdue > 0 && (
              <Badge variant="warning" className="tabular-nums" data-testid="carryover-prep-overdue-badge">
                {copy.daysOverdue(item.daysOverdue)}
              </Badge>
            )}
            {item.kind === 'open_action' && item.dueSoon && (
              <Badge variant="outline">{copy.dueSoon}</Badge>
            )}
            {item.unassigned && (
              <Badge variant="secondary">{copy.unassigned}</Badge>
            )}
            {item.owner !== '' && (
              <span className="text-muted-foreground">{item.owner}</span>
            )}
            {formattedDue !== '' && (
              <span className="text-muted-foreground tabular-nums">{copy.dueLabel(formattedDue)}</span>
            )}
            <span className="text-muted-foreground/80">
              {`(${copy.sourceLabels[item.sourceKind]})`}
            </span>
          </span>
        </Label>
      </div>
    );
  };

  const renderRiskRow = (signal: CarryoverRiskSignal) => {
    const checkboxId = `${instanceId}-risk-${signal.id}`;
    const checked = selectedIds.has(signal.id);
    return (
      <div
        key={signal.id}
        className="flex items-start gap-2.5 rounded-md px-1.5 py-1 hover:bg-muted/40"
        data-testid="carryover-prep-row-risk_signal"
      >
        <Checkbox
          id={checkboxId}
          checked={checked}
          onCheckedChange={() => toggleItem(signal.id)}
          className="mt-0.5 shrink-0"
          data-testid="carryover-prep-checkbox"
        />
        <Label
          htmlFor={checkboxId}
          className="min-w-0 flex-1 cursor-pointer text-xs leading-relaxed font-normal max-md:min-h-11 max-md:py-1.5"
        >
          <span className="flex flex-wrap items-center gap-1.5">
            <Badge aria-hidden="true" variant={signal.severity === 'high' ? 'warning' : 'outline'}>
              {signal.severity === 'high' ? '!' : 'i'}
            </Badge>
            <span className="sr-only">
              {signal.severity === 'high' ? `${copy.riskSeverityHigh}: ` : `${copy.riskSeverityMedium}: `}
            </span>
            <span className="min-w-0 break-words text-foreground">{signal.title}</span>
          </span>
        </Label>
      </div>
    );
  };

  const renderDecisionRow = (decision: CarryoverDecisionItem) => {
    const checkboxId = `${instanceId}-dec-${decision.id}`;
    const checked = selectedIds.has(decision.id);
    const formattedDate = decision.sourceMeetingDate
      ? formatCarryoverDay(decision.sourceMeetingDate, locale)
      : '';
    return (
      <div
        key={decision.id}
        className="flex items-start gap-2.5 rounded-md px-1.5 py-1 hover:bg-muted/40"
        data-testid="carryover-prep-row-decision"
      >
        <Checkbox
          id={checkboxId}
          checked={checked}
          onCheckedChange={() => toggleItem(decision.id)}
          className="mt-0.5 shrink-0"
          data-testid="carryover-prep-checkbox"
        />
        <Label
          htmlFor={checkboxId}
          className="min-w-0 flex-1 cursor-pointer text-xs leading-relaxed font-normal max-md:min-h-11 max-md:py-1.5"
        >
          <span className="flex flex-wrap items-center gap-1.5">
            <span className="min-w-0 break-words text-foreground">{decision.text}</span>
            {decision.sourceMeetingTitle !== '' && (
              <span className="text-muted-foreground">
                {formattedDate !== ''
                  ? `${decision.sourceMeetingTitle} (${formattedDate})`
                  : decision.sourceMeetingTitle}
              </span>
            )}
          </span>
        </Label>
      </div>
    );
  };

  const copyLiveText =
    copyStatus === 'copied'
      ? copy.copiedAgendaStatus
      : copyStatus === 'failed'
        ? copy.copyAgendaFailed
        : '';

  return (
    <section
      className={
        compact
          ? 'min-w-0 max-w-full space-y-2.5 rounded-lg border border-border bg-muted/20 p-3'
          : 'min-w-0 max-w-full space-y-3 rounded-lg border border-border bg-muted/20 p-3.5'
      }
      aria-label={copy.title}
      data-testid="meeting-carryover-prep-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="text-xs font-semibold text-foreground">{copy.title}</span>
          {model.overdueActions.length > 0 && (
            <Badge variant="warning" className="tabular-nums" data-testid="carryover-prep-pill-overdue">
              {copy.pillOverdue(model.overdueActions.length)}
            </Badge>
          )}
          {model.openActions.length > 0 && (
            <Badge variant="secondary" className="tabular-nums" data-testid="carryover-prep-pill-open">
              {copy.pillOpen(model.openActions.length)}
            </Badge>
          )}
          {model.recentDecisions.length > 0 && (
            <Badge variant="outline" className="tabular-nums" data-testid="carryover-prep-pill-decisions">
              {copy.pillDecisions(model.recentDecisions.length)}
            </Badge>
          )}
          {model.risksAndSignals.length > 0 && (
            <Badge variant="outline" className="tabular-nums" data-testid="carryover-prep-pill-risks">
              {copy.pillRisks(model.risksAndSignals.length)}
            </Badge>
          )}
        </div>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-expanded={open}
          aria-controls={panelId}
          aria-describedby={describedBy}
          className="h-8 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground max-md:min-h-11"
          onClick={() => setOpen((prev) => !prev)}
          data-testid="carryover-prep-toggle"
        >
          <ChevronRightIcon
            className={`size-3.5 shrink-0 transition-transform ${open ? 'rotate-90' : ''}`}
          />
          <span>{open ? copy.collapseLabel : copy.expandLabel}</span>
        </Button>
      </div>

      {open && (
        <div id={panelId} className="space-y-3" data-testid="carryover-prep-panel">
          {!compact && (
            <p className="text-xs text-muted-foreground">{copy.subtitle}</p>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span className="tabular-nums" data-testid="carryover-prep-selected-count">
              {copy.selectedSummary(selectedItems.length, allItems.length)}
            </span>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-7 px-2 text-xs max-md:min-h-11"
              onClick={handleToggleAll}
              data-testid="carryover-prep-select-all"
            >
              {allSelected ? copy.clearSelection : copy.selectAll}
            </Button>
          </div>

          <div className="space-y-2.5">
            {model.overdueActions.length > 0 && (
              <div
                role="group"
                aria-label={copy.sectionOverdue}
                className="space-y-1"
                data-testid="carryover-prep-overdue-section"
              >
                <p className="text-xs font-medium text-foreground">{copy.sectionOverdue}</p>
                <div className="space-y-0.5">{model.overdueActions.map(renderActionRow)}</div>
              </div>
            )}

            {model.openActions.length > 0 && (
              <div
                role="group"
                aria-label={copy.sectionOpen}
                className="space-y-1"
                data-testid="carryover-prep-open-section"
              >
                <p className="text-xs font-medium text-foreground">{copy.sectionOpen}</p>
                <div className="space-y-0.5">{model.openActions.map(renderActionRow)}</div>
              </div>
            )}

            {model.risksAndSignals.length > 0 && (
              <div
                role="group"
                aria-label={copy.sectionRisks}
                className="space-y-1"
                data-testid="carryover-prep-risks-section"
              >
                <p className="text-xs font-medium text-foreground">{copy.sectionRisks}</p>
                <div className="space-y-0.5">{model.risksAndSignals.map(renderRiskRow)}</div>
              </div>
            )}

            {model.recentDecisions.length > 0 && (
              <div
                role="group"
                aria-label={copy.sectionDecisions}
                className="space-y-1"
                data-testid="carryover-prep-decisions-section"
              >
                <p className="text-xs font-medium text-foreground">{copy.sectionDecisions}</p>
                <div className="space-y-0.5">{model.recentDecisions.map(renderDecisionRow)}</div>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2 border-t border-border/70 pt-2.5">
            {canAddToNotes && (
              <Button
                type="button"
                size="sm"
                className="max-md:min-h-11"
                disabled={selectedItems.length === 0 || saveNotesMutation.isPending}
                loading={saveNotesMutation.isPending}
                onClick={handleAddToNotes}
                data-testid="carryover-prep-add-notes"
              >
                {saveNotesMutation.isPending ? copy.addingToNotes : copy.addToNotes}
              </Button>
            )}

            {canBuildAndRecord &&
              (selectedItems.length > 0 ? (
                <Link
                  to="/$slug/meetings/record"
                  params={{ slug: cleanSlug }}
                  search={{
                    ...(recordTitle !== '' ? { title: recordTitle } : {}),
                    agendaId: cleanAgendaId,
                  }}
                  aria-describedby={describedBy}
                  onClick={handlePrepareRecordHandoff}
                  className={buttonVariants({ size: 'sm', className: 'max-md:min-h-11' })}
                  data-testid="carryover-prep-record-cta"
                >
                  {copy.buildAndRecord}
                </Link>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  disabled
                  className="max-md:min-h-11"
                  data-testid="carryover-prep-record-cta"
                >
                  {copy.buildAndRecord}
                </Button>
              ))}

            <Button
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11"
              disabled={markdown === ''}
              aria-describedby={describedBy}
              onClick={handleCopyAgenda}
              data-testid="carryover-prep-copy"
            >
              {copyStatus === 'copied' ? copy.copiedAgenda : copy.copyAgenda}
            </Button>

            <span
              role="status"
              aria-live="polite"
              className={copyStatus === 'failed' ? 'text-xs text-destructive' : 'sr-only'}
              data-testid="carryover-prep-copy-status"
            >
              {copyLiveText}
            </span>
          </div>

          {notesFeedback.kind !== 'idle' && (
            <div
              role={
                notesFeedback.kind === 'error' ||
                notesFeedback.kind === 'full' ||
                notesFeedback.kind === 'stale' ||
                notesFeedback.kind === 'dirty_notes' ||
                notesFeedback.kind === 'not_ready'
                  ? 'alert'
                  : 'status'
              }
              aria-live="polite"
              className="flex flex-wrap items-center gap-2 text-xs"
              data-testid="carryover-prep-notes-feedback"
            >
              {notesFeedback.kind === 'added' && (
                <span className="text-foreground">{copy.addedToNotes}</span>
              )}
              {notesFeedback.kind === 'already' && (
                <span className="text-muted-foreground">{copy.alreadyInNotes}</span>
              )}
              {notesFeedback.kind === 'full' && (
                <span className="text-destructive">{copy.notesFull(NOTES_BODY_MAX)}</span>
              )}
              {notesFeedback.kind === 'not_ready' && (
                <>
                  <span className="text-destructive" data-testid="carryover-prep-not-ready">
                    {copy.notesNotReady}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="max-md:min-h-11"
                    disabled={saveNotesMutation.isPending}
                    onClick={handleAddToNotes}
                    data-testid="carryover-prep-retry-notes"
                  >
                    {copy.retry}
                  </Button>
                </>
              )}
              {notesFeedback.kind === 'dirty_notes' && (
                <>
                  <span className="text-destructive" data-testid="carryover-prep-dirty-notes">
                    {copy.notesDirty}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="max-md:min-h-11"
                    disabled={saveNotesMutation.isPending}
                    onClick={handleAddToNotes}
                    data-testid="carryover-prep-retry-notes"
                  >
                    {copy.retry}
                  </Button>
                </>
              )}
              {notesFeedback.kind === 'stale' && (
                <>
                  <span className="text-destructive">{copy.notesStale}</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="max-md:min-h-11"
                    disabled={saveNotesMutation.isPending}
                    onClick={handleAddToNotes}
                    data-testid="carryover-prep-retry-notes"
                  >
                    {copy.retry}
                  </Button>
                </>
              )}
              {notesFeedback.kind === 'error' && (
                <span className="text-destructive">{notesFeedback.message}</span>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
