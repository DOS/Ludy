// SPDX-License-Identifier: AGPL-3.0-only
// Social Listening & Review Alerts screen (#9894 Slice 2):
// KPI summary bar, URL-synced filters, tainted mention/review feed, human triage detail sheet,
// optional on-demand AI triage/reply draft (never auto-sends, works 100% with AI off, zero coworker chat UI),
// CRM contact linking & follow-up task creation, and BYO Webhook/RSS/Owned/MCP source management.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  SOCIAL_LISTENING_ITEM_STATUSES,
  SOCIAL_LISTENING_SENTIMENTS,
  type SocialListeningAiState,
  type SocialListeningItem,
  type SocialListeningItemStatus,
  type SocialListeningSentiment,
  type SocialListeningTrendRange,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@ludy/ui/components/sheet';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { CoworkerAttribution, ProposalSurface } from '../components/proposal-surface.tsx';
import { SocialListeningDigestCard } from '../components/social-listening-digest-card.tsx';
import { SocialListeningSourcesPanel } from '../components/social-listening-sources-panel.tsx';
import { SocialListeningTrends } from '../components/social-listening-trends.tsx';
import { Empty, ErrorText, ListSkeleton, LoadError, Notice, PageCanvas, PageHeader } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getConfig } from '../lib/auth.ts';
import { useCoworkerNames } from '../lib/coworker-names.ts';
import {
  isUrgentOrNegativeListeningItem,
  parseSocialListeningSearch,
  safeExternalUrl,
  type SocialListeningSearch,
  type SocialListeningTab,
} from '../lib/social-listening.ts';

function StarIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cn('size-3 shrink-0', className)}>
      <polygon points="12 2.5 14.9 8.4 21.4 9.3 16.7 13.9 17.8 20.4 12 17.3 6.2 20.4 7.3 13.9 2.6 9.3 9.1 8.4 12 2.5" />
    </svg>
  );
}

function ExternalLinkIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cn('size-3.5 shrink-0', className)}>
      <path d="M15 3h6v6" />
      <path d="M10 14 21 3" />
      <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
    </svg>
  );
}

function CopyIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cn('size-3.5 shrink-0', className)}>
      <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
      <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
    </svg>
  );
}

function CheckIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cn('size-3.5 shrink-0', className)}>
      <path d="M20 6 9 17l-5-5" />
    </svg>
  );
}

function sentimentVariant(sentiment: SocialListeningSentiment): 'destructive' | 'warning' | 'success' | 'secondary' | 'outline' {
  switch (sentiment) {
    case 'urgent_complaint':
      return 'destructive';
    case 'negative':
      return 'warning';
    case 'positive':
      return 'success';
    case 'neutral':
      return 'secondary';
    default:
      return 'outline';
  }
}

function statusVariant(status: SocialListeningItemStatus): 'brand' | 'secondary' | 'success' | 'outline' {
  switch (status) {
    case 'open':
      return 'brand';
    case 'acknowledged':
      return 'secondary';
    case 'resolved':
      return 'success';
    default:
      return 'outline';
  }
}

function invalidateListening() {
  void queryClient.invalidateQueries({ queryKey: orpc.social.listening.key() });
}

function RatingBadge({ rating, label }: { rating: number; label: string }) {
  return (
    <Badge variant={rating <= 2 ? 'destructive' : rating >= 4 ? 'success' : 'secondary'} aria-label={label}>
      <StarIcon />
      <span>{rating}/5</span>
    </Badge>
  );
}

