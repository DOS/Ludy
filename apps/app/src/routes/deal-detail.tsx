// SPDX-License-Identifier: AGPL-3.0-only
// Dedicated Clarify-style 2-column Deal Detail page (#10329):
// - Breadcrumb (Deals > Deal title), bold MoneyText value, colored stage badge, and quick action buttons.
// - Left main column: framed AI & prep summary (PreMeetingBriefSection + DyActionBundleSection, gracefully
//   hidden with AI off and zero coworker Q&A chat buttons) + tabbed workspace (Overview, Activity with
//   Apollo icon filter pills, Quotes & Orders, Meetings).
// - Right structured sidebar: Clarify-style key-value Details card with inline stage move (including Lost
//   reason dialog) and inline edit form, Customer & Dossier panel, and Settlement / Project / Roadmap links.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { Suspense, lazy, useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  DEAL_LOST_REASON_MAX,
  DEAL_TITLE_MAX,
  zDealAmount,
  type CrmActivityKind,
  type Deal,
  type PartyChoice,
  type PipelineStage,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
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
import { Skeleton } from '@ludy/ui/components/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { cn } from '@ludy/ui/lib/utils';
import { AiWrittenBadge } from '../components/ai-written-badge.tsx';
import { AmountInput } from '../components/amount-input.tsx';
import { DealBookings } from '../components/booking-deal.tsx';
import { CompanyAvatar } from '../components/company-avatar.tsx';
import { CompanyDossierPanel } from '../components/company-dossier-panel.tsx';
import { ConfirmDialog } from '../components/confirm-dialog.tsx';
import { HygieneRiskBanner, isCrmAiEnabled, readPartyHygieneResult } from '../components/crm-hygiene-badge.tsx';
import { DateInput, hasInvalidDate } from '../components/date-input.tsx';
import { DealActivityTimeline } from '../components/deal-activity-timeline.tsx';
import { DealConversations, DealPartyDuplicate, PartyPicker, refreshDeals, type Member } from '../components/deal-form.tsx';
import { DealProjectKickoffModal } from '../components/deal-project-kickoff-modal.tsx';
import { DealQuotes } from '../components/deal-quotes.tsx';
import { DyActionBundleSection } from '../components/dy-action-bundle-card.tsx';
import { LinkedMeetings, meetingsInstalled } from '../components/linked-meetings.tsx';
import { DealSettlementSummary } from '../components/order-settlement-chip.tsx';
import { PreMeetingBriefSection } from '../components/pre-meeting-brief-card.tsx';
import { RoadmapSignalModal } from '../components/roadmap-signal-modal.tsx';
import { Empty, ErrorText, Field, LoadError, MoneyText, ScreenTitle, focusFirstInvalid, useFieldErrors } from '../components/ui.tsx';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { useProjectsAppEnabled } from '../lib/cross-app-modules.ts';
import { isDealOverdue } from '../lib/deal-board.ts';
import { dealFormValues, type DealFormEdits } from '../lib/deal-form-values.ts';
import { stageVisualStyleById } from '../lib/deal-stage-style.ts';
import { formatDate, formatMoney } from '../lib/format.ts';
import { installedModules } from '../lib/org-modules.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { normalizeAmount } from '../lib/vouchers.ts';

const NEXT_STEP_REASON_KEY = {
  no_activity: 'nextSteps.noActivity',
  past_close: 'nextSteps.pastClose',
  quote_unanswered: 'nextSteps.quoteUnanswered',
  quote_expiring: 'nextSteps.quoteExpiring',
} as const;

const LazyQuoteProjectKickoffDialog = lazy(() =>
  import('../components/projects/quote-project-kickoff-dialog.tsx').then((m) => ({
    default: m.QuoteProjectKickoffDialog,
  })),
);

export type DealDetailTab = 'overview' | 'activity' | 'quotes' | 'meetings';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function NoteIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <polyline points="14 2 14 8 20 8" />
      <line x1="16" y1="13" x2="8" y2="13" />
      <line x1="16" y1="17" x2="8" y2="17" />
    </svg>
  );
}

function CalendarIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
      <rect x="3" y="4" width="18" height="18" rx="2" ry="2" />
      <line x1="16" y1="2" x2="16" y2="6" />
      <line x1="8" y1="2" x2="8" y2="6" />
      <line x1="3" y1="10" x2="21" y2="10" />
    </svg>
  );
}

function QuoteIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <polyline points="14 2 14 8 20 8" />
      <path d="M9 15h6" />
      <path d="M12 12v6" />
    </svg>
  );
}

function ChevronRightIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
      <polyline points="9 18 15 12 9 6" />
    </svg>
  );
}

type EditField = 'title' | 'party' | 'referredBy' | 'amount';

function DealInlineEditForm({
  deal,
  members,
  onDone,
}: {
  deal: Deal;
  members: readonly Member[];
  onDone: () => void;
}) {
  const t = useTranslations('deals');
  const [edits, setEdits] = useState<DealFormEdits>({});
  const { title, party, referredBy, amount, expectedClose, ownerUserId } = dealFormValues(deal, null, edits);
  const setTitle = (v: string) => setEdits((e) => ({ ...e, title: v }));
  const setParty = (v: PartyChoice | null) =>
    setEdits((e) => ({
      ...e,
      party: v,
      ...(v && (e.referredBy !== undefined ? e.referredBy?.id : deal.referredByPartyId) === v.id ? { referredBy: null } : {}),
    }));
  const setReferredBy = (v: PartyChoice | null) => setEdits((e) => ({ ...e, referredBy: v }));
  const setAmount = (v: string) => setEdits((e) => ({ ...e, amount: v }));
  const setExpectedClose = (v: string) => setEdits((e) => ({ ...e, expectedClose: v }));
  const setOwnerUserId = (v: string) => setEdits((e) => ({ ...e, ownerUserId: v }));

  const update = useMutation(
    orpc.crm.deals.update.mutationOptions({
      onSuccess: () => {
        refreshDeals();
        onDone();
      },
      onError: refreshDeals,
    }),
  );

  const fields = useFieldErrors<EditField>((field) => {
    if (field === 'title') return title.trim() ? null : t('form.titleRequired');
    if (field === 'party') return party ? null : t('form.partyRequired');
    if (field === 'referredBy') return referredBy && party && referredBy.id === party.id ? t('form.referrerSameAsCustomer') : null;
    return zDealAmount.safeParse(normalizeAmount(amount || '0')).success ? null : t('form.amountInvalid');
  });

  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (hasInvalidDate(e.currentTarget)) {
      e.currentTarget.reportValidity();
      return;
    }
    if (!fields.checkAll(['title', 'party', 'referredBy', 'amount']) || !party) {
      focusFirstInvalid(e.currentTarget);
      return;
    }
    update.mutate({
      dealId: deal.id,
      version: deal.version,
      partyId: party.id,
      title: title.trim(),
      amount: normalizeAmount(amount || '0'),
      expectedClose: expectedClose || null,
      ownerUserId: ownerUserId || null,
      referredByPartyId: referredBy?.id ?? null,
    });
  };

  const referrerAiBadge =
    deal.referredByOrigin === 'mcp' && edits.referredBy === undefined && referredBy !== null ? t('form.referrerByAi') : null;

  return (
    <form
      onSubmit={submit}
      noValidate
      aria-label={t('form.editTitle')}
      data-testid="deal-detail-edit-form"
      className="space-y-3"
    >
      <Field label={t('form.title')} error={fields.of('title')}>
        {(c) => (
          <Input
            {...c}
            maxLength={DEAL_TITLE_MAX}
            value={title}
            onChange={(e) => {
              setTitle(e.target.value);
              fields.edit('title');
            }}
          />
        )}
      </Field>
      <Field label={t('form.party')} error={fields.of('party')}>
        {(c) => (
          <PartyPicker
            value={party}
            locked={false}
            invalid={Boolean(fields.of('party'))}
            describedBy={c['aria-describedby']}
            onPick={(p) => {
              setParty(p);
              fields.edit('party');
            }}
          />
        )}
      </Field>
      <Field label={t('form.amount')} hint={t('form.amountHint')} error={fields.of('amount')}>
        {(c) => (
          <AmountInput
            {...c}
            value={amount}
            onChange={(v) => {
              setAmount(v);
              fields.edit('amount');
            }}
          />
        )}
      </Field>
      <Field label={t('form.expectedClose')}>
        {(c) => <DateInput {...c} value={expectedClose} onChange={setExpectedClose} />}
      </Field>
      <Field label={t('form.owner')}>
        {(c) => (
          <NativeSelect {...c} className="w-full" value={ownerUserId} onChange={(e) => setOwnerUserId(e.target.value)}>
            <option value="">{t('form.ownerNone')}</option>
            {members.map((m) => (
              <option key={m.userId} value={m.userId}>
                {m.displayName ?? m.email}
              </option>
            ))}
          </NativeSelect>
        )}
      </Field>
      <Field label={t('form.referrer')} error={fields.of('referredBy')}>
        {(c) => (
          <PartyPicker
            value={referredBy}
            locked={false}
            allowClear
            excludePartyId={party?.id ?? null}
            invalid={Boolean(fields.of('referredBy'))}
            describedBy={c['aria-describedby']}
            label={t('form.referrer')}
            searchPlaceholder={t('form.referrerSearch')}
            resultsLabel={t('form.referrerResults')}
            changeLabel={t('form.changeReferrer')}
            clearLabel={t('form.referrerClear')}
            aiBadgeLabel={referrerAiBadge}
            testIdPrefix="deal-referrer"
            onPick={(p) => {
              setReferredBy(p);
              fields.edit('referredBy');
            }}
          />
        )}
      </Field>
      {update.error && <ErrorText>{errorMessage(update.error)}</ErrorText>}
      <div className="flex flex-wrap gap-2 pt-1">
        <Button type="submit" size="sm" className={PHONE_TARGET} loading={update.isPending} data-testid="deal-detail-edit-save">
          {t('form.save')}
        </Button>
        <Button type="button" size="sm" variant="ghost" className={PHONE_TARGET} disabled={update.isPending} onClick={onDone}>
          {t('form.cancel')}
        </Button>
      </div>
    </form>
  );
}

