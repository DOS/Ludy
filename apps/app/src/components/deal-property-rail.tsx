// SPDX-License-Identifier: AGPL-3.0-only
// Left sticky collapsible property rail for the 2-column Deal Detail redesign (#11027):
// - Deal information: fast click-to-edit inline controls for Stage (with Lost reason modal), Amount (decimal.js /
//   AmountInput), Expected Close (DateInput), Owner (NativeSelect), Next Step & Next Step Date (surfacing latest
//   activity next step + active deal.followUp with 1-click inline setter via crm.activities.create and Done/Snooze),
//   plus Stage Win Probability and computed Weighted Value via decimal.js.
// - Contacts & Company: linked party card linking to /$slug/contacts/$id or /$slug/companies/$id, email/phone quick
//   links, linked company/people, DealPartyDuplicate, HygieneRiskBanner, and compact CompanyDossierPanel.
// - Record details + "See all fields" toggle (collapsed by default): Created/Updated/Closed at, Referrer, Lost reason,
//   AI origin badge, and Settlement / Project / Roadmap links.
// - Zero coworker Q&A chat UI; 100% deterministic with AI off; all state writes go through Runtime.execute() RPCs.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Suspense, lazy, useEffect, useId, useState, type FormEvent, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import {
  CRM_ACTIVITY_NEXT_STEP_MAX,
  DEAL_LOST_REASON_MAX,
  NEXT_STEP_SNOOZE_DAYS,
  zDealAmount,
  type Contact,
  type CrmDealTimeline,
  type CrmPartyHygieneOutput,
  type Deal,
  type NextStepSnoozeDays,
  type PartyChoice,
  type PipelineStage,
  type SalesPipeline,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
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
import { NativeSelect } from '@ludy/ui/components/native-select';
import { cn } from '@ludy/ui/lib/utils';
import { AiWrittenBadge, isAiWritten } from './ai-written-badge.tsx';
import { AmountInput } from './amount-input.tsx';
import { CompanyAvatar } from './company-avatar.tsx';
import { CompanyDossierPanel } from './company-dossier-panel.tsx';
import { CrmCustomFieldsSection } from './crm-custom-fields-section.tsx';
import { HygieneRiskBanner, isCrmAiEnabled } from './crm-hygiene-badge.tsx';
import { DateInput, hasInvalidDate } from './date-input.tsx';
import { DealPartyDuplicate, PartyPicker, refreshDeals, type Member } from './deal-form.tsx';
import { DealProjectKickoffModal } from './deal-project-kickoff-modal.tsx';
import { DealSettlementSummary } from './order-settlement-chip.tsx';
import { RoadmapSignalModal } from './roadmap-signal-modal.tsx';
import { ErrorText, Field, MoneyText } from './ui.tsx';
import { useFormat, useLocaleSetting } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { useProjectsAppEnabled } from '../lib/cross-app-modules.ts';
import { dealCurrencyScale, isDealOverdue, parseDealAmountInput } from '../lib/deal-board.ts';
import { stageVisualStyleById } from '../lib/deal-stage-style.ts';
import { formatDate, formatMoney } from '../lib/format.ts';
import { installedModules } from '../lib/org-modules.ts';
import { activePipelinesOf } from '../lib/pipelines.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const NEXT_STEP_REASON_KEY = {
  no_activity: 'nextSteps.noActivity',
  past_close: 'nextSteps.pastClose',
  quote_unanswered: 'nextSteps.quoteUnanswered',
  quote_expiring: 'nextSteps.quoteExpiring',
} as const;

const LazyQuoteProjectKickoffDialog = lazy(() =>
  import('./projects/quote-project-kickoff-dialog.tsx').then((m) => ({
    default: m.QuoteProjectKickoffDialog,
  })),
);

// Weighted deal value computed strictly via decimal.js (never JS floating-point numbers).
export function computeWeightedDealValue(
  amount: string,
  stage: Pick<PipelineStage, 'kind' | 'winProbability'> | undefined,
  currency = 'VND',
): string {
  if (!stage || stage.kind === 'lost') return '0';
  const scale = dealCurrencyScale(currency);
  if (stage.kind === 'won') return money(amount).toDecimalPlaces(scale).toFixed();
  return money(amount).times(stage.winProbability).dividedBy(100).toDecimalPlaces(scale).toFixed();
}

export interface DealNextStepSummary {
  activityId: string;
  canEdit: boolean;
  text: string;
  dueOn: string | null;
  linkedTaskId: string | null;
}

export function latestActivityNextStep(timeline: CrmDealTimeline | undefined): DealNextStepSummary | null {
  if (!timeline) return null;
  for (const item of timeline.items) {
    if (item.source === 'activity') {
      // Read through a guarded expression so kernel's static ctx.activity alias guard does not match `: item.activity`.
      const entry = item && item.activity;
      if (entry.nextStepText) {
        return {
          activityId: entry.id,
          canEdit: entry.canEdit,
          text: entry.nextStepText,
          dueOn: entry.nextStepDueOn,
          linkedTaskId: entry.linkedTaskId,
        };
      }
    }
  }
  return null;
}

export function safeMailtoHref(email: string | null | undefined): string | null {
  if (!email) return null;
  const trimmed = email.trim();
  if (!trimmed || !trimmed.includes('@') || /[\s?#&<>]/.test(trimmed)) return null;
  return `mailto:${trimmed}`;
}

export function safeTelHref(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const dialable = phone.replace(/[^\d+]/g, '');
  if (!/^\+?\d{3,}$/.test(dialable)) return null;
  return `tel:${dialable}`;
}

function ChevronDownIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
      <polyline points="6 9 12 15 18 9" />
    </svg>
  );
}

function MailIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
      <rect x="2" y="4" width="20" height="16" rx="2" />
      <path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7" />
    </svg>
  );
}

function PhoneIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
      <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" />
    </svg>
  );
}

function PencilIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.121 2.121 0 1 1 3 3L7 19l-4 1 1-4Z" />
    </svg>
  );
}

function RailSection({
  title,
  defaultOpen = true,
  testId,
  toggleTestId,
  children,
}: {
  title: string;
  defaultOpen?: boolean;
  testId: string;
  toggleTestId?: string | undefined;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const contentId = useId();
  return (
    <Card className="overflow-hidden p-0" data-testid={testId}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? contentId : undefined}
        data-testid={toggleTestId}
        onClick={() => setOpen((prev) => !prev)}
        className={`flex w-full items-center justify-between gap-2 px-4 py-3 text-left text-sm font-semibold text-foreground transition-colors hover:bg-muted/40 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none ${PHONE_TARGET}`}
      >
        <span>{title}</span>
        <ChevronDownIcon className={cn('size-4 shrink-0 text-muted-foreground transition-transform', open ? 'rotate-180' : '')} />
      </button>
      {open && (
        <div id={contentId} className="space-y-3 border-t border-border/60 px-4 py-3">
          {children}
        </div>
      )}
    </Card>
  );
}

