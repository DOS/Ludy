// SPDX-License-Identifier: AGPL-3.0-only
// Dedicated Apollo/Clarify-style 2-column Deal Detail page (#10329, #11027):
// - Compact header: breadcrumb (Deals > Deal name), inline-editable deal title, bold MoneyText amount,
//   colored stage badge, and quick actions (Log activity, Email, Task, Note, plus Delete when permitted).
// - Left sticky collapsible property rail (352px on lg+, stacked full width on mobile): DealPropertyRail with
//   fast click-to-edit inline controls, Contacts & Company links, and collapsed-by-default Record details.
// - Right tabbed workspace (Overview, Activity with 8 Apollo segmented filters, Quotes & Orders, Meetings)
//   plus autonomous Dy PreMeetingBriefSection / DyActionBundleSection (zero "Hỏi Dy" chat triggers, 100% AI-off).
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  DEAL_TITLE_MAX,
  type Contact,
  type PipelineStage,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { cn } from '@ludy/ui/lib/utils';
import { AiWrittenBadge } from '../components/ai-written-badge.tsx';
import { DealBookings } from '../components/booking-deal.tsx';
import { CompanyAvatar } from '../components/company-avatar.tsx';
import { ConfirmDialog } from '../components/confirm-dialog.tsx';
import { readPartyHygieneResult } from '../components/crm-hygiene-badge.tsx';
import {
  DealActivityTimeline,
  type DealActivityComposerRequest,
  type DealTimelineFilterRequest,
} from '../components/deal-activity-timeline.tsx';
import { DealConversations, refreshDeals, type Member } from '../components/deal-form.tsx';
import { DealPropertyRail, safeMailtoHref } from '../components/deal-property-rail.tsx';
import { DealQuotes } from '../components/deal-quotes.tsx';
import { DyActionBundleSection } from '../components/dy-action-bundle-card.tsx';
import { DyDealFollowupCard } from '../components/deal-dy-stale-followup.tsx';
import { LinkedMeetings, meetingsInstalled } from '../components/linked-meetings.tsx';
import { MeetingMemoryTimelineCard } from '../components/meeting-memory-timeline-card.tsx';
import { PreMeetingBriefSection } from '../components/pre-meeting-brief-card.tsx';
import { RepMailboxTimeline } from '../components/rep-mailbox-timeline.tsx';
import { RetainerCard } from '../components/retainer-drawer.tsx';
import { Empty, ErrorText, LoadError, MoneyText, ScreenTitle } from '../components/ui.tsx';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { isDealOverdue } from '../lib/deal-board.ts';
import { stageVisualStyleById } from '../lib/deal-stage-style.ts';
import { formatDate, formatMoney } from '../lib/format.ts';
import { normalizePipelines, stagesForPipeline } from '../lib/pipelines.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

export type DealDetailTab = 'overview' | 'activity' | 'quotes' | 'meetings';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function readContactResult(data: unknown): Contact | null {
  if (!data || typeof data !== 'object' || !('id' in data) || !('kind' in data)) return null;
  return data as Contact;
}

function LogActivityIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
      <line x1="12" y1="5" x2="12" y2="19" />
      <line x1="5" y1="12" x2="19" y2="12" />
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

function TaskCheckIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
      <polyline points="9 11 12 14 22 4" />
      <path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11" />
    </svg>
  );
}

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

function ChevronRightIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
      <polyline points="9 18 15 12 9 6" />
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
        <div className="w-full space-y-4 lg:w-[352px] lg:shrink-0">
          <Skeleton className="h-64 w-full rounded-xl" />
          <Skeleton className="h-40 w-full rounded-xl" />
        </div>
        <div className="min-w-0 flex-1 space-y-4">
          <Skeleton className="h-10 w-80" />
          <Skeleton className="h-48 w-full rounded-xl" />
        </div>
      </div>
    </div>
  );
}