function DealDetailSkeleton() {
  return (
    <div className="space-y-5 px-4 py-4 md:px-6" role="status" aria-busy="true" data-testid="deal-detail-loading">
      <Skeleton className="h-4 w-48" />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Skeleton className="h-8 w-72" />
        <div className="flex gap-2">
          <Skeleton className="h-9 w-24" />
          <Skeleton className="h-9 w-24" />
        </div>
      </div>
      <div className="flex flex-col gap-6 lg:flex-row">
        <div className="min-w-0 flex-1 space-y-4">
          <Skeleton className="h-10 w-80" />
          <Skeleton className="h-48 w-full rounded-xl" />
        </div>
        <div className="w-full space-y-4 lg:w-[360px] lg:shrink-0">
          <Skeleton className="h-64 w-full rounded-xl" />
          <Skeleton className="h-40 w-full rounded-xl" />
        </div>
      </div>
    </div>
  );
}

export function DealDetailPage() {
  const t = useTranslations('deals');
  const tQuoteKickoff = useTranslations('quotes.projectKickoff');
  const tRoadmap = useTranslations('projects.roadmap.admin');
  const common = useTranslations('common');
  const { locale } = useLocaleSetting();
  const { slug, dealId } = useParams({ strict: false }) as { slug: string; dealId: string };
  const search = useSearch({ strict: false }) as { quote?: string; tab?: DealDetailTab } | undefined;
  const navigate = useNavigate();

  const validDealId = UUID_RE.test(dealId ?? '');
  const org = useQuery(orpc.org.get.queryOptions());
  const role = org.data?.role;
  const canEdit = role === 'owner' || role === 'admin' || role === 'member';
  const members: readonly Member[] = org.data?.members ?? [];

  const dealQuery = useQuery({
    ...orpc.crm.deals.get.queryOptions({ input: { dealId: validDealId ? dealId : '00000000-0000-0000-0000-000000000000' } }),
    enabled: validDealId,
  });
  const stagesQuery = useQuery(orpc.crm.pipeline.stages.queryOptions({ input: {} }));

  const deal = dealQuery.data ?? null;
  const stages: readonly PipelineStage[] = stagesQuery.data ?? [];
  const currentStage = deal ? stages.find((s) => s.id === deal.stageId) : undefined;
  const stageStyle = deal ? stageVisualStyleById(stages, deal.stageId) : null;
  const isWonDeal = deal !== null && (deal.stageKind === 'won' || currentStage?.kind === 'won');
  const projectsEnabled = useProjectsAppEnabled(isWonDeal);
  const hasMeetings = meetingsInstalled();

  const dealLinkedProjects = useQuery({
    ...orpc.projects.byCrmSource.queryOptions({
      input: { dealIds: [deal?.id ?? '00000000-0000-0000-0000-000000000000'] },
    }),
    enabled: projectsEnabled && deal !== null,
    retry: false,
  });
  const dealQuotesForKickoff = useQuery({
    ...orpc.crm.quotes.byDeal.queryOptions({
      input: { dealId: deal?.id ?? '00000000-0000-0000-0000-000000000000' },
    }),
    enabled: projectsEnabled && deal !== null,
    retry: false,
  });
  const linkedDealProject = dealLinkedProjects.data?.projects[0] ?? null;
  const acceptedDealQuote = (dealQuotesForKickoff.data ?? []).find((q) => q.status === 'accepted') ?? null;

  const hygiene = useQuery({
    ...orpc.crm.contacts.hygiene.queryOptions({
      input: {
        partyId: deal?.partyId ?? '00000000-0000-0000-0000-000000000000',
        checkMx: false,
      },
    }),
    enabled: deal !== null,
    retry: false,
    staleTime: 60_000,
  });
  const hygieneData = readPartyHygieneResult(hygiene.data);

  const initialTab: DealDetailTab = search?.tab ?? (search?.quote ? 'quotes' : 'overview');
  const [tab, setTab] = useState<DealDetailTab>(initialTab);
  const [dismissedQuoteId, setDismissedQuoteId] = useState<string | null>(null);
  const activeInitialQuoteId = search?.quote && search.quote !== dismissedQuoteId ? search.quote : null;
  const [editing, setEditing] = useState(false);
  const [losingStage, setLosingStage] = useState<PipelineStage | null>(null);
  const [lostReason, setLostReason] = useState('');
  const [roadmapSignalOpen, setRoadmapSignalOpen] = useState(false);
  const [kickoffOpen, setKickoffOpen] = useState(false);
  const [composerRequest, setComposerRequest] = useState<{ kind: CrmActivityKind; seq: number } | null>(null);
  const composerSeqRef = useRef(0);

  useEffect(() => {
    setTab(search?.tab ?? (search?.quote ? 'quotes' : 'overview'));
  }, [dealId, search?.tab, search?.quote]);

  const moveStage = useMutation(
    orpc.crm.deals.move.mutationOptions({
      onSuccess: () => {
        setLosingStage(null);
        setLostReason('');
        refreshDeals();
      },
      onError: refreshDeals,
    }),
  );

  const removeDeal = useMutation(
    orpc.crm.deals.delete.mutationOptions({
      onSuccess: () => {
        refreshDeals();
        void navigate({ to: '/$slug/deals', params: { slug }, search: {} });
      },
    }),
  );
  const { reset: resetMoveStage } = moveStage;
  const { reset: resetRemoveDeal } = removeDeal;

  useEffect(() => {
    setEditing(false);
    setLosingStage(null);
    setLostReason('');
    setRoadmapSignalOpen(false);
    setKickoffOpen(false);
    setComposerRequest(null);
    resetMoveStage();
    resetRemoveDeal();
  }, [dealId, resetMoveStage, resetRemoveDeal]);

  const handleStageSelect = (nextStageId: string) => {
    if (!deal || nextStageId === deal.stageId) return;
    const nextStage = stages.find((s) => s.id === nextStageId);
    if (!nextStage) return;
    if (nextStage.kind === 'lost') {
      resetMoveStage();
      setLostReason(deal.lostReason ?? '');
      setLosingStage(nextStage);
      return;
    }
    moveStage.mutate({ dealId: deal.id, version: deal.version, stageId: nextStage.id });
  };

  const selectTab = (next: DealDetailTab) => {
    if (next !== 'activity') setComposerRequest(null);
    setTab(next);
  };

  const handleQuickNote = () => {
    setTab('activity');
    composerSeqRef.current += 1;
    setComposerRequest({ kind: 'note', seq: composerSeqRef.current });
  };

  if (!validDealId) {
    return (
      <div className="space-y-4 px-4 py-6 md:px-6">
        <ScreenTitle name={t('title')} />
        <Empty
          title={t('detail.notFound')}
          action={
            <Link to="/$slug/deals" params={{ slug }} className={buttonVariants({ variant: 'outline' })}>
              {t('detail.backToDeals')}
            </Link>
          }
        />
      </div>
    );
  }

  if (dealQuery.isPending) {
    return (
      <>
        <ScreenTitle name={t('title')} />
        <DealDetailSkeleton />
      </>
    );
  }

  if (dealQuery.error || !deal) {
    return (
      <div className="space-y-4 px-4 py-6 md:px-6">
        <ScreenTitle name={t('title')} />
        <div className="flex items-center gap-2">
          <Link to="/$slug/deals" params={{ slug }} className={buttonVariants({ variant: 'outline', size: 'sm' })}>
            {t('detail.backToDeals')}
          </Link>
        </div>
        {dealQuery.error ? (
          <LoadError error={dealQuery.error} refetch={() => dealQuery.refetch()} isFetching={dealQuery.isFetching} />
        ) : (
          <Empty title={t('detail.notFound')} />
        )}
      </div>
    );
  }

  const owner = members.find((m) => m.userId === deal.ownerUserId);
  const ownerLabel = owner ? (owner.displayName ?? owner.email) : t('detail.unassigned');
  const overdue = isDealOverdue(deal);
  const hasLinksSection =
    (projectsEnabled && isWonDeal && (linkedDealProject !== null || canEdit)) ||
    (canEdit && installedModules().includes('projects'));

  return (
    <div className="mx-auto w-full max-w-7xl space-y-5 px-4 py-4 md:px-6" data-testid="deal-detail-page">
      <ScreenTitle name={`${deal.title} · ${t('title')}`} />

      <header className="space-y-3 border-b border-border/70 pb-4">
        <nav aria-label={t('detail.breadcrumbLabel')} data-testid="deal-detail-breadcrumb">
          <ol className="flex flex-wrap items-center gap-1.5 text-sm text-muted-foreground">
            <li>
              <Link
                to="/$slug/deals"
                params={{ slug }}
                className={`inline-flex items-center rounded-sm font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none ${PHONE_TARGET}`}
                data-testid="deal-detail-back-link"
              >
                {t('title')}
              </Link>
            </li>
            <li aria-hidden="true" className="text-subtle-foreground">
              <ChevronRightIcon className="size-3.5" />
            </li>
            <li aria-current="page" className="min-w-0 truncate font-medium text-foreground">
              {deal.title}
            </li>
          </ol>
        </nav>

        <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
          <div className="min-w-0 space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-xl font-semibold tracking-tight text-foreground">{deal.title}</h1>
              <AiWrittenBadge actorOrigin={deal.actorOrigin} tainted={deal.tainted} showHint />
              {currentStage && stageStyle && (
                <span
                  data-testid="deal-detail-stage-badge"
                  className={cn('inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium', stageStyle.pill)}
                >
                  <span aria-hidden="true" className={cn('size-2 rounded-full', stageStyle.dot)} />
                  <span>{currentStage.name}</span>
                </span>
              )}
              {deal.followUp && (
                <Badge variant="warning" data-testid="deal-detail-follow-up-badge">
                  {t('followUp')}
                </Badge>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted-foreground">
              <span className="inline-flex items-center gap-1.5">
                <CompanyAvatar name={deal.partyName} size="xs" />
                <span className="font-medium text-foreground">{deal.partyName}</span>
              </span>
              <MoneyText className="text-base font-semibold text-foreground" data-testid="deal-detail-amount">
                {formatMoney(deal.amount, locale, deal.currency)}
              </MoneyText>
              {deal.expectedClose && (
                <span className={cn('text-xs tabular-nums', overdue ? 'font-medium text-destructive' : 'text-muted-foreground')}>
                  {formatDate(deal.expectedClose, locale)}
                  {overdue ? ` · ${t('overdue')}` : ''}
                </span>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2" data-testid="deal-detail-quick-actions">
            {canEdit && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={`gap-1.5 ${PHONE_TARGET}`}
                onClick={handleQuickNote}
                data-testid="deal-quick-note"
              >
                <NoteIcon className="size-3.5" />
                <span>{t('detail.quickNote')}</span>
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={`gap-1.5 ${PHONE_TARGET}`}
              onClick={() => selectTab('meetings')}
              data-testid="deal-quick-meeting"
            >
              <CalendarIcon className="size-3.5" />
              <span>{t('detail.quickMeeting')}</span>
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={`gap-1.5 ${PHONE_TARGET}`}
              onClick={() => selectTab('quotes')}
              data-testid="deal-quick-quote"
            >
              <QuoteIcon className="size-3.5" />
              <span>{t('detail.quickQuote')}</span>
            </Button>
            {canEdit && deal.canDelete && (
              <ConfirmDialog
                render={
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className={`text-destructive hover:text-destructive ${PHONE_TARGET}`}
                    data-testid="deal-detail-delete"
                  >
                    {t('detail.deleteDeal')}
                  </Button>
                }
                title={t('deleteTitle')}
                description={t('deleteDescription', { title: deal.title })}
                confirm={t('deleteYes')}
                destructive
                onConfirm={() => removeDeal.mutate({ dealId: deal.id, version: deal.version })}
              >
                {t('detail.deleteDeal')}
              </ConfirmDialog>
            )}
          </div>
        </div>
        {removeDeal.error && <ErrorText>{errorMessage(removeDeal.error)}</ErrorText>}
      </header>

      <div className="flex flex-col gap-6 lg:flex-row lg:items-start" data-testid="deal-detail-columns">
        {/* Left main column: AI summary + tabs */}
        <div className="min-w-0 flex-1 space-y-5" data-testid="deal-detail-main">
          <div className="space-y-3 empty:hidden" data-testid="deal-detail-ai-summary">
            <PreMeetingBriefSection slug={slug} dealId={deal.id} canEdit={canEdit} />
            <DyActionBundleSection dealId={deal.id} canEdit={canEdit} />
          </div>

          <Tabs value={tab} onValueChange={(v) => selectTab(v as DealDetailTab)}>
            <TabsList aria-label={t('sheet.tabsLabel')} className="scroll-fade-x w-full justify-start overflow-x-auto">
              <TabsTrigger value="overview" data-testid="deal-tab-overview">
                {t('detail.tabOverview')}
              </TabsTrigger>
              <TabsTrigger value="activity" data-testid="deal-tab-activity">
                {t('detail.tabActivity')}
              </TabsTrigger>
              <TabsTrigger value="quotes" data-testid="deal-tab-quotes">
                {t('detail.tabQuotes')}
              </TabsTrigger>
              <TabsTrigger value="meetings" data-testid="deal-tab-meetings">
                {t('detail.tabMeetings')}
              </TabsTrigger>
            </TabsList>

            <TabsContent value="overview" className="space-y-4 pt-4">
              {deal.followUp && (
                <Card className="border-warning/40 bg-warning/10 p-4" data-testid="deal-detail-follow-up-card">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="space-y-0.5">
                      <h2 className="text-sm font-semibold text-foreground">{t('detail.followUpTitle')}</h2>
                      <p className="text-sm text-foreground">
                        {t(NEXT_STEP_REASON_KEY[deal.followUp.reason], { date: formatDate(deal.followUp.sinceOn, locale) })}
                      </p>
                    </div>
                    <Link
                      to="/$slug/deals"
                      params={{ slug }}
                      search={{ tab: 'next' }}
                      className={buttonVariants({ variant: 'outline', size: 'sm', className: PHONE_TARGET })}
                    >
                      {t('detail.viewNextSteps')}
                    </Link>
                  </div>
                </Card>
              )}

              <Card className="p-4">
                <h2 className="mb-3 text-sm font-semibold text-foreground">{t('detail.recentActivityTitle')}</h2>
                <DealActivityTimeline
                  key={`deal-overview-timeline-${deal.id}`}
                  mode="deal"
                  dealId={deal.id}
                  partyId={deal.partyId}
                  partyName={deal.partyName}
                  canEdit={canEdit}
                  maxItems={5}
                  hideFilters
                  onViewAll={() => setTab('activity')}
                />
              </Card>

              <Card className="p-4">
                <h2 className="mb-2 text-sm font-semibold text-foreground">{t('conversations.title')}</h2>
                <div className="[&>div]:border-t-0 [&>div]:pt-0 [&>div>p:first-child]:hidden">
                  <DealConversations dealId={deal.id} />
                </div>
              </Card>
            </TabsContent>

            <TabsContent value="activity" className="space-y-4 pt-4">
              <Card className="p-4">
                <h2 className="sr-only">{t('detail.tabActivity')}</h2>
                <DealActivityTimeline
                  key={`deal-full-timeline-${deal.id}`}
                  mode="deal"
                  dealId={deal.id}
                  partyId={deal.partyId}
                  partyName={deal.partyName}
                  canEdit={canEdit}
                  composerRequest={composerRequest}
                />
              </Card>
            </TabsContent>

            <TabsContent value="quotes" className="space-y-4 pt-4">
              <h2 className="sr-only">{t('detail.tabQuotes')}</h2>
              <Card className="p-4">
                <DealQuotes
                  key={deal.id}
                  deal={deal}
                  canEdit={canEdit}
                  initialQuoteId={activeInitialQuoteId}
                  onDismissInitialQuote={() => {
                    if (!search?.quote) return;
                    setDismissedQuoteId(search.quote);
                    void navigate({ to: '/$slug/deals/$dealId', params: { slug, dealId }, search: { tab: 'quotes' }, replace: true });
                  }}
                />
              </Card>
            </TabsContent>

            <TabsContent value="meetings" className="space-y-4 pt-4">
              {canEdit && (
                <Card className="space-y-3 p-4">
                  <h2 className="text-sm font-semibold text-foreground">{t('bookings')}</h2>
                  <DealBookings key={deal.id} deal={deal} canEdit={canEdit} />
                </Card>
              )}
              {hasMeetings && (
                <Card className="space-y-3 p-4">
                  <h2 className="text-sm font-semibold text-foreground">{t('meetings')}</h2>
                  <LinkedMeetings kind="deal" targetId={deal.id} partyId={deal.partyId} />
                </Card>
              )}
              {!canEdit && !hasMeetings && (
                <Card className="p-4">
                  <Empty compact title={t('detail.meetingsEmpty')} />
                </Card>
              )}
            </TabsContent>
          </Tabs>
        </div>

        {/* Right structured sidebar */}
        <div className="w-full space-y-4 lg:w-[340px] lg:shrink-0 xl:w-[380px]" data-testid="deal-detail-sidebar">
          <Card className="space-y-4 p-4" data-testid="deal-detail-properties">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-foreground">{t('detail.propertiesTitle')}</h2>
              {canEdit && !editing && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className={PHONE_TARGET}
                  onClick={() => setEditing(true)}
                  data-testid="deal-detail-edit-btn"
                >
                  {t('edit')}
                </Button>
              )}
            </div>

            <div className="space-y-1.5 border-b border-border/60 pb-3">
              <span className="block text-xs font-medium text-muted-foreground">{t('columns.stage')}</span>
              {canEdit && stages.length > 0 ? (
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
                    {stages.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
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

            {editing && canEdit ? (
              <DealInlineEditForm key={deal.id} deal={deal} members={members} onDone={() => setEditing(false)} />
            ) : (
              <>
              <dl className="divide-y divide-border/60 text-sm" data-testid="deal-detail-kv">
                <div className="flex items-baseline justify-between gap-3 py-2 first:pt-0">
                  <dt className="shrink-0 text-muted-foreground">{t('form.amount')}</dt>
                  <dd className="text-right font-semibold text-foreground">
                    <MoneyText>{formatMoney(deal.amount, locale, deal.currency)}</MoneyText>
                  </dd>
                </div>

                <div className="flex items-baseline justify-between gap-3 py-2">
                  <dt className="shrink-0 text-muted-foreground">{t('form.expectedClose')}</dt>
                  <dd className={cn('text-right tabular-nums', overdue ? 'font-medium text-destructive' : 'text-foreground')}>
                    {deal.expectedClose ? (
                      <>
                        {formatDate(deal.expectedClose, locale)}
                        {overdue && <span className="ml-1.5 text-xs font-medium">{t('overdue')}</span>}
                      </>
                    ) : (
                      <span className="text-subtle-foreground">{t('detail.unset')}</span>
                    )}
                  </dd>
                </div>

                <div className="flex items-baseline justify-between gap-3 py-2">
                  <dt className="shrink-0 text-muted-foreground">{t('columns.owner')}</dt>
                  <dd className="min-w-0 truncate text-right text-foreground">{ownerLabel}</dd>
                </div>

                <div className="flex items-center justify-between gap-3 py-2">
                  <dt className="shrink-0 text-muted-foreground">{t('form.party')}</dt>
                  <dd className="inline-flex min-w-0 items-center gap-1.5 text-right font-medium text-foreground">
                    <CompanyAvatar name={deal.partyName} size="xs" />
                    <span className="truncate">{deal.partyName}</span>
                  </dd>
                </div>

                {currentStage && (
                  <div className="flex items-baseline justify-between gap-3 py-2" data-testid="deal-detail-probability">
                    <dt className="shrink-0 text-muted-foreground">{t('detail.winProbability')}</dt>
                    <dd className="text-right tabular-nums text-foreground">{currentStage.winProbability}%</dd>
                  </div>
                )}

                {deal.referredByPartyName && (
                  <div className="flex items-baseline justify-between gap-3 py-2" data-testid="deal-detail-referrer">
                    <dt className="shrink-0 text-muted-foreground">{t('form.referrer')}</dt>
                    <dd className="flex flex-wrap items-center justify-end gap-1.5 text-right text-foreground">
                      <span>{deal.referredByPartyName}</span>
                      {deal.referredByOrigin === 'mcp' && <Badge variant="outline">{t('form.referrerByAi')}</Badge>}
                    </dd>
                  </div>
                )}

                {deal.lostReason && (
                  <div className="space-y-1 py-2 last:pb-0" data-testid="deal-detail-lost-reason">
                    <dt className="text-muted-foreground">{t('lostReasonLabel')}</dt>
                    <dd className="text-foreground">{deal.lostReason}</dd>
                  </div>
                )}
              </dl>
              <DealPartyDuplicate deal={deal} canEdit={canEdit} />
              </>
            )}
          </Card>

          <Card className="space-y-3 p-4" data-testid="deal-detail-dossier">
            <h2 className="text-sm font-semibold text-foreground">{t('detail.dossierTitle')}</h2>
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
            <CompanyDossierPanel
              key={`deal-dossier-${deal.id}`}
              dealId={deal.id}
              canEdit={canEdit}
              headingId={`deal-dossier-heading-${deal.id}`}
            />
          </Card>

          <Card className="space-y-3 p-4" data-testid="deal-detail-links">
            <h2 className="text-sm font-semibold text-foreground">{t('detail.settlementLinksTitle')}</h2>
            <DealSettlementSummary dealId={deal.id} />

            {projectsEnabled && isWonDeal && (linkedDealProject !== null || canEdit) && (
              <div className="space-y-2 border-t border-border/60 pt-3">
                <h3 className="text-xs font-semibold text-foreground">{t('kickoff.sectionTitle')}</h3>
                <p className="text-xs text-muted-foreground">{t('kickoff.sectionHint')}</p>
                {linkedDealProject ? (
                  <Link
                    to="/$slug/projects/$id"
                    params={{ slug: slug ?? '', id: linkedDealProject.id }}
                    className={`inline-flex min-h-11 items-center justify-center rounded-md border border-border bg-background px-4 py-2 text-sm font-medium text-foreground hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none`}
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
                            slug={slug ?? ''}
                            onCreated={() => setKickoffOpen(false)}
                          />
                        </Suspense>
                      ) : (
                        <DealProjectKickoffModal
                          open={kickoffOpen}
                          onOpenChange={setKickoffOpen}
                          deal={deal}
                          slug={slug ?? ''}
                          onCreated={() => setKickoffOpen(false)}
                        />
                      ))}
                  </>
                )}
              </div>
            )}

            {canEdit && installedModules().includes('projects') && (
              <div className="space-y-2 border-t border-border/60 pt-3">
                <h3 className="text-xs font-semibold text-foreground">{tRoadmap('signalModalFromSourceTitle')}</h3>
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
          </Card>
        </div>
      </div>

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
    </div>
  );
}