function ListeningDetailSheet({
  slug,
  item,
  canWrite,
  aiEnabled,
  onClose,
  onUpdated,
}: {
  slug: string;
  item: SocialListeningItem | null;
  canWrite: boolean;
  aiEnabled: boolean;
  onClose: () => void;
  onUpdated: (next: SocialListeningItem) => void;
}) {
  const t = useTranslations('social.listening');
  const tSurface = useTranslations('proposalSurface');
  const tCommon = useTranslations('common');
  const f = useFormat();
  const marketingName = useCoworkerNames().marketing;

  const [sentiment, setSentiment] = useState<SocialListeningSentiment>(item?.sentiment ?? 'unclassified');
  const [triageNote, setTriageNote] = useState(item?.triageNote ?? '');
  const [partyId, setPartyId] = useState(item?.partyId ?? '');
  const [taskTitle, setTaskTitle] = useState('');
  const [aiStateNotice, setAiStateNotice] = useState<SocialListeningAiState | null>(null);
  const [copiedReply, setCopiedReply] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setSentiment(item?.sentiment ?? 'unclassified');
    setTriageNote(item?.triageNote ?? '');
    setPartyId(item?.partyId ?? '');
    setTaskTitle('');
    setAiStateNotice(null);
    setCopiedReply(false);
  }, [item?.id, item?.sentiment, item?.triageNote, item?.partyId]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const partiesQuery = useQuery({
    ...orpc.parties.list.queryOptions({ input: { all: true } }),
    enabled: item !== null && canWrite,
  });

  const triageMutation = useMutation({
    mutationFn: (nextStatus?: SocialListeningItemStatus) => {
      if (!item) throw new Error('No item selected');
      return client.social.listening.items.triage({
        id: item.id,
        ...(nextStatus ? { status: nextStatus } : {}),
        sentiment,
        triageNote: triageNote.trim() || null,
      });
    },
    onSuccess: (res) => {
      invalidateListening();
      onUpdated(res.item);
    },
  });

  const triageAiMutation = useMutation({
    mutationFn: () => {
      if (!item) throw new Error('No item selected');
      return client.social.listening.items.triageAi({ id: item.id });
    },
    onSuccess: (res) => {
      setAiStateNotice(res.state === 'ok' ? null : res.state);
      invalidateListening();
      onUpdated(res.item);
    },
  });

  const linkPartyMutation = useMutation({
    mutationFn: (nextPartyId: string | null) => {
      if (!item) throw new Error('No item selected');
      return client.social.listening.items.linkParty({ id: item.id, partyId: nextPartyId });
    },
    onSuccess: (res) => {
      invalidateListening();
      onUpdated(res.item);
    },
  });

  const followupTaskMutation = useMutation({
    mutationFn: () => {
      if (!item) throw new Error('No item selected');
      const customTitle = taskTitle.trim();
      return client.social.listening.items.createFollowupTask({
        id: item.id,
        ...(customTitle ? { title: customTitle } : {}),
      });
    },
    onSuccess: (res) => {
      invalidateListening();
      onUpdated(res.item);
      setTaskTitle('');
    },
  });

  const handleCopyReply = async (draft: string) => {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(draft);
        setCopiedReply(true);
        if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => {
          setCopiedReply(false);
          copyTimerRef.current = null;
        }, 2000);
      }
    } catch {
      // Clipboard unavailable in insecure contexts.
    }
  };

  const safeUrl = safeExternalUrl(item?.externalUrl);
  const actionError =
    triageMutation.error ?? triageAiMutation.error ?? linkPartyMutation.error ?? followupTaskMutation.error;

  return (
    <Sheet open={item !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <SheetContent closeLabel={tCommon('close')} className="sm:max-w-xl" data-testid="listening-detail-sheet">
        {item && (
          <>
            <SheetHeader>
              <SheetTitle>{item.title || item.sourceLabel}</SheetTitle>
              <SheetDescription>
                {item.platform} · {t(`itemKinds.${item.itemKind}`)} · {f.dateTime(item.publishedAt)}
              </SheetDescription>
            </SheetHeader>
            <SheetBody className="space-y-5">
              {/* Status, sentiment & tainted external content indicator */}
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant={sentimentVariant(item.sentiment)}>{t(`sentiments.${item.sentiment}`)}</Badge>
                <Badge variant={statusVariant(item.status)}>{t(`statuses.${item.status}`)}</Badge>
                {item.rating !== null && (
                  <RatingBadge rating={item.rating} label={t('ratingAria', { rating: item.rating })} />
                )}
                <Badge variant="outline">{t('detail.taintedBadge')}</Badge>
              </div>

              {(item.authorName || item.authorHandle) && (
                <p className="text-xs text-muted-foreground">
                  {t('detail.author')}:{' '}
                  <span className="font-medium text-foreground">
                    {item.authorName ?? ''}
                    {item.authorHandle ? ` (${item.authorHandle})` : ''}
                  </span>
                </p>
              )}

              {/* Plain-text tainted content: never rendered as HTML */}
              <div
                className="rounded-lg border border-border bg-muted/40 p-3.5 text-sm whitespace-pre-wrap break-words text-foreground"
                data-testid="listening-detail-body"
              >
                {item.body}
              </div>

              {item.matchedKeywords.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-xs text-muted-foreground">{t('detail.matchedKeywords')}:</span>
                  {item.matchedKeywords.map((kw) => (
                    <Badge key={kw} variant="secondary">
                      {kw}
                    </Badge>
                  ))}
                </div>
              )}

              {/* 1-click response draft, external link & owned Inbox conversation link */}
              <div className="flex flex-wrap gap-2">
                {canWrite && (
                  <Link
                    to="/$slug/social/new"
                    params={{ slug }}
                    search={{ listening: item.id }}
                    className={cn(buttonVariants({ variant: 'default', size: 'sm' }), 'max-md:min-h-11')}
                    data-testid="listening-detail-draft-response"
                  >
                    {t('actions.draftResponse')}
                  </Link>
                )}
                {safeUrl && (
                  <a
                    href={safeUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'max-md:min-h-11')}
                  >
                    <ExternalLinkIcon className="mr-1.5" />
                    {t('detail.openExternal')}
                  </a>
                )}
                {item.conversationId && (
                  <Link
                    to="/$slug/social/inbox"
                    params={{ slug }}
                    search={{ c: item.conversationId }}
                    className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'max-md:min-h-11')}
                    data-testid="listening-detail-inbox-link"
                  >
                    <NavIcon name="comments" className="mr-1.5 size-3.5" />
                    {t('detail.openInbox')}
                  </Link>
                )}
              </div>

              {/* Manual AI triage & draft reply (works strictly on-demand; core UI works 100% with AI off) */}
              {(aiEnabled || item.aiReason || item.aiReplyDraft || item.aiSuggestCrmFollowup) && (
                <Card className="block space-y-3 p-4" data-testid="listening-ai-card">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="space-y-0.5">
                      <h3 className="text-sm font-semibold text-foreground">
                        {t('ai.heading', { marketing: marketingName })}
                      </h3>
                      <p className="text-xs text-muted-foreground">{t('ai.advisoryHint')}</p>
                    </div>
                    {aiEnabled && canWrite && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="max-md:min-h-11"
                        disabled={triageAiMutation.isPending}
                        data-testid="listening-triage-ai-button"
                        onClick={() => triageAiMutation.mutate()}
                      >
                        <NavIcon name="appAi" className="mr-1.5 size-3.5" />
                        {triageAiMutation.isPending
                          ? t('ai.running', { marketing: marketingName })
                          : t('ai.runButton', { marketing: marketingName })}
                      </Button>
                    )}
                  </div>

                  {aiStateNotice && (
                    <Notice>{t(`ai.states.${aiStateNotice}`)}</Notice>
                  )}

                  <div role="status" aria-live="polite" aria-atomic="false">
                    {(item.aiReason || item.aiReplyDraft || item.aiSuggestCrmFollowup) && (
                      <ProposalSurface proposed className="space-y-3 p-3.5" data-testid="listening-detail-ai-proposal">
                        <CoworkerAttribution
                          coworker="marketing"
                          badgeLabel={tSurface('draftLabels.suggestedBy', { name: marketingName })}
                          badgeVariant="proposal"
                          source={t('ai.advisoryHint')}
                          tag="ai"
                        />

                        {item.aiReason && (
                          <div className="space-y-1">
                            <p className="text-xs font-medium text-muted-foreground">{t('ai.reasonLabel')}</p>
                            <p className="text-sm text-foreground" data-testid="listening-ai-reason">
                              {item.aiReason}
                            </p>
                          </div>
                        )}

                        {item.aiSuggestCrmFollowup && (
                          <Badge variant="proposal" data-testid="listening-ai-crm-badge">
                            {t('ai.suggestCrmFollowup')}
                          </Badge>
                        )}

                        {item.aiReplyDraft && (
                          <div className="space-y-2">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <p className="text-xs font-medium text-muted-foreground">{t('ai.replyDraftLabel')}</p>
                              <div className="flex flex-wrap items-center gap-1.5">
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  className="max-md:min-h-11"
                                  onClick={() => void handleCopyReply(item.aiReplyDraft ?? '')}
                                >
                                  {copiedReply ? <CheckIcon className="mr-1.5" /> : <CopyIcon className="mr-1.5" />}
                                  {copiedReply ? t('copied') : t('copy')}
                                </Button>
                                {canWrite && (
                                  <Link
                                    to="/$slug/social/new"
                                    params={{ slug }}
                                    search={{ listening: item.id }}
                                    className={cn(buttonVariants({ variant: 'default', size: 'sm' }), 'max-md:min-h-11')}
                                    data-testid="listening-detail-use-ai-draft"
                                  >
                                    {t('ai.useInPostDraft')}
                                  </Link>
                                )}
                              </div>
                            </div>
                            <p
                              className="rounded-lg border border-border bg-background p-3 text-sm whitespace-pre-wrap break-words text-foreground"
                              data-testid="listening-ai-reply-draft"
                            >
                              {item.aiReplyDraft}
                            </p>
                          </div>
                        )}
                      </ProposalSurface>
                    )}
                  </div>
                </Card>
              )}

              {/* Human triage controls */}
              {canWrite && (
                <div className="space-y-3 border-t border-border pt-4">
                  <h3 className="text-sm font-semibold text-foreground">{t('detail.triageHeading')}</h3>
                  <div className="space-y-1.5">
                    <Label htmlFor="listening-triage-sentiment">{t('detail.sentimentLabel')}</Label>
                    <NativeSelect
                      id="listening-triage-sentiment"
                      value={sentiment}
                      className="w-full"
                      disabled={triageMutation.isPending}
                      onChange={(e) => setSentiment(e.target.value as SocialListeningSentiment)}
                    >
                      {SOCIAL_LISTENING_SENTIMENTS.map((s) => (
                        <NativeSelectOption key={s} value={s}>
                          {t(`sentiments.${s}`)}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </div>

                  <div className="space-y-1.5">
                    <Label htmlFor="listening-triage-note">{t('detail.noteLabel')}</Label>
                    <Textarea
                      id="listening-triage-note"
                      rows={3}
                      value={triageNote}
                      maxLength={2000}
                      placeholder={t('detail.notePlaceholder')}
                      disabled={triageMutation.isPending}
                      onChange={(e) => setTriageNote(e.target.value)}
                    />
                  </div>

                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant={item.status === 'acknowledged' ? 'secondary' : 'outline'}
                      className="max-md:min-h-11"
                      disabled={triageMutation.isPending}
                      data-testid="listening-action-acknowledge"
                      onClick={() => triageMutation.mutate('acknowledged')}
                    >
                      {t('actions.acknowledge')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant={item.status === 'resolved' ? 'default' : 'outline'}
                      className="max-md:min-h-11"
                      disabled={triageMutation.isPending}
                      data-testid="listening-action-resolve"
                      onClick={() => triageMutation.mutate('resolved')}
                    >
                      {t('actions.resolve')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="max-md:min-h-11"
                      disabled={triageMutation.isPending}
                      data-testid="listening-action-dismiss"
                      onClick={() => triageMutation.mutate('dismissed')}
                    >
                      {t('actions.dismiss')}
                    </Button>
                    {item.status !== 'open' && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="max-md:min-h-11"
                        disabled={triageMutation.isPending}
                        onClick={() => triageMutation.mutate('open')}
                      >
                        {t('actions.reopen')}
                      </Button>
                    )}
                  </div>
                </div>
              )}

              {/* CRM contact link & human-confirmed follow-up task */}
              {canWrite && (
                <div className="space-y-4 border-t border-border pt-4">
                  <div className="space-y-2">
                    <Label htmlFor="listening-party-select">{t('crm.linkPartyLabel')}</Label>
                    <div className="flex flex-wrap items-center gap-2">
                      <NativeSelect
                        id="listening-party-select"
                        value={partyId}
                        className="min-w-48 flex-1"
                        disabled={linkPartyMutation.isPending || partiesQuery.isLoading}
                        onChange={(e) => setPartyId(e.target.value)}
                      >
                        <NativeSelectOption value="">{t('crm.noParty')}</NativeSelectOption>
                        {(partiesQuery.data ?? []).map((p) => (
                          <NativeSelectOption key={p.id} value={p.id}>
                            {p.name}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="max-md:min-h-11"
                        disabled={linkPartyMutation.isPending || (partyId || null) === item.partyId}
                        data-testid="listening-link-party-save"
                        onClick={() => linkPartyMutation.mutate(partyId || null)}
                      >
                        {t('save')}
                      </Button>
                    </div>
                  </div>

                  <div className="space-y-2">
                    <Label htmlFor="listening-followup-title">{t('crm.followupLabel')}</Label>
                    {item.taskId ? (
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge variant="success">{t('crm.taskCreated')}</Badge>
                        <Link
                          to="/$slug/tasks/$id"
                          params={{ slug, id: item.taskId }}
                          className="text-sm font-medium text-link hover:underline"
                          data-testid="listening-followup-task-link"
                        >
                          {t('crm.openTask')}
                        </Link>
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-center gap-2">
                        <Input
                          id="listening-followup-title"
                          value={taskTitle}
                          onChange={(e) => setTaskTitle(e.target.value)}
                          placeholder={t('crm.followupPlaceholder')}
                          maxLength={240}
                          className="min-w-48 flex-1"
                          disabled={followupTaskMutation.isPending}
                        />
                        <Button
                          type="button"
                          size="sm"
                          className="max-md:min-h-11"
                          disabled={followupTaskMutation.isPending}
                          data-testid="listening-create-followup"
                          onClick={() => followupTaskMutation.mutate()}
                        >
                          {t('crm.createFollowupButton')}
                        </Button>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {actionError && <ErrorText>{errorMessage(actionError)}</ErrorText>}
            </SheetBody>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}

export function SocialListeningPage() {
  const { slug } = useParams({ strict: false }) as { slug: string };
  const rawSearch = useSearch({ strict: false }) as Record<string, unknown>;
  const search = parseSocialListeningSearch(rawSearch);
  const navigate = useNavigate();
  const t = useTranslations('social.listening');
  const f = useFormat();
  const aiEnabled = getConfig().aiEnabled === true;

  const me = useQuery(orpc.me.get.queryOptions());
  const role = me.data?.orgs.find((o) => o.slug === slug)?.role;
  const canManage = role === 'owner' || role === 'admin';
  const canWrite = role === 'owner' || role === 'admin' || role === 'member';

  const activeTab: SocialListeningTab = search.tab ?? 'items';
  const statusFilter: SocialListeningItemStatus | 'all' = search.status ?? 'open';
  const [trendRange, setTrendRange] = useState<SocialListeningTrendRange>('30d');
  const [queryText, setQueryText] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [selectedItem, setSelectedItem] = useState<SocialListeningItem | null>(null);
  const [inspectError, setInspectError] = useState<unknown>(null);

  useEffect(() => {
    const trimmed = queryText.trim();
    if (trimmed === debouncedQuery) return;
    const timer = setTimeout(() => setDebouncedQuery(trimmed), 250);
    return () => clearTimeout(timer);
  }, [queryText, debouncedQuery]);

  const handleSelectKeyword = (keyword: string) => {
    const next = queryText.trim().toLowerCase() === keyword.trim().toLowerCase() ? '' : keyword;
    setQueryText(next);
    setDebouncedQuery(next.trim());
  };

  const updateSearch = (patch: Partial<SocialListeningSearch>) => {
    const next: SocialListeningSearch = {
      ...search,
      ...patch,
    };
    void navigate({
      to: '/$slug/social/listening',
      params: { slug },
      search: {
        ...(next.sentiment ? { sentiment: next.sentiment } : {}),
        ...(next.status ? { status: next.status } : {}),
        ...(next.sourceId ? { sourceId: next.sourceId } : {}),
        ...(next.tab && next.tab !== 'items' ? { tab: next.tab } : {}),
      },
      replace: true,
    });
  };

  const summaryQuery = useQuery(orpc.social.listening.items.summary.queryOptions({ input: {} }));
  const sourcesQuery = useQuery(orpc.social.listening.sources.list.queryOptions({ input: {} }));
  const digestQuery = useQuery({
    ...orpc.social.listening.digest.weekly.queryOptions({
      input: search.sourceId ? { sourceId: search.sourceId } : {},
    }),
    enabled: activeTab === 'items',
  });
  const trendsQuery = useQuery({
    ...orpc.social.listening.items.trends.queryOptions({
      input: {
        range: trendRange,
        ...(search.sourceId ? { sourceId: search.sourceId } : {}),
      },
    }),
    enabled: activeTab === 'items',
  });

  const itemsQuery = useQuery(
    orpc.social.listening.items.list.queryOptions({
      input: {
        ...(statusFilter !== 'all' ? { status: statusFilter } : {}),
        ...(search.sentiment ? { sentiment: search.sentiment } : {}),
        ...(search.sourceId ? { sourceId: search.sourceId } : {}),
        ...(debouncedQuery ? { query: debouncedQuery } : {}),
        limit: 50,
      },
    }),
  );

  const sources = sourcesQuery.data?.sources ?? [];
  const activeSourceCount = sources.filter((s) => s.enabled && !s.paused).length;
  const items = itemsQuery.data?.items ?? [];

  const inspectSeqRef = useRef(0);
  useEffect(() => {
    return () => {
      inspectSeqRef.current += 1;
    };
  }, []);

  const handleInspectUrgentItem = async (itemId: string) => {
    const seq = ++inspectSeqRef.current;
    setInspectError(null);
    const loaded = items.find((entry) => entry.id === itemId);
    if (loaded) {
      setSelectedItem(loaded);
      return;
    }
    try {
      const res = await client.social.listening.items.get({ id: itemId });
      if (inspectSeqRef.current !== seq) return;
      setSelectedItem(res.item);
    } catch (err) {
      if (inspectSeqRef.current !== seq) return;
      setInspectError(err);
    }
  };

  return (
    <PageCanvas>
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant={activeTab === 'items' ? 'secondary' : 'outline'}
              className="max-md:min-h-11"
              aria-pressed={activeTab === 'items'}
              data-testid="listening-tab-items"
              onClick={() => updateSearch({ tab: 'items' })}
            >
              {t('tabs.items')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant={activeTab === 'sources' ? 'secondary' : 'outline'}
              className="max-md:min-h-11"
              aria-pressed={activeTab === 'sources'}
              data-testid="listening-tab-sources"
              onClick={() => updateSearch({ tab: 'sources' })}
            >
              {t('tabs.sources', { count: sources.length })}
            </Button>
            <Link
              to="/$slug/social"
              params={{ slug }}
              className="inline-flex h-9 items-center px-2.5 text-sm text-muted-foreground hover:text-foreground max-md:min-h-11"
            >
              {t('back')}
            </Link>
          </div>
        }
      />

      {/* KPI summary strip */}
      <StatStrip columns={4} data-testid="listening-kpi-strip">
        <StatCard
          label={t('kpi.open')}
          value={summaryQuery.data?.openCount ?? 0}
          active={activeTab === 'items' && statusFilter === 'open' && !search.sentiment}
          onClick={() => updateSearch({ tab: 'items', status: 'open', sentiment: undefined })}
        />
        <StatCard
          label={t('kpi.urgent')}
          value={summaryQuery.data?.urgentCount ?? 0}
          deltaTone={(summaryQuery.data?.urgentCount ?? 0) > 0 ? 'negative' : 'neutral'}
          active={activeTab === 'items' && search.sentiment === 'urgent_complaint'}
          onClick={() => updateSearch({ tab: 'items', status: 'open', sentiment: 'urgent_complaint' })}
        />
        <StatCard
          label={t('kpi.negative24h')}
          value={summaryQuery.data?.negative24h ?? 0}
          active={activeTab === 'items' && search.sentiment === 'negative'}
          onClick={() => updateSearch({ tab: 'items', sentiment: 'negative' })}
        />
        <StatCard
          label={t('kpi.activeSources')}
          value={activeSourceCount}
          active={activeTab === 'sources'}
          onClick={() => updateSearch({ tab: 'sources' })}
        />
      </StatStrip>

      {activeTab === 'sources' ? (
        sourcesQuery.isLoading ? (
          <ListSkeleton rows={3} />
        ) : sourcesQuery.error ? (
          <LoadError error={sourcesQuery.error} refetch={sourcesQuery.refetch} isFetching={sourcesQuery.isFetching} />
        ) : (
          <SocialListeningSourcesPanel sources={sources} canManage={canManage} />
        )
      ) : (
        <div className="space-y-4">
          {/* Weekly sentiment & review digest card (100% deterministic, 1-click copy, Monday email settings link) */}
          <SocialListeningDigestCard
            slug={slug}
            digest={digestQuery.data}
            isLoading={digestQuery.isLoading}
            error={digestQuery.error}
            isFetching={digestQuery.isFetching}
            onRetry={() => {
              void digestQuery.refetch();
            }}
            onInspectItem={(itemId) => {
              void handleInspectUrgentItem(itemId);
            }}
            onSelectKeyword={handleSelectKeyword}
            activeKeyword={debouncedQuery}
          />
          {inspectError ? <ErrorText>{errorMessage(inspectError)}</ErrorText> : null}

          {/* Sentiment trends, average star rating, clickable top keywords & platform breakdown */}
          <SocialListeningTrends
            range={trendRange}
            onRangeChange={setTrendRange}
            activeKeyword={debouncedQuery}
            onSelectKeyword={handleSelectKeyword}
            trends={trendsQuery.data}
            isLoading={trendsQuery.isLoading}
            error={trendsQuery.error}
            onRetry={() => { void trendsQuery.refetch(); }}
            isFetching={trendsQuery.isFetching}
          />

          {/* Filter bar */}
          <Card className="block p-3">
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div className="space-y-1">
                <Label htmlFor="listening-filter-sentiment">{t('filters.sentiment')}</Label>
                <NativeSelect
                  id="listening-filter-sentiment"
                  value={search.sentiment ?? 'all'}
                  className="w-full"
                  onChange={(e) => {
                    const val = e.target.value;
                    updateSearch({ sentiment: val === 'all' ? undefined : (val as SocialListeningSentiment) });
                  }}
                >
                  <NativeSelectOption value="all">{t('filters.allSentiments')}</NativeSelectOption>
                  {SOCIAL_LISTENING_SENTIMENTS.map((s) => (
                    <NativeSelectOption key={s} value={s}>
                      {t(`sentiments.${s}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>

              <div className="space-y-1">
                <Label htmlFor="listening-filter-status">{t('filters.status')}</Label>
                <NativeSelect
                  id="listening-filter-status"
                  value={statusFilter}
                  className="w-full"
                  onChange={(e) => {
                    const val = e.target.value as SocialListeningItemStatus | 'all';
                    updateSearch({ status: val });
                  }}
                >
                  <NativeSelectOption value="all">{t('filters.allStatuses')}</NativeSelectOption>
                  {SOCIAL_LISTENING_ITEM_STATUSES.map((st) => (
                    <NativeSelectOption key={st} value={st}>
                      {t(`statuses.${st}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>

              <div className="space-y-1">
                <Label htmlFor="listening-filter-source">{t('filters.source')}</Label>
                <NativeSelect
                  id="listening-filter-source"
                  value={search.sourceId ?? ''}
                  className="w-full"
                  onChange={(e) => updateSearch({ sourceId: e.target.value || undefined })}
                >
                  <NativeSelectOption value="">{t('filters.allSources')}</NativeSelectOption>
                  {sources.map((src) => (
                    <NativeSelectOption key={src.id} value={src.id}>
                      {src.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>

              <div className="space-y-1">
                <Label htmlFor="listening-filter-query">{t('filters.search')}</Label>
                <Input
                  id="listening-filter-query"
                  type="search"
                  value={queryText}
                  onChange={(e) => setQueryText(e.target.value)}
                  placeholder={t('filters.searchPlaceholder')}
                  maxLength={120}
                />
              </div>
            </div>
          </Card>

          {/* Feed list */}
          {itemsQuery.isLoading ? (
            <ListSkeleton rows={4} />
          ) : itemsQuery.error ? (
            <LoadError error={itemsQuery.error} refetch={itemsQuery.refetch} isFetching={itemsQuery.isFetching} />
          ) : items.length === 0 ? (
            <Empty
              title={t('emptyTitle')}
              hint={sources.length === 0 ? t('emptyNoSourcesHint') : t('emptyFilteredHint')}
              action={
                sources.length === 0 && canManage ? (
                  <Button type="button" size="sm" className="max-md:min-h-11" onClick={() => updateSearch({ tab: 'sources' })}>
                    {t('sources.add')}
                  </Button>
                ) : undefined
              }
            />
          ) : (
            <div className="grid gap-3" data-testid="listening-items-list">
              {items.map((item) => {
                const safeUrl = safeExternalUrl(item.externalUrl);
                return (
                  <Card key={item.id} className="block space-y-2.5 p-4" data-testid="listening-item-card">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant={sentimentVariant(item.sentiment)}>{t(`sentiments.${item.sentiment}`)}</Badge>
                        <Badge variant={statusVariant(item.status)}>{t(`statuses.${item.status}`)}</Badge>
                        <Badge variant="outline">{item.platform}</Badge>
                        <Badge variant="outline">{t(`itemKinds.${item.itemKind}`)}</Badge>
                        {item.rating !== null && (
                          <RatingBadge rating={item.rating} label={t('ratingAria', { rating: item.rating })} />
                        )}
                      </div>
                      <span className="text-xs text-subtle-foreground">{f.dateTime(item.publishedAt)}</span>
                    </div>

                    <div className="space-y-1">
                      {item.title && <h3 className="text-sm font-semibold text-foreground">{item.title}</h3>}
                      <p className="line-clamp-3 text-sm whitespace-pre-wrap break-words text-foreground">{item.body}</p>
                      <p className="text-xs text-muted-foreground">
                        {item.sourceLabel}
                        {item.authorName ? ` · ${item.authorName}` : ''}
                        {item.authorHandle ? ` (${item.authorHandle})` : ''}
                      </p>
                    </div>

                    {item.matchedKeywords.length > 0 && (
                      <div className="flex flex-wrap gap-1">
                        {item.matchedKeywords.map((kw) => (
                          <Badge key={kw} variant="secondary">
                            {kw}
                          </Badge>
                        ))}
                      </div>
                    )}

                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      {canWrite && isUrgentOrNegativeListeningItem(item) && (
                        <Link
                          to="/$slug/social/new"
                          params={{ slug }}
                          search={{ listening: item.id }}
                          className={cn(buttonVariants({ variant: 'default', size: 'sm' }), 'max-md:min-h-11')}
                          data-testid={`listening-draft-response-${item.id}`}
                        >
                          {t('actions.draftResponse')}
                        </Link>
                      )}
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="max-md:min-h-11"
                        data-testid={`listening-open-item-${item.id}`}
                        onClick={() => setSelectedItem(item)}
                      >
                        {t('actions.inspect')}
                      </Button>
                      {item.conversationId && (
                        <Link
                          to="/$slug/social/inbox"
                          params={{ slug }}
                          search={{ c: item.conversationId }}
                          className={cn(buttonVariants({ variant: 'ghost', size: 'sm' }), 'max-md:min-h-11')}
                          data-testid={`listening-inbox-link-${item.id}`}
                        >
                          <NavIcon name="comments" className="mr-1.5 size-3.5" />
                          {t('detail.openInbox')}
                        </Link>
                      )}
                      {safeUrl && (
                        <a
                          href={safeUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className={cn(buttonVariants({ variant: 'ghost', size: 'sm' }), 'max-md:min-h-11')}
                        >
                          <ExternalLinkIcon className="mr-1.5" />
                          {t('detail.openExternal')}
                        </a>
                      )}
                    </div>
                  </Card>
                );
              })}
            </div>
          )}
        </div>
      )}

      <ListeningDetailSheet
        slug={slug}
        item={selectedItem}
        canWrite={canWrite}
        aiEnabled={aiEnabled}
        onClose={() => {
          inspectSeqRef.current += 1;
          setSelectedItem(null);
        }}
        onUpdated={(next) => setSelectedItem(next)}
      />
    </PageCanvas>
  );
}
