// SPDX-License-Identifier: AGPL-3.0-only
// Dy AI CSKH & Sales Slice 1 (#13371, docs/plan/dy-cskh-sales-automation.md):
// 1. DyTriageBadge: automatic safe internal lead intent + fit score (0-100) badge in the Inbox header
//    with a compact rationale/tags popover (Owner Decision A2: internal write only; zero outbound sends).
// 2. DyHelpReplyCard: org-scoped Help Center RAG cited reply draft above the Inbox reply composer with
//    1-tap add-to-reply (human explicitly clicks Send) + deterministic AI-off quick-add links.
// 3. HotLeadBadge: the hot buying leads marked on the rows of the conversation list (#13721).
// Strict coworker boundary (DESIGN.md 1.1): zero "Hỏi Dy" chatbot buttons or separate chat drawers.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  DY_HOT_LEADS_BATCH_MAX,
  DY_HOT_LEAD_INTENTS,
  type ConversationDetail,
  type ConversationIntent,
  type ConversationSummary,
  type DyConversationTriage,
  type DyHelpCitation,
  type DyHelpReplyDraftResult,
  type DyHotLead,
  type DyTriageIntent,
  type DyTriageTier,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@ludy/ui/components/popover';
import { cn } from '@ludy/ui/lib/utils';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { TOUCH_BUTTON } from '../lib/conversation-touch.ts';
import { formatHelpArticleInboxSnippet, publicHelpArticleUrl } from '../lib/help-center-public.ts';
import { installedModules } from '../lib/org-modules.ts';
import { toast } from '../lib/toast.ts';
import { activeOrg, activeOrgEpoch, isSameOrgEpoch } from './conversation-drafts.tsx';
import { CoworkerAttribution, ProposalSurface } from './proposal-surface.tsx';
import { ErrorText } from './ui.tsx';

function isDyConversationTriage(value: unknown): value is DyConversationTriage {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.intent === 'string' &&
    typeof v.score === 'number' &&
    typeof v.tier === 'string' &&
    typeof v.source === 'string' &&
    Array.isArray(v.tags)
  );
}

function isDyHelpReplyDraftResult(value: unknown): value is DyHelpReplyDraftResult {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    'draft' in v &&
    (v.draft === null || typeof v.draft === 'string') &&
    Array.isArray(v.citations) &&
    Array.isArray(v.matchedArticles) &&
    typeof v.portalEnabled === 'boolean' &&
    typeof v.orgSlug === 'string'
  );
}

function badgeVariantForTriage(
  intent: DyTriageIntent,
  tier: DyTriageTier,
): 'destructive' | 'brand' | 'warning' | 'outline' {
  if (intent === 'complaint') return 'destructive';
  if (tier === 'hot') return 'brand';
  if (tier === 'warm') return 'warning';
  return 'outline';
}

/**
 * Formats a verified Dy Help Center reply draft with optional canonical citation URLs
 * ready to add to the Inbox reply composer for human review and explicit Send.
 */
export function formatDyHelpReplyInsert(args: {
  draft: string;
  citations: readonly DyHelpCitation[];
  portalEnabled: boolean;
  orgSlug: string;
  origin: string;
  locale: 'vi' | 'en';
}): string {
  const body = args.draft.trim();
  if (!args.portalEnabled || args.citations.length === 0 || !args.orgSlug) {
    return body;
  }
  const heading = args.locale === 'en' ? 'Reference:' : 'Tham khảo thêm:';
  const lines = args.citations.map((c) => {
    const url = publicHelpArticleUrl(args.origin, args.orgSlug, c.slug);
    return `- ${c.title}: ${url}`;
  });
  return `${body}\n\n${heading}\n${lines.join('\n')}`;
}

export const HOT_LEADS_KEY = [['crm', 'dyCskh', 'hotLeads']] as const;
/** Rows of a list that are read for hot leads: four pages, in at most four calls. */
export const HOT_LEAD_ROWS_MAX = 200;
const HOT_LEADS_STALE_MS = 60_000;
const NO_HOT_LEADS: ReadonlyMap<string, DyHotLead> = new Map();

