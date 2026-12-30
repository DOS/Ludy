// SPDX-License-Identifier: AGPL-3.0-only
// Multi-Meeting Compilation Export Pack dialog (PDF A4, UTF-8 Markdown, Clean Share) (#12819, ADR-0047).
// Strictly lazy on-demand fetching (zero RPCs on initial mount), cap = 20 meetings, bounded concurrency = 3,
// AbortController cleanup on close/org/slug/scope changes, published-only gating, opt-in recorder-only markers
// (default OFF, omitted from Clean Share Pack by default), 44px mobile touch targets, and zero AI calls.
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useLocale } from 'use-intl';
import {
  HIGHLIGHT_REEL_LIMIT_MAX,
  type HighlightReel,
  type HighlightReelItem,
  type MeetingListItem,
  type MeetingOfTarget,
  type MeetingResults,
  type MeetingSummaryTemplate,
  type MinutesLinkItems,
  type Notes,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { cn } from '@ludy/ui/lib/utils';
import { errorMessage, orpc } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import {
  COMPILATION_CONCURRENCY,
  COMPILATION_DATE_RANGES,
  COMPILATION_EXPORT_COPY,
  COMPILATION_MEETINGS_CAP,
  buildCompilationCleanShareText,
  buildCompilationMarkdown,
  buildCompilationPrintHtml,
  buildMeetingCompilationPack,
  compilationExportFilename,
  copyCompilationText,
  downloadCompilationMarkdown,
  openCompilationPrintWindow,
  resolveCompilationLocale,
  runWithConcurrency,
  sameOriginStylesheetHrefs,
  selectMeetingsForCompilation,
  type CompilationDateRange,
  type CompilationMeetingInput,
  type CompilationMember,
  type CompilationScopeKind,
} from '../lib/meeting-compilation-export.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import '../styles/meeting-compilation-print.css';

export interface CompilationSourceMeeting {
  readonly id?: string | undefined;
  readonly meetingId?: string | undefined;
  readonly title?: string | null | undefined;
  readonly startedAt?: string | null | undefined;
  readonly createdAt?: string | null | undefined;
  readonly lengthSeconds?: number | null | undefined;
  readonly place?: string | null | undefined;
  readonly summaryTemplate?: MeetingSummaryTemplate | null | undefined;
  readonly publishedMinutesUrl?: string | null | undefined;
}

export interface MeetingCompilationScope {
  readonly kind: CompilationScopeKind;
  readonly targetId?: string | undefined;
  readonly targetName?: string | undefined;
  readonly partyId?: string | undefined;
  readonly dealId?: string | undefined;
  readonly projectId?: string | undefined;
}

export interface MeetingCompilationExportDialogProps {
  readonly slug: string;
  readonly orgId?: string | undefined;
  readonly orgName?: string | undefined;
  readonly orgRole?: string | null | undefined;
  readonly orgMembers?: readonly CompilationMember[] | undefined;
  readonly scope: MeetingCompilationScope;
  readonly initialDateRange?: CompilationDateRange | undefined;
  readonly meetings?: readonly CompilationSourceMeeting[] | undefined;
  readonly buttonVariant?: 'default' | 'outline' | 'secondary' | 'ghost' | undefined;
  readonly buttonSize?: 'default' | 'sm' | 'lg' | undefined;
  readonly buttonClassName?: string | undefined;
  readonly disabled?: boolean | undefined;
  readonly testId?: string | undefined;
  readonly now?: Date | undefined;
  readonly open?: boolean | undefined;
  readonly onOpenChange?: ((open: boolean) => void) | undefined;
  readonly hideTrigger?: boolean | undefined;
}

type PreviewTab = 'overview' | 'markdown' | 'share';
const PREVIEW_TABS: readonly PreviewTab[] = ['overview', 'markdown', 'share'];

interface NormalizedCandidateMeeting {
  readonly id: string;
  readonly title: string | null;
  readonly startedAt: string | null;
  readonly createdAt: string | null;
  readonly lengthSeconds: number | null;
  readonly place: string | null;
  readonly summaryTemplate: MeetingSummaryTemplate | null;
  readonly publishedMinutesUrl: string | null;
}

interface LoadedCompilationState {
  readonly generation: number;
  readonly orgName: string;
  readonly members: readonly CompilationMember[];
  readonly totalMatchingCount: number;
  readonly candidates: readonly NormalizedCandidateMeeting[];
  readonly resultsByMeetingId: Readonly<Record<string, MeetingResults>>;
  readonly taskStatusesByMeetingId: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly failedMeetingIds: readonly string[];
  readonly highlights: readonly HighlightReelItem[];
  readonly highlightsTruncated: boolean;
}

interface OrgGetSummary {
  readonly orgId?: string | undefined;
  readonly name?: string | undefined;
  readonly role?: string | undefined;
  readonly members?: readonly CompilationMember[] | undefined;
}

interface TaskDetailRef {
  readonly task?: {
    readonly id?: string | undefined;
    readonly status?: string | undefined;
  } | undefined;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function isOrgFenced(expectedSlug: string, startedOrg: string | null): boolean {
  const current = getCurrentOrg();
  if (current === null || current !== startedOrg) return false;
  return current === expectedSlug;
}

async function invokeOrpcQuery<TData>(
  options: { readonly queryKey: readonly unknown[]; readonly queryFn?: unknown },
  queryClient: QueryClient,
  signal: AbortSignal,
): Promise<TData> {
  if (signal.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
  if (typeof options.queryFn !== 'function') {
    throw new Error('Query function unavailable');
  }
  const fn = options.queryFn as (ctx: {
    readonly queryKey: readonly unknown[];
    readonly signal: AbortSignal;
    readonly meta: Record<string, unknown> | undefined;
    readonly client: QueryClient;
  }) => Promise<TData>;
  return await fn({
    queryKey: options.queryKey,
    signal,
    meta: undefined,
    client: queryClient,
  });
}

function normalizeCandidate(item: CompilationSourceMeeting): NormalizedCandidateMeeting | null {
  const rawId = typeof item.id === 'string' && item.id.trim() !== ''
    ? item.id.trim()
    : typeof item.meetingId === 'string' && item.meetingId.trim() !== ''
      ? item.meetingId.trim()
      : '';
  if (rawId === '') return null;
  return {
    id: rawId,
    title: typeof item.title === 'string' ? item.title : null,
    startedAt: typeof item.startedAt === 'string' ? item.startedAt : null,
    createdAt: typeof item.createdAt === 'string' ? item.createdAt : null,
    lengthSeconds: typeof item.lengthSeconds === 'number' ? item.lengthSeconds : null,
    place: typeof item.place === 'string' ? item.place : null,
    summaryTemplate: item.summaryTemplate ?? null,
    publishedMinutesUrl: typeof item.publishedMinutesUrl === 'string' ? item.publishedMinutesUrl : null,
  };
}

function collectSameOriginDocumentStylesheets(): string[] {
  if (typeof document === 'undefined' || !document.styleSheets) return [];
  const hrefs: string[] = [];
  for (let i = 0; i < document.styleSheets.length; i += 1) {
    const sheet = document.styleSheets[i];
    if (sheet && typeof sheet.href === 'string' && sheet.href !== '') {
      hrefs.push(sheet.href);
    }
  }
  return hrefs;
}

function CompilationExportIcon({ className }: { readonly className?: string | undefined }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={cn('size-4 shrink-0', className)}
    >
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <path d="M14 2v6h6" />
      <path d="M12 18v-6" />
      <path d="m9 15 3 3 3-3" />
    </svg>
  );
}

export function MeetingCompilationExportDialog({
  slug,
  orgId = '',
  orgName,
  orgRole,
  orgMembers,
  scope,
  initialDateRange = 'all',
  meetings,
  buttonVariant = 'outline',
  buttonSize = 'default',
  buttonClassName,
  disabled = false,
  testId = 'meeting-compilation-export-trigger',
  now,
  open: controlledOpen,
  onOpenChange: controlledOnOpenChange,
  hideTrigger = false,
}: MeetingCompilationExportDialogProps) {
  const locale = resolveCompilationLocale(useLocale());
  const copy = COMPILATION_EXPORT_COPY[locale];
  const queryClient = useQueryClient();
  const baseId = useId();
  const tabRefs = useRef<Partial<Record<PreviewTab, HTMLButtonElement | null>>>({});
  const generationRef = useRef(0);

  const cleanSlug = slug.trim();
  const cleanOrgId = orgId.trim();
  const scopeFenceKey = `${cleanSlug}\u0000${cleanOrgId}\u0000${scope.kind}\u0000${scope.targetId ?? ''}\u0000${scope.partyId ?? ''}\u0000${scope.dealId ?? ''}\u0000${scope.projectId ?? ''}`;

  const [internalOpen, setInternalOpen] = useState(false);
  const open = controlledOpen ?? internalOpen;
  const setOpen = (nextOpen: boolean) => {
    if (controlledOpen === undefined) {
      setInternalOpen(nextOpen);
    }
    controlledOnOpenChange?.(nextOpen);
  };
  const [dateRange, setDateRange] = useState<CompilationDateRange>(initialDateRange);
  const [includePrivateMarkers, setIncludePrivateMarkers] = useState(false);
  const [includeMinutesLinks, setIncludeMinutesLinks] = useState(false);
  const [previewTab, setPreviewTab] = useState<PreviewTab>('overview');
  const [reloadNonce, setReloadNonce] = useState(0);

  const [loading, setLoading] = useState(false);
  const [fatalError, setFatalError] = useState<unknown>(null);
  const [loaded, setLoaded] = useState<LoadedCompilationState | null>(null);

  const [notesLoading, setNotesLoading] = useState(false);
  const [notesByMeetingId, setNotesByMeetingId] = useState<Readonly<Record<string, string>>>({});
  const [linksLoading, setLinksLoading] = useState(false);
  const [liveLinkByMeetingId, setLiveLinkByMeetingId] = useState<Readonly<Record<string, boolean>>>({});

  const [statusNotice, setStatusNotice] = useState<{ readonly tone: 'info' | 'error'; readonly text: string } | null>(
    null,
  );

  // Fence dialog state on org/slug/scope switch so cross-tenant data can never leak across navigations.
  const [prevFenceKey, setPrevFenceKey] = useState(scopeFenceKey);
  if (prevFenceKey !== scopeFenceKey) {
    setPrevFenceKey(scopeFenceKey);
    if (controlledOpen === undefined) setInternalOpen(false);
    setDateRange(initialDateRange);
    setIncludePrivateMarkers(false);
    setIncludeMinutesLinks(false);
    setPreviewTab('overview');
    setLoading(false);
    setFatalError(null);
    setLoaded(null);
    setNotesLoading(false);
    setNotesByMeetingId({});
    setLinksLoading(false);
    setLiveLinkByMeetingId({});
    setStatusNotice(null);
  }

  // Notify controlled parents after render so changing scope filters never triggers a render-phase setState warning.
  const prevEffectFenceRef = useRef(scopeFenceKey);
  useEffect(() => {
    if (prevEffectFenceRef.current === scopeFenceKey) return;
    prevEffectFenceRef.current = scopeFenceKey;
    if (controlledOpen) {
      controlledOnOpenChange?.(false);
    }
  }, [scopeFenceKey, controlledOpen, controlledOnOpenChange]);

  // Sync initialDateRange when closed so opening from Meetings Hub reflects active Hub date filter.
  const [prevInitialDateRange, setPrevInitialDateRange] = useState(initialDateRange);
  if (prevInitialDateRange !== initialDateRange) {
    setPrevInitialDateRange(initialDateRange);
    if (!open) {
      setDateRange(initialDateRange);
    }
  }

  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen && disabled) return;
    setOpen(nextOpen);
    setStatusNotice(null);
    if (!nextOpen) {
      setIncludePrivateMarkers(false);
      setIncludeMinutesLinks(false);
      setNotesByMeetingId({});
      setLiveLinkByMeetingId({});
      setNotesLoading(false);
      setLinksLoading(false);
    }
  };

  // Lazy on-demand compilation fetch: runs ONLY when `open === true`!
  useEffect(() => {
    if (!open || cleanSlug === '') return;

    const controller = new AbortController();
    const { signal } = controller;
    const startedOrg = getCurrentOrg();
    if (startedOrg === null || startedOrg !== cleanSlug) return;
    const generation = generationRef.current + 1;
    generationRef.current = generation;

    setLoading(true);
    setFatalError(null);
    setLoaded(null);
    setNotesByMeetingId({});
    setLiveLinkByMeetingId({});
    setStatusNotice(null);

    const run = async () => {
      try {
        let resolvedOrgName = typeof orgName === 'string' && orgName.trim() !== '' ? orgName.trim() : '';
        let resolvedMembers: readonly CompilationMember[] = orgMembers ?? [];

        if (resolvedOrgName === '' || resolvedMembers.length === 0) {
          try {
            const orgData = await invokeOrpcQuery<OrgGetSummary>(
              orpc.org.get.queryOptions(),
              queryClient,
              signal,
            );
            if (signal.aborted || !isOrgFenced(cleanSlug, startedOrg)) return;
            if (resolvedOrgName === '' && typeof orgData?.name === 'string' && orgData.name.trim() !== '') {
              resolvedOrgName = orgData.name.trim();
            }
            if (resolvedMembers.length === 0 && Array.isArray(orgData?.members)) {
              resolvedMembers = orgData.members;
            }
          } catch (err) {
            if (signal.aborted || isAbortError(err)) return;
            // Non-fatal: continue with fallback org name / empty members list.
          }
        }

        let rawCandidates: NormalizedCandidateMeeting[] = [];
        if (meetings !== undefined) {
          for (const m of meetings) {
            const normalized = normalizeCandidate(m);
            if (normalized !== null) rawCandidates.push(normalized);
          }
        } else if (
          (scope.kind === 'party' || scope.kind === 'deal' || scope.kind === 'project') &&
          typeof scope.targetId === 'string' &&
          scope.targetId.trim() !== ''
        ) {
          const rows = await invokeOrpcQuery<MeetingOfTarget[]>(
            orpc.meetings.links.byTarget.queryOptions({
              input: { kind: scope.kind, targetId: scope.targetId.trim() },
            }),
            queryClient,
            signal,
          );
          if (signal.aborted || !isOrgFenced(cleanSlug, startedOrg)) return;
          for (const row of rows ?? []) {
            const normalized = normalizeCandidate({
              meetingId: row.meetingId,
              title: row.title,
              startedAt: row.startedAt,
            });
            if (normalized !== null) rawCandidates.push(normalized);
          }
        } else {
          const listInput: {
            limit: number;
            partyId?: string;
            dealId?: string;
            projectId?: string;
          } = { limit: 100 };
          if (scope.partyId) listInput.partyId = scope.partyId;
          if (scope.dealId) listInput.dealId = scope.dealId;
          if (scope.projectId) listInput.projectId = scope.projectId;
          const rows = await invokeOrpcQuery<MeetingListItem[]>(
            orpc.meetings.list.queryOptions({ input: listInput }),
            queryClient,
            signal,
          );
          if (signal.aborted || !isOrgFenced(cleanSlug, startedOrg)) return;
          for (const row of rows ?? []) {
            const normalized = normalizeCandidate(row);
            if (normalized !== null) rawCandidates.push(normalized);
          }
        }

        const selection = selectMeetingsForCompilation(rawCandidates, dateRange, now, COMPILATION_MEETINGS_CAP);
        const selectedIds = selection.selected.map((m) => m.id);

        if (selectedIds.length === 0) {
          if (signal.aborted || !isOrgFenced(cleanSlug, startedOrg) || generationRef.current !== generation) return;
          setLoaded({
            generation,
            orgName: resolvedOrgName || cleanSlug,
            members: resolvedMembers,
            totalMatchingCount: selection.matchingCount,
            candidates: [],
            resultsByMeetingId: {},
            taskStatusesByMeetingId: {},
            failedMeetingIds: [],
            highlights: [],
            highlightsTruncated: false,
          });
          setLoading(false);
          return;
        }

        const resultsPromise = runWithConcurrency(
          selectedIds,
          COMPILATION_CONCURRENCY,
          async (meetingId, _idx, abortSignal) =>
            await invokeOrpcQuery<MeetingResults>(
              orpc.meetings.results.get.queryOptions({ input: { meetingId } }),
              queryClient,
              abortSignal ?? signal,
            ),
          signal,
        );

        const highlightsPromise = invokeOrpcQuery<HighlightReel>(
          orpc.meetings.highlight.listReel.queryOptions({
            input: { meetingIds: selectedIds, limit: HIGHLIGHT_REEL_LIMIT_MAX },
          }),
          queryClient,
          signal,
        ).catch((err) => {
          if (signal.aborted || isAbortError(err)) throw err;
          return { items: [] as HighlightReelItem[], truncated: false };
        });

        const [settledResults, reel] = await Promise.all([resultsPromise, highlightsPromise]);
        if (signal.aborted || !isOrgFenced(cleanSlug, startedOrg) || generationRef.current !== generation) return;

        const resultsByMeetingId: Record<string, MeetingResults> = {};
        const failedMeetingIds: string[] = [];
        const referencedTaskIds = new Set<string>();
        settledResults.forEach((entry, idx) => {
          const meetingId = selectedIds[idx]!;
          if (entry && entry.ok) {
            resultsByMeetingId[meetingId] = entry.value;
            for (const item of entry.value.items ?? []) {
              if (item.stage === 'published' && item.status !== 'dismissed' && typeof item.taskId === 'string' && item.taskId !== '') {
                referencedTaskIds.add(item.taskId);
              }
            }
          } else {
            failedMeetingIds.push(meetingId);
          }
        });

        const taskStatusesByMeetingId: Record<string, Record<string, string>> = {};
        const referencedTaskList = Array.from(referencedTaskIds);
        if (referencedTaskList.length > 0) {
          const settledTasks = await runWithConcurrency(
            referencedTaskList,
            COMPILATION_CONCURRENCY,
            async (taskId, _idx, abortSignal) =>
              await invokeOrpcQuery<TaskDetailRef>(
                orpc.tasks.get.queryOptions({ input: { id: taskId } }),
                queryClient,
                abortSignal ?? signal,
              ),
            signal,
          );
          if (signal.aborted || !isOrgFenced(cleanSlug, startedOrg) || generationRef.current !== generation) return;
          const doneTaskIds = new Set<string>();
          settledTasks.forEach((entry, idx) => {
            if (entry && entry.ok && entry.value?.task?.status === 'done') {
              doneTaskIds.add(referencedTaskList[idx]!);
            }
          });
          if (doneTaskIds.size > 0) {
            for (const [meetingId, res] of Object.entries(resultsByMeetingId)) {
              for (const item of res.items ?? []) {
                if (item.taskId !== null && doneTaskIds.has(item.taskId)) {
                  const map = taskStatusesByMeetingId[meetingId] ?? {};
                  map[item.id] = 'done';
                  taskStatusesByMeetingId[meetingId] = map;
                }
              }
            }
          }
        }

        setLoaded({
          generation,
          orgName: resolvedOrgName || cleanSlug,
          members: resolvedMembers,
          totalMatchingCount: selection.matchingCount,
          candidates: selection.selected,
          resultsByMeetingId,
          taskStatusesByMeetingId,
          failedMeetingIds,
          highlights: Array.isArray(reel?.items) ? reel.items : [],
          highlightsTruncated: Boolean(reel?.truncated),
        });
        setLoading(false);
      } catch (err) {
        if (signal.aborted || isAbortError(err) || generationRef.current !== generation) return;
        setLoaded(null);
        setFatalError(err);
        setLoading(false);
      }
    };

    void run();

    return () => {
      controller.abort();
    };
  }, [
    open,
    cleanSlug,
    cleanOrgId,
    scope.kind,
    scope.targetId,
    scope.partyId,
    scope.dealId,
    scope.projectId,
    dateRange,
    reloadNonce,
    meetings,
    orgName,
    orgMembers,
    now,
    queryClient,
  ]);

  const recorderMeetingIds = useMemo(() => {
    if (!loaded) return [] as string[];
    return loaded.candidates
      .filter((c) => loaded.resultsByMeetingId[c.id]?.isRecorder === true)
      .map((c) => c.id);
  }, [loaded]);

  // Opt-in recorder-only private notes fetch: NEVER runs unless `includePrivateMarkers === true` AND user is recorder.
  useEffect(() => {
    if (!open || !includePrivateMarkers || !loaded || recorderMeetingIds.length === 0) {
      setNotesLoading(false);
      return;
    }

    const controller = new AbortController();
    const { signal } = controller;
    const startedOrg = getCurrentOrg();
    if (startedOrg === null || startedOrg !== cleanSlug) return;
    const generation = loaded.generation;
    setNotesLoading(true);

    const run = async () => {
      try {
        const settled = await runWithConcurrency(
          recorderMeetingIds,
          COMPILATION_CONCURRENCY,
          async (meetingId, _idx, abortSignal) =>
            await invokeOrpcQuery<Notes>(
              orpc.meetings.results.notesGet.queryOptions({ input: { meetingId } }),
              queryClient,
              abortSignal ?? signal,
            ),
          signal,
        );
        if (signal.aborted || !isOrgFenced(cleanSlug, startedOrg) || generationRef.current !== generation) return;
        const next: Record<string, string> = {};
        settled.forEach((entry, idx) => {
          if (entry && entry.ok && typeof entry.value?.body === 'string') {
            next[recorderMeetingIds[idx]!] = entry.value.body;
          }
        });
        setNotesByMeetingId(next);
        setNotesLoading(false);
      } catch {
        if (!signal.aborted) setNotesLoading(false);
      }
    };

    void run();
    return () => {
      controller.abort();
    };
  }, [open, includePrivateMarkers, loaded, recorderMeetingIds, cleanSlug, queryClient]);

  // Read-only check of existing published minutes links (NEVER calls `minutesLink.create`).
  useEffect(() => {
    if (!open || !includeMinutesLinks || !loaded || loaded.candidates.length === 0) {
      setLinksLoading(false);
      return;
    }

    const isOrgAdmin = orgRole === 'owner' || orgRole === 'admin';
    const eligibleIds = loaded.candidates
      .filter((c) => isOrgAdmin || loaded.resultsByMeetingId[c.id]?.isRecorder === true)
      .map((c) => c.id);

    if (eligibleIds.length === 0) {
      setLinksLoading(false);
      return;
    }

    const controller = new AbortController();
    const { signal } = controller;
    const startedOrg = getCurrentOrg();
    if (startedOrg === null || startedOrg !== cleanSlug) return;
    const generation = loaded.generation;
    setLinksLoading(true);

    const run = async () => {
      try {
        const settled = await runWithConcurrency(
          eligibleIds,
          COMPILATION_CONCURRENCY,
          async (meetingId, _idx, abortSignal) =>
            await invokeOrpcQuery<MinutesLinkItems>(
              orpc.meetings.minutesLink.list.queryOptions({ input: { meetingId } }),
              queryClient,
              abortSignal ?? signal,
            ),
          signal,
        );
        if (signal.aborted || !isOrgFenced(cleanSlug, startedOrg) || generationRef.current !== generation) return;
        const next: Record<string, boolean> = {};
        settled.forEach((entry, idx) => {
          if (entry && entry.ok && entry.value?.enabled) {
            const hasLive = (entry.value.items ?? []).some((item) => item.state === 'live');
            if (hasLive) next[eligibleIds[idx]!] = true;
          }
        });
        setLiveLinkByMeetingId(next);
        setLinksLoading(false);
      } catch {
        if (!signal.aborted) setLinksLoading(false);
      }
    };

    void run();
    return () => {
      controller.abort();
    };
  }, [open, includeMinutesLinks, loaded, orgRole, cleanSlug, queryClient]);

  const canTogglePrivateMarkers = recorderMeetingIds.length > 0;
  const effectiveIncludePrivateMarkers = includePrivateMarkers && canTogglePrivateMarkers;

  const pack = useMemo(() => {
    if (!loaded) return null;
    const failedSet = new Set(loaded.failedMeetingIds);
    const meetingInputs: CompilationMeetingInput[] = loaded.candidates.map((c) => {
      const results = loaded.resultsByMeetingId[c.id] ?? null;
      return {
        id: c.id,
        title: c.title,
        startedAt: c.startedAt,
        createdAt: c.createdAt,
        lengthSeconds: c.lengthSeconds,
        place: c.place,
        summaryTemplate: c.summaryTemplate,
        results,
        resultsError: failedSet.has(c.id),
        taskStatuses: loaded.taskStatusesByMeetingId[c.id],
        notesBody: effectiveIncludePrivateMarkers && results?.isRecorder === true ? (notesByMeetingId[c.id] ?? null) : null,
        hasLiveMinutesLink: includeMinutesLinks ? Boolean(liveLinkByMeetingId[c.id]) : false,
        publishedMinutesUrl: includeMinutesLinks ? c.publishedMinutesUrl : null,
      };
    });

    const built = buildMeetingCompilationPack({
      locale,
      orgName: loaded.orgName,
      scopeKind: scope.kind,
      scopeTitle: scope.targetName,
      dateRange,
      now,
      members: loaded.members,
      meetings: meetingInputs,
      highlights: loaded.highlights,
      highlightsTruncated: loaded.highlightsTruncated,
      includePrivateMarkers: effectiveIncludePrivateMarkers,
      includeMinutesLinks,
      cap: COMPILATION_MEETINGS_CAP,
    });

    // Preserve accurate totalMatchingCount across all candidates when >20 matched before fetch.
    if (loaded.totalMatchingCount > built.totalMatchingCount) {
      return {
        ...built,
        totalMatchingCount: loaded.totalMatchingCount,
        truncatedCount: Math.max(0, loaded.totalMatchingCount - built.includedCount),
        truncated: loaded.totalMatchingCount > built.includedCount,
      };
    }
    return built;
  }, [
    loaded,
    locale,
    scope.kind,
    scope.targetName,
    dateRange,
    now,
    effectiveIncludePrivateMarkers,
    includeMinutesLinks,
    notesByMeetingId,
    liveLinkByMeetingId,
  ]);

  const markdownPreview = useMemo(() => (pack ? buildCompilationMarkdown(pack) : ''), [pack]);
  const cleanSharePreview = useMemo(
    () => (pack ? buildCompilationCleanShareText(pack, { includeMinutesLinks }) : ''),
    [pack, includeMinutesLinks],
  );

  const exportDisabled = loading || notesLoading || linksLoading || fatalError !== null || !pack || pack.includedCount === 0;

  const handleExportPdf = () => {
    if (!pack) return;
    const origin = typeof window !== 'undefined' && window.location ? window.location.origin : '';
    const rawHrefs = collectSameOriginDocumentStylesheets();
    const safeHrefs = origin !== '' ? sameOriginStylesheetHrefs(rawHrefs, origin) : [];
    const tabHtml = buildCompilationPrintHtml(pack, {
      origin,
      stylesheetHrefs: safeHrefs,
      includeInlineFallbackStyle: safeHrefs.length === 0,
    });
    const downloadHtml = buildCompilationPrintHtml(pack, { includeInlineFallbackStyle: true });
    const filename = compilationExportFilename(pack, 'html');
    const openedTab = openCompilationPrintWindow(tabHtml, filename, downloadHtml);
    setStatusNotice({
      tone: 'info',
      text: openedTab ? copy.statusPdfOpened : copy.statusPdfFallbackDownloaded,
    });
  };

  const handleDownloadMarkdown = () => {
    if (!pack) return;
    const md = buildCompilationMarkdown(pack);
    downloadCompilationMarkdown(md, compilationExportFilename(pack, 'md'));
    setStatusNotice({ tone: 'info', text: copy.statusMdDownloaded });
  };

  const handleCopyMarkdown = async () => {
    if (!pack) return;
    const ok = await copyCompilationText(buildCompilationMarkdown(pack));
    setStatusNotice({
      tone: ok ? 'info' : 'error',
      text: ok ? copy.statusMdCopied : copy.statusCopyFailed,
    });
  };

  const handleCopyCleanShare = async () => {
    if (!pack) return;
    const ok = await copyCompilationText(buildCompilationCleanShareText(pack, { includeMinutesLinks }));
    setStatusNotice({
      tone: ok ? 'info' : 'error',
      text: ok ? copy.statusShareCopied : copy.statusCopyFailed,
    });
  };

  const handleTabKeyDown = (e: KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    let nextIndex: number | null = null;
    if (e.key === 'ArrowRight') nextIndex = (currentIndex + 1) % PREVIEW_TABS.length;
    else if (e.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + PREVIEW_TABS.length) % PREVIEW_TABS.length;
    else if (e.key === 'Home') nextIndex = 0;
    else if (e.key === 'End') nextIndex = PREVIEW_TABS.length - 1;
    if (nextIndex === null) return;
    e.preventDefault();
    const nextTab = PREVIEW_TABS[nextIndex]!;
    setPreviewTab(nextTab);
    tabRefs.current[nextTab]?.focus();
  };

  const dateSelectId = `${baseId}-date-range`;
  const markersCheckboxId = `${baseId}-private-markers`;
  const linksCheckboxId = `${baseId}-minutes-links`;
  const panelId = `${baseId}-preview-panel`;
  const tabIdFor = (tab: PreviewTab) => `${baseId}-tab-${tab}`;

  return (
    <>
      {!hideTrigger && (
        <Button
          type="button"
          variant={buttonVariant}
          size={buttonSize}
          disabled={disabled}
          className={cn(PHONE_TARGET, 'gap-1.5', buttonClassName)}
          onClick={() => handleOpenChange(true)}
          data-testid={testId}
        >
          <CompilationExportIcon />
          <span>{copy.triggerLabel}</span>
        </Button>
      )}

      <Dialog open={open} onOpenChange={handleOpenChange}>
        <DialogContent
          closeLabel={copy.closeLabel}
          className="flex max-h-[92dvh] max-w-[calc(100%-1rem)] flex-col gap-4 overflow-hidden p-4 sm:max-w-[52rem] sm:p-6"
          data-testid="meeting-compilation-export-dialog"
        >
          <DialogHeader className="shrink-0 space-y-1">
            <DialogTitle>{copy.dialogTitle}</DialogTitle>
            <DialogDescription>{copy.dialogDesc}</DialogDescription>
          </DialogHeader>

          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto pr-1">
            {/* Scope summary & date range selector */}
            <div className="flex flex-col gap-3 rounded-lg border border-border bg-muted/20 p-3 sm:flex-row sm:items-end sm:justify-between">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="secondary" data-testid="compilation-scope-badge">
                    {copy.scopeLabels[scope.kind]}
                  </Badge>
                  <Badge variant="outline">{copy.publishedOnlyBadge}</Badge>
                </div>
                <p className="truncate text-sm font-semibold text-foreground" data-testid="compilation-scope-title">
                  {pack?.scopeTitle ?? scope.targetName ?? copy.defaultScopeTitles[scope.kind]}
                </p>
              </div>

              <div className="flex flex-col gap-1 sm:w-52 sm:shrink-0">
                <Label htmlFor={dateSelectId} className="text-xs text-muted-foreground">
                  {copy.dateRangeLabel}
                </Label>
                <NativeSelect
                  id={dateSelectId}
                  value={dateRange}
                  onChange={(e) => setDateRange(e.target.value as CompilationDateRange)}
                  className="w-full"
                  data-testid="compilation-date-range-select"
                >
                  {COMPILATION_DATE_RANGES.map((range) => (
                    <NativeSelectOption key={range} value={range}>
                      {copy.dateRangeOptions[range]}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            </div>

            {/* Loading / error / empty states */}
            {loading && (
              <div
                role="status"
                aria-live="polite"
                className="rounded-lg border border-border bg-muted/20 p-4 text-sm text-muted-foreground"
                data-testid="compilation-loading"
              >
                {copy.loadingLabel}
              </div>
            )}

            {!loading && fatalError !== null && (
              <Alert variant="destructive" role="alert" data-testid="compilation-fatal-error">
                <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                  <span>
                    {copy.fatalErrorNotice} ({errorMessage(fatalError)})
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className={PHONE_TARGET}
                    onClick={() => setReloadNonce((n) => n + 1)}
                    data-testid="compilation-retry-button"
                  >
                    {copy.retryLabel}
                  </Button>
                </AlertDescription>
              </Alert>
            )}

            {!loading && fatalError === null && pack !== null && (
              <>
                {/* KPI Strip */}
                <div
                  className="grid grid-cols-2 gap-2 sm:grid-cols-5"
                  data-testid="compilation-kpis"
                >
                  <div className="rounded-md border border-border bg-card p-2.5">
                    <p className="text-lg font-semibold tabular-nums text-foreground" data-testid="compilation-kpi-meetings">
                      {pack.kpis.meetingsCount}
                    </p>
                    <p className="text-xs text-muted-foreground">{copy.kpiMeetings}</p>
                  </div>
                  <div className="rounded-md border border-border bg-card p-2.5">
                    <p className="text-lg font-semibold tabular-nums text-foreground" data-testid="compilation-kpi-decisions">
                      {pack.kpis.decisionsCount}
                    </p>
                    <p className="text-xs text-muted-foreground">{copy.kpiDecisions}</p>
                  </div>
                  <div className="rounded-md border border-border bg-card p-2.5">
                    <p className="text-lg font-semibold tabular-nums text-foreground" data-testid="compilation-kpi-open">
                      {pack.kpis.openActionsCount}
                    </p>
                    <p className="text-xs text-muted-foreground">{copy.kpiOpenActions}</p>
                  </div>
                  <div className="rounded-md border border-border bg-card p-2.5">
                    <p className="text-lg font-semibold tabular-nums text-foreground" data-testid="compilation-kpi-completed">
                      {pack.kpis.completedActionsCount}
                    </p>
                    <p className="text-xs text-muted-foreground">{copy.kpiCompletedActions}</p>
                  </div>
                  <div className="col-span-2 rounded-md border border-border bg-card p-2.5 sm:col-span-1">
                    <p className="text-lg font-semibold tabular-nums text-foreground" data-testid="compilation-kpi-highlights">
                      {pack.kpis.highlightsCount}
                    </p>
                    <p className="text-xs text-muted-foreground">{copy.kpiHighlights}</p>
                  </div>
                </div>

                {/* Notices: truncation, excluded drafts, partial failure */}
                {pack.truncated && (
                  <Alert role="status" data-testid="compilation-truncation-notice">
                    <AlertDescription>
                      {copy.truncationNotice(pack.includedCount, pack.totalMatchingCount)}
                    </AlertDescription>
                  </Alert>
                )}

                {pack.highlightsTruncated && (
                  <Alert role="status" data-testid="compilation-highlights-truncated-notice">
                    <AlertDescription>
                      {copy.highlightsTruncationNotice(pack.kpis.highlightsCount)}
                    </AlertDescription>
                  </Alert>
                )}

                {(pack.kpis.excludedDraftMeetingsCount > 0 || pack.kpis.excludedDraftItemsCount > 0) && (
                  <Alert role="status" data-testid="compilation-drafts-excluded-notice">
                    <AlertDescription>
                      {copy.excludedDraftsNotice(
                        pack.kpis.excludedDraftMeetingsCount,
                        pack.kpis.excludedDraftItemsCount,
                      )}
                    </AlertDescription>
                  </Alert>
                )}

                {pack.kpis.failedMeetingsCount > 0 && (
                  <Alert role="status" data-testid="compilation-partial-error-notice">
                    <AlertDescription>
                      {copy.partialErrorNotice(pack.kpis.failedMeetingsCount)}
                    </AlertDescription>
                  </Alert>
                )}

                {pack.includedCount === 0 ? (
                  <div
                    className="rounded-lg border border-dashed border-border p-6 text-center text-sm text-muted-foreground"
                    data-testid="compilation-empty"
                  >
                    {copy.emptyNotice}
                  </div>
                ) : (
                  <>
                    {/* Opt-in privacy toggles (default OFF) */}
                    <div className="space-y-2 rounded-lg border border-border bg-muted/15 p-3">
                      <label
                        htmlFor={markersCheckboxId}
                        className={cn(
                          'flex cursor-pointer items-start gap-2.5 rounded-md p-1.5',
                          PHONE_TARGET,
                          !canTogglePrivateMarkers && 'cursor-not-allowed opacity-60',
                        )}
                      >
                        <Checkbox
                          id={markersCheckboxId}
                          checked={includePrivateMarkers && canTogglePrivateMarkers}
                          disabled={!canTogglePrivateMarkers}
                          onCheckedChange={(checked) => setIncludePrivateMarkers(checked === true)}
                          data-testid="compilation-opt-private-markers"
                          className="mt-0.5"
                        />
                        <span className="space-y-0.5 text-sm">
                          <span className="block font-medium text-foreground">
                            {copy.optPrivateMarkersLabel}
                            {notesLoading ? ' ...' : ''}
                          </span>
                          <span className="block text-xs text-muted-foreground">
                            {canTogglePrivateMarkers ? copy.optPrivateMarkersHint : copy.optPrivateMarkersUnavailable}
                          </span>
                        </span>
                      </label>

                      <label
                        htmlFor={linksCheckboxId}
                        className={cn('flex cursor-pointer items-start gap-2.5 rounded-md p-1.5', PHONE_TARGET)}
                      >
                        <Checkbox
                          id={linksCheckboxId}
                          checked={includeMinutesLinks}
                          onCheckedChange={(checked) => setIncludeMinutesLinks(checked === true)}
                          data-testid="compilation-opt-minutes-links"
                          className="mt-0.5"
                        />
                        <span className="space-y-0.5 text-sm">
                          <span className="block font-medium text-foreground">
                            {copy.optMinutesLinksLabel}
                            {linksLoading ? ' ...' : ''}
                          </span>
                          <span className="block text-xs text-muted-foreground">{copy.optMinutesLinksHint}</span>
                        </span>
                      </label>
                    </div>

                    {/* Preview tabs */}
                    <div className="space-y-2">
                      <div
                        role="tablist"
                        aria-label={copy.previewTabsLabel}
                        className="flex flex-wrap items-center gap-1.5"
                        data-testid="compilation-preview-tabs"
                      >
                        {PREVIEW_TABS.map((tab, idx) => {
                          const selected = previewTab === tab;
                          const label =
                            tab === 'overview'
                              ? copy.previewTabOverview
                              : tab === 'markdown'
                                ? copy.previewTabMarkdown
                                : copy.previewTabCleanShare;
                          return (
                            <Button
                              key={tab}
                              ref={(el) => {
                                tabRefs.current[tab] = el;
                              }}
                              id={tabIdFor(tab)}
                              type="button"
                              role="tab"
                              size="sm"
                              variant={selected ? 'default' : 'outline'}
                              aria-selected={selected}
                              aria-controls={panelId}
                              tabIndex={selected ? 0 : -1}
                              className={PHONE_TARGET}
                              onClick={() => setPreviewTab(tab)}
                              onKeyDown={(e) => handleTabKeyDown(e, idx)}
                              data-testid={`compilation-tab-${tab}`}
                            >
                              {label}
                            </Button>
                          );
                        })}
                      </div>

                      <div
                        id={panelId}
                        role="tabpanel"
                        aria-labelledby={tabIdFor(previewTab)}
                        className="max-h-72 overflow-y-auto rounded-lg border border-border bg-card p-3"
                        data-testid="compilation-preview-panel"
                      >
                        {previewTab === 'overview' && (
                          <div className="space-y-3 text-sm" data-testid="compilation-overview-preview">
                            {pack.meetings.map((m) => (
                              <div
                                key={m.meetingId}
                                className="rounded-md border border-border/80 bg-muted/15 p-2.5"
                              >
                                <div className="flex flex-wrap items-baseline justify-between gap-2">
                                  <p className="font-semibold text-foreground">{m.title}</p>
                                  <span className="text-xs tabular-nums text-muted-foreground">{m.dateLabel}</span>
                                </div>
                                {m.sections.length === 0 ? (
                                  <p className="mt-1 text-xs italic text-muted-foreground">{copy.emptySummary}</p>
                                ) : (
                                  <p className="mt-1 line-clamp-3 whitespace-pre-wrap text-xs text-foreground">
                                    {m.sections[0]!.text}
                                  </p>
                                )}
                              </div>
                            ))}
                          </div>
                        )}

                        {previewTab === 'markdown' && (
                          <pre
                            className="whitespace-pre-wrap break-words font-mono text-xs text-foreground"
                            data-testid="compilation-markdown-preview"
                          >
                            {markdownPreview}
                          </pre>
                        )}

                        {previewTab === 'share' && (
                          <pre
                            className="whitespace-pre-wrap break-words font-sans text-xs text-foreground"
                            data-testid="compilation-share-preview"
                          >
                            {cleanSharePreview}
                          </pre>
                        )}
                      </div>
                    </div>
                  </>
                )}
              </>
            )}

            {statusNotice !== null && (
              <div
                role={statusNotice.tone === 'error' ? 'alert' : 'status'}
                aria-live="polite"
                className={cn(
                  'rounded-md border px-3 py-2 text-xs',
                  statusNotice.tone === 'error'
                    ? 'border-destructive/40 bg-destructive/10 text-foreground'
                    : 'border-border bg-muted/30 text-foreground',
                )}
                data-testid="compilation-status-notice"
              >
                {statusNotice.text}
              </div>
            )}
          </div>

          {/* Action footer */}
          <div className="shrink-0 space-y-2 border-t border-border pt-3">
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="default"
                disabled={exportDisabled}
                className={cn(PHONE_TARGET, 'flex-1 sm:flex-none')}
                onClick={handleExportPdf}
                data-testid="compilation-action-pdf"
              >
                {copy.actionExportPdf}
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={exportDisabled}
                className={cn(PHONE_TARGET, 'flex-1 sm:flex-none')}
                onClick={handleDownloadMarkdown}
                data-testid="compilation-action-md-download"
              >
                {copy.actionDownloadMd}
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={exportDisabled}
                className={cn(PHONE_TARGET, 'flex-1 sm:flex-none')}
                onClick={() => void handleCopyMarkdown()}
                data-testid="compilation-action-md-copy"
              >
                {copy.actionCopyMd}
              </Button>
              <Button
                type="button"
                variant="secondary"
                disabled={exportDisabled}
                className={cn(PHONE_TARGET, 'flex-1 sm:flex-none')}
                onClick={() => void handleCopyCleanShare()}
                data-testid="compilation-action-clean-share"
              >
                {copy.actionCopyShare}
              </Button>
            </div>
            <p className="text-xs text-muted-foreground" data-testid="compilation-ai-off-note">
              {copy.aiOffNote}
            </p>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
