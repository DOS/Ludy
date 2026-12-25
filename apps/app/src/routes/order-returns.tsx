// SPDX-License-Identifier: AGPL-3.0-only
// CRM Order Returns, Exchanges & Warranty Claims Queue (/$slug/orders/returns, #12631, Wave H5).
// - Strictly order-line-bound (every claim is tied to a delivered sales_order_line; never a generic helpdesk ticket queue).
// - 100% functional with AI off: inspect warranty validity badges, view 30-day SKU defect spikes, decide claims,
//   create 1-click 0-VND replacement Sales Order drafts (pending_confirmation), and close claims.
// - Optional Dy coworker (human approves every decision & reply; NEVER auto-posts refunds to Finance ledger;
//   ZERO coworker chat drawers or direct coworker Q&A buttons; Vy remains the sole conversational interface).
import { useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  ORDER_RETURN_CLAIM_DECISION_STATUSES,
  ORDER_RETURN_CLAIM_RESOLUTION_MAX,
  type OrderReturnClaimDecisionStatus,
  type OrderReturnClaimItem,
  type OrderReturnClaimStatus,
  type OrderReturnClaimTriageDraftOutput,
  type OrderReturnClaimType,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { Tabs, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { Textarea } from '@ludy/ui/components/textarea';
import { AiActionButton } from '../components/ai-action-button.tsx';
import { ProposalSurface } from '../components/proposal-surface.tsx';
import { Empty, ErrorText, LoadError, PageHeader, ScreenTitle, TableSkeleton } from '../components/ui.tsx';
import { useFormat, useLocaleSetting } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { copyTextToClipboard } from '../lib/sign-hash.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

type ReturnTab = 'open' | 'decided' | 'closed' | 'all';
type ClaimTypeFilter = 'all' | OrderReturnClaimType;

function statusBadgeVariant(
  status: OrderReturnClaimStatus,
): 'outline' | 'warning' | 'success' | 'destructive' | 'secondary' {
  switch (status) {
    case 'submitted':
      return 'warning';
    case 'reviewing':
      return 'secondary';
    case 'approved_exchange':
    case 'approved_credit':
    case 'warranty_repair':
      return 'success';
    case 'approved_refund_pending':
      return 'warning';
    case 'rejected':
      return 'destructive';
    case 'closed':
      return 'outline';
  }
}

function ClaimRowCard({
  item,
  orgSlug,
  canEdit,
  locale,
  onChanged,
}: {
  item: OrderReturnClaimItem;
  orgSlug: string;
  canEdit: boolean;
  locale: 'vi' | 'en';
  onChanged: () => void;
}) {
  const t = useTranslations('orderReturns');
  const f = useFormat();

  const [decisionOpen, setDecisionOpen] = useState(false);
  const [decisionStatus, setDecisionStatus] = useState<OrderReturnClaimDecisionStatus>(
    item.status === 'submitted' || item.status === 'closed' ? 'reviewing' : item.status,
  );
  const [resolutionNote, setResolutionNote] = useState(item.resolutionNote ?? '');
  const [triageDraft, setTriageDraft] = useState<OrderReturnClaimTriageDraftOutput | null>(null);
  const [editedReply, setEditedReply] = useState('');

  const decideMutation = useMutation({
    mutationFn: () =>
      client.crm.orderReturns.decide({
        claimId: item.id,
        status: decisionStatus,
        resolutionNote: resolutionNote.trim() || null,
      }),
    onSuccess: () => {
      setDecisionOpen(false);
      toast(t('toastDecided'), 'success');
      onChanged();
    },
  });

  const closeMutation = useMutation({
    mutationFn: () =>
      client.crm.orderReturns.close({
        claimId: item.id,
        resolutionNote: resolutionNote.trim() || null,
      }),
    onSuccess: () => {
      setDecisionOpen(false);
      toast(t('toastClosed'), 'success');
      onChanged();
    },
  });

  const replacementMutation = useMutation({
    mutationFn: () =>
      client.crm.orderReturns.createReplacementDraft({
        claimId: item.id,
        idempotencyKey: crypto.randomUUID(),
      }),
    onSuccess: (res) => {
      toast(t('toastReplacementCreated', { number: res.replacementOrderNumber }), 'success');
      onChanged();
    },
  });

  const triageMutation = useMutation({
    mutationFn: () => client.crm.orderReturns.draftTriage({ claimId: item.id, locale }),
    onSuccess: (res) => {
      setTriageDraft(res);
      setEditedReply(res.replyDraft);
    },
  });

  const handleCopy = async (text: string) => {
    const ok = await copyTextToClipboard(text);
    toast(ok ? t('copied') : t('copyFailed'), ok ? 'success' : 'error');
  };

  const canCreateReplacement =
    canEdit &&
    (!item.replacementOrderId || item.replacementOrderStatus === 'cancelled') &&
    (item.status === 'approved_exchange' || item.status === 'warranty_repair');

  const actionError =
    decideMutation.error ?? closeMutation.error ?? replacementMutation.error ?? triageMutation.error;

  return (
    <Card className="block space-y-3 p-4" data-testid={`order-return-claim-${item.id}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-mono text-sm font-semibold text-foreground">{item.orderNumber}</span>
            <Badge variant="secondary">{t(`claimType.${item.claimType}`)}</Badge>
            <Badge variant={statusBadgeVariant(item.status)} data-testid="order-return-status-badge">
              {t(`status.${item.status}`)}
            </Badge>
            <Badge variant="outline">{t(`sourceChannel.${item.sourceChannel}`)}</Badge>
            {item.tainted && <Badge variant="outline">{t('taintedBadge')}</Badge>}
            {item.skuDefectSpike && (
              <Badge variant="destructive" data-testid="order-return-spike-badge">
                {t('skuSpikeBadge', { count: String(item.skuClaimCount30d) })}
              </Badge>
            )}
          </div>
          <p className="text-sm font-medium text-foreground">
            {item.lineDescription} ({item.quantity}
            {item.lineUnit ? ` ${item.lineUnit}` : ''})
          </p>
          <p className="text-xs text-muted-foreground">
            {item.partyName ? `${item.partyName} · ` : ''}
            {t('orderDateLabel', { date: f.date(item.orderDate) })}
            {item.deliveredOn ? ` · ${t('deliveredOnLabel', { date: f.date(item.deliveredOn) })}` : ''}
          </p>
        </div>

        <div className="flex flex-col items-end gap-1 text-xs">
          {item.warrantyMonths !== null ? (
            <Badge variant={item.warrantyValidAtClaim ? 'success' : 'warning'} data-testid="order-return-warranty-badge">
              {item.warrantyValidAtClaim
                ? t('warrantyValidUntil', {
                    date: item.warrantyExpiresOn ? f.date(item.warrantyExpiresOn) : `${item.warrantyMonths}m`,
                  })
                : t('warrantyExpiredOn', {
                    date: item.warrantyExpiresOn ? f.date(item.warrantyExpiresOn) : `${item.warrantyMonths}m`,
                  })}
            </Badge>
          ) : (
            <Badge variant="outline">{t('warrantyNone')}</Badge>
          )}
          <span className="text-muted-foreground tabular-nums">{f.dateTime(item.createdAt)}</span>
        </div>
      </div>

      <div className="space-y-1.5 rounded-lg border border-border/70 bg-muted/20 p-3 text-sm">
        <p className="text-xs font-medium text-muted-foreground">{t('reasonLabel')}</p>
        <p className="whitespace-pre-wrap text-foreground">{item.reason}</p>
        {item.evidenceNote && (
          <div className="border-t border-border/60 pt-2">
            <p className="text-xs font-medium text-muted-foreground">{t('evidenceLabel')}</p>
            <p className="whitespace-pre-wrap text-xs text-foreground">{item.evidenceNote}</p>
          </div>
        )}
        {item.resolutionNote && (
          <div className="border-t border-border/60 pt-2">
            <p className="text-xs font-medium text-muted-foreground">{t('resolutionNoteLabel')}</p>
            <p className="whitespace-pre-wrap text-xs text-foreground">{item.resolutionNote}</p>
          </div>
        )}
      </div>

      {item.replacementOrderNumber && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs">
          <span className="text-foreground">
            {item.replacementOrderStatus === 'confirmed'
              ? t('replacementLinkedConfirmed', { number: item.replacementOrderNumber })
              : item.replacementOrderStatus === 'cancelled'
                ? t('replacementLinkedCancelled', { number: item.replacementOrderNumber })
                : t('replacementLinked', { number: item.replacementOrderNumber })}
          </span>
          <Link
            to="/$slug/orders"
            params={{ slug: orgSlug }}
            search={{ q: item.replacementOrderNumber }}
            className={`${buttonVariants({ variant: 'ghost', size: 'sm' })} ${PHONE_TARGET}`}
          >
            {t('openReplacementOrder')}
          </Link>
        </div>
      )}

      {item.status === 'approved_refund_pending' && (
        <p className="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-foreground">
          {t('manualRefundFinanceHint')}
        </p>
      )}

      {actionError && <ErrorText>{errorMessage(actionError)}</ErrorText>}

      {/* Action bar */}
      <div className="flex flex-wrap items-center gap-2 pt-1">
        {canEdit && (
          <AiActionButton
            aiModule="crm"
            variant="outline"
            size="sm"
            className={PHONE_TARGET}
            loading={triageMutation.isPending}
            onClick={() => triageMutation.mutate()}
            data-testid="order-return-triage-btn"
          >
            {t('draftTriageButton')}
          </AiActionButton>
        )}

        {canEdit && item.status !== 'closed' && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={PHONE_TARGET}
            onClick={() => setDecisionOpen((prev) => !prev)}
            data-testid="order-return-decide-toggle"
          >
            {decisionOpen ? t('cancelDecision') : t('decideButton')}
          </Button>
        )}

        {canCreateReplacement && (
          <Button
            type="button"
            size="sm"
            variant="default"
            className={PHONE_TARGET}
            loading={replacementMutation.isPending}
            onClick={() => replacementMutation.mutate()}
            data-testid="order-return-create-replacement-btn"
          >
            {t('createReplacementDraftButton')}
          </Button>
        )}

        {canEdit && item.status !== 'closed' && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className={PHONE_TARGET}
            loading={closeMutation.isPending}
            onClick={() => closeMutation.mutate()}
            data-testid="order-return-close-btn"
          >
            {t('closeButton')}
          </Button>
        )}
      </div>

      {/* Human decision editor */}
      {decisionOpen && canEdit && item.status !== 'closed' && (
        <div
          className="space-y-3 rounded-lg border border-border bg-muted/20 p-3"
          data-testid="order-return-decision-form"
        >
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`return-decision-${item.id}`} className="text-xs">
                {t('decisionStatusLabel')}
              </Label>
              <NativeSelect
                id={`return-decision-${item.id}`}
                value={decisionStatus}
                onChange={(e) => setDecisionStatus(e.target.value as OrderReturnClaimDecisionStatus)}
              >
                {ORDER_RETURN_CLAIM_DECISION_STATUSES.map((st) => (
                  <NativeSelectOption key={st} value={st}>
                    {t(`status.${st}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>
          <div className="space-y-1">
            <Label htmlFor={`return-note-${item.id}`} className="text-xs">
              {t('resolutionNoteLabel')}
            </Label>
            <Textarea
              id={`return-note-${item.id}`}
              rows={2}
              maxLength={ORDER_RETURN_CLAIM_RESOLUTION_MAX}
              placeholder={t('resolutionNotePlaceholder')}
              value={resolutionNote}
              onChange={(e) => setResolutionNote(e.target.value)}
            />
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              className={PHONE_TARGET}
              loading={decideMutation.isPending}
              onClick={() => decideMutation.mutate()}
              data-testid="order-return-save-decision-btn"
            >
              {t('saveDecisionButton')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className={PHONE_TARGET}
              onClick={() => setDecisionOpen(false)}
            >
              {t('cancelDecision')}
            </Button>
          </div>
        </div>
      )}

      {/* Dy triage & R2 reply proposal panel */}
      {triageDraft && (
        <ProposalSurface
          proposed={triageDraft.tainted}
          className="space-y-3 p-3.5"
          data-testid="order-return-triage-panel"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs font-semibold text-foreground">{t('triagePanelTitle')}</span>
              <Badge variant={triageDraft.ai === 'used' ? 'secondary' : 'outline'}>
                {t(`aiState.${triageDraft.ai}`)}
              </Badge>
              <Badge variant="outline">
                {t('recommendedActionBadge', { action: t(`status.${triageDraft.recommendedAction}`) })}
              </Badge>
            </div>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className={PHONE_TARGET}
              onClick={() => setTriageDraft(null)}
            >
              {t('dismissDraft')}
            </Button>
          </div>

          {triageDraft.checklist.length > 0 && (
            <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
              {triageDraft.checklist.map((step, i) => (
                <li key={i}>{step}</li>
              ))}
            </ul>
          )}

          <div className="space-y-1.5">
            <Label htmlFor={`return-reply-${item.id}`} className="text-xs">
              {t('replyDraftLabel')}
            </Label>
            <Textarea
              id={`return-reply-${item.id}`}
              rows={4}
              value={editedReply}
              onChange={(e) => setEditedReply(e.target.value)}
            />
            <p className="text-xs text-muted-foreground">{t('humanReviewHint')}</p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              onClick={() => void handleCopy(editedReply)}
            >
              {t('copyReplyButton')}
            </Button>
            {triageDraft.conversationId && (
              <Link
                to="/$slug/social/inbox"
                params={{ slug: orgSlug }}
                search={{ c: triageDraft.conversationId }}
                className={`${buttonVariants({ variant: 'outline', size: 'sm' })} ${PHONE_TARGET}`}
              >
                {t('openInboxThread')}
              </Link>
            )}
          </div>
        </ProposalSurface>
      )}
    </Card>
  );
}

export function OrderReturnsPage() {
  const { slug } = useParams({ from: '/$slug/orders/returns' });
  const t = useTranslations('orderReturns');
  const { locale } = useLocaleSetting();
  const [tab, setTab] = useState<ReturnTab>('open');
  const [claimType, setClaimType] = useState<ClaimTypeFilter>('all');

  const meQuery = useQuery(orpc.me.get.queryOptions({}));
  const role = meQuery.data?.orgs.find((o) => o.slug === slug)?.role ?? 'viewer';
  const canEdit = role === 'owner' || role === 'admin' || role === 'member';

  const listQuery = useInfiniteQuery({
    queryKey: ['crm', 'orderReturns', 'list', tab, claimType],
    queryFn: ({ pageParam }) =>
      client.crm.orderReturns.list({
        status: tab,
        ...(claimType === 'all' ? {} : { claimType }),
        limit: 30,
        offset: pageParam,
      }),
    initialPageParam: 0,
    getNextPageParam: (lastPage, allPages) =>
      lastPage.hasMore ? allPages.reduce((sum, p) => sum + p.items.length, 0) : undefined,
  });

  const firstPage = listQuery.data?.pages[0];
  const summary = firstPage?.summary;
  const activeSpikes = useMemo(
    () => (firstPage?.skuSpikes ?? []).filter((s) => s.isSpike),
    [firstPage],
  );
  const items = useMemo(
    () => (listQuery.data?.pages ?? []).flatMap((p) => p.items),
    [listQuery.data],
  );

  const handleChanged = () => {
    void queryClient.invalidateQueries({ queryKey: ['crm', 'orderReturns'] });
    void queryClient.invalidateQueries({ queryKey: orpc.crm.salesOrders.key() });
  };

  return (
    <div className="mx-auto max-w-5xl space-y-5 px-4 py-4 md:px-6" data-testid="order-returns-page">
      <ScreenTitle name={t('title')} />
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        actions={
          <Link
            to="/$slug/orders"
            params={{ slug }}
            className={`${buttonVariants({ variant: 'outline', size: 'sm' })} ${PHONE_TARGET}`}
          >
            {t('backToOrders')}
          </Link>
        }
      />

      {summary && (
        <StatStrip columns={4} aria-label={t('kpiLabel')} data-testid="order-returns-stats">
          <StatCard
            density="compact"
            label={t('stats.open')}
            value={summary.openCount}
            active={tab === 'open'}
            onClick={() => setTab('open')}
          />
          <StatCard
            density="compact"
            label={t('stats.exchangeOrWarranty')}
            value={summary.approvedExchangeCount + summary.warrantyRepairCount}
            active={tab === 'decided'}
            onClick={() => setTab('decided')}
          />
          <StatCard
            density="compact"
            label={t('stats.refundPending')}
            value={summary.approvedRefundPendingCount}
            hint={t('stats.refundManualHint')}
          />
          <StatCard
            density="compact"
            label={t('stats.skuSpikes')}
            value={summary.spikeCount}
          />
        </StatStrip>
      )}

      {activeSpikes.length > 0 && (
        <Alert variant="destructive" data-testid="order-returns-spike-banner">
          <AlertTitle>{t('spikeBannerTitle')}</AlertTitle>
          <AlertDescription>
            <ul className="mt-1 list-disc space-y-0.5 pl-5 text-xs">
              {activeSpikes.map((spike, idx) => (
                <li key={spike.stockItemId ?? `${spike.label}-${idx}`}>
                  {t('spikeBannerItem', {
                    label: spike.label,
                    count: String(spike.claimCount30d),
                    open: String(spike.openCount),
                  })}
                </li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <Tabs value={tab} onValueChange={(v) => setTab(v as ReturnTab)}>
          <TabsList>
            <TabsTrigger value="open" className={PHONE_TARGET}>
              {t('tabs.open')}
            </TabsTrigger>
            <TabsTrigger value="decided" className={PHONE_TARGET}>
              {t('tabs.decided')}
            </TabsTrigger>
            <TabsTrigger value="closed" className={PHONE_TARGET}>
              {t('tabs.closed')}
            </TabsTrigger>
            <TabsTrigger value="all" className={PHONE_TARGET}>
              {t('tabs.all')}
            </TabsTrigger>
          </TabsList>
        </Tabs>

        <div className="flex items-center gap-2">
          <Label htmlFor="order-returns-type-filter" className="text-xs text-muted-foreground">
            {t('typeFilterLabel')}
          </Label>
          <NativeSelect
            id="order-returns-type-filter"
            value={claimType}
            onChange={(e) => setClaimType(e.target.value as ClaimTypeFilter)}
          >
            <NativeSelectOption value="all">{t('typeFilterAll')}</NativeSelectOption>
            <NativeSelectOption value="return">{t('claimType.return')}</NativeSelectOption>
            <NativeSelectOption value="exchange">{t('claimType.exchange')}</NativeSelectOption>
            <NativeSelectOption value="warranty">{t('claimType.warranty')}</NativeSelectOption>
          </NativeSelect>
        </div>
      </div>

      {listQuery.isLoading ? (
        <TableSkeleton />
      ) : listQuery.isError ? (
        <LoadError error={listQuery.error} refetch={() => void listQuery.refetch()} isFetching={listQuery.isFetching} />
      ) : items.length === 0 ? (
        <Empty title={t('emptyTitle')} hint={t('emptyBody')} />
      ) : (
        <div className="space-y-3">
          {items.map((item) => (
            <ClaimRowCard
              key={item.id}
              item={item}
              orgSlug={slug}
              canEdit={canEdit}
              locale={locale === 'en' ? 'en' : 'vi'}
              onChanged={handleChanged}
            />
          ))}
          {listQuery.hasNextPage && (
            <div className="flex justify-center pt-2">
              <Button
                type="button"
                variant="outline"
                className={PHONE_TARGET}
                loading={listQuery.isFetchingNextPage}
                onClick={() => void listQuery.fetchNextPage()}
              >
                {t('loadMore')}
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