/** The rows that can be a lead to chase: with a message, not resolved, and not labelled by a person as something else. */
export function hotLeadCandidates(items: readonly ConversationSummary[]): ConversationSummary[] {
  return items
    .filter((c) => c.lastSeq > 0 && c.status !== 'resolved' && (c.intent == null || c.intent === 'order_or_price'))
    .slice(0, HOT_LEAD_ROWS_MAX);
}

/**
 * The hot buying leads among the rows of a conversation list (#13721), read together and again only when a row gets a new
 * message. No model call and no write. If the read fails the list simply has no marks.
 */
export function useHotLeads(items: readonly ConversationSummary[], enabled: boolean): ReadonlyMap<string, DyHotLead> {
  const orgSlug = activeOrg();
  const crmInstalled = Boolean(installedModules()?.includes('crm'));
  const dyClient = (client as { crm?: { dyCskh?: Partial<typeof client.crm.dyCskh> } }).crm?.dyCskh;
  const read = dyClient?.hotLeads;
  const candidates = hotLeadCandidates(items);
  const rowsKey = candidates.map((c) => `${c.id}:${c.lastSeq}`).join(',');
  const result = useQuery({
    queryKey: [...HOT_LEADS_KEY, orgSlug, rowsKey],
    queryFn: async () => {
      if (!read) return [];
      const ids = candidates.map((c) => c.id);
      const batches: string[][] = [];
      for (let i = 0; i < ids.length; i += DY_HOT_LEADS_BATCH_MAX) batches.push(ids.slice(i, i + DY_HOT_LEADS_BATCH_MAX));
      const answers = await Promise.all(batches.map((conversationIds) => read({ conversationIds })));
      return answers.flatMap((answer) => answer.leads);
    },
    enabled:
      enabled &&
      typeof read === 'function' &&
      candidates.length > 0 &&
      Boolean(orgSlug) &&
      crmInstalled,
    // The marks stay while the list is read again for a new message in the same org.
    placeholderData: (previous: DyHotLead[] | undefined, previousQuery) =>
      previousQuery?.queryKey[1] === orgSlug ? previous : undefined,
    // `conversation_stream_hint_update()` does not currently emit hints for `dy_triage`-only updates,
    // so keep a short staleTime and refresh on focus / visible interval alongside stream invalidation.
    staleTime: HOT_LEADS_STALE_MS,
    refetchInterval: enabled ? HOT_LEADS_STALE_MS : false,
    retry: false,
    refetchOnWindowFocus: enabled,
  });
  if (!crmInstalled || !orgSlug) return NO_HOT_LEADS;
  const leads: unknown = result.data;
  if (!Array.isArray(leads) || leads.length === 0) return NO_HOT_LEADS;
  const shown = new Set(candidates.map((c) => c.id));
  return new Map((leads as DyHotLead[]).filter((lead) => shown.has(lead.conversationId)).map((lead) => [lead.conversationId, lead]));
}

const hasMatchingRowVersion = (queryKey: readonly unknown[], conversationId: string, lastSeq: number): boolean => {
  const rowsKey = queryKey[2];
  if (typeof rowsKey !== 'string' || !rowsKey) return false;
  return rowsKey.split(',').includes(`${conversationId}:${lastSeq}`);
};

/** The leads of a list after one thread got a new score: that thread's mark is set or dropped, the rest stay. */
export function withTriagedLead(leads: DyHotLead[] | undefined, conversationId: string, triage: DyConversationTriage): DyHotLead[] | undefined {
  if (!leads) return leads;
  const others = leads.filter((lead) => lead.conversationId !== conversationId);
  const intent = DY_HOT_LEAD_INTENTS.find((candidate) => candidate === triage.intent);
  return triage.tier === 'hot' && intent ? [...others, { conversationId, intent, score: triage.score }] : others;
}