export function DealDetailPage() {
  const t = useTranslations('deals');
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
  const pipelinesQuery = useQuery(orpc.crm.pipeline.list.queryOptions({ input: { includeArchived: true } }));

  const deal = dealQuery.data ?? null;
  const allStages: readonly PipelineStage[] = stagesQuery.data ?? [];
  const pipelines = normalizePipelines(pipelinesQuery.data);
  const stages: readonly PipelineStage[] = deal ? stagesForPipeline(allStages, deal.pipelineId) : allStages;
  const currentStage = deal ? (allStages.find((s) => s.id === deal.stageId) ?? stages.find((s) => s.id === deal.stageId)) : undefined;
  const stageStyle = deal ? stageVisualStyleById(stages, deal.stageId) : null;
  const hasMeetings = meetingsInstalled();

  const partyContactQuery = useQuery({
    ...orpc.crm.contacts.get.queryOptions({
      input: { partyId: deal?.partyId ?? '00000000-0000-0000-0000-000000000000' },
    }),
    enabled: deal !== null,
    retry: false,
  });
  const partyContact = readContactResult(partyContactQuery.data);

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
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [titleError, setTitleError] = useState<string | null>(null);
  const [composerRequest, setComposerRequest] = useState<DealActivityComposerRequest | null>(null);
  const [filterRequest, setFilterRequest] = useState<DealTimelineFilterRequest | null>(null);
  const composerSeqRef = useRef(0);
  const filterSeqRef = useRef(0);

  useEffect(() => {
    const nextTab: DealDetailTab = search?.tab ?? (search?.quote ? 'quotes' : 'overview');
    if (nextTab !== 'activity') {
      setComposerRequest(null);
      setFilterRequest(null);
    }
    setTab(nextTab);
  }, [dealId, search?.tab, search?.quote]);

  const renameDeal = useMutation(
    orpc.crm.deals.update.mutationOptions({
      onSuccess: () => {
        setEditingTitle(false);
        setTitleError(null);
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
  const { reset: resetRenameDeal } = renameDeal;
  const { reset: resetRemoveDeal } = removeDeal;

  useEffect(() => {
    setEditingTitle(false);
    setTitleError(null);
    setComposerRequest(null);
    setFilterRequest(null);
    resetRenameDeal();
    resetRemoveDeal();
  }, [dealId, resetRenameDeal, resetRemoveDeal]);

  const selectTab = (next: DealDetailTab) => {
    if (next !== 'activity') {
      setComposerRequest(null);
      setFilterRequest(null);
    }
    setTab(next);
  };

  const triggerQuickComposer = (kind: DealActivityComposerRequest['kind']) => {
    setTab('activity');
    composerSeqRef.current += 1;
    setComposerRequest({
      kind,
      createNextStepTask: kind === 'task',
      seq: composerSeqRef.current,
    });
  };

  const triggerEmailTimeline = () => {
    setTab('activity');
    filterSeqRef.current += 1;
    setFilterRequest({ filter: 'emails', seq: filterSeqRef.current });
  };

  const openTitleEditor = () => {
    if (!deal) return;
    resetRenameDeal();
    setTitleError(null);
    setTitleDraft(deal.title);
    setEditingTitle(true);
  };

  const submitTitle = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!deal) return;
    const trimmed = titleDraft.trim();
    if (!trimmed) {
      setTitleError(t('form.titleRequired'));
      return;
    }
    setTitleError(null);
    renameDeal.mutate({
      dealId: deal.id,
      version: deal.version,
      partyId: deal.partyId,
      title: trimmed,
      amount: deal.amount,
      expectedClose: deal.expectedClose,
      ownerUserId: deal.ownerUserId,
      referredByPartyId: deal.referredByPartyId,
    });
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

  const overdue = isDealOverdue(deal);
  const quickEmailHref = safeMailtoHref(partyContact?.email);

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
                className={`inline-flex min-h-6 items-center rounded-sm font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none ${PHONE_TARGET}`}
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
            {editingTitle && canEdit ? (
              <form onSubmit={submitTitle} noValidate className="flex flex-wrap items-center gap-2" data-testid="deal-inline-title-form">
                <Input
                  aria-label={t('form.title')}
                  maxLength={DEAL_TITLE_MAX}
                  value={titleDraft}
                  onChange={(e) => {
                    setTitleDraft(e.target.value);
                    if (titleError) setTitleError(null);
                  }}
                  autoFocus
                  className={`max-w-md ${PHONE_TARGET}`}
                  data-testid="deal-inline-title-input"
                />
                <Button type="submit" size="sm" className={PHONE_TARGET} loading={renameDeal.isPending} data-testid="deal-inline-title-save">
                  {t('form.save')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className={PHONE_TARGET}
                  disabled={renameDeal.isPending}
                  onClick={() => {
                    resetRenameDeal();
                    setTitleError(null);
                    setEditingTitle(false);
                  }}
                >
                  {t('form.cancel')}
                </Button>
              </form>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-xl font-semibold tracking-tight text-foreground">{deal.title}</h1>
                {canEdit && (
                  <button
                    type="button"
                    onClick={openTitleEditor}
                    aria-label={t('detail.editField', { field: t('form.title') })}
                    data-testid="deal-inline-title-trigger"
                    className={`inline-flex min-h-7 min-w-7 items-center justify-center rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none max-md:min-w-11 ${PHONE_TARGET}`}
                  >
                    <PencilIcon className="size-3.5" />
                  </button>
                )}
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
            )}
            {titleError && <ErrorText>{titleError}</ErrorText>}
            {renameDeal.error && <ErrorText>{errorMessage(renameDeal.error)}</ErrorText>}

            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted-foreground">
              <MoneyText className="text-base font-bold text-foreground" data-testid="deal-detail-amount">
                {formatMoney(deal.amount, locale, deal.currency)}
              </MoneyText>
              <span className="inline-flex items-center gap-1.5">
                <CompanyAvatar name={deal.partyName} size="xs" />
                <span className="font-medium text-foreground">{deal.partyName}</span>
              </span>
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
                size="sm"
                className={`gap-1.5 ${PHONE_TARGET}`}
                onClick={() => triggerQuickComposer('meeting')}
                data-testid="deal-quick-log"
              >
                <LogActivityIcon className="size-3.5" />
                <span>{t('detail.quickLog')}</span>
              </Button>
            )}
            {quickEmailHref ? (
              <a
                href={quickEmailHref}
                className={buttonVariants({ variant: 'outline', size: 'sm', className: `gap-1.5 ${PHONE_TARGET}` })}
                data-testid="deal-quick-email"
              >
                <MailIcon className="size-3.5" />
                <span>{t('detail.quickEmail')}</span>
              </a>
            ) : (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={`gap-1.5 ${PHONE_TARGET}`}
                onClick={triggerEmailTimeline}
                data-testid="deal-quick-email"
              >
                <MailIcon className="size-3.5" />
                <span>{t('detail.quickEmail')}</span>
              </Button>
            )}
            {canEdit && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={`gap-1.5 ${PHONE_TARGET}`}
                onClick={() => triggerQuickComposer('task')}
                data-testid="deal-quick-task"
              >
                <TaskCheckIcon className="size-3.5" />
                <span>{t('detail.quickTask')}</span>
              </Button>
            )}
            {canEdit && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={`gap-1.5 ${PHONE_TARGET}`}
                onClick={() => triggerQuickComposer('note')}
                data-testid="deal-quick-note"
              >
                <NoteIcon className="size-3.5" />
                <span>{t('detail.quickNote')}</span>
              </Button>
            )}
            {canEdit && deal.canDelete && (
              <ConfirmDialog
                title={t('deleteTitle')}
                description={t('deleteDescription', { title: deal.title })}
                confirm={t('deleteYes')}
                destructive
                onConfirm={() => removeDeal.mutate({ dealId: deal.id, version: deal.version })}
                render={
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className={`text-destructive hover:text-destructive ${PHONE_TARGET}`}
                    data-testid="deal-detail-delete"
                  />
                }
              >
                {t('detail.deleteDeal')}
              </ConfirmDialog>
            )}
          </div>
        </div>
        {removeDeal.error && <ErrorText>{errorMessage(removeDeal.error)}</ErrorText>}
      </header>

      {/* 2-column workspace: left sticky collapsible property rail + right tabbed activity workspace */}
      <div className="flex flex-col gap-6 lg:flex-row lg:items-start" data-testid="deal-detail-columns">
        <DealPropertyRail
          slug={slug ?? ''}
          deal={deal}
          stages={stages}
          allStages={allStages}
          pipelines={pipelines}
          members={members}
          canEdit={canEdit}
          partyContact={partyContact}
          hygieneData={hygieneData ?? null}
        />

        <div className="min-w-0 flex-1 space-y-4" data-testid="deal-detail-main">
          <div className="space-y-3 empty:hidden" data-testid="deal-detail-ai-summary">
            <RetainerCard
              slug={slug ?? ''}
              dealId={deal.id}
              dealTitle={deal.title}
              dealAmount={deal.amount}
              dealCurrency={deal.currency}
              stageKind={deal.stageKind}
              canEdit={canEdit}
              pipelines={pipelines}
              allStages={allStages}
            />
            <PreMeetingBriefSection slug={slug} dealId={deal.id} canEdit={canEdit} />
            <DyActionBundleSection dealId={deal.id} canEdit={canEdit} />
            <DyDealFollowupCard
              key={`dy-deal-followup-${deal.id}`}
              dealId={deal.id}
              stageKind={deal.stageKind}
              canEdit={canEdit}
            />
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
              <MeetingMemoryTimelineCard
                key={`deal-memory-${deal.id}`}
                slug={slug ?? ''}
                orgId={org.data?.orgId}
                orgRole={org.data?.role}
                orgMembers={org.data?.members}
                kind="deal"
                targetId={deal.id}
              />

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
                  hideHeading
                  onViewAll={() => selectTab('activity')}
                />
              </Card>

              <Card className="p-4">
                <RepMailboxTimeline
                  key={`rep-mailbox-deal-${deal.id}`}
                  mode="deal"
                  dealId={deal.id}
                  contactId={deal.partyId}
                  contactEmail={partyContact?.email ?? null}
                  canEdit={canEdit}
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
                <RepMailboxTimeline
                  key={`rep-mailbox-deal-activity-${deal.id}`}
                  mode="deal"
                  dealId={deal.id}
                  contactId={deal.partyId}
                  contactEmail={partyContact?.email ?? null}
                  canEdit={canEdit}
                />
              </Card>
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
                  filterRequest={filterRequest}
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
              {canEdit && hasMeetings && (
                <Card className="space-y-3 p-4">
                  <h2 className="text-sm font-semibold text-foreground">{t('meetings')}</h2>
                  <LinkedMeetings kind="deal" targetId={deal.id} partyId={deal.partyId} />
                </Card>
              )}
              {!canEdit && (
                <Card className="p-4">
                  <Empty compact title={t('detail.meetingsEmpty')} />
                </Card>
              )}
            </TabsContent>
          </Tabs>
        </div>
      </div>
    </div>
  );
}
