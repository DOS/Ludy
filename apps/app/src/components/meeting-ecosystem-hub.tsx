// SPDX-License-Identifier: AGPL-3.0-only
// Post-Meeting Cross-App Ecosystem Hub ("Goi y dong bo he sinh thai Ludy") mounted on Meeting Detail (followup tab):
// detects deterministic VI/EN post-meeting signals (100% AI-off compatible, zero extra RPCs on initial render)
// and launches explicit human-approved drafts into Quotes, Sign Starter Contracts, Linked Project Tasks, and CRM Care.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { Suspense, lazy, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  CRM_ACTIVITY_NEXT_STEP_MAX,
  CRM_ACTIVITY_SUMMARY_MAX,
  CRM_ACTIVITY_TITLE_MAX,
  SIGN_STARTER_TEMPLATE_KINDS,
  type ActionItemView,
  type MeetingLink,
  type MeetingResults,
  type SignStarterTemplateKind,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import {
  DEAL_TITLE_MAX_CHARS,
  PROJECT_TASK_LOOKUP_MAX,
  PROJECT_TASK_TITLE_MAX_CHARS,
  buildContractCrmContacts,
  buildMeetingEcosystemHubModel,
  dueDateToIsoDatetime,
  normalizeDealAmountInput,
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
  isRecorder: boolean;
  orgRole: string | null | undefined;
  orgName?: string | undefined;
  results: MeetingResults | undefined;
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
  return `${flags.crm ? '1' : '0'}${flags.sign ? '1' : '0'}${flags.projects ? '1' : '0'}`;
}