// The score the open thread shows is shown in the list at once (a teammate may have saved it since), without reading the whole list again.
// Only lists containing the exact `(conversationId, lastSeq)` version are updated so a stale in-flight score cannot overwrite newer messages.
const showTriageInList = (
  orgSlug: string | null | undefined,
  orgEpoch: number | undefined,
  conversationId: string,
  triage: DyConversationTriage,
): void => {
  if (!orgSlug || !isSameOrgEpoch(orgSlug, orgEpoch)) return;
  queryClient.setQueriesData<DyHotLead[]>(
    {
      queryKey: [...HOT_LEADS_KEY, orgSlug],
      predicate: (query) => hasMatchingRowVersion(query.queryKey, conversationId, triage.lastSeq),
    },
    (leads) => withTriagedLead(leads, conversationId, triage),
  );
};

/**
 * Whether a row shows the mark beside the AI coworker's suggested intent: a suggestion that read the words as a complaint,
 * an invoice request or spam knows more than the signal rules, so the row then shows the suggestion alone.
 */
export const hotLeadFits = (suggested: ConversationIntent | null): boolean =>
  suggested === null || suggested === 'order_or_price' || suggested === 'question';

/** The mark of a hot lead on a row of the list: the same colour as the score in the thread's header. */
export function HotLeadBadge({ lead }: { lead: DyHotLead }) {
  const t = useTranslations('conversations.dyCskh.triage');
  return (
    <Badge variant="brand" className="shrink-0" data-testid="conversation-hot-lead">
      {t('hotLead')}
      <span className="sr-only">
        {': '}
        {t(`intent.${lead.intent}`)}, {lead.score}/100
      </span>
    </Badge>
  );
}

