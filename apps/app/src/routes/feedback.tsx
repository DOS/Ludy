// SPDX-License-Identifier: AGPL-3.0-only
// CRM CSAT Recovery Queue & Verified Testimonials Moderation workspace (/$slug/feedback, #12508, Wave G4).
// - Works 100% with AI off: view CSAT KPIs, triage 1-3 star recovery alerts, approve/hide 4-5 star public testimonials,
//   and revoke pending CSAT links.
// - Optional AI coworkers (human approves everything; ZERO coworker chat drawers or "Hỏi Dy"/"Hỏi Uy" buttons):
//   - Dy drafts grounded R2 apology/recovery replies for 1-3 star feedback via AiActionButton (crm).
//   - Uy drafts Social quote posts from owner-approved 4-5 star testimonials via AiActionButton (social).
import { useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  FEEDBACK_RECOVERY_NOTE_MAX,
  type FeedbackItem,
  type FeedbackRecoveryDraftOutput,
  type TestimonialSocialDraftOutput,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { Tabs, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { Textarea } from '@ludy/ui/components/textarea';
import { AiActionButton } from '../components/ai-action-button.tsx';
import { Empty, ErrorText, LoadError, PageHeader, ScreenTitle, TableSkeleton } from '../components/ui.tsx';
import { useFormat, useLocaleSetting } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { copyTextToClipboard } from '../lib/sign-hash.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

type FeedbackTab = 'recovery' | 'moderation' | 'approved' | 'all' | 'pending_links';

function starsText(rating: number): string {
  return `${'★'.repeat(rating)}${'☆'.repeat(5 - rating)}`;
}

function FeedbackRowCard({
  item,
  orgSlug,
  canModerate,
  locale,
  onChanged,
}: {
  item: FeedbackItem;
  orgSlug: string;
  canModerate: boolean;
  locale: 'vi' | 'en';
  onChanged: () => void;
}) {
  const t = useTranslations('feedback');
  const f = useFormat();

  const [noteOpen, setNoteOpen] = useState(false);
  const [recoveryNote, setRecoveryNote] = useState(item.recoveryNote ?? '');
  const [recoveryDraft, setRecoveryDraft] = useState<FeedbackRecoveryDraftOutput | null>(null);
  const [editedRecoveryText, setEditedRecoveryText] = useState('');
  const [socialDraft, setSocialDraft] = useState<TestimonialSocialDraftOutput | null>(null);
  const [editedSocialText, setEditedSocialText] = useState('');

  const moderateMutation = useMutation({
    mutationFn: (status: 'approved' | 'hidden') =>
      client.crm.feedback.moderate({ feedbackId: item.id, status }),
    onSuccess: (_res, status) => {
      toast(status === 'approved' ? t('toastApproved') : t('toastHidden'), 'success');
      onChanged();
    },
  });

  const resolveMutation = useMutation({
    mutationFn: (reopen: boolean) =>
      client.crm.feedback.recoveryResolve({
        feedbackId: item.id,
        recoveryNote: recoveryNote.trim() || null,
        reopen,
      }),
    onSuccess: (_res, reopen) => {
      setNoteOpen(false);
      toast(reopen ? t('toastReopened') : t('toastResolved'), 'success');
      onChanged();
    },
  });

  const revokeMutation = useMutation({
    mutationFn: () => client.crm.feedback.linkRevoke({ feedbackId: item.id }),
    onSuccess: () => {
      toast(t('toastRevoked'), 'success');
      onChanged();
    },
  });

  const recoveryDraftMutation = useMutation({
    mutationFn: () => client.crm.feedback.draftRecovery({ feedbackId: item.id, locale }),
    onSuccess: (res) => {
      setRecoveryDraft(res);
      setEditedRecoveryText(res.replyDraft ?? '');
    },
  });

  const socialDraftMutation = useMutation({
    mutationFn: () => client.crm.feedback.draftSocialQuote({ feedbackId: item.id, locale }),
    onSuccess: (res) => {
      setSocialDraft(res);
      const tagLine = res.hashtags.length > 0 ? `\n\n${res.hashtags.map((tag) => `#${tag}`).join(' ')}` : '';
      setEditedSocialText(`${res.caption ?? ''}${tagLine}`.trim());
    },
  });

  const handleCopy = async (text: string) => {
    const ok = await copyTextToClipboard(text);
    toast(ok ? t('copied') : t('copyFailed'), ok ? 'success' : 'error');
  };

  const isLow = item.rating !== null && item.rating <= 3;
  const isConsentedHigh = item.rating !== null && item.rating >= 4 && item.publicConsent;
  const isApprovedTestimonial = isConsentedHigh && item.moderationStatus === 'approved' && !item.erasedAt;
  const isPendingLink = item.submittedAt === null && !item.revokedAt && !item.erasedAt;
  const actionError =
    moderateMutation.error ??
    resolveMutation.error ??
    revokeMutation.error ??
    recoveryDraftMutation.error ??
    socialDraftMutation.error;

  return (
    <Card className="block space-y-3 p-4" data-testid={`feedback-item-${item.id}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            {item.rating !== null ? (
              <span
                className={`text-base font-semibold tracking-wider ${isLow ? 'text-destructive' : 'text-warning'}`}
                aria-label={t('starsAria', { count: String(item.rating) })}
              >
                {starsText(item.rating)}
              </span>
            ) : (
              <Badge variant="outline">{t('statusPendingLink')}</Badge>
            )}
            <Badge variant="secondary">{t(`sourceKind.${item.sourceKind}`)}</Badge>
            {item.sourceLabel && (
              <span className="text-sm font-medium text-foreground">{item.sourceLabel}</span>
            )}
            {item.recoveryStatus === 'open' && (
              <Badge variant="destructive">{t('recoveryOpenBadge')}</Badge>
            )}
            {item.recoveryStatus === 'resolved' && (
              <Badge variant="success">{t('recoveryResolvedBadge')}</Badge>
            )}
            {isConsentedHigh && (
              <Badge
                variant={
                  item.moderationStatus === 'approved'
                    ? 'success'
                    : item.moderationStatus === 'hidden'
                      ? 'outline'
                      : 'warning'
                }
              >
                {t(`moderationStatus.${item.moderationStatus}`)}
              </Badge>
            )}
            {item.revokedAt && <Badge variant="outline">{t('revokedBadge')}</Badge>}
          </div>
          <p className="text-xs text-muted-foreground">
            {item.partyName ? (
              <Link
                to="/$slug/contacts/$contactId"
                params={{ slug: orgSlug, contactId: item.partyId }}
                className="font-medium text-foreground hover:underline"
              >
                {item.partyName}
              </Link>
            ) : (
              <span>{t('anonymousCustomer')}</span>
            )}
            {item.displayName ? ` · ${t('publicName', { name: item.displayName })}` : ''}
            {item.submittedAt
              ? ` · ${f.dateTime(item.submittedAt)}`
              : ` · ${t('linkCreatedAt', { date: f.dateTime(item.createdAt) })}`}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {isLow && item.recoveryStatus === 'open' && (
            <>
              <AiActionButton
                type="button"
                size="sm"
                variant="outline"
                aiModule="crm"
                className={PHONE_TARGET}
                loading={recoveryDraftMutation.isPending}
                onClick={() => recoveryDraftMutation.mutate()}
                data-testid={`feedback-dy-draft-${item.id}`}
              >
                {t('dyDraftButton')}
              </AiActionButton>
              <Button
                type="button"
                size="sm"
                variant="default"
                className={PHONE_TARGET}
                onClick={() => setNoteOpen((v) => !v)}
                data-testid={`feedback-resolve-open-${item.id}`}
              >
                {t('markResolved')}
              </Button>
            </>
          )}
          {isLow && item.recoveryStatus === 'resolved' && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              loading={resolveMutation.isPending}
              onClick={() => resolveMutation.mutate(true)}
            >
              {t('reopenRecovery')}
            </Button>
          )}
          {isConsentedHigh && canModerate && (
            <>
              {item.moderationStatus !== 'approved' && (
                <Button
                  type="button"
                  size="sm"
                  variant="default"
                  className={PHONE_TARGET}
                  loading={moderateMutation.isPending}
                  onClick={() => moderateMutation.mutate('approved')}
                  data-testid={`feedback-approve-${item.id}`}
                >
                  {t('approveTestimonial')}
                </Button>
              )}
              {item.moderationStatus !== 'hidden' && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  loading={moderateMutation.isPending}
                  onClick={() => moderateMutation.mutate('hidden')}
                  data-testid={`feedback-hide-${item.id}`}
                >
                  {t('hideTestimonial')}
                </Button>
              )}
            </>
          )}
          {canModerate && isApprovedTestimonial && (
            <AiActionButton
              type="button"
              size="sm"
              variant="outline"
              aiModule="social"
              className={PHONE_TARGET}
              loading={socialDraftMutation.isPending}
              onClick={() => socialDraftMutation.mutate()}
              data-testid={`feedback-uy-quote-${item.id}`}
            >
              {t('uyQuoteButton')}
            </AiActionButton>
          )}
          {isPendingLink && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              loading={revokeMutation.isPending}
              onClick={() => revokeMutation.mutate()}
            >
              {t('revokeLink')}
            </Button>
          )}
        </div>
      </div>

      {item.comment && (
        <p className="whitespace-pre-line rounded-lg border border-border bg-muted/20 p-3 text-sm text-foreground">
          {item.comment}
        </p>
      )}

      {item.recoveryNote && (
        <p className="text-xs text-muted-foreground">
          <span className="font-medium text-foreground">{t('recoveryNoteLabel')}: </span>
          {item.recoveryNote}
        </p>
      )}

      {noteOpen && (
        <div className="space-y-2 rounded-lg border border-border bg-muted/20 p-3">
          <Label htmlFor={`recovery-note-${item.id}`}>{t('recoveryNoteInputLabel')}</Label>
          <Input
            id={`recovery-note-${item.id}`}
            maxLength={FEEDBACK_RECOVERY_NOTE_MAX}
            placeholder={t('recoveryNotePlaceholder')}
            value={recoveryNote}
            onChange={(e) => setRecoveryNote(e.target.value)}
          />
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              className={PHONE_TARGET}
              loading={resolveMutation.isPending}
              onClick={() => resolveMutation.mutate(false)}
              data-testid={`feedback-resolve-confirm-${item.id}`}
            >
              {t('confirmResolved')}
            </Button>
            <Button type="button" size="sm" variant="ghost" className={PHONE_TARGET} onClick={() => setNoteOpen(false)}>
              {t('cancel')}
            </Button>
          </div>
        </div>
      )}

      {recoveryDraft && (
        <div className="space-y-2.5 rounded-lg border border-border bg-muted/30 p-3.5" data-testid={`feedback-dy-panel-${item.id}`}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs font-semibold text-foreground">
              {recoveryDraft.tainted
                ? t('dyDraftTitle')
                : t('dyFallbackTitle')}
            </p>
            <Badge variant="outline">{t(`aiState.${recoveryDraft.ai}`)}</Badge>
          </div>
          <Alert>
            <AlertTitle>{t('humanApprovalTitle')}</AlertTitle>
            <AlertDescription>{t('dyApprovalHint')}</AlertDescription>
          </Alert>
          <Textarea
            rows={4}
            value={editedRecoveryText}
            onChange={(e) => setEditedRecoveryText(e.target.value)}
            aria-label={t('dyDraftTextareaAria')}
          />
          {recoveryDraft.checklist.length > 0 && (
            <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
              {recoveryDraft.checklist.map((step, idx) => (
                <li key={idx}>{step}</li>
              ))}
            </ul>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              onClick={() => void handleCopy(editedRecoveryText)}
            >
              {t('copyDraft')}
            </Button>
            {recoveryDraft.conversationId && (
              <Link
                to="/$slug/social/inbox"
                params={{ slug: orgSlug }}
                search={{ c: recoveryDraft.conversationId }}
                className="inline-flex min-h-11 items-center text-xs font-medium text-primary hover:underline"
              >
                {t('openInbox')}
              </Link>
            )}
          </div>
        </div>
      )}

      {socialDraft && (
        <div className="space-y-2.5 rounded-lg border border-border bg-muted/30 p-3.5" data-testid={`feedback-uy-panel-${item.id}`}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs font-semibold text-foreground">
              {socialDraft.tainted
                ? t('uyQuoteTitle')
                : t('uyFallbackTitle')}
            </p>
            <Badge variant="outline">{t(`aiState.${socialDraft.ai}`)}</Badge>
          </div>
          {socialDraft.headline && (
            <p className="text-sm font-medium text-foreground">{socialDraft.headline}</p>
          )}
          <Textarea
            rows={4}
            value={editedSocialText}
            onChange={(e) => setEditedSocialText(e.target.value)}
            aria-label={t('uyQuoteTextareaAria')}
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              onClick={() => void handleCopy(editedSocialText)}
            >
              {t('copyDraft')}
            </Button>
            <Link
              to="/$slug/social/new"
              params={{ slug: orgSlug }}
              className="inline-flex min-h-11 items-center text-xs font-medium text-primary hover:underline"
            >
              {t('openSocialComposer')}
            </Link>
          </div>
        </div>
      )}

      {actionError && <ErrorText>{errorMessage(actionError)}</ErrorText>}
    </Card>
  );
}

export function FeedbackPage() {
  const { slug } = useParams({ strict: false }) as { slug: string };
  const t = useTranslations('feedback');
  const f = useFormat();
  const { locale } = useLocaleSetting();
  const [tab, setTab] = useState<FeedbackTab>('recovery');
  const [createOpen, setCreateOpen] = useState(false);
  const [createKind, setCreateKind] = useState<'order' | 'booking'>('order');
  const [selectedSourceId, setSelectedSourceId] = useState('');
  const [createdUrl, setCreatedUrl] = useState<string | null>(null);

  const meQuery = useQuery(orpc.me.get.queryOptions());
  const role = meQuery.data?.orgs.find((o) => o.slug === slug)?.role ?? 'viewer';
  const canModerate = role === 'owner' || role === 'admin';
  const canCreateLink = role === 'owner' || role === 'admin' || role === 'member';

  const listQuery = useInfiniteQuery(
    orpc.crm.feedback.list.infiniteOptions({
      input: (offset: number) => ({ view: tab, limit: 50, offset }),
      initialPageParam: 0,
      getNextPageParam: (lastPage, allPages) =>
        lastPage.hasMore ? allPages.reduce((sum, page) => sum + page.items.length, 0) : undefined,
    }),
  );

  const ordersQuery = useInfiniteQuery({
    ...orpc.crm.salesOrders.list.infiniteOptions({
      input: (cursor: { createdAt: string; id: string } | undefined) => ({
        status: 'confirmed',
        limit: 50,
        ...(cursor ? { cursor } : {}),
      }),
      initialPageParam: undefined as { createdAt: string; id: string } | undefined,
      getNextPageParam: (lastPage) => lastPage.next ?? undefined,
    }),
    enabled: createOpen && canCreateLink && createKind === 'order',
  });

  const bookingsQuery = useQuery({
    ...orpc.crm.bookings.list.queryOptions({
      input: { scope: canModerate ? 'org' : 'mine', period: 'past' },
    }),
    enabled: createOpen && canCreateLink && createKind === 'booking',
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: orpc.crm.feedback.key() });
  };

  const createLinkMutation = useMutation({
    mutationFn: (input: { sourceKind: 'order' | 'booking'; sourceId: string }) =>
      client.crm.feedback.linkCreate(input),
    onSuccess: (res) => {
      const origin = typeof window !== 'undefined' ? window.location.origin : '';
      setCreatedUrl(`${origin}${res.path}`);
      invalidate();
    },
  });

  const handleCopyCreatedUrl = async () => {
    if (!createdUrl) return;
    const ok = await copyTextToClipboard(createdUrl);
    toast(ok ? t('copied') : t('copyFailed'), ok ? 'success' : 'error');
  };

  const orderOptions = useMemo(() => {
    const seen = new Set<string>();
    const out: NonNullable<typeof ordersQuery.data>['pages'][number]['items'] = [];
    for (const page of ordersQuery.data?.pages ?? []) {
      for (const order of page.items) {
        if (seen.has(order.id)) continue;
        seen.add(order.id);
        out.push(order);
      }
    }
    return out;
  }, [ordersQuery.data]);
  const bookingOptions = (bookingsQuery.data ?? []).filter((b) => b.status !== 'cancelled');
  const activeSourceId =
    createKind === 'order'
      ? orderOptions.some((o) => o.id === selectedSourceId)
        ? selectedSourceId
        : (orderOptions[0]?.id ?? '')
      : bookingOptions.some((b) => b.id === selectedSourceId)
        ? selectedSourceId
        : (bookingOptions[0]?.id ?? '');

  const summary = listQuery.data?.pages[0]?.summary;
  const items = useMemo(() => {
    const seen = new Set<string>();
    const out: FeedbackItem[] = [];
    for (const page of listQuery.data?.pages ?? []) {
      for (const item of page.items) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        out.push(item);
      }
    }
    return out;
  }, [listQuery.data]);

  return (
    <div className="space-y-5" data-testid="feedback-workspace-page">
      <ScreenTitle name={t('pageTitle')} />
      <PageHeader
        title={t('pageTitle')}
        subtitle={t('subtitle')}
        actions={
          canCreateLink ? (
            <Button
              type="button"
              size="sm"
              variant={createOpen ? 'outline' : 'default'}
              className={PHONE_TARGET}
              onClick={() => {
                setCreateOpen((v) => !v);
                setCreatedUrl(null);
              }}
              data-testid="feedback-create-link-toggle"
            >
              {t('createLinkButton')}
            </Button>
          ) : undefined
        }
      />

      {createOpen && canCreateLink && (
        <Card className="block space-y-3 p-4" data-testid="feedback-create-link-panel">
          <div className="space-y-1">
            <h2 className="text-sm font-semibold text-foreground">{t('createLinkTitle')}</h2>
            <p className="text-xs text-muted-foreground">{t('createLinkHint')}</p>
          </div>
          <div className="grid gap-3 md:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="feedback-create-kind">{t('createLinkSourceKind')}</Label>
              <NativeSelect
                id="feedback-create-kind"
                className={PHONE_TARGET}
                value={createKind}
                onChange={(e) => {
                  setCreateKind(e.target.value as 'order' | 'booking');
                  setSelectedSourceId('');
                  setCreatedUrl(null);
                }}
              >
                <NativeSelectOption value="order">{t('sourceKind.order')}</NativeSelectOption>
                <NativeSelectOption value="booking">{t('sourceKind.booking')}</NativeSelectOption>
              </NativeSelect>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="feedback-create-source">
                {createKind === 'order' ? t('createLinkSelectOrder') : t('createLinkSelectBooking')}
              </Label>
              {createKind === 'order' ? (
                orderOptions.length === 0 ? (
                  <p className="text-xs text-muted-foreground pt-2">
                    {ordersQuery.isPending ? '…' : t('createLinkNoOrders')}
                  </p>
                ) : (
                  <div className="space-y-2">
                    <NativeSelect
                      id="feedback-create-source"
                      className={PHONE_TARGET}
                      value={activeSourceId}
                      onChange={(e) => {
                        setSelectedSourceId(e.target.value);
                        setCreatedUrl(null);
                      }}
                    >
                      {orderOptions.map((o) => (
                        <NativeSelectOption key={o.id} value={o.id}>
                          {o.number}
                          {o.buyerName ? ` · ${o.buyerName}` : ''}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                    {ordersQuery.hasNextPage && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className={PHONE_TARGET}
                        loading={ordersQuery.isFetchingNextPage}
                        onClick={() => void ordersQuery.fetchNextPage()}
                      >
                        {t('loadMore')}
                      </Button>
                    )}
                  </div>
                )
              ) : bookingOptions.length === 0 ? (
                <p className="text-xs text-muted-foreground pt-2">
                  {bookingsQuery.isPending ? '…' : t('createLinkNoBookings')}
                </p>
              ) : (
                <NativeSelect
                  id="feedback-create-source"
                  className={PHONE_TARGET}
                  value={activeSourceId}
                  onChange={(e) => {
                    setSelectedSourceId(e.target.value);
                    setCreatedUrl(null);
                  }}
                >
                  {bookingOptions.map((b) => (
                    <NativeSelectOption key={b.id} value={b.id}>
                      {b.eventType.title} · {b.visitor.name} ({f.date(b.startsAt)})
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              )}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              className={PHONE_TARGET}
              disabled={!activeSourceId}
              loading={createLinkMutation.isPending}
              onClick={() => {
                if (!activeSourceId) return;
                createLinkMutation.mutate({ sourceKind: createKind, sourceId: activeSourceId });
              }}
              data-testid="feedback-create-link-submit"
            >
              {t('createLinkSubmit')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className={PHONE_TARGET}
              onClick={() => setCreateOpen(false)}
            >
              {t('cancel')}
            </Button>
          </div>
          {createLinkMutation.error && <ErrorText>{errorMessage(createLinkMutation.error)}</ErrorText>}
          {createdUrl && (
            <div className="space-y-1.5 rounded-lg border border-border bg-muted/20 p-3">
              <Label htmlFor="feedback-created-url">{t('createLinkReady')}</Label>
              <div className="flex flex-wrap gap-2">
                <Input
                  id="feedback-created-url"
                  readOnly
                  value={createdUrl}
                  className="min-w-0 flex-1 font-mono text-xs"
                />
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  onClick={() => void handleCopyCreatedUrl()}
                  data-testid="feedback-create-link-copy"
                >
                  {t('createLinkCopy')}
                </Button>
              </div>
            </div>
          )}
        </Card>
      )}

      {summary && (
        <StatStrip columns={4}>
          <StatCard
            label={t('kpiAvgRating')}
            value={summary.averageRating !== null ? `${summary.averageRating.toFixed(1)} ★` : '-'}
          />
          <StatCard
            label={t('kpiOpenRecovery')}
            value={f.number(summary.openRecoveryCount)}
          />
          <StatCard
            label={t('kpiPendingModeration')}
            value={f.number(summary.pendingModerationCount)}
          />
          <StatCard
            label={t('kpiApproved')}
            value={f.number(summary.approvedTestimonialCount)}
          />
        </StatStrip>
      )}

      <Tabs value={tab} onValueChange={(v) => setTab(v as FeedbackTab)}>
        <TabsList variant="line" className="w-full justify-start overflow-x-auto border-b border-border">
          <TabsTrigger value="recovery" className="flex-none px-3 max-md:min-h-11">
            {t('tabRecovery')}
          </TabsTrigger>
          <TabsTrigger value="moderation" className="flex-none px-3 max-md:min-h-11">
            {t('tabModeration')}
          </TabsTrigger>
          <TabsTrigger value="approved" className="flex-none px-3 max-md:min-h-11">
            {t('tabApproved')}
          </TabsTrigger>
          <TabsTrigger value="all" className="flex-none px-3 max-md:min-h-11">
            {t('tabAll')}
          </TabsTrigger>
          <TabsTrigger value="pending_links" className="flex-none px-3 max-md:min-h-11">
            {t('tabPendingLinks')}
          </TabsTrigger>
        </TabsList>
      </Tabs>

      {!canModerate && (tab === 'moderation' || tab === 'approved') && (
        <p className="text-xs text-muted-foreground">{t('moderateOwnersOnly')}</p>
      )}

      {listQuery.isPending ? (
        <TableSkeleton columns={3} rows={4} />
      ) : listQuery.error ? (
        <LoadError error={listQuery.error} refetch={listQuery.refetch} isFetching={listQuery.isFetching} />
      ) : items.length === 0 ? (
        <Empty title={t(`empty.${tab}.title`)} hint={t(`empty.${tab}.body`)} />
      ) : (
        <div className="space-y-3">
          {items.map((item) => (
            <FeedbackRowCard
              key={item.id}
              item={item}
              orgSlug={slug}
              canModerate={canModerate}
              locale={locale === 'en' ? 'en' : 'vi'}
              onChanged={invalidate}
            />
          ))}
          {listQuery.hasNextPage && (
            <div className="flex justify-center pt-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                loading={listQuery.isFetchingNextPage}
                onClick={() => void listQuery.fetchNextPage()}
                data-testid="feedback-load-more"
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
