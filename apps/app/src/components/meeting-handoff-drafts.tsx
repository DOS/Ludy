// SPDX-License-Identifier: AGPL-3.0-only
// Compact launcher bar and reviewable handoff dialog for 1-click cited Meeting-to-Quote, eSign,
// and Project Task prefilled handoff drafts (Initiative 4M-1, #13103).
// Mounted directly beneath <MeetingPostCockpit /> on Meeting Detail (summary tab).
// Zero extra RPCs on mount, fail-closed RBAC for viewers/unknown roles, strict (slug, orgId, meetingId, cacheEpoch)
// scope fencing, 100% AI-off deterministic prefill, and 100% human-approved writes.
import { useMutation, useQueries, useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import {
  Suspense,
  lazy,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type FormEvent,
  type SetStateAction,
} from 'react';
import { useLocale } from 'use-intl';
import {
  QUOTE_TEXT_MAX,
  SIGN_STARTER_TEMPLATE_KINDS,
  type Highlight,
  type MeetingLink,
  type MeetingResults,
  type MeetingVisibility,
  type SignStarterTemplateKind,
  type TranscriptSegment,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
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
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import {
  HANDOFF_ESIGN_BRIEF_MAX,
  HANDOFF_TASK_DESCRIPTION_MAX,
  HANDOFF_TASK_TITLE_MAX,
  assembleEsignReferenceBriefWithMeta,
  assembleProjectTaskDraft,
  assembleQuoteDraftNotesWithMeta,
  buildHandoffCrmContacts,
  buildHandoffEvidenceBundle,
  clampCodePointText,
  createHandoffUuid,
  extractLinkedHandoffTargets,
  getMeetingHandoffCopy,
  handoffDayToDueIso,
  isHandoffWritableRole,
  normalizeHandoffIsoDay,
  parseProjectTaskChecklist,
  resolveHandoffLocale,
  sanitizeHandoffLine,
  sanitizeHandoffMultiline,
  suggestSignTemplateKind,
  visibleHandoffKinds,
  type HandoffDraftKind,
  type MeetingHandoffModules,
} from '../lib/meeting-handoff-drafts.ts';
import * as orgModules from '../lib/org-modules.ts';
import { toast } from '../lib/toast.ts';
import { copyTranscriptQuote } from '../lib/transcript-search.ts';
import { DateInput } from './date-input.tsx';
import { ErrorText } from './ui.tsx';

const LazyContractDrafterDialog = lazy(() =>
  import('./sign/contract-drafter-dialog.tsx').then((m) => ({
    default: m.ContractDrafterDialog,
  })),
);

const NIL_UUID = '00000000-0000-0000-0000-000000000000';
const EMPTY_LINKS: readonly MeetingLink[] = [];
const EMPTY_HIGHLIGHTS: readonly Highlight[] = [];
const EMPTY_SEGMENTS: readonly TranscriptSegment[] = [];
const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;

export interface MeetingHandoffDraftsProps {
  slug: string;
  meetingId: string;
  meetingTitle: string;
  visibility?: MeetingVisibility | undefined;
  isRecorder: boolean;
  orgRole: string | null | undefined;
  orgId?: string | undefined;
  orgName?: string | undefined;
  results?: MeetingResults | undefined;
}

function subscribeSafeOrgModules(listener: () => void): () => void {
  try {
    if (typeof orgModules.subscribeOrgModules === 'function') {
      return orgModules.subscribeOrgModules(listener);
    }
  } catch {
    // Ignore missing subscribeOrgModules in minimal test harnesses.
  }
  return () => undefined;
}

function readSafeModulesKey(): string {
  try {
    const list = typeof orgModules.installedModules === 'function' ? orgModules.installedModules() : [];
    const set = new Set(Array.isArray(list) ? list : []);
    return `${set.has('crm') ? '1' : '0'}${set.has('sign') ? '1' : '0'}${set.has('projects') ? '1' : '0'}`;
  } catch {
    return '000';
  }
}

function useSafeHandoffModules(): MeetingHandoffModules {
  const key = useSyncExternalStore(subscribeSafeOrgModules, readSafeModulesKey, readSafeModulesKey);
  return useMemo<MeetingHandoffModules>(
    () => ({
      crm: key[0] === '1',
      sign: key[1] === '1',
      projects: key[2] === '1',
    }),
    [key],
  );
}

interface ScopeGuard {
  readonly slug: string;
  readonly orgId: string;
  readonly meetingId: string;
  readonly cacheEpoch: number;
  readonly scopeEpoch: number;
}

export function MeetingHandoffDrafts(props: MeetingHandoffDraftsProps) {
  // Fail-closed RBAC: viewers and unknown/missing roles render null with 0 queries and 0 controls.
  if (!isHandoffWritableRole(props.orgRole)) {
    return null;
  }
  const cacheEpoch = getCacheEpoch(queryClient);
  const orgId = props.orgId ?? '';
  const resetKey = `${props.slug}\u0000${orgId}\u0000${props.meetingId}\u0000${cacheEpoch}`;
  return <MeetingHandoffDraftsInner key={resetKey} {...props} orgId={orgId} mountCacheEpoch={cacheEpoch} />;
}

function MeetingHandoffDraftsInner({
  slug,
  meetingId,
  meetingTitle,
  visibility,
  isRecorder,
  orgId,
  orgName = '',
  results: resultsProp,
  mountCacheEpoch,
}: MeetingHandoffDraftsProps & { orgId: string; mountCacheEpoch: number }) {
  const isRestrictedVisibility = visibility !== 'org';
  const locale = resolveHandoffLocale(useLocale());
  const copy = getMeetingHandoffCopy(locale);
  const navigate = useNavigate();
  const idPrefix = useId();
  const headingId = useId();
  const installed = useSafeHandoffModules();

  const [openKind, setOpenKind] = useState<HandoffDraftKind | null>(null);
  const [drafterOpen, setDrafterOpen] = useState(false);
  const [audienceConfirmed, setAudienceConfirmed] = useState(false);
  const [liveAnnouncement, setLiveAnnouncement] = useState<{ seq: number; text: string }>({ seq: 0, text: '' });

  // Evidence checkbox selections (reset whenever dialog opens for a kind).
  const [selectedDecisionIds, setSelectedDecisionIds] = useState<ReadonlySet<string>>(() => new Set());
  const [selectedItemIds, setSelectedItemIds] = useState<ReadonlySet<string>>(() => new Set());
  const [selectedHighlightIds, setSelectedHighlightIds] = useState<ReadonlySet<string>>(() => new Set());
  const [evidenceInitializedForKind, setEvidenceInitializedForKind] = useState<HandoffDraftKind | null>(null);

  // Quote draft form state.
  const [quoteNotes, setQuoteNotes] = useState('');
  const [quoteNotesEdited, setQuoteNotesEdited] = useState(false);
  const [quoteError, setQuoteError] = useState<string | null>(null);

  // eSign form state.
  const [selectedSignKind, setSelectedSignKind] = useState<SignStarterTemplateKind | null>(null);
  const [esignBrief, setEsignBrief] = useState('');
  const [esignBriefEdited, setEsignBriefEdited] = useState(false);

  // Project Task form state (atomic projects.createTask with stable idempotency key across retries).
  const [selectedProjectId, setSelectedProjectId] = useState('');
  const [taskTitle, setTaskTitle] = useState('');
  const [taskTitleEdited, setTaskTitleEdited] = useState(false);
  const [taskDescription, setTaskDescription] = useState('');
  const [taskDescriptionEdited, setTaskDescriptionEdited] = useState(false);
  const [taskDueDate, setTaskDueDate] = useState('');
  const [taskDueDateEdited, setTaskDueDateEdited] = useState(false);
  const [taskChecklistText, setTaskChecklistText] = useState('');
  const [taskChecklistEdited, setTaskChecklistEdited] = useState(false);
  const [taskError, setTaskError] = useState<string | null>(null);
  const [completedTaskResult, setCompletedTaskResult] = useState<{ projectId: string; taskId: string } | null>(null);

  const createKeyRef = useRef<string | null>(null);
  const quoteInFlightRef = useRef(false);
  const taskInFlightRef = useRef(false);
  const mountedRef = useRef(true);
  const scopeEpochRef = useRef(0);
  const scopeRef = useRef({ slug, orgId, meetingId, cacheEpoch: mountCacheEpoch });
  scopeRef.current = { slug, orgId, meetingId, cacheEpoch: mountCacheEpoch };
  const drafterScopeRef = useRef<ScopeGuard | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      scopeEpochRef.current += 1;
      quoteInFlightRef.current = false;
      taskInFlightRef.current = false;
    };
  }, []);

  const captureScope = (): ScopeGuard => ({
    slug: scopeRef.current.slug,
    orgId: scopeRef.current.orgId,
    meetingId: scopeRef.current.meetingId,
    cacheEpoch: getCacheEpoch(queryClient),
    scopeEpoch: scopeEpochRef.current,
  });

  const isSameScope = (origin: ScopeGuard): boolean =>
    mountedRef.current &&
    scopeRef.current.slug === origin.slug &&
    scopeRef.current.orgId === origin.orgId &&
    scopeRef.current.meetingId === origin.meetingId &&
    scopeEpochRef.current === origin.scopeEpoch &&
    getCacheEpoch(queryClient) === origin.cacheEpoch;

  const announce = (text: string) => {
    setLiveAnnouncement((prev) => ({ seq: prev.seq + 1, text }));
  };

  const isDialogOpen = openKind !== null;
  const isEsignActive = openKind === 'esign' || drafterOpen;

  // Passive cache observer for org.apps on mount (enabled: false -> 0 mount RPCs).
  const orgAppsQuery = useQuery({
    ...orpc.org.apps.queryOptions(),
    enabled: false,
  });

  const modules = useMemo<MeetingHandoffModules>(() => {
    const apps = !orgAppsQuery.isError && Array.isArray(orgAppsQuery.data?.apps) ? orgAppsQuery.data.apps : null;
    const isEffective = (appId: string, fallback: boolean): boolean => {
      if (!fallback) return false;
      if (!apps) return true;
      const entry = apps.find((app) => app.id === appId);
      return entry === undefined || entry.effective === true;
    };
    return {
      crm: isEffective('crm', installed.crm),
      sign: isEffective('sign', installed.sign),
      projects: isEffective('projects', installed.projects),
    };
  }, [installed.crm, installed.sign, installed.projects, orgAppsQuery.isError, orgAppsQuery.data]);

  const availableKinds = useMemo(() => visibleHandoffKinds(modules), [modules]);

  // Passive cache observers on mount (enabled: false until user explicitly opens dialog -> 0 mount RPCs).
  const linksQuery = useQuery({
    ...orpc.meetings.links.list.queryOptions({ input: { meetingId } }),
    enabled: isDialogOpen || drafterOpen,
    ...READ_ONCE,
  });

  const resultsQuery = useQuery({
    ...orpc.meetings.results.get.queryOptions({ input: { meetingId } }),
    enabled: isDialogOpen && resultsProp === undefined,
    ...READ_ONCE,
  });

  const transcriptQuery = useQuery({
    ...orpc.meetings.transcript.get.queryOptions({ input: { meetingId } }),
    enabled: isDialogOpen,
    ...READ_ONCE,
  });

  const highlightsQuery = useQuery({
    ...orpc.meetings.highlight.list.queryOptions({ input: { meetingId } }),
    enabled: isDialogOpen,
    ...READ_ONCE,
  });

  const links = !linksQuery.isError && Array.isArray(linksQuery.data) ? linksQuery.data : EMPTY_LINKS;
  const linked = useMemo(() => extractLinkedHandoffTargets(links), [links]);
  const effectiveResults = resultsProp ?? (!resultsQuery.isError ? resultsQuery.data : undefined);
  const transcriptSegments =
    !transcriptQuery.isError && Array.isArray(transcriptQuery.data?.segments)
      ? transcriptQuery.data.segments
      : EMPTY_SEGMENTS;
  const highlights =
    !highlightsQuery.isError && Array.isArray(highlightsQuery.data?.highlights)
      ? highlightsQuery.data.highlights
      : EMPTY_HIGHLIGHTS;

  // Lazy Deal lookup ONLY when Quote or eSign dialog/drafter is open and a Deal is linked
  // (meetings.links.list intentionally returns label: null for deal links, so title comes from crm.deals.get).
  const linkedDealId = linked.deal?.targetId ?? '';
  const linkedDealQuery = useQuery({
    ...orpc.crm.deals.get.queryOptions({ input: { dealId: linkedDealId || NIL_UUID } }),
    enabled: (openKind === 'quote' || isEsignActive) && modules.crm && !linksQuery.isPending && linkedDealId !== '',
    staleTime: 60_000,
    retry: false,
  });

  const resolvedDealLabel =
    sanitizeHandoffLine(linkedDealQuery.data?.title, 120) || sanitizeHandoffLine(linked.deal?.label, 120);
  const resolvedCustomerLabel =
    sanitizeHandoffLine(linked.parties[0]?.label, 120) || sanitizeHandoffLine(linkedDealQuery.data?.partyName, 120);

  // Lazy Project lookup ONLY when Project Task dialog is open and a Project is linked
  // (meetings.links.list returns label: null for project links, and we verify status !== 'archived' before submit).
  const linkedProjectId = linked.project?.targetId ?? '';
  const linkedProjectQuery = useQuery({
    ...orpc.projects.get.queryOptions({ input: { id: linkedProjectId || NIL_UUID } }),
    enabled: openKind === 'project_task' && modules.projects && !linksQuery.isPending && linkedProjectId !== '',
    staleTime: 60_000,
    retry: false,
  });

  const linkedProjectPending =
    openKind === 'project_task' &&
    modules.projects &&
    !linksQuery.isPending &&
    linkedProjectId !== '' &&
    linkedProjectQuery.isPending;

  const linkedProjectUnavailable =
    linked.project !== null &&
    (linkedProjectQuery.isError ||
      (linkedProjectQuery.data !== undefined && linkedProjectQuery.data.status === 'archived'));

  // Lazy CRM party search ONLY when eSign dialog or Contract Drafter is open and linked CRM names exist.
  const esignContactSearchTerms = useMemo(() => {
    if (!isEsignActive || !modules.crm) return [] as string[];
    const terms: string[] = [];
    const seen = new Set<string>();
    const pushTerm = (raw: string | null | undefined) => {
      const clean = sanitizeHandoffLine(raw, 100);
      if (!clean) return;
      const key = clean.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      terms.push(clean);
    };
    for (const party of linked.parties) {
      pushTerm(party.label);
    }
    pushTerm(linkedDealQuery.data?.partyName);
    return terms.slice(0, 6);
  }, [isEsignActive, modules.crm, linked.parties, linkedDealQuery.data?.partyName]);

  const partySearchQueries = useQueries({
    queries: esignContactSearchTerms.map((q) => ({
      ...orpc.crm.parties.search.queryOptions({ input: { q, limit: 10 } }),
      enabled: isEsignActive && modules.crm,
      staleTime: 60_000,
      retry: false,
    })),
  });

  const mergedSearchedParties = useMemo(() => {
    const out: Array<{ id: string; name: string; kind: 'organization' | 'person'; taxCode: string | null }> = [];
    const seen = new Set<string>();
    for (const query of partySearchQueries) {
      for (const party of query.data ?? []) {
        if (seen.has(party.id)) continue;
        seen.add(party.id);
        out.push(party);
      }
    }
    return out;
  }, [partySearchQueries]);

  const esignCrmContacts = useMemo(
    () =>
      buildHandoffCrmContacts({
        linkedParties: linked.parties,
        searchedParties: mergedSearchedParties,
        dealParty: linkedDealQuery.data
          ? { id: linkedDealQuery.data.partyId, name: linkedDealQuery.data.partyName }
          : null,
        fallbackLabel: copy.unnamedRecord,
      }),
    [linked.parties, mergedSearchedParties, linkedDealQuery.data, copy.unnamedRecord],
  );

  // Lazy projects.list ONLY when opening Project Task dialog WITHOUT a usable linked project.
  const needsProjectsList =
    openKind === 'project_task' &&
    modules.projects &&
    !linksQuery.isPending &&
    !linkedProjectPending &&
    (linked.project === null || linkedProjectUnavailable);
  const projectsListQuery = useQuery({
    ...orpc.projects.list.queryOptions({ input: { status: ['active', 'on_hold'] } }),
    enabled: needsProjectsList,
    staleTime: 60_000,
    retry: false,
  });

  const projectOptions = useMemo(() => {
    const out: Array<{ id: string; name: string }> = [];
    const seen = new Set<string>();
    if (linked.project && linkedProjectQuery.data && linkedProjectQuery.data.status !== 'archived') {
      seen.add(linked.project.targetId);
      out.push({
        id: linked.project.targetId,
        name:
          sanitizeHandoffLine(linkedProjectQuery.data.name, 120) ||
          sanitizeHandoffLine(linked.project.label, 120) ||
          copy.unnamedRecord,
      });
    }
    for (const proj of projectsListQuery.data?.projects ?? []) {
      if (seen.has(proj.id)) continue;
      seen.add(proj.id);
      out.push({
        id: proj.id,
        name: sanitizeHandoffLine(proj.name, 120) || copy.unnamedRecord,
      });
    }
    return out;
  }, [linked.project, linkedProjectQuery.data, projectsListQuery.data?.projects, copy.unnamedRecord]);

  const effectiveProjectId = useMemo(() => {
    if (projectOptions.some((p) => p.id === selectedProjectId)) return selectedProjectId;
    return projectOptions[0]?.id ?? '';
  }, [projectOptions, selectedProjectId]);

  const activeKind: HandoffDraftKind = openKind ?? (drafterOpen ? 'esign' : 'quote');

  const evidence = useMemo(
    () =>
      buildHandoffEvidenceBundle({
        kind: activeKind,
        isRecorder,
        results: effectiveResults,
        highlights,
        segments: transcriptSegments,
      }),
    [activeKind, isRecorder, effectiveResults, highlights, transcriptSegments],
  );

  // Initialize default checked evidence once data is available (and not errored) after opening a dialog kind.
  const resultsPending = resultsProp === undefined && resultsQuery.isPending;
  const resultsHasError = resultsProp === undefined && resultsQuery.isError;
  const evidenceHasError = isDialogOpen && (resultsHasError || highlightsQuery.isError || transcriptQuery.isError);
  const evidenceDataReady =
    isDialogOpen &&
    !resultsPending &&
    !highlightsQuery.isPending &&
    !transcriptQuery.isPending &&
    !evidenceHasError;

  useEffect(() => {
    if (!isDialogOpen || openKind === null) return;
    if (evidenceInitializedForKind === openKind) return;
    if (!evidenceDataReady) return;

    setSelectedDecisionIds(new Set(evidence.decisions.map((d) => d.id)));
    setSelectedHighlightIds(new Set(evidence.highlights.map((h) => h.id)));
    setSelectedItemIds(
      openKind === 'project_task' ? new Set(evidence.actionItems.map((item) => item.id)) : new Set(),
    );
    setEvidenceInitializedForKind(openKind);
  }, [isDialogOpen, openKind, evidenceInitializedForKind, evidenceDataReady, evidence]);

  const checkedDecisions = useMemo(
    () => evidence.decisions.filter((d) => selectedDecisionIds.has(d.id)),
    [evidence.decisions, selectedDecisionIds],
  );
  const checkedActionItems = useMemo(
    () => evidence.actionItems.filter((item) => selectedItemIds.has(item.id)),
    [evidence.actionItems, selectedItemIds],
  );
  const checkedHighlights = useMemo(
    () => evidence.highlights.filter((hl) => selectedHighlightIds.has(hl.id)),
    [evidence.highlights, selectedHighlightIds],
  );

  // Deterministic VI/EN eSign template suggestion from published meeting corpus.
  const signSuggestion = useMemo(() => {
    const corpusParts = [
      sanitizeHandoffLine(meetingTitle, 200),
      ...evidence.decisions.map((d) => d.text),
      ...evidence.highlights.map((h) => h.text),
      ...evidence.actionItems.map((i) => i.title),
    ].filter(Boolean);
    return suggestSignTemplateKind(corpusParts.join(' '));
  }, [meetingTitle, evidence]);

  const effectiveSignKind: SignStarterTemplateKind = selectedSignKind ?? signSuggestion.kind;

  // Deterministic live draft assembly (re-runs whenever checkboxes change, unless user manually edited the field).
  const quoteDraftAssembly = useMemo(
    () =>
      assembleQuoteDraftNotesWithMeta({
        locale,
        meetingTitle,
        decisions: checkedDecisions,
        actionItems: checkedActionItems,
        highlights: checkedHighlights,
      }),
    [locale, meetingTitle, checkedDecisions, checkedActionItems, checkedHighlights],
  );
  const assembledQuoteNotes = quoteDraftAssembly.notes;

  const esignBriefAssembly = useMemo(
    () =>
      assembleEsignReferenceBriefWithMeta({
        locale,
        meetingTitle,
        templateLabel: copy.templateKindLabels[effectiveSignKind],
        partyLabels: [
          ...linked.parties.map((p) => sanitizeHandoffLine(p.label, 120)).filter(Boolean),
          ...(linked.parties.length === 0 && resolvedCustomerLabel ? [resolvedCustomerLabel] : []),
        ],
        dealLabel: resolvedDealLabel || null,
        decisions: checkedDecisions,
        actionItems: checkedActionItems,
        highlights: checkedHighlights,
      }),
    [
      locale,
      meetingTitle,
      copy.templateKindLabels,
      effectiveSignKind,
      linked.parties,
      resolvedCustomerLabel,
      resolvedDealLabel,
      checkedDecisions,
      checkedActionItems,
      checkedHighlights,
    ],
  );
  const assembledEsignBrief = esignBriefAssembly.text;

  const safeOrigin =
    typeof window !== 'undefined' &&
    typeof window.location?.origin === 'string' &&
    (window.location.protocol === 'http:' || window.location.protocol === 'https:')
      ? window.location.origin
      : '';

  const assembledProjectTask = useMemo(
    () =>
      assembleProjectTaskDraft({
        locale,
        slug,
        meetingId,
        meetingTitle,
        origin: safeOrigin,
        decisions: checkedDecisions,
        actionItems: checkedActionItems,
        highlights: checkedHighlights,
      }),
    [locale, slug, meetingId, meetingTitle, safeOrigin, checkedDecisions, checkedActionItems, checkedHighlights],
  );

  useEffect(() => {
    if (openKind === 'quote' && !quoteNotesEdited) {
      setQuoteNotes(assembledQuoteNotes);
    }
  }, [openKind, quoteNotesEdited, assembledQuoteNotes]);

  useEffect(() => {
    if (openKind === 'esign' && !esignBriefEdited) {
      setEsignBrief(assembledEsignBrief);
    }
  }, [openKind, esignBriefEdited, assembledEsignBrief]);

  useEffect(() => {
    if (openKind !== 'project_task') return;
    if (!taskTitleEdited) setTaskTitle(assembledProjectTask.title);
    if (!taskDescriptionEdited) setTaskDescription(assembledProjectTask.description);
    if (!taskDueDateEdited) setTaskDueDate(assembledProjectTask.dueDate);
    if (!taskChecklistEdited) setTaskChecklistText(assembledProjectTask.checklistText);
  }, [
    openKind,
    assembledProjectTask,
    taskTitleEdited,
    taskDescriptionEdited,
    taskDueDateEdited,
    taskChecklistEdited,
  ]);

  // --- Mutations ---
  const saveQuoteMutation = useMutation({
    mutationFn: async (vars: { dealId: string; notes: string; scope: ScopeGuard }) =>
      orpc.crm.quotes.save.call({
        dealId: vars.dealId,
        lines: [],
        ...(vars.notes ? { notes: vars.notes } : {}),
      }),
    onMutate: () => {
      setQuoteError(null);
    },
    onSuccess: (savedQuote, vars) => {
      if (getCacheEpoch(queryClient) === vars.scope.cacheEpoch) {
        void queryClient.invalidateQueries({ queryKey: orpc.crm.quotes.byDeal.key({ input: { dealId: vars.dealId } }) });
        void queryClient.invalidateQueries({ queryKey: orpc.crm.quotes.list.key() });
      }
      if (!isSameScope(vars.scope)) return;
      setOpenKind(null);
      toast(copy.quote.savedToast, 'success');
      announce(copy.quote.savedToast);
      void navigate({
        to: '/$slug/deals/$dealId',
        params: { slug: vars.scope.slug, dealId: vars.dealId },
        search: { tab: 'quotes', quote: savedQuote.id },
      });
    },
    onError: (err, vars) => {
      if (!isSameScope(vars.scope)) return;
      setQuoteError(errorMessage(err));
    },
    onSettled: (_data, _err, vars) => {
      if (isSameScope(vars.scope)) {
        quoteInFlightRef.current = false;
      }
    },
  });

  // Atomic project-scoped task creation (projects.createTask) prevents private-project RLS exposure
  // and orphan tasks; a stable idempotencyKey is reused on retries until inputs change.
  const submitProjectTaskMutation = useMutation({
    mutationFn: async (vars: {
      projectId: string;
      title: string;
      description: string;
      dueIso: string | undefined;
      checklist: ReturnType<typeof parseProjectTaskChecklist>;
      idempotencyKey: string;
      scope: ScopeGuard;
    }): Promise<{ projectId: string; taskId: string }> =>
      orpc.projects.createTask.call({
        projectId: vars.projectId,
        title: vars.title,
        ...(vars.description ? { description: vars.description } : {}),
        assigneePositionId: null,
        ...(vars.dueIso ? { due: vars.dueIso } : {}),
        ...(vars.checklist.length > 0 ? { checklist: vars.checklist } : {}),
        idempotencyKey: vars.idempotencyKey,
      }),
    onMutate: () => {
      setTaskError(null);
    },
    onSuccess: (res, vars) => {
      if (getCacheEpoch(queryClient) === vars.scope.cacheEpoch) {
        void queryClient.invalidateQueries({ queryKey: orpc.tasks.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.projects.get.key({ input: { id: res.projectId } }) });
        void queryClient.invalidateQueries({ queryKey: orpc.projects.board.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.projects.list.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.projects.taskProjects.key() });
      }
      if (!isSameScope(vars.scope)) return;
      setCompletedTaskResult({ projectId: res.projectId, taskId: res.taskId });
      toast(copy.projectTask.createdToast, 'success');
      announce(copy.projectTask.createdToast);
    },
    onError: (err, vars) => {
      if (!isSameScope(vars.scope)) return;
      setTaskError(errorMessage(err));
    },
    onSettled: (_data, _err, vars) => {
      if (isSameScope(vars.scope)) {
        taskInFlightRef.current = false;
      }
    },
  });

  if (availableKinds.length === 0) {
    return null;
  }

  const openDialog = (kind: HandoffDraftKind) => {
    setOpenKind(kind);
    setAudienceConfirmed(false);
    setEvidenceInitializedForKind(null);
    setQuoteError(null);
    setQuoteNotesEdited(false);
    // Preserve edited eSign brief and chosen template kind within the same meeting scope
    // so returning from ContractDrafterDialog does not discard reviewed edits.
    if (kind !== 'esign') {
      setSelectedSignKind(null);
      setEsignBriefEdited(false);
    }
    setTaskError(null);
    setTaskTitleEdited(false);
    setTaskDescriptionEdited(false);
    setTaskDueDateEdited(false);
    setTaskChecklistEdited(false);
    setCompletedTaskResult(null);
    createKeyRef.current = null;
  };

  const handleCloseDialog = (nextOpen: boolean) => {
    if (!nextOpen) {
      if (saveQuoteMutation.isPending || submitProjectTaskMutation.isPending) return;
      setOpenKind(null);
    }
  };

  const toggleSelection = (
    setter: Dispatch<SetStateAction<ReadonlySet<string>>>,
    id: string,
    checked: boolean,
  ) => {
    createKeyRef.current = null;
    setter((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const handleCopyText = async (text: string): Promise<boolean> => {
    if (!text.trim()) return false;
    const scope = captureScope();
    const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
    const ok = await copyTranscriptQuote(text, clipboard);
    if (!isSameScope(scope)) return false;
    if (ok) {
      toast(copy.copySuccessToast, 'success');
      announce(copy.copySuccessToast);
    } else {
      toast(copy.copyFailedToast, 'error');
      announce(copy.copyFailedToast);
    }
    return ok;
  };

  const handleCopyQuoteAndOpen = async () => {
    if (quoteBlockedByLoading || saveQuoteMutation.isPending) return;
    const cleanNotes = sanitizeHandoffMultiline(quoteNotes, QUOTE_TEXT_MAX);
    const scope = captureScope();
    if (cleanNotes) {
      const copied = await handleCopyText(cleanNotes);
      // Keep the dialog open if clipboard write fails so reviewed/edited notes are never discarded.
      if (!copied) return;
    }
    if (!isSameScope(scope)) return;
    setOpenKind(null);
    if (linked.deal) {
      void navigate({
        to: '/$slug/deals/$dealId',
        params: { slug, dealId: linked.deal.targetId },
        search: { tab: 'quotes' },
      });
    } else if (linked.parties[0]) {
      void navigate({
        to: '/$slug/contacts/$contactId',
        params: { slug, contactId: linked.parties[0].targetId },
        search: { tab: 'deals' },
      });
    } else {
      void navigate({ to: '/$slug/deals', params: { slug } });
    }
  };

  const evidenceLoading =
    isDialogOpen &&
    (linksQuery.isPending || resultsPending || highlightsQuery.isPending || transcriptQuery.isPending);
  const hasAnyEvidence =
    evidence.decisions.length > 0 || evidence.actionItems.length > 0 || evidence.highlights.length > 0;

  const audienceBlocked = isRestrictedVisibility && !audienceConfirmed;
  const quoteBlockedByLoading = linksQuery.isPending || (evidenceLoading && !quoteNotesEdited);
  const taskUserEdited = taskTitleEdited || taskDescriptionEdited || taskDueDateEdited || taskChecklistEdited;
  const projectsLoading = linksQuery.isPending || linkedProjectPending || (needsProjectsList && projectsListQuery.isPending);
  const taskBlockedByLoading = projectsLoading || (evidenceLoading && !taskUserEdited);

  const handleSaveQuoteDraft = (e: FormEvent) => {
    e.preventDefault();
    if (quoteInFlightRef.current || saveQuoteMutation.isPending || quoteBlockedByLoading || !linked.deal) return;
    if (audienceBlocked) {
      setQuoteError(copy.audienceAckRequiredError);
      return;
    }
    quoteInFlightRef.current = true;
    const cleanNotes = sanitizeHandoffMultiline(quoteNotes, QUOTE_TEXT_MAX);
    saveQuoteMutation.mutate({
      dealId: linked.deal.targetId,
      notes: cleanNotes,
      scope: captureScope(),
    });
  };

  const handleOpenContractDrafter = () => {
    drafterScopeRef.current = captureScope();
    setOpenKind(null);
    setDrafterOpen(true);
  };

  const handleProjectTaskSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (
      taskInFlightRef.current ||
      submitProjectTaskMutation.isPending ||
      taskBlockedByLoading ||
      completedTaskResult !== null
    ) {
      return;
    }
    if (audienceBlocked) {
      setTaskError(copy.audienceAckRequiredError);
      return;
    }
    if (!effectiveProjectId) {
      setTaskError(copy.projectTask.projectRequiredError);
      return;
    }

    const cleanTitle = sanitizeHandoffLine(taskTitle, HANDOFF_TASK_TITLE_MAX);
    if (!cleanTitle) {
      setTaskError(copy.projectTask.titleRequiredError);
      return;
    }

    const trimmedDue = taskDueDate.trim();
    if (trimmedDue !== '' && normalizeHandoffIsoDay(trimmedDue) === null) {
      setTaskError(copy.projectTask.dueDateInvalidError);
      return;
    }

    const cleanDescription = sanitizeHandoffMultiline(taskDescription, HANDOFF_TASK_DESCRIPTION_MAX);
    const dueIso = handoffDayToDueIso(trimmedDue);
    const checklist = parseProjectTaskChecklist(taskChecklistText);

    if (!createKeyRef.current) {
      createKeyRef.current = createHandoffUuid();
    }

    taskInFlightRef.current = true;
    submitProjectTaskMutation.mutate({
      projectId: effectiveProjectId,
      title: cleanTitle,
      description: cleanDescription,
      dueIso,
      checklist,
      idempotencyKey: createKeyRef.current,
      scope: captureScope(),
    });
  };

  return (
    <section
      aria-labelledby={headingId}
      className="rounded-xl border border-border bg-card/70 px-3.5 py-2.5"
      data-testid="meeting-handoff-drafts"
    >
      <div role="status" aria-live="polite" className="sr-only" data-testid="meeting-handoff-live">
        {liveAnnouncement.text ? <span key={liveAnnouncement.seq}>{liveAnnouncement.text}</span> : null}
      </div>

      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <h2 id={headingId} className="text-xs font-semibold text-foreground">
            {copy.barTitle}
          </h2>
          <p className="text-xs text-muted-foreground">{copy.barHint}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2" data-testid="meeting-handoff-launcher">
          {availableKinds.map((kind) => (
            <Button
              key={kind}
              type="button"
              size="sm"
              variant="outline"
              className="text-xs max-md:min-h-11"
              onClick={() => openDialog(kind)}
              data-testid={`meeting-handoff-open-${kind}`}
            >
              {copy.buttons[kind]}
            </Button>
          ))}
        </div>
      </div>

      <Dialog open={isDialogOpen} onOpenChange={handleCloseDialog}>
        <DialogContent
          closeLabel={copy.dialogCloseLabel}
          className="sm:max-w-2xl"
          data-testid="meeting-handoff-dialog"
        >
          {openKind !== null && (
            <>
              <DialogHeader>
                <DialogTitle data-testid="meeting-handoff-dialog-title">
                  {copy.dialogTitles[openKind]}
                </DialogTitle>
                <DialogDescription className="text-xs">
                  {copy.dialogDescriptions[openKind]}
                </DialogDescription>
              </DialogHeader>

              {/* Selectable Evidence Panel */}
              <div
                className="min-w-0 space-y-3 rounded-lg border border-border bg-muted/30 p-3"
                data-testid="meeting-handoff-evidence"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-foreground">{copy.evidenceSectionTitle}</span>
                  <span className="text-xs text-muted-foreground">{copy.evidencePublishedNote}</span>
                </div>

                {evidenceLoading ? (
                  <p className="text-xs text-muted-foreground" data-testid="meeting-handoff-evidence-loading">
                    {copy.evidenceLoading}
                  </p>
                ) : evidenceHasError ? (
                  <Alert variant="destructive" className="p-2.5 text-xs" data-testid="handoff-evidence-error">
                    <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-xs text-foreground">
                      <span>{copy.evidenceError}</span>
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        className="text-xs max-md:min-h-11"
                        onClick={() => {
                          if (resultsHasError) void resultsQuery.refetch();
                          if (highlightsQuery.isError) void highlightsQuery.refetch();
                          if (transcriptQuery.isError) void transcriptQuery.refetch();
                        }}
                        data-testid="handoff-evidence-retry"
                      >
                        {copy.retryButton}
                      </Button>
                    </AlertDescription>
                  </Alert>
                ) : !hasAnyEvidence ? (
                  <p className="text-xs text-muted-foreground" data-testid="meeting-handoff-evidence-empty">
                    {copy.evidenceEmpty}
                  </p>
                ) : (
                  <div className="max-h-48 space-y-3 overflow-y-auto pr-1">
                    {evidence.decisions.length > 0 && (
                      <div className="space-y-1.5">
                        <p className="text-xs font-medium text-muted-foreground">{copy.evidenceDecisionsLabel}</p>
                        <ul className="space-y-1.5">
                          {evidence.decisions.map((decision) => {
                            const checkboxId = `${idPrefix}-${decision.id}`;
                            const isChecked = selectedDecisionIds.has(decision.id);
                            return (
                              <li key={decision.id} className="flex items-start gap-2">
                                <Checkbox
                                  id={checkboxId}
                                  className="mt-0.5"
                                  checked={isChecked}
                                  onCheckedChange={(next) =>
                                    toggleSelection(setSelectedDecisionIds, decision.id, Boolean(next))
                                  }
                                  data-testid={`handoff-evidence-decision-${decision.index}`}
                                />
                                <Label
                                  htmlFor={checkboxId}
                                  className="block min-w-0 flex-1 cursor-pointer break-words text-xs leading-snug font-normal text-foreground"
                                >
                                  {decision.text}
                                </Label>
                              </li>
                            );
                          })}
                        </ul>
                      </div>
                    )}

                    {evidence.actionItems.length > 0 && (
                      <div className="space-y-1.5">
                        <p className="text-xs font-medium text-muted-foreground">{copy.evidenceActionItemsLabel}</p>
                        <ul className="space-y-1.5">
                          {evidence.actionItems.map((item) => {
                            const checkboxId = `${idPrefix}-${item.id}`;
                            const isChecked = selectedItemIds.has(item.id);
                            return (
                              <li key={item.id} className="flex items-start gap-2">
                                <Checkbox
                                  id={checkboxId}
                                  className="mt-0.5"
                                  checked={isChecked}
                                  onCheckedChange={(next) =>
                                    toggleSelection(setSelectedItemIds, item.id, Boolean(next))
                                  }
                                  data-testid={`handoff-evidence-item-${item.itemId}`}
                                />
                                <Label
                                  htmlFor={checkboxId}
                                  className="flex min-w-0 flex-1 cursor-pointer flex-wrap items-center gap-1.5 text-xs leading-snug font-normal text-foreground"
                                >
                                  <span className="break-words">{item.title}</span>
                                  {item.whenDate && (
                                    <Badge variant="outline" className="text-xs tabular-nums">
                                      {item.whenDate}
                                    </Badge>
                                  )}
                                </Label>
                              </li>
                            );
                          })}
                        </ul>
                      </div>
                    )}

                    {evidence.highlights.length > 0 && (
                      <div className="space-y-1.5">
                        <p className="text-xs font-medium text-muted-foreground">{copy.evidenceHighlightsLabel}</p>
                        <ul className="space-y-1.5">
                          {evidence.highlights.map((hl) => {
                            const checkboxId = `${idPrefix}-${hl.id}`;
                            const isChecked = selectedHighlightIds.has(hl.id);
                            return (
                              <li key={hl.id} className="flex items-start gap-2">
                                <Checkbox
                                  id={checkboxId}
                                  className="mt-0.5"
                                  checked={isChecked}
                                  onCheckedChange={(next) =>
                                    toggleSelection(setSelectedHighlightIds, hl.id, Boolean(next))
                                  }
                                  data-testid={`handoff-evidence-highlight-${hl.highlightId}`}
                                />
                                <Label
                                  htmlFor={checkboxId}
                                  className="block min-w-0 flex-1 cursor-pointer break-words text-xs leading-snug font-normal text-foreground"
                                >
                                  <span className="mr-1.5 font-mono text-xs text-muted-foreground">
                                    [{hl.timestampLabel}]
                                  </span>
                                  {hl.speakerLabel ? <span className="font-medium">{hl.speakerLabel}: </span> : null}
                                  <span>{hl.text}</span>
                                </Label>
                              </li>
                            );
                          })}
                        </ul>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Flow 1: Quote Draft */}
              {openKind === 'quote' && (
                <form className="min-w-0 space-y-3" onSubmit={handleSaveQuoteDraft} data-testid="meeting-handoff-quote-form">
                  {linksQuery.isError && (
                    <Alert variant="destructive" className="p-3 text-xs" data-testid="handoff-links-error">
                      <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-xs text-foreground">
                        <span>{copy.linksError}</span>
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          className="text-xs max-md:min-h-11"
                          onClick={() => {
                            void linksQuery.refetch();
                          }}
                          data-testid="handoff-links-retry"
                        >
                          {copy.retryButton}
                        </Button>
                      </AlertDescription>
                    </Alert>
                  )}

                  <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
                    {linked.deal && (
                      <Badge
                        variant="secondary"
                        className="max-w-full text-xs"
                        data-testid="handoff-quote-deal-badge"
                      >
                        <span className="min-w-0 truncate">
                          {copy.quote.linkedDealLabel}:{' '}
                          {resolvedDealLabel || (linkedDealQuery.isPending ? copy.loadingRecord : copy.unnamedRecord)}
                        </span>
                      </Badge>
                    )}
                    {(linked.parties[0] || resolvedCustomerLabel) && (
                      <Badge
                        variant="outline"
                        className="max-w-full text-xs"
                        data-testid="handoff-quote-party-badge"
                      >
                        <span className="min-w-0 truncate">
                          {copy.quote.linkedCustomerLabel}: {resolvedCustomerLabel || copy.unnamedRecord}
                        </span>
                      </Badge>
                    )}
                  </div>

                  {!linksQuery.isPending && !linksQuery.isError && !linked.deal && (
                    <Alert className="p-3 text-xs" data-testid="handoff-quote-no-deal-alert">
                      <AlertDescription className="space-y-2 text-xs text-foreground">
                        <p>{linked.parties[0] ? copy.quote.noDealNotice : copy.quote.noCrmLinkNotice}</p>
                        <div className="flex flex-wrap items-center gap-2">
                          {linked.parties[0] && (
                            <Link
                              to="/$slug/contacts/$contactId"
                              params={{ slug, contactId: linked.parties[0].targetId }}
                              search={{ tab: 'deals' }}
                              className={buttonVariants({ variant: 'outline', size: 'sm', className: 'text-xs max-md:min-h-11' })}
                              data-testid="handoff-quote-open-customer"
                            >
                              {copy.quote.openCustomerLink}
                            </Link>
                          )}
                          <Link
                            to="/$slug/deals"
                            params={{ slug }}
                            className={buttonVariants({ variant: 'outline', size: 'sm', className: 'text-xs max-md:min-h-11' })}
                            data-testid="handoff-quote-open-deals"
                          >
                            {copy.quote.openDealsLink}
                          </Link>
                        </div>
                      </AlertDescription>
                    </Alert>
                  )}

                  <div className="space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <Label htmlFor={`${idPrefix}-quote-notes`} className="text-xs font-medium">
                        {copy.quote.notesLabel}
                      </Label>
                      <div className="flex items-center gap-2">
                        {quoteNotesEdited && (
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            className="text-xs max-md:min-h-11"
                            onClick={() => {
                              setQuoteNotesEdited(false);
                              setQuoteNotes(assembledQuoteNotes);
                            }}
                            data-testid="handoff-quote-resync"
                          >
                            {copy.resyncEvidenceButton}
                          </Button>
                        )}
                        <span className="text-xs tabular-nums text-muted-foreground" data-testid="handoff-quote-char-count">
                          {copy.quote.charCount(quoteNotes.length, QUOTE_TEXT_MAX)}
                        </span>
                      </div>
                    </div>
                    <Textarea
                      id={`${idPrefix}-quote-notes`}
                      rows={6}
                      maxLength={QUOTE_TEXT_MAX}
                      value={quoteNotes}
                      placeholder={copy.quote.notesPlaceholder}
                      disabled={saveQuoteMutation.isPending}
                      onChange={(e) => {
                        setQuoteNotesEdited(true);
                        setQuoteNotes(clampCodePointText(e.target.value, QUOTE_TEXT_MAX));
                      }}
                      className="max-md:text-base md:text-xs"
                      data-testid="handoff-quote-notes"
                    />
                    {!quoteNotesEdited && quoteDraftAssembly.truncated && (
                      <p className="text-xs text-muted-foreground" data-testid="handoff-quote-truncated-notice">
                        {copy.quote.truncatedNotice}
                      </p>
                    )}
                  </div>

                  {isRestrictedVisibility && (
                    <Alert className="p-3 text-xs" data-testid="handoff-audience-warning">
                      <AlertDescription className="space-y-2 text-xs text-foreground">
                        <p>{copy.audienceWarningBody}</p>
                        <div className="flex items-start gap-2">
                          <Checkbox
                            id={`${idPrefix}-quote-audience-ack`}
                            className="mt-0.5"
                            checked={audienceConfirmed}
                            onCheckedChange={(next) => {
                              setAudienceConfirmed(Boolean(next));
                              setQuoteError(null);
                            }}
                            data-testid="handoff-audience-ack-checkbox"
                          />
                          <Label
                            htmlFor={`${idPrefix}-quote-audience-ack`}
                            className="block min-w-0 flex-1 cursor-pointer break-words text-xs leading-snug font-medium text-foreground"
                          >
                            {copy.audienceAckLabel}
                          </Label>
                        </div>
                      </AlertDescription>
                    </Alert>
                  )}

                  {quoteError && (
                    <div data-testid="handoff-quote-error">
                      <ErrorText>{quoteError}</ErrorText>
                    </div>
                  )}

                  <DialogFooter>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={saveQuoteMutation.isPending}
                      onClick={() => setOpenKind(null)}
                      className="text-xs max-md:min-h-11"
                    >
                      {copy.cancelButton}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={saveQuoteMutation.isPending || quoteBlockedByLoading}
                      onClick={() => {
                        void handleCopyQuoteAndOpen();
                      }}
                      className="text-xs max-md:min-h-11"
                      data-testid="handoff-quote-copy-open"
                    >
                      {copy.quote.copyAndOpenButton}
                    </Button>
                    {linked.deal && (
                      <Button
                        type="submit"
                        size="sm"
                        loading={saveQuoteMutation.isPending}
                        disabled={saveQuoteMutation.isPending || quoteBlockedByLoading || audienceBlocked}
                        className="text-xs max-md:min-h-11"
                        data-testid="handoff-quote-save"
                      >
                        {copy.quote.saveDraftButton}
                      </Button>
                    )}
                  </DialogFooter>
                </form>
              )}

              {/* Flow 2: eSign Contract Draft */}
              {openKind === 'esign' && (
                <div className="min-w-0 space-y-3" data-testid="meeting-handoff-esign-panel">
                  {linksQuery.isError && (
                    <Alert variant="destructive" className="p-3 text-xs" data-testid="handoff-links-error">
                      <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-xs text-foreground">
                        <span>{copy.linksError}</span>
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          className="text-xs max-md:min-h-11"
                          onClick={() => {
                            void linksQuery.refetch();
                          }}
                          data-testid="handoff-links-retry"
                        >
                          {copy.retryButton}
                        </Button>
                      </AlertDescription>
                    </Alert>
                  )}

                  <div className="space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <Label htmlFor={`${idPrefix}-esign-kind`} className="text-xs font-medium">
                        {copy.esign.templateLabel}
                      </Label>
                      {signSuggestion.matched && (
                        <Badge variant="secondary" className="text-xs" data-testid="handoff-esign-suggested-badge">
                          {copy.esign.suggestedBadge}
                        </Badge>
                      )}
                    </div>
                    <NativeSelect
                      id={`${idPrefix}-esign-kind`}
                      value={effectiveSignKind}
                      onChange={(e) => {
                        const val = e.target.value as SignStarterTemplateKind;
                        if (SIGN_STARTER_TEMPLATE_KINDS.includes(val)) {
                          setSelectedSignKind(val);
                        }
                      }}
                      className="w-full text-xs max-md:min-h-11"
                      data-testid="handoff-esign-kind-select"
                    >
                      {SIGN_STARTER_TEMPLATE_KINDS.map((kind) => (
                        <NativeSelectOption key={kind} value={kind}>
                          {copy.templateKindLabels[kind]}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                    {esignCrmContacts.length > 0 && (
                      <p className="text-xs text-muted-foreground" data-testid="handoff-esign-crm-hint">
                        {copy.esign.crmContactsHint(esignCrmContacts.length)}
                      </p>
                    )}
                  </div>

                  <div className="space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <Label htmlFor={`${idPrefix}-esign-brief`} className="text-xs font-medium">
                        {copy.esign.briefLabel}
                      </Label>
                      {esignBriefEdited && (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          className="text-xs max-md:min-h-11"
                          onClick={() => {
                            setEsignBriefEdited(false);
                            setEsignBrief(assembledEsignBrief);
                          }}
                          data-testid="handoff-esign-resync"
                        >
                          {copy.resyncEvidenceButton}
                        </Button>
                      )}
                    </div>
                    <Textarea
                      id={`${idPrefix}-esign-brief`}
                      rows={6}
                      maxLength={HANDOFF_ESIGN_BRIEF_MAX}
                      value={esignBrief}
                      placeholder={copy.esign.briefPlaceholder}
                      onChange={(e) => {
                        setEsignBriefEdited(true);
                        setEsignBrief(clampCodePointText(e.target.value, HANDOFF_ESIGN_BRIEF_MAX));
                      }}
                      className="max-md:text-base md:text-xs"
                      data-testid="handoff-esign-brief"
                    />
                    {!esignBriefEdited && esignBriefAssembly.truncated && (
                      <p className="text-xs text-muted-foreground" data-testid="handoff-esign-truncated-notice">
                        {copy.esign.truncatedNotice}
                      </p>
                    )}
                    <p className="text-xs text-muted-foreground">{copy.esign.neverAutoSendHint}</p>
                    {isRestrictedVisibility && (
                      <Alert className="p-2.5 text-xs" data-testid="handoff-audience-warning">
                        <AlertDescription className="text-xs text-foreground">
                          {copy.audienceWarningBody}
                        </AlertDescription>
                      </Alert>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-3 text-xs">
                    <Link
                      to="/$slug/sign/templates"
                      params={{ slug }}
                      className="inline-flex items-center text-xs font-medium text-link underline max-md:min-h-11"
                      data-testid="handoff-esign-templates-link"
                    >
                      {copy.esign.openTemplatesLink}
                    </Link>
                    <Link
                      to="/$slug/sign/envelopes"
                      params={{ slug }}
                      className="inline-flex items-center text-xs font-medium text-link underline max-md:min-h-11"
                      data-testid="handoff-esign-envelopes-link"
                    >
                      {copy.esign.openEnvelopesLink}
                    </Link>
                  </div>

                  <DialogFooter>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => setOpenKind(null)}
                      className="text-xs max-md:min-h-11"
                    >
                      {copy.cancelButton}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={!esignBrief.trim()}
                      onClick={() => {
                        void handleCopyText(esignBrief);
                      }}
                      className="text-xs max-md:min-h-11"
                      data-testid="handoff-esign-copy-brief"
                    >
                      {copy.esign.copyBriefButton}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      onClick={handleOpenContractDrafter}
                      className="text-xs max-md:min-h-11"
                      data-testid="handoff-esign-open-drafter"
                    >
                      {copy.esign.openDrafterButton}
                    </Button>
                  </DialogFooter>
                </div>
              )}

              {/* Flow 3: Project Task */}
              {openKind === 'project_task' && (
                <form
                  className="min-w-0 space-y-3"
                  onSubmit={handleProjectTaskSubmit}
                  data-testid="meeting-handoff-project-task-form"
                >
                  {completedTaskResult ? (
                    <Alert className="p-3 text-xs" data-testid="handoff-task-success">
                      <AlertDescription className="space-y-2 text-xs text-foreground">
                        <p className="font-medium">{copy.projectTask.createdSuccessTitle}</p>
                        <div className="flex flex-wrap items-center gap-2">
                          <Link
                            to="/$slug/projects/$id"
                            params={{ slug, id: completedTaskResult.projectId }}
                            className={buttonVariants({ variant: 'default', size: 'sm', className: 'text-xs max-md:min-h-11' })}
                            data-testid="handoff-task-open-project"
                          >
                            {copy.projectTask.openProjectLink}
                          </Link>
                          <Link
                            to="/$slug/tasks/$id"
                            params={{ slug, id: completedTaskResult.taskId }}
                            className={buttonVariants({ variant: 'outline', size: 'sm', className: 'text-xs max-md:min-h-11' })}
                            data-testid="handoff-task-open-task"
                          >
                            {copy.projectTask.openTaskLink}
                          </Link>
                        </div>
                      </AlertDescription>
                    </Alert>
                  ) : (
                    <>
                      {linksQuery.isError && (
                        <Alert variant="destructive" className="p-3 text-xs" data-testid="handoff-links-error">
                          <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-xs text-foreground">
                            <span>{copy.linksError}</span>
                            <Button
                              type="button"
                              size="xs"
                              variant="outline"
                              className="text-xs max-md:min-h-11"
                              onClick={() => {
                                void linksQuery.refetch();
                              }}
                              data-testid="handoff-links-retry"
                            >
                              {copy.retryButton}
                            </Button>
                          </AlertDescription>
                        </Alert>
                      )}

                      {linkedProjectUnavailable && (
                        <Alert className="p-3 text-xs" data-testid="handoff-linked-project-unavailable">
                          <AlertDescription className="text-xs text-foreground">
                            {copy.projectTask.linkedProjectUnavailableNotice}
                          </AlertDescription>
                        </Alert>
                      )}

                      <div className="space-y-1.5">
                        <Label htmlFor={`${idPrefix}-project-select`} className="text-xs font-medium">
                          {copy.projectTask.projectLabel}
                        </Label>
                        {projectsLoading ? (
                          <p className="text-xs text-muted-foreground" data-testid="handoff-projects-loading">
                            {copy.projectTask.projectsLoading}
                          </p>
                        ) : needsProjectsList && projectsListQuery.isError ? (
                          <Alert variant="destructive" className="p-3 text-xs" data-testid="handoff-projects-error">
                            <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-xs text-foreground">
                              <span>{copy.projectTask.projectsError}</span>
                              <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                className="text-xs max-md:min-h-11"
                                onClick={() => {
                                  void projectsListQuery.refetch();
                                }}
                                data-testid="handoff-projects-retry"
                              >
                                {copy.retryButton}
                              </Button>
                            </AlertDescription>
                          </Alert>
                        ) : projectOptions.length === 0 ? (
                          <Alert className="p-3 text-xs" data-testid="handoff-no-projects-alert">
                            <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-xs text-foreground">
                              <span>{copy.projectTask.noProjectsNotice}</span>
                              <Link
                                to="/$slug/projects"
                                params={{ slug }}
                                className="inline-flex items-center font-medium text-link underline max-md:min-h-11"
                              >
                                {copy.projectTask.openProjectsLink}
                              </Link>
                            </AlertDescription>
                          </Alert>
                        ) : (
                          <NativeSelect
                            id={`${idPrefix}-project-select`}
                            value={effectiveProjectId}
                            disabled={submitProjectTaskMutation.isPending}
                            onChange={(e) => {
                              createKeyRef.current = null;
                              setSelectedProjectId(e.target.value);
                            }}
                            className="w-full text-xs max-md:min-h-11"
                            data-testid="handoff-task-project-select"
                          >
                            {projectOptions.map((project) => (
                              <NativeSelectOption key={project.id} value={project.id}>
                                {project.name}
                              </NativeSelectOption>
                            ))}
                          </NativeSelect>
                        )}
                      </div>

                      <div className="space-y-1.5">
                        <Label htmlFor={`${idPrefix}-task-title`} className="text-xs font-medium">
                          {copy.projectTask.titleLabel}
                        </Label>
                        <Input
                          id={`${idPrefix}-task-title`}
                          value={taskTitle}
                          maxLength={HANDOFF_TASK_TITLE_MAX}
                          placeholder={copy.projectTask.titlePlaceholder}
                          disabled={submitProjectTaskMutation.isPending}
                          onChange={(e) => {
                            createKeyRef.current = null;
                            setTaskTitleEdited(true);
                            setTaskTitle(e.target.value);
                          }}
                          className="max-md:min-h-11 max-md:text-base md:text-xs"
                          data-testid="handoff-task-title"
                        />
                      </div>

                      <div className="space-y-1.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <Label htmlFor={`${idPrefix}-task-desc`} className="text-xs font-medium">
                            {copy.projectTask.descriptionLabel}
                          </Label>
                          {(taskTitleEdited || taskDescriptionEdited || taskDueDateEdited || taskChecklistEdited) && (
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              className="text-xs max-md:min-h-11"
                              onClick={() => {
                                createKeyRef.current = null;
                                setTaskTitleEdited(false);
                                setTaskDescriptionEdited(false);
                                setTaskDueDateEdited(false);
                                setTaskChecklistEdited(false);
                                setTaskTitle(assembledProjectTask.title);
                                setTaskDescription(assembledProjectTask.description);
                                setTaskDueDate(assembledProjectTask.dueDate);
                                setTaskChecklistText(assembledProjectTask.checklistText);
                              }}
                              data-testid="handoff-task-resync"
                            >
                              {copy.resyncEvidenceButton}
                            </Button>
                          )}
                        </div>
                        <Textarea
                          id={`${idPrefix}-task-desc`}
                          rows={5}
                          maxLength={HANDOFF_TASK_DESCRIPTION_MAX}
                          value={taskDescription}
                          placeholder={copy.projectTask.descriptionPlaceholder}
                          disabled={submitProjectTaskMutation.isPending}
                          onChange={(e) => {
                            createKeyRef.current = null;
                            setTaskDescriptionEdited(true);
                            setTaskDescription(e.target.value);
                          }}
                          className="max-md:text-base md:text-xs"
                          data-testid="handoff-task-description"
                        />
                        {!taskDescriptionEdited && assembledProjectTask.descriptionTruncated && (
                          <p className="text-xs text-muted-foreground" data-testid="handoff-task-truncated-notice">
                            {copy.projectTask.descriptionTruncatedNotice}
                          </p>
                        )}
                      </div>

                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <div className="space-y-1.5">
                          <Label htmlFor={`${idPrefix}-task-due`} className="text-xs font-medium">
                            {copy.projectTask.dueDateLabel}
                          </Label>
                          <DateInput
                            id={`${idPrefix}-task-due`}
                            kind="day"
                            value={taskDueDate}
                            disabled={submitProjectTaskMutation.isPending}
                            onChange={(next) => {
                              createKeyRef.current = null;
                              setTaskDueDateEdited(true);
                              setTaskDueDate(next);
                            }}
                            inputClassName="max-md:min-h-11 max-md:text-base md:text-xs"
                            data-testid="handoff-task-due"
                          />
                        </div>

                        <div className="space-y-1.5">
                          <Label htmlFor={`${idPrefix}-task-checklist`} className="text-xs font-medium">
                            {copy.projectTask.checklistLabel}
                          </Label>
                          <Textarea
                            id={`${idPrefix}-task-checklist`}
                            rows={3}
                            value={taskChecklistText}
                            placeholder={copy.projectTask.checklistPlaceholder}
                            disabled={submitProjectTaskMutation.isPending}
                            onChange={(e) => {
                              createKeyRef.current = null;
                              setTaskChecklistEdited(true);
                              setTaskChecklistText(e.target.value);
                            }}
                            className="max-md:text-base md:text-xs"
                            data-testid="handoff-task-checklist"
                          />
                          <p className="text-xs text-muted-foreground">{copy.projectTask.checklistHint}</p>
                        </div>
                      </div>

                      {isRestrictedVisibility && (
                        <Alert className="p-3 text-xs" data-testid="handoff-audience-warning">
                          <AlertDescription className="space-y-2 text-xs text-foreground">
                            <p>{copy.audienceWarningBody}</p>
                            <div className="flex items-start gap-2">
                              <Checkbox
                                id={`${idPrefix}-task-audience-ack`}
                                className="mt-0.5"
                                checked={audienceConfirmed}
                                onCheckedChange={(next) => {
                                  setAudienceConfirmed(Boolean(next));
                                  setTaskError(null);
                                }}
                                data-testid="handoff-audience-ack-checkbox"
                              />
                              <Label
                                htmlFor={`${idPrefix}-task-audience-ack`}
                                className="block min-w-0 flex-1 cursor-pointer break-words text-xs leading-snug font-medium text-foreground"
                              >
                                {copy.audienceAckLabel}
                              </Label>
                            </div>
                          </AlertDescription>
                        </Alert>
                      )}

                      {taskError && (
                        <div data-testid="handoff-task-error">
                          <ErrorText>{taskError}</ErrorText>
                        </div>
                      )}
                    </>
                  )}

                  <DialogFooter>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={submitProjectTaskMutation.isPending}
                      onClick={() => setOpenKind(null)}
                      className="text-xs max-md:min-h-11"
                    >
                      {copy.cancelButton}
                    </Button>
                    {!completedTaskResult && (
                      <Button
                        type="submit"
                        size="sm"
                        loading={submitProjectTaskMutation.isPending}
                        disabled={
                          submitProjectTaskMutation.isPending ||
                          taskBlockedByLoading ||
                          audienceBlocked ||
                          projectOptions.length === 0
                        }
                        className="text-xs max-md:min-h-11"
                        data-testid="handoff-task-submit"
                      >
                        {copy.projectTask.submitButton}
                      </Button>
                    )}
                  </DialogFooter>
                </form>
              )}
            </>
          )}
        </DialogContent>
      </Dialog>

      {drafterOpen && (
        <Suspense fallback={null}>
          <LazyContractDrafterDialog
            open={drafterOpen}
            onOpenChange={setDrafterOpen}
            initialKind={effectiveSignKind}
            defaultPartyAName={orgName}
            orgSlug={slug}
            hasWriterRole={true}
            crmContacts={esignCrmContacts.length > 0 ? esignCrmContacts : undefined}
            onEnvelopeCreated={(envelopeId) => {
              const origin = drafterScopeRef.current;
              if (!origin) return;
              if (getCacheEpoch(queryClient) === origin.cacheEpoch) {
                void queryClient.invalidateQueries({ queryKey: ['sign', 'envelopes'] });
              }
              if (!isSameScope(origin)) return;
              void navigate({
                to: '/$slug/sign/envelopes/$id',
                params: { slug: origin.slug, id: envelopeId },
              });
            }}
            onTemplateCreated={(templateId) => {
              const origin = drafterScopeRef.current;
              if (!origin) return;
              if (getCacheEpoch(queryClient) === origin.cacheEpoch) {
                void queryClient.invalidateQueries({ queryKey: ['sign', 'templates'] });
              }
              if (!isSameScope(origin)) return;
              void navigate({
                to: '/$slug/sign/templates',
                params: { slug: origin.slug },
                search: { template: templateId },
              });
            }}
          />
        </Suspense>
      )}
    </section>
  );
}