export function DyTriageBadge({
  conversation,
  canWrite,
  paused = false,
}: {
  conversation: ConversationSummary;
  canWrite: boolean;
  paused?: boolean;
}) {
  const t = useTranslations('conversations.dyCskh');
  const uiLocale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';
  const crmInstalled = Boolean(installedModules()?.includes('crm'));
  const orgSlug = activeOrg();
  const threadKey = `${orgSlug ?? ''}:${conversation.id}:${conversation.lastSeq}`;
  const [staleThreadKeys, setStaleThreadKeys] = useState<ReadonlySet<string>>(() => new Set());
  const markStale = (key: string) =>
    setStaleThreadKeys((prev) => {
      if (prev.has(key)) return prev;
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  const clearStale = (key: string) =>
    setStaleThreadKeys((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
  const dyClient = (client as { crm?: { dyCskh?: typeof client.crm.dyCskh } }).crm?.dyCskh;
  const hasApi = Boolean(dyClient?.triageConversation && dyClient?.triageGet);
  const enabled = crmInstalled && hasApi && Boolean(orgSlug) && !paused && conversation.lastSeq > 0;

  const triageQuery = useQuery({
    queryKey: ['crm', 'dyCskh', 'triage', orgSlug, conversation.id, conversation.lastSeq, canWrite ? uiLocale : 'read'],
    queryFn: async () => {
      if (!dyClient) return null;
      if (canWrite) {
        const expectedOrg = orgSlug;
        const expectedEpoch = activeOrgEpoch();
        const expectedThreadKey = threadKey;
        const res = await dyClient.triageConversation({
          conversationId: conversation.id,
          locale: uiLocale,
        });
        if (res.persisted || res.ai === 'cached') {
          if (isSameOrgEpoch(expectedOrg, expectedEpoch)) {
            clearStale(expectedThreadKey);
          }
          showTriageInList(expectedOrg, expectedEpoch, conversation.id, res.triage);
          return res.triage;
        }
        if (expectedOrg && isSameOrgEpoch(expectedOrg, expectedEpoch)) {
          markStale(expectedThreadKey);
          void queryClient.invalidateQueries({ queryKey: [...HOT_LEADS_KEY, expectedOrg] });
        }
        return null;
      }
      const res = await dyClient.triageGet({ conversationId: conversation.id });
      return res.triage;
    },
    enabled,
    staleTime: (query) => (canWrite && query.state.data == null ? 0 : 10 * 60_000),
    retry: false,
    refetchOnWindowFocus: false,
  });

  const refresh = useMutation({
    mutationFn: async () => {
      if (!dyClient) throw new Error('crm.dyCskh client unavailable');
      return dyClient.triageConversation({
        conversationId: conversation.id,
        locale: uiLocale,
        force: true,
      });
    },
    onMutate: () => {
      const org = activeOrg();
      return {
        org,
        orgEpoch: activeOrgEpoch(),
        threadKey,
        triageKey: ['crm', 'dyCskh', 'triage', org, conversation.id, conversation.lastSeq, uiLocale] as const,
      };
    },
    onSuccess: (res, _vars, context) => {
      if (!context || !isSameOrgEpoch(context.org, context.orgEpoch)) return;
      if (!res.persisted) {
        markStale(context.threadKey);
        if (context.org) {
          queryClient.setQueryData(context.triageKey, null);
          void queryClient.invalidateQueries({ queryKey: [...HOT_LEADS_KEY, context.org] });
        }
        toast(t('triage.staleNotice'), 'error');
        return;
      }
      clearStale(context.threadKey);
      queryClient.setQueryData(context.triageKey, res.triage);
      showTriageInList(context.org, context.orgEpoch, conversation.id, res.triage);
      toast(t('triage.refreshed'), 'success');
    },
  });

  const triage = isDyConversationTriage(triageQuery.data) ? triageQuery.data : null;
  if (!crmInstalled) return null;
  if (!triage) {
    if (canWrite && staleThreadKeys.has(threadKey)) {
      return (
        <div className="inline-flex flex-col items-start gap-1">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className={cn('h-7 text-xs', TOUCH_BUTTON)}
            loading={refresh.isPending}
            data-testid="conversation-dy-triage-retry"
            onClick={() => refresh.mutate()}
          >
            {t('triage.refresh')}
            <span className="sr-only"> ({t('triage.staleNotice')})</span>
          </Button>
          {refresh.error && <ErrorText>{errorMessage(refresh.error)}</ErrorText>}
        </div>
      );
    }
    return null;
  }

  const variant = badgeVariantForTriage(triage.intent, triage.tier);
  const intentLabel = t(`triage.intent.${triage.intent}`);
  const tierLabel = t(`triage.tier.${triage.tier}`);

  return (
    <Popover>
      <PopoverTrigger
        render={
          <button
            type="button"
            className={cn(
              'inline-flex items-center gap-1 rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
              TOUCH_BUTTON,
            )}
            data-testid="conversation-dy-triage-badge"
          />
        }
      >
        <span className="sr-only">{t('triage.title')}: </span>
        <Badge variant={variant} className="gap-1.5 px-2.5 py-0.5 tabular-nums">
          <span>{intentLabel}</span>
          <span aria-hidden="true">·</span>
          <span>{t('triage.scoreChip', { score: String(triage.score), tier: tierLabel })}</span>
        </Badge>
      </PopoverTrigger>
      <PopoverContent align="start" side="bottom" className="w-80 space-y-2.5 p-3" data-testid="conversation-dy-triage-popover">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <PopoverTitle className="text-xs font-semibold text-foreground">{t('triage.title')}</PopoverTitle>
            <p className="text-xs text-muted-foreground">
              {triage.source === 'ai' ? t('triage.sourceAi') : t('triage.sourceDeterministic')}
            </p>
          </div>
          <Badge variant={variant} className="shrink-0 tabular-nums">
            {triage.score}/100 · {tierLabel}
          </Badge>
        </div>

        <div className="space-y-1">
          <p className="text-xs font-medium text-foreground">
            {t('triage.intentHeading')}: <span className="font-semibold">{intentLabel}</span>
          </p>
          {triage.rationale && (
            <p className="text-xs leading-relaxed text-muted-foreground" data-testid="conversation-dy-triage-rationale">
              {triage.rationale}
            </p>
          )}
        </div>

        {triage.tags.length > 0 && (
          <div className="flex flex-wrap gap-1" data-testid="conversation-dy-triage-tags">
            {triage.tags.map((tag) => (
              <Badge key={tag} variant="outline" className="text-xs font-normal">
                {t(`triage.tag.${tag}`)}
              </Badge>
            ))}
          </div>
        )}

        <p className="rounded-md border border-border bg-muted/40 px-2 py-1.5 text-xs text-muted-foreground">
          {t('triage.internalOnlyNote')}
        </p>

        {canWrite && (
          <div className="flex items-center justify-end">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className={cn('h-7 text-xs', TOUCH_BUTTON)}
              loading={refresh.isPending}
              data-testid="conversation-dy-triage-refresh"
              onClick={() => refresh.mutate()}
            >
              {t('triage.refresh')}
            </Button>
          </div>
        )}
        {refresh.error && <ErrorText>{errorMessage(refresh.error)}</ErrorText>}
      </PopoverContent>
    </Popover>
  );
}

export function DyHelpReplyCard({
  detail,
  paused = false,
  onInsert,
}: {
  detail: ConversationDetail;
  paused?: boolean;
  onInsert: (text: string) => boolean;
}) {
  const t = useTranslations('conversations.dyCskh');
  const uiLocale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);

  const crmInstalled = Boolean(installedModules()?.includes('crm'));
  const latestInboundSeq = detail.messages.reduce(
    (max, msg) => (msg.direction === 'in' && !msg.removed && msg.seq > max ? msg.seq : max),
    0,
  );
  const latestHumanOutboundSeq = detail.messages.reduce(
    (max, msg) =>
      msg.direction === 'out' &&
      !msg.removed &&
      !msg.isAutoReply &&
      (msg.sendState == null || msg.sendState === 'sent') &&
      msg.seq > max
        ? msg.seq
        : max,
    0,
  );
  const hasPendingCustomerMessage = latestInboundSeq > latestHumanOutboundSeq;
  const currentKey = `${detail.conversation.id}:${latestInboundSeq}`;

  const dyHelpDraft = (orpc as { crm?: { dyCskh?: typeof orpc.crm.dyCskh } }).crm?.dyCskh?.helpReplyDraft;
  const queryOptions =
    typeof dyHelpDraft?.queryOptions === 'function'
      ? dyHelpDraft.queryOptions({
          input: {
            conversationId: detail.conversation.id,
            locale: uiLocale,
          },
        })
      : {
          queryKey: ['crm', 'dyCskh', 'helpReplyDraft', detail.conversation.id, uiLocale] as const,
          queryFn: async () => null as DyHelpReplyDraftResult | null,
        };

  const ragQuery = useQuery({
    ...queryOptions,
    queryKey: [...queryOptions.queryKey, latestInboundSeq],
    enabled:
      crmInstalled &&
      typeof dyHelpDraft?.queryOptions === 'function' &&
      !paused &&
      detail.reply.allowed &&
      hasPendingCustomerMessage &&
      dismissedKey !== currentKey,
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });

  const data = isDyHelpReplyDraftResult(ragQuery.data) ? ragQuery.data : null;
  if (
    !crmInstalled ||
    !hasPendingCustomerMessage ||
    dismissedKey === currentKey ||
    !data ||
    (data.draft === null && data.matchedArticles.length === 0)
  ) {
    return null;
  }

  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const hasAiDraft = data.draft !== null && data.citations.length > 0;

  const handleInsertDraft = () => {
    if (!data.draft) return;
    const text = formatDyHelpReplyInsert({
      draft: data.draft,
      citations: data.citations,
      portalEnabled: data.portalEnabled,
      orgSlug: data.orgSlug,
      origin,
      locale: uiLocale,
    });
    if (onInsert(text)) {
      toast(t('helpDraft.inserted'), 'success');
    }
  };

  const handleInsertArticle = (article: DyHelpCitation) => {
    const snippet = data.portalEnabled && data.orgSlug
      ? formatHelpArticleInboxSnippet(article.title, publicHelpArticleUrl(origin, data.orgSlug, article.slug))
      : article.summary
        ? `${article.title}: ${article.summary}`
        : article.title;
    if (onInsert(snippet)) {
      toast(t('helpDraft.articleInserted'), 'success');
    }
  };

  return (
    <div className="border-b border-border/50 bg-muted/20 px-3 py-2">
      <ProposalSurface
        as="section"
        proposed={hasAiDraft}
        className="space-y-2 rounded-xl p-3"
        aria-label={hasAiDraft ? t('helpDraft.titleAi') : t('helpDraft.titleFallback')}
        data-testid="conversation-dy-help-reply-card"
      >
        <div className="flex flex-wrap items-start justify-between gap-2">
          <CoworkerAttribution
            coworker="sales"
            badgeLabel={hasAiDraft ? t('helpDraft.badgeAi') : t('helpDraft.badgeFallback')}
            badgeTestId={hasAiDraft ? 'conversation-dy-help-badge-ai' : 'conversation-dy-help-badge-fallback'}
            source={hasAiDraft ? t('helpDraft.hintAi') : t('helpDraft.hintFallback')}
            tag={hasAiDraft ? 'ai' : 'rule'}
          />
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className={cn('h-7 px-2 text-xs text-muted-foreground', TOUCH_BUTTON)}
            data-testid="conversation-dy-help-dismiss"
            onClick={() => setDismissedKey(currentKey)}
          >
            {t('helpDraft.dismiss')}
          </Button>
        </div>

        {hasAiDraft && data.draft && (
          <>
            <p
              className="max-h-36 overflow-y-auto whitespace-pre-wrap break-words text-sm text-foreground"
              data-testid="conversation-dy-help-draft-text"
            >
              {data.draft}
            </p>
            <div className="flex flex-wrap items-center gap-1.5" data-testid="conversation-dy-help-citations">
              <span className="text-xs text-muted-foreground">{t('helpDraft.citationsLabel')}</span>
              {data.citations.map((citation) =>
                data.portalEnabled && data.orgSlug ? (
                  <a
                    key={citation.articleId}
                    href={publicHelpArticleUrl(origin, data.orgSlug, citation.slug)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={cn(
                      'inline-flex min-h-8 max-w-full items-center gap-1 rounded-full border border-border bg-background px-2.5 py-0.5 text-xs font-medium text-primary hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                      TOUCH_BUTTON,
                    )}
                    data-testid={`conversation-dy-help-citation-${citation.slug}`}
                  >
                    <NavIcon name="helpCenter" className="size-3 shrink-0" />
                    <span className="truncate">{citation.title}</span>
                  </a>
                ) : (
                  <Badge
                    key={citation.articleId}
                    variant="outline"
                    className="max-w-full truncate"
                    data-testid={`conversation-dy-help-citation-${citation.slug}`}
                  >
                    {citation.title}
                  </Badge>
                ),
              )}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={TOUCH_BUTTON}
                data-testid="conversation-dy-help-insert-draft"
                onClick={handleInsertDraft}
              >
                {t('helpDraft.insertDraft')}
              </Button>
            </div>
          </>
        )}

        {!hasAiDraft && data.matchedArticles.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5" data-testid="conversation-dy-help-fallback-links">
            {data.matchedArticles.map((article) => (
              <Button
                key={article.articleId}
                type="button"
                size="sm"
                variant="outline"
                className={cn('h-auto min-h-8 max-w-full gap-1.5 rounded-full px-2.5 py-1 text-xs', TOUCH_BUTTON)}
                data-testid={`conversation-dy-help-quick-insert-${article.slug}`}
                onClick={() => handleInsertArticle(article)}
              >
                <NavIcon name="helpCenter" className="size-3 shrink-0" />
                <span className="truncate">{article.title}</span>
              </Button>
            ))}
          </div>
        )}
      </ProposalSurface>
    </div>
  );
}