function useSafeEcosystemModules(): EcosystemHubModules {
  const key = useSyncExternalStore(subscribeSafeOrgModules, readSafeModulesKey, readSafeModulesKey);
  return useMemo<EcosystemHubModules>(
    () => ({
      crm: key[0] === '1',
      sign: key[1] === '1',
      projects: key[2] === '1',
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
  isRecorder,
  orgRole,
  orgName = '',
  results,
}: MeetingEcosystemHubProps) {
  const t = useTranslations('meetings.ecosystemHub');
  const navigate = useNavigate();
  const idPrefix = useId();
  const modules = useSafeEcosystemModules();

  // Reuse already-cached `meetings.links.list` populated by <MeetingLinks>; zero extra RPC on initial render.
  const linksQuery = useQuery({
    ...orpc.meetings.links.list.queryOptions({ input: { meetingId } }),
    enabled: false,
  });
  const links = linksQuery.data ?? EMPTY_LINKS;

  const model = useMemo(
    () =>
      buildMeetingEcosystemHubModel({
        title: meetingTitle,
        results,
        links,
        isRecorder,
        role: orgRole,
        modules,
      }),
    [meetingTitle, results, links, isRecorder, orgRole, modules],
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
    }): Promise<{ dealId: string; quoteId: string | null; quoteFailedMessage: string | null }> => {
      const deal = await orpc.crm.deals.create.call({
        partyId: vars.partyId,
        title: vars.title,
        amount: vars.amount,
        expectedClose: null,
      });

      if (vars.isRecorder) {
        try {
          const addedLink = await orpc.meetings.links.add.call({
            meetingId: vars.meetingId,
            kind: 'deal',
            targetId: deal.id,
          });
          if (getCacheEpoch(queryClient) === vars.cacheEpoch) {
            queryClient.setQueryData<MeetingLink[]>(
              orpc.meetings.links.list.queryOptions({ input: { meetingId: vars.meetingId } }).queryKey,
              (prev) => {
                const list = Array.isArray(prev) ? prev : [];
                if (list.some((item) => item.kind === 'deal' && item.targetId === deal.id)) return list;
                return [...list.filter((item) => item.kind !== 'deal'), addedLink];
              },
            );
          }
        } catch {
          // Non-fatal: the CRM deal was created cleanly; linking to the meeting can be retried from Links.
        }
      }

      if (!vars.createQuote) {
        return { dealId: deal.id, quoteId: null, quoteFailedMessage: null };
      }

      try {
        const quote = await orpc.crm.quotes.save.call({
          dealId: deal.id,
          lines: [],
          ...(vars.notes ? { notes: vars.notes } : {}),
        });
        return { dealId: deal.id, quoteId: quote.id, quoteFailedMessage: null };
      } catch (err) {
        return { dealId: deal.id, quoteId: null, quoteFailedMessage: errorMessage(err) };
      }
    },
    onMutate: () => {
      setQuoteError(null);
      setCreatedDealFallbackId(null);
      setStatusMessage(null);
    },
    onSuccess: (res, vars) => {
      if (getCacheEpoch(queryClient) === vars.cacheEpoch) {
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
        setQuoteError(t('quote.dealCreatedQuoteFailed', { reason: res.quoteFailedMessage }));
        return;
      }
      setQuickDealOpen(false);
      const msg = res.quoteId ? t('quote.dealAndQuoteCreatedToast') : t('quote.dealCreatedToast');
      setStatusMessage(msg);
      toast(msg, 'success');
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
  const [drafterOpen, setDrafterOpen] = useState(false);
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
  const [syncedItemIds, setSyncedItemIds] = useState<ReadonlySet<string>>(() => new Set());
  const [syncingItemId, setSyncingItemId] = useState<string | null>(null);
  const [projectError, setProjectError] = useState<string | null>(null);
  const itemIdempotencyKeysRef = useRef<Map<string, string>>(new Map());

  const getItemIdempotencyKey = (itemId: string): string => {
    const existing = itemIdempotencyKeysRef.current.get(itemId);
    if (existing) return existing;
    const next = createStableIdempotencyUuid();
    itemIdempotencyKeysRef.current.set(itemId, next);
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

  const taskIdsInLinkedProject = useMemo(() => {
    const set = new Set<string>();
    const projectId = model.targets.project?.targetId;
    if (!projectId) return set;
    for (const entry of taskProjectsQuery.data ?? []) {
      if (entry.project.id === projectId) {
        set.add(entry.taskId);
      }
    }
    return set;
  }, [taskProjectsQuery.data, model.targets.project?.targetId]);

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
      const cleanTitle = sanitizeEcosystemText(vars.item.title, PROJECT_TASK_TITLE_MAX_CHARS);
      if (!cleanTitle) {
        throw new Error(t('projectTasks.emptyTitleError'));
      }
      const due = dueDateToIsoDatetime(vars.item.whenDate);
      await orpc.projects.createTask.call({
        projectId: vars.projectId,
        title: cleanTitle,
        assigneePositionId: null,
        ...(due ? { due } : {}),
        idempotencyKey: vars.idempotencyKey,
      });
      return { mode: 'created' as const, itemId: vars.item.id };
    },
    onMutate: (vars) => {
      setProjectError(null);
      setStatusMessage(null);
      setSyncingItemId(vars.item.id);
    },
    onSuccess: (res, vars) => {
      if (getCacheEpoch(queryClient) === vars.cacheEpoch) {
        void queryClient.invalidateQueries({ queryKey: orpc.projects.taskProjects.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.projects.get.key({ input: { id: vars.projectId } }) });
        void queryClient.invalidateQueries({ queryKey: orpc.projects.board.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.projects.list.key() });
        if (res.mode === 'created') {
          void queryClient.invalidateQueries({ queryKey: orpc.tasks.key() });
        }
      }
      if (!isSameScope(vars)) return;
      setSyncedItemIds((prev) => {
        const next = new Set(prev);
        next.add(res.itemId);
        return next;
      });
      const msg = res.mode === 'attached' ? t('projectTasks.attachedToast') : t('projectTasks.createdToast');
      setStatusMessage(msg);
      toast(msg, 'success');
    },
    onError: (err, vars) => {
      if (!isSameScope(vars)) return;
      setProjectError(errorMessage(err));
    },
    onSettled: (_data, _err, vars) => {
      if (!isSameScope(vars)) return;
      setSyncingItemId((current) => (current === vars.item.id ? null : current));
    },
  });

  // --- Card 4: CRM Care Activity state ---
  const [careExpanded, setCareExpanded] = useState(false);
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

  // Lazy lookup of the linked deal ONLY when expanded (CRM Care) or opening Contract Drafter and no direct party link exists.
  const needsDealPartyLookup =
    (careExpanded || drafterOpen) && modules.crm && model.targets.parties.length === 0 && model.targets.deal !== null;
  const linkedDealQuery = useQuery({
    ...orpc.crm.deals.get.queryOptions({
      input: { dealId: model.targets.deal?.targetId ?? '00000000-0000-0000-0000-000000000000' },
    }),
    enabled: needsDealPartyLookup,
    staleTime: 60_000,
    retry: false,
  });

  // Lazy lookup of primary linked contact's taxCode/kind ONLY when ContractDrafterDialog is opened.
  const primaryPartySearchName = useMemo(() => {
    const firstLabel = sanitizeEcosystemText(model.targets.parties[0]?.label, 100);
    if (firstLabel) return firstLabel;
    const dealPartyName = sanitizeEcosystemText(linkedDealQuery.data?.partyName, 100);
    return dealPartyName;
  }, [model.targets.parties, linkedDealQuery.data?.partyName]);

  const partySearchQuery = useQuery({
    ...orpc.crm.parties.search.queryOptions({
      input: { q: primaryPartySearchName, limit: 10 },
    }),
    enabled: drafterOpen && modules.crm && primaryPartySearchName !== '',
    staleTime: 60_000,
    retry: false,
  });

  const contractCrmContacts = useMemo(
    () =>
      buildContractCrmContacts({
        linkedParties: model.targets.parties,
        searchedParties: partySearchQuery.data,
        dealParty: linkedDealQuery.data
          ? { id: linkedDealQuery.data.partyId, name: linkedDealQuery.data.partyName }
          : null,
        fallbackLabel: t('unnamedRecord'),
      }),
    [model.targets.parties, partySearchQuery.data, linkedDealQuery.data, t],
  );

  const effectiveCarePartyId = useMemo(() => {
    if (model.targets.parties.some((p) => p.targetId === carePartyId)) return carePartyId;
    if (model.targets.parties[0]?.targetId) return model.targets.parties[0].targetId;
    return linkedDealQuery.data?.partyId ?? '';
  }, [model.targets.parties, carePartyId, linkedDealQuery.data?.partyId]);

  const createCareActivityMutation = useMutation({
    mutationFn: async (vars: {
      partyId: string;
      dealId: string | null;
      title: string;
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
    quickDealMutation.mutate({
      partyId: effectiveQuickDealPartyId,
      title: cleanTitle,
      amount: normalizedAmount,
      createQuote: quickDealCreateQuote,
      notes: model.quoteNotesPreview,
      isRecorder,
      slug,
      meetingId,
      cacheEpoch: getCacheEpoch(queryClient),
    });
  };

  const handleCareSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (createCareActivityMutation.isPending) return;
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
    if (careCreateTask && !cleanNextStep) {
      setCareError(t('crmCare.nextStepRequiredForTaskError'));
      return;
    }
    const cleanDue = dueDateToIsoDatetime(careDueOn) !== undefined ? careDueOn.trim() : '';

    createCareActivityMutation.mutate({
      partyId: effectiveCarePartyId,
      dealId: model.targets.deal?.targetId ?? null,
      title: cleanTitle,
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
        const quickDealTitleId = `${idPrefix}-quick-deal-title`;
        const quickDealAmountId = `${idPrefix}-quick-deal-amount`;
        const quickDealPartySelectId = `${idPrefix}-quick-deal-party`;
        const quickDealQuoteCheckboxId = `${idPrefix}-quick-deal-quote-cb`;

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

            {model.quoteNotesPreview !== '' && (
              <p
                className="line-clamp-2 rounded-md bg-muted/40 px-2.5 py-1.5 text-xs text-muted-foreground"
                data-testid="ecosystem-quote-preview"
              >
                {model.quoteNotesPreview}
              </p>
            )}

            {quoteError && <ErrorText>{quoteError}</ErrorText>}
            {createdDealFallbackId && (
              <div className="text-xs">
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
                  disabled={createDraftQuoteMutation.isPending}
                  onClick={() =>
                    createDraftQuoteMutation.mutate({
                      dealId: linkedDeal.targetId,
                      notes: model.quoteNotesPreview,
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
            ) : (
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
                    {model.targets.parties.length > 1 && (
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
                      const alreadyLinked =
                        syncedItemIds.has(item.id) || (item.taskId !== null && taskIdsInLinkedProject.has(item.taskId));
                      const isThisPending = syncProjectTaskMutation.isPending && syncingItemId === item.id;
                      const displayTitle = sanitizeEcosystemText(item.title, PROJECT_TASK_TITLE_MAX_CHARS) || t('unnamedRecord');
                      return (
                        <li
                          key={item.id}
                          className="flex flex-wrap items-center justify-between gap-2 py-2 first:pt-0 last:pb-0"
                          data-testid={`ecosystem-project-task-row-${item.id}`}
                        >
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <p className="font-medium text-foreground">{displayTitle}</p>
                            {item.whenDate && (
                              <p className="text-muted-foreground">{t('projectTasks.dueLabel', { date: item.whenDate })}</p>
                            )}
                          </div>
                          {alreadyLinked ? (
                            <Badge variant="secondary" data-testid={`ecosystem-project-task-synced-${item.id}`}>
                              {t('projectTasks.syncedBadge')}
                            </Badge>
                          ) : (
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
                                  idempotencyKey: getItemIdempotencyKey(item.id),
                                  slug,
                                  meetingId,
                                  cacheEpoch: getCacheEpoch(queryClient),
                                })
                              }
                              data-testid={`ecosystem-project-task-action-${item.id}`}
                            >
                              {item.taskId ? t('projectTasks.attachButton') : t('projectTasks.createButton')}
                            </Button>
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
                {model.targets.parties.length > 1 && (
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
                      {model.targets.parties.map((party) => (
                        <NativeSelectOption key={party.targetId} value={party.targetId}>
                          {sanitizeEcosystemText(party.label) || t('unnamedRecord')}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </div>
                )}

                {needsDealPartyLookup && linkedDealQuery.isPending && (
                  <p className="text-xs text-muted-foreground" role="status">
                    {t('crmCare.loadingParty')}
                  </p>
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
                        setCareNextStep(e.target.value);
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
                    disabled={createCareActivityMutation.isPending || !effectiveCarePartyId}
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