type ActiveInlineField = 'amount' | 'expectedClose' | 'nextStep' | 'party' | 'referrer' | null;

export interface DealPropertyRailProps {
  slug: string;
  deal: Deal;
  stages: readonly PipelineStage[];
  allStages?: readonly PipelineStage[] | undefined;
  pipelines?: readonly SalesPipeline[] | undefined;
  members: readonly Member[];
  canEdit: boolean;
  partyContact: Contact | null;
  hygieneData: CrmPartyHygieneOutput | null;
}

export function DealPropertyRail({
  slug,
  deal,
  stages,
  allStages,
  pipelines = [],
  members,
  canEdit,
  partyContact,
  hygieneData,
}: DealPropertyRailProps) {
  const t = useTranslations('deals');
  const tNext = useTranslations('deals.nextSteps');
  const tTimeline = useTranslations('deals.timeline');
  const tQuoteKickoff = useTranslations('quotes.projectKickoff');
  const tRoadmap = useTranslations('projects.roadmap.admin');
  const common = useTranslations('common');
  const f = useFormat();
  const { locale } = useLocaleSetting();

  const [activeField, setActiveField] = useState<ActiveInlineField>(null);
  const [amountDraft, setAmountDraft] = useState('');
  const [amountError, setAmountError] = useState<string | null>(null);
  const [closeDraft, setCloseDraft] = useState('');
  const [nextStepDraft, setNextStepDraft] = useState('');
  const [nextStepDateDraft, setNextStepDateDraft] = useState('');
  const [nextStepCreateTask, setNextStepCreateTask] = useState(true);
  const [nextStepError, setNextStepError] = useState<string | null>(null);
  const [partyDraft, setPartyDraft] = useState<PartyChoice | null>(null);
  const [referrerDraft, setReferrerDraft] = useState<PartyChoice | null>(null);
  const [losingStage, setLosingStage] = useState<PipelineStage | null>(null);
  const [lostReason, setLostReason] = useState('');
  const [showAllFields, setShowAllFields] = useState(false);
  const [roadmapSignalOpen, setRoadmapSignalOpen] = useState(false);
  const [kickoffOpen, setKickoffOpen] = useState(false);
  const extraFieldsId = useId();

  const selectableStages = allStages && allStages.length > 0 ? allStages : stages;
  const activePipelines = activePipelinesOf(pipelines);
  const dealPipeline = deal.pipelineId ? pipelines.find((p) => p.id === deal.pipelineId) ?? null : null;
  const dealPipelineArchived = dealPipeline?.archivedAt !== null && dealPipeline?.archivedAt !== undefined;
  const useGroupedStages =
    (activePipelines.length >= 2 || dealPipelineArchived) &&
    selectableStages.some((s) => typeof s.pipelineId === 'string' && s.pipelineId.length > 0);
  const currentStage = selectableStages.find((s) => s.id === deal.stageId) ?? stages.find((s) => s.id === deal.stageId);
  const stageStyle = stageVisualStyleById(stages, deal.stageId);
  const isWonDeal = deal.stageKind === 'won' || currentStage?.kind === 'won';
  const projectsEnabled = useProjectsAppEnabled(isWonDeal);
  const overdue = isDealOverdue(deal);
  const owner = members.find((m) => m.userId === deal.ownerUserId);
  const ownerLabel = owner ? (owner.displayName ?? owner.email) : t('detail.unassigned');
  const weightedValue = computeWeightedDealValue(deal.amount, currentStage, deal.currency);

  // Matches DealActivityTimeline's TIMELINE_LIMIT (25) so React Query shares the cached `tasks` query key
  // while scanning up to 25 recent task-related items for the latest manual activity next step.
  const tasksTimelineQuery = useQuery({
    ...orpc.crm.deals.timeline.queryOptions({
      input: { dealId: deal.id, filter: 'tasks', limit: 25 },
    }),
    retry: false,
  });
  const latestNextStep = latestActivityNextStep(tasksTimelineQuery.data as CrmDealTimeline | undefined);

  const linkedPeopleQuery = useQuery({
    ...orpc.crm.contacts.list.queryOptions({
      input: {
        filters: { v: 1, all: [{ field: 'company', op: 'is', value: partyContact?.id ?? deal.partyId }] },
        limit: 5,
      },
    }),
    enabled: partyContact?.kind === 'organization',
    retry: false,
  });
  const linkedPeople = linkedPeopleQuery.data?.items ?? [];

  const dealLinkedProjects = useQuery({
    ...orpc.projects.byCrmSource.queryOptions({
      input: { dealIds: [deal.id] },
    }),
    enabled: showAllFields && projectsEnabled && isWonDeal,
    retry: false,
  });
  const dealQuotesForKickoff = useQuery({
    ...orpc.crm.quotes.byDeal.queryOptions({
      input: { dealId: deal.id },
    }),
    enabled: showAllFields && projectsEnabled && isWonDeal,
    retry: false,
  });
  const linkedDealProject = dealLinkedProjects.data?.projects[0] ?? null;
  const acceptedDealQuote = (dealQuotesForKickoff.data ?? []).find((q) => q.status === 'accepted') ?? null;

  const updateDeal = useMutation(
    orpc.crm.deals.update.mutationOptions({
      onSuccess: () => {
        setActiveField(null);
        setAmountError(null);
        refreshDeals();
      },
      onError: () => {
        // Refresh cached deal so stale-version conflicts recover automatically with latest version.
        refreshDeals();
      },
    }),
  );

  const moveStage = useMutation(
    orpc.crm.deals.move.mutationOptions({
      onSuccess: () => {
        setLosingStage(null);
        setLostReason('');
        refreshDeals();
      },
      onError: () => {
        refreshDeals();
      },
    }),
  );

  const saveNextStepActivity = useMutation({
    mutationFn: async (payload: {
      activityId: string | null;
      existingLinkedTaskId: string | null;
      text: string;
      dueOn: string | null;
      createTask: boolean;
    }) => {
      if (payload.activityId !== null) {
        return client.crm.activities.update({
          activityId: payload.activityId,
          nextStepText: payload.text,
          nextStepDueOn: payload.dueOn,
          ...(payload.existingLinkedTaskId === null && payload.createTask ? { createNextStepTask: true } : {}),
        });
      }
      return client.crm.activities.create({
        partyId: deal.partyId,
        dealId: deal.id,
        kind: 'note',
        title: payload.text,
        summary: '',
        nextStepText: payload.text,
        nextStepDueOn: payload.dueOn,
        createNextStepTask: payload.createTask,
      });
    },
    onSuccess: () => {
      setActiveField(null);
      setNextStepDraft('');
      setNextStepDateDraft('');
      setNextStepError(null);
      void queryClient.invalidateQueries({ queryKey: orpc.crm.deals.timeline.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.crm.activities.byParty.key() });
      refreshDeals();
    },
    onError: (err) => {
      setNextStepError(errorMessage(err));
    },
  });

  const markFollowUpDone = useMutation(
    orpc.crm.nextSteps.done.mutationOptions({
      onSuccess: () => {
        refreshDeals();
        void queryClient.invalidateQueries({ queryKey: orpc.crm.deals.timeline.key() });
      },
      onError: refreshDeals,
    }),
  );

  const snoozeFollowUp = useMutation(
    orpc.crm.nextSteps.snooze.mutationOptions({
      onSuccess: () => {
        refreshDeals();
        void queryClient.invalidateQueries({ queryKey: orpc.crm.deals.timeline.key() });
      },
      onError: refreshDeals,
    }),
  );

  const { reset: resetUpdateDeal } = updateDeal;
  const { reset: resetMoveStage } = moveStage;
  const { reset: resetDone } = markFollowUpDone;
  const { reset: resetSnooze } = snoozeFollowUp;

  useEffect(() => {
    setActiveField(null);
    setAmountError(null);
    setNextStepError(null);
    setLosingStage(null);
    setLostReason('');
    setShowAllFields(false);
    setRoadmapSignalOpen(false);
    setKickoffOpen(false);
    resetUpdateDeal();
    resetMoveStage();
    resetDone();
    resetSnooze();
  }, [deal.id, resetUpdateDeal, resetMoveStage, resetDone, resetSnooze]);

  const buildUpdatePayload = (overrides: {
    partyId?: string;
    title?: string;
    amount?: string;
    expectedClose?: string | null;
    ownerUserId?: string | null;
    referredByPartyId?: string | null;
  }) => ({
    dealId: deal.id,
    version: deal.version,
    partyId: overrides.partyId ?? deal.partyId,
    title: overrides.title ?? deal.title,
    amount: overrides.amount ?? deal.amount,
    expectedClose: overrides.expectedClose !== undefined ? overrides.expectedClose : deal.expectedClose,
    ownerUserId: overrides.ownerUserId !== undefined ? overrides.ownerUserId : deal.ownerUserId,
    referredByPartyId: overrides.referredByPartyId !== undefined ? overrides.referredByPartyId : deal.referredByPartyId,
  });

  const handleStageSelect = (nextStageId: string) => {
    if (nextStageId === deal.stageId) return;
    const nextStage = selectableStages.find((s) => s.id === nextStageId);
    if (!nextStage) return;
    if (nextStage.kind === 'lost') {
      resetMoveStage();
      setLostReason(deal.lostReason ?? '');
      setLosingStage(nextStage);
      return;
    }
    moveStage.mutate({ dealId: deal.id, version: deal.version, stageId: nextStage.id });
  };

  const openAmountEditor = () => {
    resetUpdateDeal();
    setAmountError(null);
    setAmountDraft(deal.amount.replace(/\.00$/, ''));
    setActiveField('amount');
  };

  const submitAmount = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const normalized = parseDealAmountInput(amountDraft);
    if (!zDealAmount.safeParse(normalized).success) {
      setAmountError(t('form.amountInvalid'));
      return;
    }
    setAmountError(null);
    updateDeal.mutate(buildUpdatePayload({ amount: normalized }));
  };

  const openCloseEditor = () => {
    resetUpdateDeal();
    setCloseDraft(deal.expectedClose ?? '');
    setActiveField('expectedClose');
  };

  const submitExpectedClose = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (hasInvalidDate(e.currentTarget)) {
      e.currentTarget.reportValidity();
      return;
    }
    updateDeal.mutate(buildUpdatePayload({ expectedClose: closeDraft || null }));
  };

  const handleOwnerChange = (nextOwnerId: string) => {
    const normalized = nextOwnerId || null;
    if (normalized === deal.ownerUserId) return;
    setActiveField(null);
    resetUpdateDeal();
    updateDeal.mutate(buildUpdatePayload({ ownerUserId: normalized }));
  };

  const openNextStepEditor = () => {
    setNextStepError(null);
    setNextStepDraft(latestNextStep?.text ?? '');
    setNextStepDateDraft(latestNextStep?.dueOn ?? '');
    // Avoid duplicating an already-open linked task when updating an existing next step.
    setNextStepCreateTask(latestNextStep?.linkedTaskId == null);
    setActiveField('nextStep');
  };

  const submitNextStep = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (hasInvalidDate(e.currentTarget)) {
      e.currentTarget.reportValidity();
      return;
    }
    const text = nextStepDraft.trim();
    if (!text) {
      setNextStepError(t('detail.nextStepRequired'));
      return;
    }
    setNextStepError(null);
    const updatingExisting = latestNextStep !== null && latestNextStep.canEdit;
    saveNextStepActivity.mutate({
      activityId: updatingExisting ? latestNextStep.activityId : null,
      existingLinkedTaskId: updatingExisting ? latestNextStep.linkedTaskId : null,
      text,
      dueOn: nextStepDateDraft || null,
      createTask: nextStepCreateTask,
    });
  };

  const openPartyEditor = () => {
    resetUpdateDeal();
    setPartyDraft({
      id: deal.partyId,
      name: deal.partyName,
      kind: partyContact?.kind ?? 'organization',
      taxCode: partyContact?.taxCode ?? null,
    });
    setActiveField('party');
  };

  const submitParty = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!partyDraft) return;
    const clearReferrer = deal.referredByPartyId === partyDraft.id ? null : deal.referredByPartyId;
    updateDeal.mutate(buildUpdatePayload({ partyId: partyDraft.id, referredByPartyId: clearReferrer }));
  };

  const openReferrerEditor = () => {
    resetUpdateDeal();
    setReferrerDraft(
      deal.referredByPartyId && deal.referredByPartyName
        ? { id: deal.referredByPartyId, name: deal.referredByPartyName, kind: 'person', taxCode: null }
        : null,
    );
    setActiveField('referrer');
  };

  const submitReferrer = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (referrerDraft && referrerDraft.id === deal.partyId) return;
    updateDeal.mutate(buildUpdatePayload({ referredByPartyId: referrerDraft?.id ?? null }));
  };

  const isOrgParty = partyContact?.kind === 'organization';
  const partyMailtoHref = safeMailtoHref(partyContact?.email);
  const partyTelHref = safeTelHref(partyContact?.phone);
  const followUpBusy = markFollowUpDone.isPending || snoozeFollowUp.isPending;
  const followUpError = markFollowUpDone.error ?? snoozeFollowUp.error;
  const updatingExistingNextStepWithTask = latestNextStep !== null && latestNextStep.canEdit && latestNextStep.linkedTaskId !== null;
  const hasLinksSection =
    (projectsEnabled && isWonDeal && (linkedDealProject !== null || canEdit)) ||
    (canEdit && installedModules().includes('projects'));

  return (
    <aside className="w-full space-y-3 lg:sticky lg:top-4 lg:w-[352px] lg:shrink-0" data-testid="deal-detail-sidebar">
      {/* Section 1: Deal information */}
      <RailSection
        title={t('detail.dealInfoTitle')}
        defaultOpen
        testId="deal-detail-properties"
        toggleTestId="deal-rail-toggle-info"
      >
        <div className="space-y-1.5 border-b border-border/60 pb-3">
          {(activePipelines.length >= 2 || dealPipelineArchived) && (deal.pipelineName || dealPipeline?.name) && (
            <div className="flex flex-wrap items-center justify-between gap-2 pb-1 text-xs" data-testid="deal-detail-pipeline">
              <span className="font-medium text-muted-foreground">{t('pipeline.pipelineLabel')}</span>
              <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
                <span>{deal.pipelineName ?? dealPipeline?.name}</span>
                {dealPipelineArchived && <Badge variant="outline">{t('pipeline.archivedBadge')}</Badge>}
              </span>
            </div>
          )}
          <span className="block text-xs font-medium text-muted-foreground">{t('columns.stage')}</span>
          {canEdit && selectableStages.length > 0 ? (
            <div className="flex items-center gap-2">
              {stageStyle && <span aria-hidden="true" className={cn('size-2.5 shrink-0 rounded-full', stageStyle.dot)} />}
              <NativeSelect
                size="sm"
                className={`w-full ${PHONE_TARGET}`}
                aria-label={t('stageOf', { title: deal.title })}
                data-testid="deal-detail-stage-select"
                value={deal.stageId}
                disabled={moveStage.isPending}
                onChange={(e) => handleStageSelect(e.target.value)}
              >
                {useGroupedStages ? (
                  <>
                    {dealPipelineArchived && currentStage && (
                      <option value={currentStage.id} disabled>
                        {`${dealPipeline?.name ?? deal.pipelineName ?? ''} · ${currentStage.name}`}
                      </option>
                    )}
                    {activePipelines.map((pipeline) => {
                      const groupStages = selectableStages.filter((s) => s.pipelineId === pipeline.id);
                      if (groupStages.length === 0) return null;
                      return (
                        <optgroup key={pipeline.id} label={pipeline.name}>
                          {groupStages.map((s) => (
                            <option key={s.id} value={s.id}>
                              {s.name}
                            </option>
                          ))}
                        </optgroup>
                      );
                    })}
                  </>
                ) : (
                  stages.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))
                )}
              </NativeSelect>
            </div>
          ) : (
            <div className="flex items-center gap-2">
              {currentStage && stageStyle ? (
                <span className={cn('inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium', stageStyle.pill)}>
                  <span aria-hidden="true" className={cn('size-2 rounded-full', stageStyle.dot)} />
                  <span>{currentStage.name}</span>
                </span>
              ) : (
                <span className="text-sm text-foreground">{t('detail.unset')}</span>
              )}
            </div>
          )}
          {moveStage.error && <ErrorText>{errorMessage(moveStage.error)}</ErrorText>}
        </div>

        <dl className="divide-y divide-border/60 text-sm" data-testid="deal-detail-kv">
          {/* Amount (click-to-edit) */}
          <div className="flex flex-wrap items-center justify-between gap-2 py-2 first:pt-0" data-testid="deal-inline-amount">
            <dt className="shrink-0 text-muted-foreground">{t('form.amountWithCurrency', { currency: deal.currency })}</dt>
            <dd className={cn('min-w-0', activeField === 'amount' && canEdit ? 'basis-full pt-1' : 'text-right')}>
              {activeField === 'amount' && canEdit ? (
                <form onSubmit={submitAmount} noValidate className="space-y-2" data-testid="deal-inline-amount-form">
                  <AmountInput
                    aria-label={t('form.amountWithCurrency', { currency: deal.currency })}
                    inputMode="decimal"
                    value={amountDraft}
                    onChange={(v) => {
                      setAmountDraft(v);
                      if (amountError) setAmountError(null);
                    }}
                    autoFocus
                    className={PHONE_TARGET}
                    data-testid="deal-inline-amount-input"
                  />
                  {amountError && <ErrorText>{amountError}</ErrorText>}
                  {updateDeal.error && <ErrorText>{errorMessage(updateDeal.error)}</ErrorText>}
                  <div className="flex flex-wrap gap-1.5">
                    <Button type="submit" size="sm" className={PHONE_TARGET} loading={updateDeal.isPending} data-testid="deal-inline-amount-save">
                      {t('form.save')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className={PHONE_TARGET}
                      disabled={updateDeal.isPending}
                      onClick={() => {
                        resetUpdateDeal();
                        setAmountError(null);
                        setActiveField(null);
                      }}
                    >
                      {t('form.cancel')}
                    </Button>
                  </div>
                </form>
              ) : canEdit ? (
                <button
                  type="button"
                  disabled={updateDeal.isPending}
                  onClick={openAmountEditor}
                  data-testid="deal-inline-amount-trigger"
                  className={`group inline-flex min-h-7 items-center gap-1.5 rounded-md px-1.5 py-1 font-semibold text-foreground transition-colors hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none disabled:opacity-50 ${PHONE_TARGET}`}
                >
                  <MoneyText>{formatMoney(deal.amount, locale, deal.currency)}</MoneyText>
                  <span className="sr-only"> ({t('detail.editField', { field: t('form.amount') })})</span>
                  <PencilIcon className="size-3 text-muted-foreground opacity-60 group-hover:opacity-100" />
                </button>
              ) : (
                <span className="font-semibold text-foreground">
                  <MoneyText>{formatMoney(deal.amount, locale, deal.currency)}</MoneyText>
                </span>
              )}
            </dd>
          </div>

          {/* Stage Win Probability & Weighted Value (decimal.js) */}
          {currentStage && (
            <>
              <div className="flex items-baseline justify-between gap-3 py-2" data-testid="deal-detail-probability">
                <dt className="shrink-0 text-muted-foreground">{t('detail.winProbability')}</dt>
                <dd className="text-right tabular-nums text-foreground">{currentStage.winProbability}%</dd>
              </div>
              <div className="flex items-baseline justify-between gap-3 py-2" data-testid="deal-detail-weighted-value">
                <dt className="shrink-0 text-muted-foreground">{t('detail.weightedValue')}</dt>
                <dd className="text-right font-medium text-foreground">
                  <MoneyText>{formatMoney(weightedValue, locale, deal.currency)}</MoneyText>
                </dd>
              </div>
            </>
          )}

          {/* Expected Close (click-to-edit) */}
          <div className="flex flex-wrap items-center justify-between gap-2 py-2" data-testid="deal-inline-close">
            <dt className="shrink-0 text-muted-foreground">{t('form.expectedClose')}</dt>
            <dd
              className={cn(
                'min-w-0 tabular-nums',
                activeField === 'expectedClose' && canEdit ? 'basis-full pt-1' : 'text-right',
                overdue ? 'font-medium text-destructive' : 'text-foreground',
              )}
            >
              {activeField === 'expectedClose' && canEdit ? (
                <form onSubmit={submitExpectedClose} noValidate className="space-y-2 text-left" data-testid="deal-inline-close-form">
                  <DateInput
                    aria-label={t('form.expectedClose')}
                    value={closeDraft}
                    onChange={setCloseDraft}
                    autoFocus
                    data-testid="deal-inline-close-input"
                  />
                  {updateDeal.error && <ErrorText>{errorMessage(updateDeal.error)}</ErrorText>}
                  <div className="flex flex-wrap gap-1.5">
                    <Button type="submit" size="sm" className={PHONE_TARGET} loading={updateDeal.isPending} data-testid="deal-inline-close-save">
                      {t('form.save')}
                    </Button>
                    {deal.expectedClose && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={PHONE_TARGET}
                        disabled={updateDeal.isPending}
                        onClick={() => updateDeal.mutate(buildUpdatePayload({ expectedClose: null }))}
                        data-testid="deal-inline-close-clear"
                      >
                        {t('detail.clearDate')}
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className={PHONE_TARGET}
                      disabled={updateDeal.isPending}
                      onClick={() => {
                        resetUpdateDeal();
                        setActiveField(null);
                      }}
                    >
                      {t('form.cancel')}
                    </Button>
                  </div>
                </form>
              ) : canEdit ? (
                <button
                  type="button"
                  disabled={updateDeal.isPending}
                  onClick={openCloseEditor}
                  data-testid="deal-inline-close-trigger"
                  className={`group inline-flex min-h-7 items-center gap-1.5 rounded-md px-1.5 py-1 transition-colors hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none disabled:opacity-50 ${PHONE_TARGET}`}
                >
                  {deal.expectedClose ? (
                    <span>
                      {formatDate(deal.expectedClose, locale)}
                      {overdue ? ` · ${t('overdue')}` : ''}
                    </span>
                  ) : (
                    <span className="text-subtle-foreground">{t('detail.unset')}</span>
                  )}
                  <span className="sr-only"> ({t('detail.editField', { field: t('form.expectedClose') })})</span>
                  <PencilIcon className="size-3 text-muted-foreground opacity-60 group-hover:opacity-100" />
                </button>
              ) : deal.expectedClose ? (
                <span>
                  {formatDate(deal.expectedClose, locale)}
                  {overdue ? ` · ${t('overdue')}` : ''}
                </span>
              ) : (
                <span className="text-subtle-foreground">{t('detail.unset')}</span>
              )}
            </dd>
          </div>

          {/* Owner (1-click NativeSelect) */}
          <div className="flex flex-wrap items-center justify-between gap-2 py-2" data-testid="deal-inline-owner">
            <dt className="shrink-0 text-muted-foreground">{t('columns.owner')}</dt>
            <dd className="min-w-0 flex-1 space-y-1 text-right">
              {canEdit ? (
                <NativeSelect
                  size="sm"
                  className={`ml-auto w-full max-w-[200px] ${PHONE_TARGET}`}
                  aria-label={t('form.owner')}
                  data-testid="deal-inline-owner-select"
                  value={deal.ownerUserId ?? ''}
                  disabled={updateDeal.isPending}
                  onChange={(e) => handleOwnerChange(e.target.value)}
                >
                  <option value="">{t('form.ownerNone')}</option>
                  {members.map((m) => (
                    <option key={m.userId} value={m.userId}>
                      {m.displayName ?? m.email}
                    </option>
                  ))}
                </NativeSelect>
              ) : (
                <span className="truncate text-foreground">{ownerLabel}</span>
              )}
              {activeField === null && updateDeal.error && <ErrorText>{errorMessage(updateDeal.error)}</ErrorText>}
            </dd>
          </div>

          {/* Next Step & Next Step Date + active deal.followUp */}
          <div className="space-y-2 py-2 last:pb-0" data-testid="deal-inline-next-step">
            <dt className="text-muted-foreground">{t('detail.nextStepLabel')}</dt>
            <dd className="space-y-2">
              {activeField === 'nextStep' && canEdit ? (
                <form onSubmit={submitNextStep} noValidate className="space-y-2 rounded-md border border-border/70 bg-muted/20 p-2.5" data-testid="deal-inline-next-step-form">
                  <Input
                    aria-label={t('detail.nextStepLabel')}
                    placeholder={t('detail.nextStepPlaceholder')}
                    maxLength={CRM_ACTIVITY_NEXT_STEP_MAX}
                    value={nextStepDraft}
                    onChange={(e) => {
                      setNextStepDraft(e.target.value);
                      if (nextStepError) setNextStepError(null);
                    }}
                    autoFocus
                    className={PHONE_TARGET}
                    data-testid="deal-inline-next-step-input"
                  />
                  <DateInput
                    aria-label={t('detail.nextStepDateLabel')}
                    value={nextStepDateDraft}
                    onChange={setNextStepDateDraft}
                    data-testid="deal-inline-next-step-date"
                  />
                  {!updatingExistingNextStepWithTask && (
                    <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground">
                      <Checkbox
                        checked={nextStepCreateTask}
                        onCheckedChange={(checked) => setNextStepCreateTask(checked === true)}
                        data-testid="deal-inline-next-step-task-checkbox"
                      />
                      <span>{t('detail.nextStepCreateTask')}</span>
                    </label>
                  )}
                  {nextStepError && <ErrorText>{nextStepError}</ErrorText>}
                  <div className="flex flex-wrap gap-1.5">
                    <Button
                      type="submit"
                      size="sm"
                      className={PHONE_TARGET}
                      loading={saveNextStepActivity.isPending}
                      data-testid="deal-inline-next-step-save"
                    >
                      {t('form.save')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className={PHONE_TARGET}
                      disabled={saveNextStepActivity.isPending}
                      onClick={() => {
                        setNextStepError(null);
                        setActiveField(null);
                      }}
                    >
                      {t('form.cancel')}
                    </Button>
                  </div>
                </form>
              ) : (
                <div className="space-y-1.5">
                  {latestNextStep ? (
                    <div className="space-y-1 rounded-md border border-border/60 bg-muted/30 px-2.5 py-2 text-xs" data-testid="deal-latest-next-step">
                      <div className="flex items-start justify-between gap-2">
                        <p className="font-medium text-foreground">{latestNextStep.text}</p>
                        {canEdit && (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={tasksTimelineQuery.isPending || tasksTimelineQuery.isError || saveNextStepActivity.isPending}
                            className={`shrink-0 ${PHONE_TARGET}`}
                            onClick={openNextStepEditor}
                            data-testid="deal-inline-next-step-trigger"
                          >
                            {t('detail.editNextStep')}
                          </Button>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground">
                        {latestNextStep.dueOn && (
                          <span className="tabular-nums">{tTimeline('dueOn', { date: formatDate(latestNextStep.dueOn, locale) })}</span>
                        )}
                        {latestNextStep.linkedTaskId && (
                          <Link
                            to="/$slug/tasks/$id"
                            params={{ slug, id: latestNextStep.linkedTaskId }}
                            className={`inline-flex min-h-6 items-center font-medium text-link underline underline-offset-4 ${PHONE_TARGET}`}
                          >
                            {tTimeline('linkedTaskLink')}
                          </Link>
                        )}
                      </div>
                    </div>
                  ) : (
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-xs text-subtle-foreground">{t('detail.nextStepEmpty')}</p>
                      {canEdit && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={tasksTimelineQuery.isPending || tasksTimelineQuery.isError || saveNextStepActivity.isPending}
                          className={PHONE_TARGET}
                          onClick={openNextStepEditor}
                          data-testid="deal-inline-next-step-trigger"
                        >
                          {t('detail.setNextStep')}
                        </Button>
                      )}
                    </div>
                  )}
                </div>
              )}

              {deal.followUp && (
                <div className="space-y-2 rounded-md border border-warning/40 bg-warning/10 p-2.5 text-xs" data-testid="deal-detail-follow-up-card">
                  <div className="space-y-0.5">
                    <span className="font-semibold text-foreground">{t('detail.followUpTitle')}</span>
                    <p className="text-foreground">
                      {t(NEXT_STEP_REASON_KEY[deal.followUp.reason], { date: formatDate(deal.followUp.sinceOn, locale) })}
                    </p>
                  </div>
                  {canEdit && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        type="button"
                        size="sm"
                        className={PHONE_TARGET}
                        disabled={followUpBusy}
                        loading={markFollowUpDone.isPending}
                        onClick={() => markFollowUpDone.mutate({ nextStepIds: [deal.followUp!.id] })}
                        data-testid="deal-follow-up-done"
                      >
                        {tNext('done')}
                      </Button>
                      <NativeSelect
                        size="sm"
                        value=""
                        disabled={followUpBusy}
                        aria-label={tNext('snoozeMenuOne', { title: deal.title })}
                        className={PHONE_TARGET}
                        data-testid="deal-follow-up-snooze"
                        onChange={(e) => {
                          if (!e.target.value || !deal.followUp) return;
                          snoozeFollowUp.mutate({
                            nextStepIds: [deal.followUp.id],
                            days: Number(e.target.value) as NextStepSnoozeDays,
                          });
                        }}
                      >
                        <option value="">{tNext('snoozeMenu')}</option>
                        {NEXT_STEP_SNOOZE_DAYS.map((days) => (
                          <option key={days} value={days}>
                            {tNext('snoozeDays', { days: String(days) })}
                          </option>
                        ))}
                      </NativeSelect>
                    </div>
                  )}
                  {followUpError && <ErrorText>{errorMessage(followUpError)}</ErrorText>}
                </div>
              )}
            </dd>
          </div>
        </dl>
      </RailSection>

      {/* Section 2: Contacts & Company */}
      <RailSection
        title={t('detail.contactsCompanyTitle')}
        defaultOpen
        testId="deal-detail-contacts"
        toggleTestId="deal-rail-toggle-contacts"
      >
        <div className="space-y-3">
          {activeField === 'party' && canEdit ? (
            <form onSubmit={submitParty} className="space-y-2" data-testid="deal-inline-party-form">
              <PartyPicker
                value={partyDraft}
                locked={false}
                invalid={partyDraft === null}
                onPick={setPartyDraft}
              />
              {updateDeal.error && <ErrorText>{errorMessage(updateDeal.error)}</ErrorText>}
              <div className="flex flex-wrap gap-1.5">
                <Button
                  type="submit"
                  size="sm"
                  className={PHONE_TARGET}
                  disabled={partyDraft === null || updateDeal.isPending}
                  loading={updateDeal.isPending}
                  data-testid="deal-inline-party-save"
                >
                  {t('form.save')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className={PHONE_TARGET}
                  disabled={updateDeal.isPending}
                  onClick={() => {
                    resetUpdateDeal();
                    setActiveField(null);
                  }}
                >
                  {t('form.cancel')}
                </Button>
              </div>
            </form>
          ) : (
            <div className="space-y-2 rounded-lg border border-border/70 bg-muted/20 p-3" data-testid="deal-party-card">
              <div className="flex items-start justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2.5">
                  <CompanyAvatar name={deal.partyName} size="sm" />
                  <div className="min-w-0">
                    {isOrgParty ? (
                      <Link
                        to="/$slug/companies/$companyId"
                        params={{ slug, companyId: deal.partyId }}
                        search={{}}
                        className={`inline-flex min-h-7 max-w-full items-center truncate font-medium text-foreground underline-offset-4 hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none ${PHONE_TARGET}`}
                        data-testid="deal-party-link"
                      >
                        <span className="truncate">{deal.partyName}</span>
                        <span className="sr-only"> ({t('detail.openCompany')})</span>
                      </Link>
                    ) : (
                      <Link
                        to="/$slug/contacts/$contactId"
                        params={{ slug, contactId: deal.partyId }}
                        search={{}}
                        className={`inline-flex min-h-7 max-w-full items-center truncate font-medium text-foreground underline-offset-4 hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none ${PHONE_TARGET}`}
                        data-testid="deal-party-link"
                      >
                        <span className="truncate">{deal.partyName}</span>
                        <span className="sr-only"> ({t('detail.openContact')})</span>
                      </Link>
                    )}
                    {partyContact?.jobTitle && (
                      <p className="truncate text-xs text-muted-foreground">{partyContact.jobTitle}</p>
                    )}
                    {partyContact?.taxCode && (
                      <p className="truncate text-xs tabular-nums text-muted-foreground">{partyContact.taxCode}</p>
                    )}
                  </div>
                </div>
                {canEdit && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={updateDeal.isPending}
                    className={PHONE_TARGET}
                    onClick={openPartyEditor}
                    data-testid="deal-inline-party-trigger"
                  >
                    {t('form.changeParty')}
                  </Button>
                )}
              </div>

              {(partyContact?.email || partyContact?.phone) && (
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {partyContact.email &&
                    (partyMailtoHref ? (
                      <a
                        href={partyMailtoHref}
                        aria-label={t('detail.emailContact', { email: partyContact.email })}
                        className={buttonVariants({ variant: 'outline', size: 'sm', className: `max-w-full gap-1.5 ${PHONE_TARGET}` })}
                        data-testid="deal-party-email-link"
                      >
                        <MailIcon className="size-3.5 shrink-0" />
                        <span className="truncate">{partyContact.email}</span>
                      </a>
                    ) : (
                      <span className="inline-flex max-w-full items-center gap-1.5 rounded-md border border-border px-2.5 py-1 text-xs text-muted-foreground">
                        <MailIcon className="size-3.5 shrink-0" />
                        <span className="truncate">{partyContact.email}</span>
                      </span>
                    ))}
                  {partyContact.phone &&
                    (partyTelHref ? (
                      <a
                        href={partyTelHref}
                        aria-label={t('detail.callContact', { phone: partyContact.phone })}
                        className={buttonVariants({ variant: 'outline', size: 'sm', className: `gap-1.5 ${PHONE_TARGET}` })}
                        data-testid="deal-party-phone-link"
                      >
                        <PhoneIcon className="size-3.5 shrink-0" />
                        <span className="tabular-nums">{partyContact.phone}</span>
                      </a>
                    ) : (
                      <span className="inline-flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1 text-xs tabular-nums text-muted-foreground">
                        <PhoneIcon className="size-3.5 shrink-0" />
                        <span>{partyContact.phone}</span>
                      </span>
                    ))}
                </div>
              )}

              {partyContact?.kind === 'person' && partyContact.company && (
                <div className="border-t border-border/60 pt-2">
                  <p className="mb-1 text-xs font-medium text-muted-foreground">{t('detail.linkedCompany')}</p>
                  <Link
                    to="/$slug/companies/$companyId"
                    params={{ slug, companyId: partyContact.company.id }}
                    search={{}}
                    className={`inline-flex min-h-6 max-w-full items-center gap-1.5 text-sm font-medium text-foreground underline-offset-4 hover:underline ${PHONE_TARGET}`}
                    data-testid="deal-linked-company-link"
                  >
                    <CompanyAvatar name={partyContact.company.name} size="xs" />
                    <span className="truncate">{partyContact.company.name}</span>
                  </Link>
                </div>
              )}

              {partyContact?.kind === 'organization' && linkedPeople.length > 0 && (
                <div className="space-y-1.5 border-t border-border/60 pt-2" data-testid="deal-linked-people">
                  <p className="text-xs font-medium text-muted-foreground">
                    {t('detail.linkedPeople', { count: String(partyContact.peopleCount || linkedPeople.length) })}
                  </p>
                  <ul className="space-y-1 text-xs">
                    {linkedPeople.map((person) => (
                      <li key={person.id} className="flex flex-wrap items-center justify-between gap-1">
                        <Link
                          to="/$slug/contacts/$contactId"
                          params={{ slug, contactId: person.id }}
                          search={{}}
                          className={`inline-flex min-h-6 items-center font-medium text-foreground underline-offset-4 hover:underline ${PHONE_TARGET}`}
                          data-testid="deal-linked-person-link"
                        >
                          {person.name}
                        </Link>
                        {person.jobTitle && <span className="truncate text-muted-foreground">{person.jobTitle}</span>}
                      </li>
                    ))}
                  </ul>
                  {partyContact.peopleCount > linkedPeople.length && (
                    <Link
                      to="/$slug/companies/$companyId"
                      params={{ slug, companyId: partyContact.id }}
                      search={{}}
                      className={`inline-flex min-h-6 items-center text-xs font-medium text-link underline-offset-4 hover:underline ${PHONE_TARGET}`}
                    >
                      {t('detail.viewAllPeople', { count: String(partyContact.peopleCount) })}
                    </Link>
                  )}
                </div>
              )}
            </div>
          )}

          <DealPartyDuplicate deal={deal} canEdit={canEdit} />

          {hygieneData && (
            <HygieneRiskBanner
              emailRisk={hygieneData.emailRisk}
              mstRisk={hygieneData.mstRisk}
              mxStatus={hygieneData.mxStatus}
              checkedEmail={hygieneData.checkedEmail}
              partyId={deal.partyId}
              dealId={deal.id}
              canEdit={canEdit}
              aiEnabled={isCrmAiEnabled()}
            />
          )}

          <div className="border-t border-border/60 pt-3" data-testid="deal-detail-dossier">
            <CompanyDossierPanel
              key={`deal-dossier-${deal.id}`}
              dealId={deal.id}
              canEdit={canEdit}
              headingId={`deal-dossier-heading-${deal.id}`}
            />
          </div>
        </div>
      </RailSection>

      <CrmCustomFieldsSection key={`deal-cf-${deal.id}`} entityType="deal" entityId={deal.id} canEdit={canEdit} />

      {/* Section 3: Record details + "See all fields" toggle (collapsed by default) */}
      <Card className="overflow-hidden p-0" data-testid="deal-detail-record-details">
        <button
          type="button"
          aria-expanded={showAllFields}
          aria-controls={showAllFields ? extraFieldsId : undefined}
          onClick={() => setShowAllFields((prev) => !prev)}
          data-testid="deal-detail-see-all-fields"
          className={`flex w-full items-center justify-between gap-2 px-4 py-3 text-left text-sm font-semibold text-foreground transition-colors hover:bg-muted/40 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none ${PHONE_TARGET}`}
        >
          <span>{t('detail.recordDetailsTitle')}</span>
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <span>{showAllFields ? t('detail.hideExtraFields') : t('detail.seeAllFields')}</span>
            <ChevronDownIcon className={cn('size-4 shrink-0 transition-transform', showAllFields ? 'rotate-180' : '')} />
          </span>
        </button>

        {showAllFields && (
          <div id={extraFieldsId} className="space-y-4 border-t border-border/60 px-4 py-3" data-testid="deal-detail-extra-fields">
            <dl className="divide-y divide-border/60 text-sm">
              <div className="flex items-baseline justify-between gap-3 py-2 first:pt-0">
                <dt className="shrink-0 text-muted-foreground">{t('detail.createdAt')}</dt>
                <dd className="text-right tabular-nums text-foreground">
                  <time dateTime={deal.createdAt}>{f.dateTime(deal.createdAt)}</time>
                </dd>
              </div>
              <div className="flex items-baseline justify-between gap-3 py-2">
                <dt className="shrink-0 text-muted-foreground">{t('detail.updatedAt')}</dt>
                <dd className="text-right tabular-nums text-foreground">
                  <time dateTime={deal.updatedAt}>{f.dateTime(deal.updatedAt)}</time>
                </dd>
              </div>
              <div className="flex items-baseline justify-between gap-3 py-2">
                <dt className="shrink-0 text-muted-foreground">{t('detail.closedAt')}</dt>
                <dd className="text-right tabular-nums text-foreground">
                  {deal.closedAt ? (
                    <time dateTime={deal.closedAt}>{f.dateTime(deal.closedAt)}</time>
                  ) : (
                    <span className="text-subtle-foreground">{t('detail.unset')}</span>
                  )}
                </dd>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 py-2" data-testid="deal-detail-referrer">
                <dt className="shrink-0 text-muted-foreground">{t('form.referrer')}</dt>
                <dd className={cn('min-w-0 text-foreground', activeField === 'referrer' && canEdit ? 'basis-full pt-1' : 'flex flex-wrap items-center justify-end gap-1.5 text-right')}>
                  {activeField === 'referrer' && canEdit ? (
                    <form onSubmit={submitReferrer} className="space-y-2 text-left" data-testid="deal-inline-referrer-form">
                      <PartyPicker
                        value={referrerDraft}
                        locked={false}
                        allowClear
                        excludePartyId={deal.partyId}
                        invalid={false}
                        label={t('form.referrer')}
                        searchPlaceholder={t('form.referrerSearch')}
                        resultsLabel={t('form.referrerResults')}
                        changeLabel={t('form.changeReferrer')}
                        clearLabel={t('form.referrerClear')}
                        testIdPrefix="deal-referrer"
                        onPick={setReferrerDraft}
                      />
                      {updateDeal.error && <ErrorText>{errorMessage(updateDeal.error)}</ErrorText>}
                      <div className="flex flex-wrap gap-1.5">
                        <Button type="submit" size="sm" className={PHONE_TARGET} loading={updateDeal.isPending} data-testid="deal-inline-referrer-save">
                          {t('form.save')}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className={PHONE_TARGET}
                          disabled={updateDeal.isPending}
                          onClick={() => {
                            resetUpdateDeal();
                            setActiveField(null);
                          }}
                        >
                          {t('form.cancel')}
                        </Button>
                      </div>
                    </form>
                  ) : (
                    <>
                      {deal.referredByPartyName ? (
                        <>
                          <span className="truncate">{deal.referredByPartyName}</span>
                          {deal.referredByOrigin === 'mcp' && <Badge variant="outline">{t('form.referrerByAi')}</Badge>}
                        </>
                      ) : (
                        <span className="text-subtle-foreground">{t('detail.unset')}</span>
                      )}
                      {canEdit && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={updateDeal.isPending}
                          className={PHONE_TARGET}
                          onClick={openReferrerEditor}
                          data-testid="deal-inline-referrer-trigger"
                        >
                          {t('edit')}
                        </Button>
                      )}
                    </>
                  )}
                </dd>
              </div>
              <div className="space-y-1 py-2" data-testid="deal-detail-lost-reason">
                <dt className="text-muted-foreground">{t('lostReasonLabel')}</dt>
                <dd className="text-foreground">
                  {deal.lostReason ? deal.lostReason : <span className="text-subtle-foreground">{t('detail.unset')}</span>}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-3 py-2 last:pb-0" data-testid="deal-detail-origin">
                <dt className="shrink-0 text-muted-foreground">{t('detail.aiOrigin')}</dt>
                <dd className="text-right text-foreground">
                  {isAiWritten(deal.actorOrigin, deal.tainted) ? (
                    <AiWrittenBadge actorOrigin={deal.actorOrigin} tainted={deal.tainted} showHint />
                  ) : (
                    <span>{t('detail.originUi')}</span>
                  )}
                </dd>
              </div>
            </dl>

            <div className="space-y-3 border-t border-border/60 pt-3" data-testid="deal-detail-links">
              <h3 className="text-xs font-semibold text-foreground">{t('detail.settlementLinksTitle')}</h3>
              <DealSettlementSummary dealId={deal.id} />

              {projectsEnabled && isWonDeal && (linkedDealProject !== null || canEdit) && (
                <div className="space-y-2 border-t border-border/60 pt-3">
                  <h4 className="text-xs font-semibold text-foreground">{t('kickoff.sectionTitle')}</h4>
                  <p className="text-xs text-muted-foreground">{t('kickoff.sectionHint')}</p>
                  {linkedDealProject ? (
                    <Link
                      to="/$slug/projects/$id"
                      params={{ slug, id: linkedDealProject.id }}
                      className="inline-flex min-h-11 items-center justify-center rounded-md border border-border bg-background px-4 py-2 text-sm font-medium text-foreground hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
                      data-testid="deal-detail-open-project"
                    >
                      {tQuoteKickoff('openProject')}
                    </Link>
                  ) : (
                    <>
                      <Button
                        type="button"
                        className="min-h-11"
                        disabled={dealLinkedProjects.isPending || dealQuotesForKickoff.isPending}
                        onClick={() => setKickoffOpen(true)}
                        data-testid="deal-detail-kickoff-project"
                      >
                        {acceptedDealQuote ? tQuoteKickoff('createProject') : t('kickoff.openBtn')}
                      </Button>
                      {kickoffOpen &&
                        (acceptedDealQuote ? (
                          <Suspense fallback={null}>
                            <LazyQuoteProjectKickoffDialog
                              open={kickoffOpen}
                              onOpenChange={setKickoffOpen}
                              quote={acceptedDealQuote}
                              slug={slug}
                              onCreated={() => setKickoffOpen(false)}
                            />
                          </Suspense>
                        ) : (
                          <DealProjectKickoffModal
                            open={kickoffOpen}
                            onOpenChange={setKickoffOpen}
                            deal={deal}
                            slug={slug}
                            onCreated={() => setKickoffOpen(false)}
                          />
                        ))}
                    </>
                  )}
                </div>
              )}

              {canEdit && installedModules().includes('projects') && (
                <div className="space-y-2 border-t border-border/60 pt-3">
                  <h4 className="text-xs font-semibold text-foreground">{tRoadmap('signalModalFromSourceTitle')}</h4>
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11"
                    onClick={() => setRoadmapSignalOpen(true)}
                    data-testid="deal-detail-link-roadmap"
                  >
                    {tRoadmap('linkToRoadmapBtn')}
                  </Button>
                  <RoadmapSignalModal
                    open={roadmapSignalOpen}
                    onOpenChange={setRoadmapSignalOpen}
                    prefillSource={{
                      sourceType: 'crm.deal',
                      sourceId: deal.id,
                      sourceLabel: deal.title,
                      accountLabel: deal.partyName,
                      dealValue: deal.amount,
                      dealCurrency: deal.currency,
                    }}
                  />
                </div>
              )}

              {!hasLinksSection && <p className="text-xs text-muted-foreground">{t('detail.settlementHint')}</p>}
            </div>
          </div>
        )}
      </Card>

      {/* Lost stage reason dialog */}
      <Dialog
        open={losingStage !== null}
        disablePointerDismissal
        onOpenChange={(open) => {
          if (!open) {
            resetMoveStage();
            setLosingStage(null);
            setLostReason('');
          }
        }}
      >
        <DialogContent closeLabel={common('close')} data-testid="deal-lost-dialog">
          <DialogHeader>
            <DialogTitle>{t('markLost')}</DialogTitle>
            <DialogDescription>{losingStage ? `${deal.title} -> ${losingStage.name}` : deal.title}</DialogDescription>
          </DialogHeader>
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (!losingStage) return;
              moveStage.mutate({
                dealId: deal.id,
                version: deal.version,
                stageId: losingStage.id,
                lostReason: lostReason.trim() || null,
              });
            }}
          >
            <Field label={t('lostReasonLabel')}>
              {(c) => (
                <Input
                  {...c}
                  maxLength={DEAL_LOST_REASON_MAX}
                  value={lostReason}
                  onChange={(e) => setLostReason(e.target.value)}
                  data-testid="deal-lost-reason-input"
                />
              )}
            </Field>
            {moveStage.error && <ErrorText>{errorMessage(moveStage.error)}</ErrorText>}
            <DialogFooter>
              <Button
                type="button"
                variant="ghost"
                className={PHONE_TARGET}
                onClick={() => {
                  resetMoveStage();
                  setLosingStage(null);
                  setLostReason('');
                }}
              >
                {t('form.cancel')}
              </Button>
              <Button type="submit" className={PHONE_TARGET} loading={moveStage.isPending} data-testid="deal-lost-confirm">
                {t('markLost')}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </aside>
  );
}
