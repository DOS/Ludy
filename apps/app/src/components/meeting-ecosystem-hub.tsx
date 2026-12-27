// SPDX-License-Identifier: AGPL-3.0-only
// Post-Meeting Cross-App Ecosystem Hub ("Goi y dong bo he sinh thai Ludy") mounted on Meeting Detail (followup tab):
// detects deterministic VI/EN post-meeting signals (100% AI-off compatible, zero extra RPCs on initial render)
// and launches explicit human-approved drafts into Quotes, Sign Starter Contracts, Linked Project Tasks, and CRM Care.
import { useMutation, useQueries, useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { Suspense, lazy, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  CRM_ACTIVITY_NEXT_STEP_MAX,
  CRM_ACTIVITY_SUMMARY_MAX,
  CRM_ACTIVITY_TITLE_MAX,
  QUOTE_TEXT_MAX,
  SIGN_STARTER_TEMPLATE_KINDS,
  type ActionItemView,
  type MeetingLink,
  type MeetingResults,
  type SignStarterTemplateKind,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import { formatMoney } from '../lib/format.ts';
import {
  buildPaymentPromiseInvoiceSearch,
  getDealFinanceBridgeCopy,
  resolveBridgeLocale,
} from '../lib/meeting-deal-finance-bridge.ts';
import {
  DEAL_TITLE_MAX_CHARS,
  PROJECT_TASK_LOOKUP_MAX,
  PROJECT_TASK_TITLE_MAX_CHARS,
  buildContractCrmContacts,
  buildMeetingEcosystemHubModel,
  extractLinkedTargets,
  normalizeDealAmountInput,
  normalizeIsoDay,
  normalizeIsoTimestamp,
  resolveCrmCarePartyOptions,
  safeReadInstalledModules,
  sanitizeEcosystemMultiline,
  sanitizeEcosystemText,
  type EcosystemHubCardModel,
  type EcosystemHubModules,
} from '../lib/meeting-ecosystem-hub.ts';
import * as orgModules from '../lib/org-modules.ts';
import { toast } from '../lib/toast.ts';
import { DateInput } from './date-input.tsx';
import { ErrorText } from './ui.tsx';

const LazyContractDrafterDialog = lazy(() =>
  import('./sign/contract-drafter-dialog.tsx').then((m) => ({
    default: m.ContractDrafterDialog,
  })),
);

export interface MeetingEcosystemHubProps {
  slug: string;
  meetingId: string;
  meetingTitle: string;
  meetingOccurredAt?: string | null | undefined;
  isRecorder: boolean;
  orgRole: string | null | undefined;
  orgName?: string | undefined;
  results: MeetingResults | undefined;
  onOpenActionItems?: (() => void) | undefined;
}

const EMPTY_LINKS: readonly MeetingLink[] = [];

function subscribeSafeOrgModules(listener: () => void): () => void {
  try {
    if (typeof orgModules.subscribeOrgModules === 'function') {
      return orgModules.subscribeOrgModules(listener);
    }
  } catch {
    // Ignore missing subscribeOrgModules in minimal unit test mocks.
  }
  return () => undefined;
}

function readSafeModulesKey(): string {
  const flags = safeReadInstalledModules(() => orgModules.installedModules());
  return `${flags.crm ? '1' : '0'}${flags.sign ? '1' : '0'}${flags.projects ? '1' : '0'}${flags.finance ? '1' : '0'}`;
}

function useSafeEcosystemModules(): EcosystemHubModules {
  const key = useSyncExternalStore(subscribeSafeOrgModules, readSafeModulesKey, readSafeModulesKey);
  return useMemo<EcosystemHubModules>(
    () => ({
      crm: key[0] === '1',
      sign: key[1] === '1',
      projects: key[2] === '1',
      ...(key[3] === '1' ? { finance: true } : {}),
    }),
    [key],
  );
}

function createStableIdempotencyUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  // RFC 4122 v4 fallback for environments without crypto.randomUUID.
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.floor(Math.random() * 16);
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export function MeetingEcosystemHub({
  slug,
  meetingId,
  meetingTitle,
  meetingOccurredAt,
  isRecorder,
  orgRole,
  orgName = '',
  results,
  onOpenActionItems,
}: MeetingEcosystemHubProps) {
  const t = useTranslations('meetings.ecosystemHub');
  const bridgeLocale = resolveBridgeLocale(useLocale());
  const bridgeCopy = getDealFinanceBridgeCopy(bridgeLocale);
  const navigate = useNavigate();
  const idPrefix = useId();
  const modules = useSafeEcosystemModules();

  // Reuse already-cached `meetings.links.list` populated by <MeetingLinks>; zero extra RPC on initial render.
  const linksQuery = useQuery({
    ...orpc.meetings.links.list.queryOptions({ input: { meetingId } }),
    enabled: false,
  });
  const links = linksQuery.data ?? EMPTY_LINKS;
  const linkedTargets = useMemo(() => extractLinkedTargets(links), [links]);

  const [drafterOpen, setDrafterOpen] = useState(false);
  const [careExpanded, setCareExpanded] = useState(false);

  // Lazy lookup of the linked deal whenever CRM Care is expanded or Contract Drafter is opened;
  // on initial mount `enabled` is false so zero extra RPCs fire, while any already-cached deal snapshot powers the Deal-Stalled alert strip.
  const needsDealPartyLookup = (careExpanded || drafterOpen) && modules.crm && linkedTargets.deal !== null;
  const linkedDealQuery = useQuery({
    ...orpc.crm.deals.get.queryOptions({
      input: { dealId: linkedTargets.deal?.targetId ?? '00000000-0000-0000-0000-000000000000' },
    }),
    enabled: needsDealPartyLookup,
    staleTime: 60_000,
    retry: false,
  });

  // Cache-only read of `org.get` so global-pack orgs with non-VND baseCurrency never prefill VND amounts into invoices (zero extra RPCs).
  const cachedOrgQuery = useQuery({
    ...orpc.org.get.queryOptions(),
    enabled: false,
  });
  const orgInvoiceCurrency =
    cachedOrgQuery.data?.slug === slug && cachedOrgQuery.data?.localizationPack === 'global'
      ? (cachedOrgQuery.data?.baseCurrency?.trim().toUpperCase() || 'VND')
      : 'VND';

  // Cache-only read of `meetings.links.byTarget` when cached from the Deal sheet so latest-meeting and openItems stay in exact parity with the Deal banner (zero extra RPCs).
  const cachedDealMeetingsQuery = useQuery({
    ...orpc.meetings.links.byTarget.queryOptions({
      input: { kind: 'deal', targetId: linkedTargets.deal?.targetId ?? '00000000-0000-0000-0000-000000000000' },
    }),
    enabled: false,
  });

  const model = useMemo(
    () =>
      buildMeetingEcosystemHubModel({
        title: meetingTitle,
        results,
        links,
        isRecorder,
        role: orgRole,
        modules,
        meetingOccurredAt,
        linkedDealMeetings: cachedDealMeetingsQuery.data,
        linkedDeal: linkedDealQuery.data
          ? {
              id: linkedDealQuery.data.id,
              partyId: linkedDealQuery.data.partyId,
              partyName: linkedDealQuery.data.partyName,
              title: linkedDealQuery.data.title,
              stageKind: linkedDealQuery.data.stageKind,
              expectedClose: linkedDealQuery.data.expectedClose,
              updatedAt: linkedDealQuery.data.updatedAt,
              closedAt: linkedDealQuery.data.closedAt,
            }
          : null,
      }),
    [meetingTitle, results, links, isRecorder, orgRole, modules, meetingOccurredAt, cachedDealMeetingsQuery.data, linkedDealQuery.data],
  );

  const mountedRef = useRef(true);
  const scopeRef = useRef({ slug, meetingId });
  scopeRef.current = { slug, meetingId };
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isSameScope = (origin: { slug: string; meetingId: string; cacheEpoch: number }): boolean =>
    mountedRef.current &&
    scopeRef.current.slug === origin.slug &&
    scopeRef.current.meetingId === origin.meetingId &&
    getCacheEpoch(queryClient) === origin.cacheEpoch;

  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  // --- Card 1: Draft Quote / Quick Deal state ---
  // Customer-facing quote notes ALWAYS start empty so internal or draft meeting remarks never leak onto a quote.
  const [quoteNotes, setQuoteNotes] = useState('');
  const [quickDealOpen, setQuickDealOpen] = useState(false);
  const [quickDealPartyId, setQuickDealPartyId] = useState('');
  const [quickDealTitle, setQuickDealTitle] = useState(() => sanitizeEcosystemText(meetingTitle, DEAL_TITLE_MAX_CHARS));
  const [quickDealAmount, setQuickDealAmount] = useState('0');
  const [quickDealCreateQuote, setQuickDealCreateQuote] = useState(true);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const [createdDealFallbackId, setCreatedDealFallbackId] = useState<string | null>(null);
  const quickDealTriggerRef = useRef<HTMLButtonElement | null>(null);
  const quickDealTitleRef = useRef<HTMLInputElement | null>(null);
  const quickDealTitleEditedRef = useRef(false);
  const wasQuickDealOpenRef = useRef(false);

  useEffect(() => {
    if (quickDealTitleEditedRef.current) return;
    setQuickDealTitle(sanitizeEcosystemText(meetingTitle, DEAL_TITLE_MAX_CHARS));
  }, [meetingTitle]);

  useEffect(() => {
    if (quickDealOpen) {
      wasQuickDealOpenRef.current = true;
      quickDealTitleRef.current?.focus();
    } else if (wasQuickDealOpenRef.current) {
      wasQuickDealOpenRef.current = false;
      quickDealTriggerRef.current?.focus();
    }
  }, [quickDealOpen]);

  const effectiveQuickDealPartyId = useMemo(() => {
    if (model.targets.parties.some((p) => p.targetId === quickDealPartyId)) return quickDealPartyId;
    return model.targets.parties[0]?.targetId ?? '';
  }, [model.targets.parties, quickDealPartyId]);

  const createDraftQuoteMutation = useMutation({
    mutationFn: async (vars: {
      dealId: string;
      notes: string;
      slug: string;
      meetingId: string;
      cacheEpoch: number;
    }) =>
      orpc.crm.quotes.save.call({
        dealId: vars.dealId,
        lines: [],
        ...(vars.notes ? { notes: vars.notes } : {}),
      }),
    onMutate: () => {
      setQuoteError(null);
      setStatusMessage(null);
    },
    onSuccess: (quote, vars) => {
      if (getCacheEpoch(queryClient) === vars.cacheEpoch) {
        void queryClient.invalidateQueries({ queryKey: orpc.crm.quotes.byDeal.key({ input: { dealId: vars.dealId } }) });
        void queryClient.invalidateQueries({ queryKey: orpc.crm.quotes.list.key() });
      }
      if (!isSameScope(vars)) return;
      setCreatedDealFallbackId(null);
      const msg = t('quote.createdToast');
      setStatusMessage(msg);
      toast(msg, 'success');
      void navigate({
        to: '/$slug/deals',
        params: { slug: vars.slug },
        search: { deal: vars.dealId, quote: quote.id },
      });
    },
    onError: (err, vars) => {
      if (!isSameScope(vars)) return;
      setQuoteError(errorMessage(err));
    },
  });

  const quickDealMutation = useMutation({
    mutationFn: async (vars: {
      partyId: string;
      title: string;
      amount: string;
      createQuote: boolean;
      notes: string;
      isRecorder: boolean;
      slug: string;
      meetingId: string;
      cacheEpoch: number;
    }): Promise<{
      dealId: string;
      addedLink: MeetingLink | null;
      linkFailed: boolean;
      quoteId: string | null;
      quoteFailedMessage: string | null;
    }> => {
      const deal = await orpc.crm.deals.create.call({
        partyId: vars.partyId,
        title: vars.title,
        amount: vars.amount,
        expectedClose: null,
      });

      let addedLink: MeetingLink | null = null;
      let linkFailed = false;
      if (vars.isRecorder) {
        try {
          addedLink = await orpc.meetings.links.add.call({
            meetingId: vars.meetingId,
            kind: 'deal',
            targetId: deal.id,
          });
        } catch {
          linkFailed = true;
        }
      }

      if (!vars.createQuote) {
        return { dealId: deal.id, addedLink, linkFailed, quoteId: null, quoteFailedMessage: null };
      }

      try {
        const quote = await orpc.crm.quotes.save.call({
          dealId: deal.id,
          lines: [],
          ...(vars.notes ? { notes: vars.notes } : {}),
        });
        return { dealId: deal.id, addedLink, linkFailed, quoteId: quote.id, quoteFailedMessage: null };
      } catch (err) {
        return { dealId: deal.id, addedLink, linkFailed, quoteId: null, quoteFailedMessage: errorMessage(err) };
      }
    },
    onMutate: () => {
      setQuoteError(null);
      setCreatedDealFallbackId(null);
      setStatusMessage(null);
    },
    onSuccess: (res, vars) => {
      if (getCacheEpoch(queryClient) === vars.cacheEpoch) {
        // Update the cached meeting link only after the whole deal + optional quote sequence settles
        // so the card cannot switch to the linked-deal button while quotes.save is still in flight.
        if (res.addedLink) {
          const linkToInsert = res.addedLink;
          queryClient.setQueryData<MeetingLink[]>(
            orpc.meetings.links.list.queryOptions({ input: { meetingId: vars.meetingId } }).queryKey,
            (prev) => {
              const list = Array.isArray(prev) ? prev : [];
              if (list.some((item) => item.kind === 'deal' && item.targetId === res.dealId)) return list;
              return [...list.filter((item) => item.kind !== 'deal'), linkToInsert];
            },
          );
        }
        void queryClient.invalidateQueries({ queryKey: orpc.crm.deals.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.meetings.links.list.key({ input: { meetingId: vars.meetingId } }) });
        void queryClient.invalidateQueries({ queryKey: orpc.meetings.links.suggest.key({ input: { meetingId: vars.meetingId } }) });
        if (res.quoteId) {
          void queryClient.invalidateQueries({ queryKey: orpc.crm.quotes.byDeal.key({ input: { dealId: res.dealId } }) });
          void queryClient.invalidateQueries({ queryKey: orpc.crm.quotes.list.key() });
        }
      }
      if (!isSameScope(vars)) return;
      if (res.quoteFailedMessage) {
        setQuickDealOpen(false);
        setCreatedDealFallbackId(res.dealId);
        setQuoteError(
          res.linkFailed
            ? t('quote.dealCreatedLinkAndQuoteFailed', { reason: res.quoteFailedMessage })
            : t('quote.dealCreatedQuoteFailed', { reason: res.quoteFailedMessage }),
        );
        return;
      }
      setQuickDealOpen(false);
      const msg = res.linkFailed
        ? res.quoteId
          ? t('quote.dealAndQuoteCreatedLinkFailedToast')
          : t('quote.dealCreatedLinkFailedToast')
        : res.quoteId
          ? t('quote.dealAndQuoteCreatedToast')
          : t('quote.dealCreatedToast');
      setStatusMessage(msg);
      toast(msg, res.linkFailed ? 'error' : 'success');
      void navigate({
        to: '/$slug/deals',
        params: { slug: vars.slug },
        search: res.quoteId ? { deal: res.dealId, quote: res.quoteId } : { deal: res.dealId },
      });
    },
    onError: (err, vars) => {
      if (!isSameScope(vars)) return;
      setQuoteError(errorMessage(err));
    },
  });

  // --- Card 2: Sign Starter Contract state ---
  const [selectedContractKind, setSelectedContractKind] = useState<SignStarterTemplateKind | null>(null);
  const effectiveContractKind = selectedContractKind ?? model.matchedContractKind;
  const contractTriggerRef = useRef<HTMLButtonElement | null>(null);
  const drafterOpenEpochRef = useRef<number>(getCacheEpoch(queryClient));
  const wasDrafterOpenRef = useRef(false);

  useEffect(() => {
    if (drafterOpen) {
      wasDrafterOpenRef.current = true;
    } else if (wasDrafterOpenRef.current) {
      wasDrafterOpenRef.current = false;
      contractTriggerRef.current?.focus();
    }
  }, [drafterOpen]);

  // --- Card 3: Linked Project Tasks state ---
  const [projectsExpanded, setProjectsExpanded] = useState(false);
  // Keyed by `${projectId}:${itemId}` so relinking the meeting to a different project resets sync state & idempotency keys cleanly.
  const [syncedProjectItemKeys, setSyncedProjectItemKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [syncingProjectItemKey, setSyncingProjectItemKey] = useState<string | null>(null);
  const [projectError, setProjectError] = useState<string | null>(null);
  const itemIdempotencyKeysRef = useRef<Map<string, string>>(new Map());

  const projectItemKey = (projectId: string, itemId: string): string => `${projectId}:${itemId}`;

  const getItemIdempotencyKey = (projectId: string, itemId: string): string => {
    const key = projectItemKey(projectId, itemId);
    const existing = itemIdempotencyKeysRef.current.get(key);
    if (existing) return existing;
    const next = createStableIdempotencyUuid();
    itemIdempotencyKeysRef.current.set(key, next);
    return next;
  };

  const acceptedTaskIds = useMemo(
    () =>
      model.context.syncableActionItems
        .map((item) => item.taskId)
        .filter((taskId): taskId is string => typeof taskId === 'string' && taskId !== '')
        .slice(0, PROJECT_TASK_LOOKUP_MAX),
    [model.context.syncableActionItems],
  );

  // Lazy duplicate check: ONLY runs when the user expands the Linked Project Tasks panel.
  const taskProjectsQuery = useQuery({
    ...orpc.projects.taskProjects.queryOptions({ input: { taskIds: acceptedTaskIds } }),
    enabled: projectsExpanded && modules.projects && model.targets.project !== null && acceptedTaskIds.length > 0,
    staleTime: 30_000,
    retry: false,
  });

  const taskProjectByTaskId = useMemo(() => {
    const map = new Map<string, { id: string; name: string }>();
    for (const entry of taskProjectsQuery.data ?? []) {
      map.set(entry.taskId, entry.project);
    }
    return map;
  }, [taskProjectsQuery.data]);

  const syncProjectTaskMutation = useMutation({
    mutationFn: async (vars: {
      item: ActionItemView;
      projectId: string;
      idempotencyKey: string;
      slug: string;
      meetingId: string;
      cacheEpoch: number;
    }) => {
      if (vars.item.taskId) {
        await orpc.projects.addTask.call({
          projectId: vars.projectId,
          taskId: vars.item.taskId,
          idempotencyKey: vars.idempotencyKey,
        });
        return { mode: 'attached' as const, itemId: vars.item.id };
      }
      const singlePosition = vars.item.positions.length === 1 ? vars.item.positions[0] : undefined;
      const validDue = normalizeIsoDay(vars.item.whenDate);
      if (!vars.item.clean || vars.item.flags.length > 0 || !singlePosition || !validDue) {
        throw new Error(t('projectTasks.needsReviewHint'));
      }
      const cleanTitle = sanitizeEcosystemText(vars.item.title, PROJECT_TASK_TITLE_MAX_CHARS);
      if (!cleanTitle) {
        throw new Error(t('projectTasks.emptyTitleError'));
      }
      // Accept the clean, unflagged action item first so `taskId` is recorded permanently on the meeting item
      // (preventing duplicate tasks across reloads, redactions, other readers, or later accepts).
      // Send `vars.item.title.trim()` verbatim so the server preserves AI taint tracking and `basedOn` equality.
      const accepted = await orpc.meetings.actionItems.accept.call({
        itemId: vars.item.id,
        confirmed: true,
        title: vars.item.title.trim(),
        due: validDue,
        positionId: singlePosition.id,
        ...(vars.item.updatedAt ? { basedOn: vars.item.updatedAt } : {}),
      });
      if (getCacheEpoch(queryClient) === vars.cacheEpoch) {
        void queryClient.invalidateQueries({ queryKey: orpc.meetings.results.get.key({ input: { meetingId: vars.meetingId } }) });
        void queryClient.invalidateQueries({ queryKey: orpc.tasks.key() });
      }
      await orpc.projects.addTask.call({
        projectId: vars.projectId,
        taskId: accepted.taskId,
        idempotencyKey: vars.idempotencyKey,
      });
      return { mode: 'accepted_and_attached' as const, itemId: vars.item.id };
    },
    onMutate: (vars) => {
      setProjectError(null);
      setStatusMessage(null);
      setSyncingProjectItemKey(projectItemKey(vars.projectId, vars.item.id));
    },
    onSuccess: (res, vars) => {
      if (getCacheEpoch(queryClient) === vars.cacheEpoch) {
        void queryClient.invalidateQueries({ queryKey: orpc.projects.taskProjects.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.projects.get.key({ input: { id: vars.projectId } }) });
        void queryClient.invalidateQueries({ queryKey: orpc.projects.board.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.projects.list.key() });
        if (res.mode === 'accepted_and_attached') {
          void queryClient.invalidateQueries({ queryKey: orpc.meetings.results.get.key({ input: { meetingId: vars.meetingId } }) });
          void queryClient.invalidateQueries({ queryKey: orpc.tasks.key() });
        }
      }
      if (!isSameScope(vars)) return;
      const syncedKey = projectItemKey(vars.projectId, res.itemId);
      setSyncedProjectItemKeys((prev) => {
        const next = new Set(prev);
        next.add(syncedKey);
        return next;
      });
      const msg =
        res.mode === 'attached' ? t('projectTasks.attachedToast') : t('projectTasks.acceptedAndAttachedToast');
      setStatusMessage(msg);
      toast(msg, 'success');
    },
    onError: (err, vars) => {
      if (!isSameScope(vars)) return;
      setProjectError(errorMessage(err));
    },
    onSettled: (_data, _err, vars) => {
      if (!isSameScope(vars)) return;
      const key = projectItemKey(vars.projectId, vars.item.id);
      setSyncingProjectItemKey((current) => (current === key ? null : current));
    },
  });

  // --- Card 4: CRM Care Activity state ---
  const [carePartyId, setCarePartyId] = useState('');
  const [careTitle, setCareTitle] = useState(() => model.crmCarePrefill.title);
  const [careSummary, setCareSummary] = useState(() => model.crmCarePrefill.summary);
  const [careNextStep, setCareNextStep] = useState(() => model.crmCarePrefill.nextStepText);
  const [careDueOn, setCareDueOn] = useState(() => model.crmCarePrefill.nextStepDueOn);
  const [careCreateTask, setCareCreateTask] = useState(false);
  const [careError, setCareError] = useState<string | null>(null);
  const [careSaved, setCareSaved] = useState(false);
  const careEditedRef = useRef(false);
  const careToggleRef = useRef<HTMLButtonElement | null>(null);
  const careTitleRef = useRef<HTMLInputElement | null>(null);
  const wasCareExpandedRef = useRef(false);

  // Keep prefill fresh if cached results arrive after mount, unless the user already edited the form.
  useEffect(() => {
    if (careEditedRef.current) return;
    setCareTitle(model.crmCarePrefill.title);
    setCareSummary(model.crmCarePrefill.summary);
    setCareNextStep(model.crmCarePrefill.nextStepText);
    setCareDueOn(model.crmCarePrefill.nextStepDueOn);
  }, [model.crmCarePrefill]);

  useEffect(() => {
    if (careExpanded) {
      wasCareExpandedRef.current = true;
      careTitleRef.current?.focus();
    } else if (wasCareExpandedRef.current) {
      wasCareExpandedRef.current = false;
      careToggleRef.current?.focus();
    }
  }, [careExpanded]);

  // Lazy lookup of every distinct linked contact's taxCode/kind ONLY when ContractDrafterDialog is opened.
  const contactSearchTerms = useMemo(() => {
    if (!drafterOpen || !modules.crm) return [] as string[];
    const terms: string[] = [];
    const seen = new Set<string>();
    const addTerm = (raw: string | null | undefined) => {
      const cleaned = sanitizeEcosystemText(raw, 100);
      if (!cleaned) return;
      const key = cleaned.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      terms.push(cleaned);
    };
    for (const party of model.targets.parties) {
      addTerm(party.label);
    }
    addTerm(linkedDealQuery.data?.partyName);
    return terms.slice(0, 10);
  }, [drafterOpen, modules.crm, model.targets.parties, linkedDealQuery.data?.partyName]);

  const partySearchQueries = useQueries({
    queries: contactSearchTerms.map((q) => ({
      ...orpc.crm.parties.search.queryOptions({
        input: { q, limit: 10 },
      }),
      enabled: drafterOpen && modules.crm,
      staleTime: 60_000,
      retry: false,
    })),
  });

  const mergedSearchedParties = useMemo(() => {
    const out: Array<{ id: string; name: string; kind: 'organization' | 'person'; taxCode: string | null }> = [];
    const seenIds = new Set<string>();
    for (const query of partySearchQueries) {
      for (const party of query.data ?? []) {
        if (seenIds.has(party.id)) continue;
        seenIds.add(party.id);
        out.push(party);
      }
    }
    return out;
  }, [partySearchQueries]);

  const contractCrmContacts = useMemo(
    () =>
      buildContractCrmContacts({
        linkedParties: model.targets.parties,
        searchedParties: mergedSearchedParties,
        dealParty: linkedDealQuery.data
          ? { id: linkedDealQuery.data.partyId, name: linkedDealQuery.data.partyName }
          : null,
        fallbackLabel: t('unnamedRecord'),
      }),
    [model.targets.parties, mergedSearchedParties, linkedDealQuery.data, t],
  );

  const carePartyOptions = useMemo(
    () =>
      resolveCrmCarePartyOptions({
        dealParty: linkedDealQuery.data
          ? { id: linkedDealQuery.data.partyId, name: linkedDealQuery.data.partyName }
          : null,
        linkedParties: model.targets.parties,
        fallbackLabel: t('unnamedRecord'),
      }),
    [linkedDealQuery.data, model.targets.parties, t],
  );

  const effectiveCarePartyId = useMemo(() => {
    if (carePartyOptions.some((p) => p.id === carePartyId)) return carePartyId;
    if (linkedDealQuery.data?.partyId) return linkedDealQuery.data.partyId;
    return carePartyOptions[0]?.id ?? '';
  }, [carePartyOptions, carePartyId, linkedDealQuery.data?.partyId]);

  const effectiveCareDealId = useMemo(() => {
    if (!model.targets.deal || !linkedDealQuery.data) return null;
    return linkedDealQuery.data.partyId === effectiveCarePartyId ? model.targets.deal.targetId : null;
  }, [model.targets.deal, linkedDealQuery.data, effectiveCarePartyId]);

  const createCareActivityMutation = useMutation({
    mutationFn: async (vars: {
      partyId: string;
      dealId: string | null;
      title: string;
      occurredAt: string | undefined;
      summary: string;
      nextStepText: string;
      nextStepDueOn: string;
      createNextStepTask: boolean;
      slug: string;
      meetingId: string;
      cacheEpoch: number;
    }) =>
      orpc.crm.activities.create.call({
        partyId: vars.partyId,
        ...(vars.dealId ? { dealId: vars.dealId } : {}),
        kind: 'meeting',
        title: vars.title,
        ...(vars.occurredAt ? { occurredAt: vars.occurredAt } : {}),
        summary: vars.summary,
        ...(vars.nextStepText ? { nextStepText: vars.nextStepText } : {}),
        ...(vars.nextStepDueOn ? { nextStepDueOn: vars.nextStepDueOn } : {}),
        ...(vars.createNextStepTask && vars.nextStepText ? { createNextStepTask: true } : {}),
      }),
    onMutate: () => {
      setCareError(null);
      setStatusMessage(null);
    },
    onSuccess: (_activity, vars) => {
      if (getCacheEpoch(queryClient) === vars.cacheEpoch) {
        void queryClient.invalidateQueries({ queryKey: orpc.crm.activities.byParty.key({ input: { partyId: vars.partyId } }) });
        void queryClient.invalidateQueries({ queryKey: orpc.parties.timeline.key() });
        if (vars.dealId) {
          void queryClient.invalidateQueries({ queryKey: orpc.crm.deals.timeline.key() });
          void queryClient.invalidateQueries({ queryKey: orpc.crm.deals.get.key({ input: { dealId: vars.dealId } }) });
        }
        if (vars.createNextStepTask) {
          void queryClient.invalidateQueries({ queryKey: orpc.tasks.key() });
        }
      }
      if (!isSameScope(vars)) return;
      setCareSaved(true);
      setCareExpanded(false);
      const msg = t('crmCare.savedToast');
      setStatusMessage(msg);
      toast(msg, 'success');
    },
    onError: (err, vars) => {
      if (!isSameScope(vars)) return;
      setCareError(errorMessage(err));
    },
  });

  if (!model.canWrite || model.isEmpty) {
    return null;
  }

  const handleQuickDealSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (quickDealMutation.isPending) return;
    if (!effectiveQuickDealPartyId) {
      setQuoteError(t('quote.partyRequiredError'));
      return;
    }
    const cleanTitle = sanitizeEcosystemText(quickDealTitle, DEAL_TITLE_MAX_CHARS);
    if (!cleanTitle) {
      setQuoteError(t('quote.dealTitleRequiredError'));
      quickDealTitleRef.current?.focus();
      return;
    }
    const normalizedAmount = normalizeDealAmountInput(quickDealAmount);
    if (normalizedAmount === null) {
      setQuoteError(t('quote.dealAmountInvalidError'));
      return;
    }
    const cleanQuoteNotes = sanitizeEcosystemMultiline(quoteNotes, QUOTE_TEXT_MAX);
    quickDealMutation.mutate({
      partyId: effectiveQuickDealPartyId,
      title: cleanTitle,
      amount: normalizedAmount,
      createQuote: quickDealCreateQuote,
      notes: cleanQuoteNotes,
      isRecorder,
      slug,
      meetingId,
      cacheEpoch: getCacheEpoch(queryClient),
    });
  };

  const handleCareSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (createCareActivityMutation.isPending) return;
    if (needsDealPartyLookup && linkedDealQuery.isPending) return;
    if (!effectiveCarePartyId) {
      setCareError(t('crmCare.partyRequiredError'));
      return;
    }
    const cleanTitle = sanitizeEcosystemText(careTitle, CRM_ACTIVITY_TITLE_MAX);
    if (!cleanTitle) {
      setCareError(t('crmCare.titleRequiredError'));
      careTitleRef.current?.focus();
      return;
    }
    const cleanSummary = sanitizeEcosystemMultiline(careSummary, CRM_ACTIVITY_SUMMARY_MAX);
    const cleanNextStep = sanitizeEcosystemText(careNextStep, CRM_ACTIVITY_NEXT_STEP_MAX);
    const cleanDue = normalizeIsoDay(careDueOn) ?? '';

    createCareActivityMutation.mutate({
      partyId: effectiveCarePartyId,
      dealId: effectiveCareDealId,
      title: cleanTitle,
      occurredAt: normalizeIsoTimestamp(meetingOccurredAt),
      summary: cleanSummary,
      nextStepText: cleanNextStep,
      nextStepDueOn: cleanDue,
      createNextStepTask: careCreateTask && cleanNextStep !== '',
      slug,
      meetingId,
      cacheEpoch: getCacheEpoch(queryClient),
    });
  };

  const renderCard = (card: EcosystemHubCardModel) => {
    switch (card.id) {
      case 'quote': {
        const linkedDeal = model.targets.deal;
        const quoteNotesId = `${idPrefix}-quote-notes`;
        const quickDealTitleId = `${idPrefix}-quick-deal-title`;
        const quickDealAmountId = `${idPrefix}-quick-deal-amount`;
        const quickDealPartySelectId = `${idPrefix}-quick-deal-party`;
        const quickDealQuoteCheckboxId = `${idPrefix}-quick-deal-quote-cb`;
        const quoteBusy = createDraftQuoteMutation.isPending || quickDealMutation.isPending;

        return (
          <div
            key="quote"
            className="space-y-3 rounded-lg border border-border bg-card p-3.5"
            data-testid="ecosystem-card-quote"
            data-recommended={card.recommended ? 'true' : 'false'}
          >
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-sm font-semibold text-foreground">{t('quote.title')}</h3>
                  {card.recommended && <Badge variant="secondary">{t('recommendedBadge')}</Badge>}
                  <Badge variant="outline">{t('draftOnlyBadge')}</Badge>
                </div>
                <p className="text-xs text-muted-foreground">
                  {linkedDeal ? t('quote.descWithDeal') : t('quote.descPartyOnly')}
                </p>
              </div>
            </div>

            {(linkedDeal || quickDealOpen || createdDealFallbackId !== null) && (
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Label htmlFor={quoteNotesId}>{t('quote.notesLabel')}</Label>
                  {model.publishedQuoteNotesSuggestion !== '' && (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      className="max-md:min-h-11"
                      disabled={quoteBusy}
                      onClick={() => setQuoteNotes(model.publishedQuoteNotesSuggestion)}
                      data-testid="ecosystem-quote-fill-notes"
                    >
                      {t('quote.fillFromPublishedButton')}
                    </Button>
                  )}
                </div>
                <Textarea
                  id={quoteNotesId}
                  rows={2}
                  value={quoteNotes}
                  placeholder={t('quote.notesPlaceholder')}
                  disabled={quoteBusy}
                  onChange={(e) => setQuoteNotes(e.target.value)}
                  data-testid="ecosystem-quote-notes"
                />
              </div>
            )}

            {quoteError && <ErrorText>{quoteError}</ErrorText>}
            {createdDealFallbackId && (
              <div className="flex flex-wrap items-center gap-3 text-xs">
                <Button
                  type="button"
                  size="sm"
                  className="max-md:min-h-11"
                  loading={createDraftQuoteMutation.isPending}
                  disabled={quoteBusy}
                  onClick={() =>
                    createDraftQuoteMutation.mutate({
                      dealId: createdDealFallbackId,
                      notes: sanitizeEcosystemMultiline(quoteNotes, QUOTE_TEXT_MAX),
                      slug,
                      meetingId,
                      cacheEpoch: getCacheEpoch(queryClient),
                    })
                  }
                  data-testid="ecosystem-quote-retry-created-deal"
                >
                  {t('quote.retryQuoteButton')}
                </Button>
                <Link
                  to="/$slug/deals"
                  params={{ slug }}
                  search={{ deal: createdDealFallbackId }}
                  className="inline-flex min-h-6 items-center text-link underline max-md:min-h-11"
                  data-testid="ecosystem-quote-open-created-deal"
                >
                  {t('quote.openCreatedDeal')}
                </Link>
              </div>
            )}

            {linkedDeal ? (
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  className="max-md:min-h-11"
                  loading={createDraftQuoteMutation.isPending}
                  disabled={quoteBusy}
                  onClick={() =>
                    createDraftQuoteMutation.mutate({
                      dealId: linkedDeal.targetId,
                      notes: sanitizeEcosystemMultiline(quoteNotes, QUOTE_TEXT_MAX),
                      slug,
                      meetingId,
                      cacheEpoch: getCacheEpoch(queryClient),
                    })
                  }
                  data-testid="ecosystem-quote-create-btn"
                >
                  {t('quote.createDraftButton')}
                </Button>
              </div>
            ) : createdDealFallbackId ? null : (
              <div className="space-y-3">
                <Button
                  ref={quickDealTriggerRef}
                  type="button"
                  size="sm"
                  variant={quickDealOpen ? 'outline' : 'default'}
                  aria-expanded={quickDealOpen}
                  className="max-md:min-h-11"
                  onClick={() => {
                    setQuoteError(null);
                    setQuickDealOpen((prev) => !prev);
                  }}
                  data-testid="ecosystem-quick-deal-toggle"
                >
                  {quickDealOpen ? t('quote.hideQuickDealButton') : t('quote.openQuickDealButton')}
                </Button>

                {quickDealOpen && (
                  <form
                    onSubmit={handleQuickDealSubmit}
                    className="space-y-3 rounded-md border border-border/80 bg-muted/20 p-3"
                    data-testid="ecosystem-quick-deal-form"
                  >
                    {model.targets.parties.length >= 1 && (
                      <div className="space-y-1">
                        <Label htmlFor={quickDealPartySelectId}>{t('quote.partyLabel')}</Label>
                        <NativeSelect
                          id={quickDealPartySelectId}
                          value={effectiveQuickDealPartyId}
                          onChange={(e) => setQuickDealPartyId(e.target.value)}
                          disabled={quickDealMutation.isPending}
                          className="w-full text-xs max-md:min-h-11"
                          data-testid="ecosystem-quick-deal-party"
                        >
                          {model.targets.parties.map((party) => (
                            <NativeSelectOption key={party.targetId} value={party.targetId}>
                              {sanitizeEcosystemText(party.label) || t('unnamedRecord')}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                      </div>
                    )}

                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="space-y-1">
                        <Label htmlFor={quickDealTitleId}>{t('quote.dealTitleLabel')}</Label>
                        <Input
                          ref={quickDealTitleRef}
                          id={quickDealTitleId}
                          value={quickDealTitle}
                          maxLength={DEAL_TITLE_MAX_CHARS}
                          disabled={quickDealMutation.isPending}
                          onChange={(e) => {
                            quickDealTitleEditedRef.current = true;
                            setQuickDealTitle(e.target.value);
                            if (quoteError) setQuoteError(null);
                          }}
                          className="max-md:min-h-11"
                          data-testid="ecosystem-quick-deal-title"
                        />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor={quickDealAmountId}>{t('quote.dealAmountLabel')}</Label>
                        <Input
                          id={quickDealAmountId}
                          inputMode="decimal"
                          value={quickDealAmount}
                          disabled={quickDealMutation.isPending}
                          onChange={(e) => {
                            setQuickDealAmount(e.target.value);
                            if (quoteError) setQuoteError(null);
                          }}
                          className="tabular-nums max-md:min-h-11"
                          data-testid="ecosystem-quick-deal-amount"
                        />
                      </div>
                    </div>

                    <div className="flex items-center gap-2">
                      <Checkbox
                        id={quickDealQuoteCheckboxId}
                        checked={quickDealCreateQuote}
                        disabled={quickDealMutation.isPending}
                        onCheckedChange={(checked) => setQuickDealCreateQuote(checked === true)}
                        data-testid="ecosystem-quick-deal-also-quote"
                      />
                      <Label htmlFor={quickDealQuoteCheckboxId} className="cursor-pointer text-xs font-normal">
                        {t('quote.alsoCreateQuoteLabel')}
                      </Label>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="submit"
                        size="sm"
                        className="max-md:min-h-11"
                        loading={quickDealMutation.isPending}
                        disabled={quickDealMutation.isPending}
                        data-testid="ecosystem-quick-deal-submit"
                      >
                        {quickDealCreateQuote ? t('quote.createDealAndQuoteSubmit') : t('quote.createDealOnlySubmit')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="max-md:min-h-11"
                        disabled={quickDealMutation.isPending}
                        onClick={() => setQuickDealOpen(false)}
                      >
                        {t('cancel')}
                      </Button>
                    </div>
                  </form>
                )}
              </div>
            )}
          </div>
        );
      }

      case 'contract': {
        const contractKindSelectId = `${idPrefix}-contract-kind`;
        return (
          <div
            key="contract"
            className="space-y-3 rounded-lg border border-border bg-card p-3.5"
            data-testid="ecosystem-card-contract"
            data-recommended={card.recommended ? 'true' : 'false'}
          >
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-sm font-semibold text-foreground">{t('contract.title')}</h3>
                {card.recommended && <Badge variant="secondary">{t('recommendedBadge')}</Badge>}
                <Badge variant="outline">{t('draftOnlyBadge')}</Badge>
              </div>
              <p className="text-xs text-muted-foreground">{t('contract.desc')}</p>
            </div>

            <div className="flex flex-wrap items-end gap-2">
              <div className="min-w-44 flex-1 space-y-1">
                <Label htmlFor={contractKindSelectId}>{t('contract.templateLabel')}</Label>
                <NativeSelect
                  id={contractKindSelectId}
                  value={effectiveContractKind}
                  onChange={(e) => setSelectedContractKind(e.target.value as SignStarterTemplateKind)}
                  className="w-full text-xs max-md:min-h-11"
                  data-testid="ecosystem-contract-kind"
                >
                  {SIGN_STARTER_TEMPLATE_KINDS.map((kind) => (
                    <NativeSelectOption key={kind} value={kind}>
                      {t(`contract.kinds.${kind}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
              <Button
                ref={contractTriggerRef}
                type="button"
                size="sm"
                className="max-md:min-h-11"
                onClick={() => {
                  drafterOpenEpochRef.current = getCacheEpoch(queryClient);
                  setDrafterOpen(true);
                }}
                data-testid="ecosystem-contract-open-btn"
              >
                {t('contract.openButton')}
              </Button>
            </div>
          </div>
        );
      }

      case 'project_tasks': {
        const linkedProject = model.targets.project;
        if (!linkedProject) return null;
        const itemCount = model.context.syncableActionItems.length;

        return (
          <div
            key="project_tasks"
            className="space-y-3 rounded-lg border border-border bg-card p-3.5"
            data-testid="ecosystem-card-project-tasks"
            data-recommended={card.recommended ? 'true' : 'false'}
          >
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-sm font-semibold text-foreground">{t('projectTasks.title')}</h3>
                  {card.recommended && <Badge variant="secondary">{t('recommendedBadge')}</Badge>}
                </div>
                <p className="text-xs text-muted-foreground">
                  {t('projectTasks.desc', { count: itemCount })}
                </p>
              </div>
              <Link
                to="/$slug/projects/$id"
                params={{ slug, id: linkedProject.targetId }}
                className="inline-flex min-h-6 items-center text-xs text-link underline max-md:min-h-11"
                data-testid="ecosystem-project-open-link"
              >
                {t('projectTasks.openProjectLink')}
              </Link>
            </div>

            {projectError && <ErrorText>{projectError}</ErrorText>}

            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant={projectsExpanded ? 'outline' : 'default'}
                aria-expanded={projectsExpanded}
                className="max-md:min-h-11"
                onClick={() => {
                  setProjectError(null);
                  setProjectsExpanded((prev) => !prev);
                }}
                data-testid="ecosystem-project-tasks-toggle"
              >
                {projectsExpanded ? t('projectTasks.collapseButton') : t('projectTasks.expandButton')}
              </Button>
            </div>

            {projectsExpanded && (
              <div className="space-y-2 rounded-md border border-border/80 bg-muted/20 p-3" data-testid="ecosystem-project-tasks-panel">
                {itemCount === 0 ? (
                  <p className="text-xs text-muted-foreground" data-testid="ecosystem-project-tasks-empty">
                    {t('projectTasks.empty')}
                  </p>
                ) : (
                  <ul className="divide-y divide-border/70 text-xs">
                    {model.context.syncableActionItems.map((item) => {
                      const rowKey = projectItemKey(linkedProject.targetId, item.id);
                      const existingProject = item.taskId !== null ? taskProjectByTaskId.get(item.taskId) : undefined;
                      const alreadyLinkedHere =
                        syncedProjectItemKeys.has(rowKey) || existingProject?.id === linkedProject.targetId;
                      const linkedOtherProject =
                        !alreadyLinkedHere && existingProject !== undefined ? existingProject : null;
                      // Only clean, unflagged items with a single seat and valid parsed due date may be 1-click accepted here;
                      // flagged or incomplete items route to the Summary tab so the user reviews warnings and fields directly.
                      const canAcceptDirectly =
                        item.taskId === null &&
                        item.clean &&
                        item.flags.length === 0 &&
                        item.positions.length === 1 &&
                        normalizeIsoDay(item.whenDate) !== null;
                      const isThisPending = syncProjectTaskMutation.isPending && syncingProjectItemKey === rowKey;
                      const displayTitle = sanitizeEcosystemText(item.title, PROJECT_TASK_TITLE_MAX_CHARS) || t('unnamedRecord');
                      const cleanWho = sanitizeEcosystemText(item.who, 80);
                      const singleSeatTitle =
                        item.positions.length === 1 ? sanitizeEcosystemText(item.positions[0]?.title, 80) : '';
                      const assigneeSummary =
                        cleanWho && singleSeatTitle
                          ? `${cleanWho} (${singleSeatTitle})`
                          : cleanWho || singleSeatTitle;
                      return (
                        <li
                          key={item.id}
                          className="flex flex-wrap items-center justify-between gap-2 py-2 first:pt-0 last:pb-0"
                          data-testid={`ecosystem-project-task-row-${item.id}`}
                        >
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <p className="font-medium text-foreground">{displayTitle}</p>
                            {assigneeSummary && (
                              <p className="text-muted-foreground" data-testid={`ecosystem-project-task-assignee-${item.id}`}>
                                {t('projectTasks.assigneeLabel', { assignee: assigneeSummary })}
                              </p>
                            )}
                            {item.whenDate && (
                              <p className="text-muted-foreground">{t('projectTasks.dueLabel', { date: item.whenDate })}</p>
                            )}
                          </div>
                          {alreadyLinkedHere ? (
                            <Badge variant="secondary" data-testid={`ecosystem-project-task-synced-${item.id}`}>
                              {t('projectTasks.syncedBadge')}
                            </Badge>
                          ) : linkedOtherProject ? (
                            <Badge variant="outline" data-testid={`ecosystem-project-task-other-project-${item.id}`}>
                              {t('projectTasks.inOtherProjectBadge', {
                                project: sanitizeEcosystemText(linkedOtherProject.name, 60) || t('unnamedRecord'),
                              })}
                            </Badge>
                          ) : item.taskId !== null || canAcceptDirectly ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="max-md:min-h-11"
                              loading={isThisPending}
                              disabled={syncProjectTaskMutation.isPending}
                              onClick={() =>
                                syncProjectTaskMutation.mutate({
                                  item,
                                  projectId: linkedProject.targetId,
                                  idempotencyKey: getItemIdempotencyKey(linkedProject.targetId, item.id),
                                  slug,
                                  meetingId,
                                  cacheEpoch: getCacheEpoch(queryClient),
                                })
                              }
                              data-testid={`ecosystem-project-task-action-${item.id}`}
                            >
                              {item.taskId ? t('projectTasks.attachButton') : t('projectTasks.acceptAndAttachButton')}
                            </Button>
                          ) : onOpenActionItems ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="max-md:min-h-11"
                              onClick={onOpenActionItems}
                              data-testid={`ecosystem-project-task-confirm-${item.id}`}
                            >
                              {t('projectTasks.confirmInSummaryButton')}
                            </Button>
                          ) : (
                            <Badge variant="outline" data-testid={`ecosystem-project-task-needs-review-${item.id}`}>
                              {t('projectTasks.needsReviewHint')}
                            </Badge>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            )}
          </div>
        );
      }

      case 'crm_care': {
        const carePartySelectId = `${idPrefix}-care-party`;
        const careTitleId = `${idPrefix}-care-title`;
        const careSummaryId = `${idPrefix}-care-summary`;
        const careNextStepId = `${idPrefix}-care-next-step`;
        const careDueId = `${idPrefix}-care-due`;
        const careCreateTaskId = `${idPrefix}-care-create-task`;
        const hasNextStepText = sanitizeEcosystemText(careNextStep, CRM_ACTIVITY_NEXT_STEP_MAX) !== '';

        return (
          <div
            key="crm_care"
            className="space-y-3 rounded-lg border border-border bg-card p-3.5"
            data-testid="ecosystem-card-crm-care"
            data-recommended={card.recommended ? 'true' : 'false'}
          >
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-sm font-semibold text-foreground">{t('crmCare.title')}</h3>
                {card.recommended && <Badge variant="secondary">{t('recommendedBadge')}</Badge>}
                {careSaved && <Badge variant="outline" data-testid="ecosystem-crm-care-saved-badge">{t('crmCare.savedBadge')}</Badge>}
              </div>
              <p className="text-xs text-muted-foreground">{t('crmCare.desc')}</p>
            </div>

            {careError && <ErrorText>{careError}</ErrorText>}

            <div className="flex flex-wrap items-center gap-2">
              <Button
                ref={careToggleRef}
                type="button"
                size="sm"
                variant={careExpanded ? 'outline' : 'default'}
                aria-expanded={careExpanded}
                className="max-md:min-h-11"
                onClick={() => {
                  setCareError(null);
                  setCareExpanded((prev) => !prev);
                }}
                data-testid="ecosystem-crm-care-toggle"
              >
                {careExpanded ? t('crmCare.collapseButton') : t('crmCare.expandButton')}
              </Button>
            </div>

            {careExpanded && (
              <form
                onSubmit={handleCareSubmit}
                className="space-y-3 rounded-md border border-border/80 bg-muted/20 p-3"
                data-testid="ecosystem-crm-care-form"
              >
                {carePartyOptions.length >= 1 && (
                  <div className="space-y-1">
                    <Label htmlFor={carePartySelectId}>{t('crmCare.partyLabel')}</Label>
                    <NativeSelect
                      id={carePartySelectId}
                      value={effectiveCarePartyId}
                      onChange={(e) => setCarePartyId(e.target.value)}
                      disabled={createCareActivityMutation.isPending}
                      className="w-full text-xs max-md:min-h-11"
                      data-testid="ecosystem-crm-care-party"
                    >
                      {carePartyOptions.map((party) => (
                        <NativeSelectOption key={party.id} value={party.id}>
                          {party.label}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                    {model.targets.deal && linkedDealQuery.data && effectiveCareDealId === null && (
                      <p className="text-xs text-muted-foreground" data-testid="ecosystem-crm-care-deal-omitted-hint">
                        {t('crmCare.dealMismatchHint')}
                      </p>
                    )}
                  </div>
                )}

                {needsDealPartyLookup && linkedDealQuery.isPending && (
                  <p className="text-xs text-muted-foreground" role="status">
                    {t('crmCare.loadingParty')}
                  </p>
                )}

                {needsDealPartyLookup && linkedDealQuery.isError && (
                  <div className="space-y-1.5 rounded-md border border-destructive/30 bg-destructive/5 p-2.5" data-testid="ecosystem-crm-care-deal-error">
                    <ErrorText>
                      {carePartyOptions.length > 0
                        ? t('crmCare.dealLoadFailedContactOnly', { reason: errorMessage(linkedDealQuery.error) })
                        : t('crmCare.dealLoadFailedNoContact', { reason: errorMessage(linkedDealQuery.error) })}
                    </ErrorText>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      className="max-md:min-h-11"
                      onClick={() => void linkedDealQuery.refetch()}
                      data-testid="ecosystem-crm-care-deal-retry"
                    >
                      {t('crmCare.retryDealLookup')}
                    </Button>
                  </div>
                )}

                <div className="space-y-1">
                  <Label htmlFor={careTitleId}>{t('crmCare.titleLabel')}</Label>
                  <Input
                    ref={careTitleRef}
                    id={careTitleId}
                    value={careTitle}
                    maxLength={CRM_ACTIVITY_TITLE_MAX}
                    disabled={createCareActivityMutation.isPending}
                    onChange={(e) => {
                      careEditedRef.current = true;
                      setCareTitle(e.target.value);
                      if (careError) setCareError(null);
                    }}
                    className="max-md:min-h-11"
                    data-testid="ecosystem-crm-care-title"
                  />
                </div>

                <div className="space-y-1">
                  <Label htmlFor={careSummaryId}>{t('crmCare.summaryLabel')}</Label>
                  <Textarea
                    id={careSummaryId}
                    rows={3}
                    value={careSummary}
                    disabled={createCareActivityMutation.isPending}
                    onChange={(e) => {
                      careEditedRef.current = true;
                      setCareSummary(e.target.value);
                    }}
                    data-testid="ecosystem-crm-care-summary"
                  />
                </div>

                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <div className="space-y-1">
                    <Label htmlFor={careNextStepId}>{t('crmCare.nextStepLabel')}</Label>
                    <Input
                      id={careNextStepId}
                      value={careNextStep}
                      maxLength={CRM_ACTIVITY_NEXT_STEP_MAX}
                      disabled={createCareActivityMutation.isPending}
                      onChange={(e) => {
                        careEditedRef.current = true;
                        const nextVal = e.target.value;
                        setCareNextStep(nextVal);
                        if (sanitizeEcosystemText(nextVal, CRM_ACTIVITY_NEXT_STEP_MAX) === '') {
                          setCareCreateTask(false);
                        }
                        if (careError) setCareError(null);
                      }}
                      className="max-md:min-h-11"
                      data-testid="ecosystem-crm-care-next-step"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor={careDueId}>{t('crmCare.dueOnLabel')}</Label>
                    <DateInput
                      id={careDueId}
                      value={careDueOn}
                      disabled={createCareActivityMutation.isPending}
                      onChange={(nextVal) => {
                        careEditedRef.current = true;
                        setCareDueOn(nextVal);
                      }}
                      inputClassName="max-md:min-h-11"
                      data-testid="ecosystem-crm-care-due"
                    />
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  <Checkbox
                    id={careCreateTaskId}
                    checked={careCreateTask && hasNextStepText}
                    disabled={!hasNextStepText || createCareActivityMutation.isPending}
                    onCheckedChange={(checked) => setCareCreateTask(checked === true)}
                    data-testid="ecosystem-crm-care-create-task"
                  />
                  <Label htmlFor={careCreateTaskId} className="cursor-pointer text-xs font-normal">
                    {t('crmCare.createTaskLabel')}
                  </Label>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="submit"
                    size="sm"
                    className="max-md:min-h-11"
                    loading={createCareActivityMutation.isPending}
                    disabled={createCareActivityMutation.isPending || !effectiveCarePartyId || (needsDealPartyLookup && linkedDealQuery.isPending)}
                    data-testid="ecosystem-crm-care-submit"
                  >
                    {t('crmCare.saveButton')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="max-md:min-h-11"
                    disabled={createCareActivityMutation.isPending}
                    onClick={() => setCareExpanded(false)}
                  >
                    {t('cancel')}
                  </Button>
                </div>
              </form>
            )}
          </div>
        );
      }
      case 'finance_payment_promise': {
        const ppCopy = bridgeCopy.paymentPromise;
        const promises = model.paymentPromises.promises;
        const draftOnly = promises.length === 0 && model.paymentPromises.hasUnpublishedDraftPromises;
        // When a deal is linked, never fall back to an unrelated `parties[0]`; use the deal's cached buyer or resolve it lazily on click.
        const linkedDealIdForBuyer = model.targets.deal?.targetId ?? null;
        const resolvedPartyId = linkedDealIdForBuyer
          ? (linkedDealQuery.data?.partyId ?? null)
          : (model.targets.parties[0]?.targetId ?? null);
        const resolvedBuyerName = linkedDealIdForBuyer
          ? (linkedDealQuery.data?.partyName ?? null)
          : (model.targets.parties[0]?.label ?? null);
        const needsLazyDealBuyer = linkedDealIdForBuyer !== null && linkedDealQuery.data === undefined && modules.crm;

        return (
          <div
            key="finance_payment_promise"
            className="space-y-3 rounded-lg border border-border bg-card p-3.5"
            data-testid="ecosystem-card-finance-payment-promise"
            data-recommended={card.recommended ? 'true' : 'false'}
          >
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-sm font-semibold text-foreground">{ppCopy.title}</h3>
                {card.recommended && <Badge variant="secondary">{ppCopy.recommendedBadge}</Badge>}
                <Badge variant="outline">{ppCopy.draftOnlyBadge}</Badge>
              </div>
              <p className="text-xs text-muted-foreground">{ppCopy.desc}</p>
            </div>

            {draftOnly ? (
              <div className="space-y-2.5">
                <Alert
                  role="status"
                  className="border-warning/40 bg-warning/10 p-2.5 text-xs text-foreground"
                  data-testid="ecosystem-finance-publish-first"
                >
                  <AlertDescription className="text-xs text-foreground">{ppCopy.publishFirstNote}</AlertDescription>
                </Alert>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    disabled
                    className="max-md:min-h-11"
                    data-testid="ecosystem-finance-invoice-disabled"
                  >
                    {ppCopy.createInvoiceDraftButton}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled
                    className="max-md:min-h-11"
                    data-testid="ecosystem-finance-ar-disabled"
                  >
                    {ppCopy.openPaymentRemindersButton}
                  </Button>
                </div>
              </div>
            ) : (
              <ul className="space-y-3" data-testid="ecosystem-finance-promise-list">
                {promises.map((promise) => {
                  const handoffSearch = buildPaymentPromiseInvoiceSearch({
                    promise,
                    meetingId,
                    meetingTitle,
                    partyId: resolvedPartyId,
                    buyerName: resolvedBuyerName,
                    invoiceCurrency: orgInvoiceCurrency,
                    locale: bridgeLocale,
                  });
                  const willPrefillUnitPrice =
                    promise.amount !== null && !promise.isNonVnd && orgInvoiceCurrency === 'VND';
                  const showNonVndOrgGuard =
                    promise.amount !== null && !promise.isNonVnd && orgInvoiceCurrency !== 'VND';
                  const formattedAmount = promise.amount
                    ? formatMoney(promise.amount, bridgeLocale, promise.currency)
                    : null;
                  const formattedDue = promise.dueDate
                    ? promise.dueDate.split('-').reverse().join('/')
                    : null;
                  return (
                    <li
                      key={promise.id}
                      className="space-y-2 rounded-md border border-border/80 bg-muted/20 p-2.5"
                      data-testid="ecosystem-finance-promise-item"
                    >
                      <div className="space-y-1">
                        <p className="text-xs font-medium text-muted-foreground">{ppCopy.citedLabel}</p>
                        <p className="text-xs text-foreground break-words" data-testid="ecosystem-finance-promise-cited">
                          {promise.citedText}
                        </p>
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5">
                        {formattedAmount && (
                          <Badge variant="secondary" className="tabular-nums" data-testid="ecosystem-finance-promise-amount">
                            {`${ppCopy.amountLabel}: ${formattedAmount}`}
                          </Badge>
                        )}
                        {formattedDue && (
                          <Badge variant="outline" data-testid="ecosystem-finance-promise-due">
                            {`${ppCopy.dueDateLabel}: ${formattedDue}`}
                          </Badge>
                        )}
                      </div>

                      {promise.isNonVnd && (
                        <Alert
                          role="status"
                          className="border-warning/40 bg-warning/10 p-2 text-xs text-foreground"
                          data-testid="ecosystem-finance-currency-warning"
                        >
                          <AlertDescription className="text-xs text-foreground">
                            {ppCopy.nonVndWarning(promise.currency)}
                          </AlertDescription>
                        </Alert>
                      )}

                      {showNonVndOrgGuard && (
                        <Alert
                          role="status"
                          className="border-warning/40 bg-warning/10 p-2 text-xs text-foreground"
                          data-testid="ecosystem-finance-org-currency-warning"
                        >
                          <AlertDescription className="text-xs text-foreground">
                            {ppCopy.nonVndOrgWarning(orgInvoiceCurrency)}
                          </AlertDescription>
                        </Alert>
                      )}

                      {willPrefillUnitPrice && (
                        <p className="text-xs text-muted-foreground" data-testid="ecosystem-finance-vat-note">
                          {ppCopy.vatExcludeNote}
                        </p>
                      )}

                      <div className="flex flex-wrap items-center gap-2">
                        <Link
                          to="/$slug/sales-invoices"
                          params={{ slug }}
                          search={handoffSearch}
                          onClick={(event) => {
                            if (
                              !needsLazyDealBuyer ||
                              !linkedDealIdForBuyer ||
                              event.defaultPrevented ||
                              event.button !== 0 ||
                              event.metaKey ||
                              event.ctrlKey ||
                              event.shiftKey ||
                              event.altKey
                            ) {
                              return;
                            }
                            event.preventDefault();
                            const origin = { slug, meetingId, cacheEpoch: getCacheEpoch(queryClient) };
                            void (async () => {
                              let nextSearch = handoffSearch;
                              try {
                                const deal = await queryClient.fetchQuery(
                                  orpc.crm.deals.get.queryOptions({ input: { dealId: linkedDealIdForBuyer } }),
                                );
                                if (!isSameScope(origin)) return;
                                nextSearch = buildPaymentPromiseInvoiceSearch({
                                  promise,
                                  meetingId,
                                  meetingTitle,
                                  partyId: deal?.partyId ?? null,
                                  buyerName: deal?.partyName ?? null,
                                  invoiceCurrency: orgInvoiceCurrency,
                                  locale: bridgeLocale,
                                });
                              } catch {
                                if (!isSameScope(origin)) return;
                              }
                              void navigate({
                                to: '/$slug/sales-invoices',
                                params: { slug },
                                search: nextSearch,
                              });
                            })();
                          }}
                          className={buttonVariants({ variant: 'default', size: 'sm', className: 'max-md:min-h-11' })}
                          data-testid="ecosystem-finance-invoice-link"
                        >
                          {ppCopy.createInvoiceDraftButton}
                        </Link>
                        <Link
                          to="/$slug/payment-reminders"
                          params={{ slug }}
                          className={buttonVariants({ variant: 'outline', size: 'sm', className: 'max-md:min-h-11' })}
                          data-testid="ecosystem-finance-ar-link"
                        >
                          {ppCopy.openPaymentRemindersButton}
                        </Link>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        );
      }
    }
  };

  return (
    <Card className="border-border/90" data-testid="meeting-ecosystem-hub">
      <CardHeader className="pb-3">
        <CardTitle role="heading" aria-level={2} className="text-base font-semibold">
          {t('title')}
        </CardTitle>
        <CardDescription className="text-xs text-muted-foreground">{t('subtitle')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div role="status" aria-live="polite" className="sr-only" data-testid="ecosystem-hub-live-status">
          {statusMessage ?? ''}
        </div>
        {statusMessage && (
          <p className="rounded-md bg-muted/40 px-3 py-2 text-xs text-foreground" data-testid="ecosystem-hub-status-banner">
            {statusMessage}
          </p>
        )}
        {model.dealRisk && model.targets.deal && (
          <Alert
            variant={model.dealRisk.risk === 'high' ? 'destructive' : 'default'}
            role={model.dealRisk.risk === 'high' ? 'alert' : 'status'}
            className={
              model.dealRisk.risk === 'high'
                ? 'border-destructive/40 bg-destructive/10 p-3 text-xs text-foreground'
                : 'border-warning/40 bg-warning/10 p-3 text-xs text-foreground'
            }
            data-testid="ecosystem-deal-stalled-strip"
            data-risk-level={model.dealRisk.risk}
          >
            <AlertDescription className="flex flex-wrap items-center justify-between gap-2 text-xs text-foreground">
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant={model.dealRisk.risk === 'high' ? 'destructive' : 'warning'}>
                  {model.dealRisk.risk === 'high'
                    ? bridgeCopy.stalled.highBadge
                    : bridgeCopy.stalled.warningBadge}
                </Badge>
                <span className="font-medium text-foreground">{bridgeCopy.stalled.hubStripHeading}</span>
                {model.dealRisk.reasons.map((code) => (
                  <Badge key={code} variant="outline" data-testid={`ecosystem-deal-stalled-reason-${code}`}>
                    {bridgeCopy.stalled.reasons[code]}
                  </Badge>
                ))}
              </div>
              <Link
                to="/$slug/deals"
                params={{ slug }}
                search={{ deal: model.targets.deal.targetId }}
                className="inline-flex min-h-6 items-center text-xs font-medium text-link underline max-md:min-h-11"
                data-testid="ecosystem-deal-stalled-open-deal"
              >
                {bridgeCopy.stalled.openDealLink}
              </Link>
            </AlertDescription>
          </Alert>
        )}
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {model.cards.map((card) => renderCard(card))}
        </div>
      </CardContent>

      {drafterOpen && (
        <Suspense fallback={null}>
          <LazyContractDrafterDialog
            open={drafterOpen}
            onOpenChange={setDrafterOpen}
            initialKind={effectiveContractKind}
            defaultPartyAName={orgName}
            orgSlug={slug}
            hasWriterRole={model.canWrite}
            crmContacts={contractCrmContacts.length > 0 ? contractCrmContacts : undefined}
            onEnvelopeCreated={(envelopeId) => {
              const originEpoch = drafterOpenEpochRef.current;
              if (getCacheEpoch(queryClient) === originEpoch) {
                void queryClient.invalidateQueries({ queryKey: ['sign', 'envelopes'] });
              }
              if (!isSameScope({ slug, meetingId, cacheEpoch: originEpoch })) return;
              void navigate({
                to: '/$slug/sign/envelopes/$id',
                params: { slug, id: envelopeId },
              });
            }}
          />
        </Suspense>
      )}
    </Card>
  );
}
