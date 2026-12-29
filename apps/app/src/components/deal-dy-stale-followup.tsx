// SPDX-License-Identifier: AGPL-3.0-only
// Dy AI CSKH & Sales Slice 2 (#13463, docs/plan/dy-cskh-sales-automation.md):
// 1. DyStaleDealsBanner: surfaces stale open deals (default >= 5 idle days, configurable 1..60 by owner/admin),
//    safe internal priority/tag triage via Runtime.execute(), and Email sequence pause guard awareness.
// 2. DyDealFollowupCard: 1-tap personalized follow-up draft (Email or Chat) with deterministic VI/EN AI-off
//    fallback, 1-tap Copy / Open Email / Insert-into-note actions, and explicit human-in-the-loop notice.
// Strict coworker boundary (DESIGN.md 1.1): zero "Hỏi Dy" / "Ask Dy" chatbot buttons or separate chat drawers.
// Zero raw colors: semantic tokens only; >= 44px touch targets via PHONE_TARGET on mobile.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  DY_STALE_DEAL_DAYS_MAX,
  DY_STALE_DEAL_DAYS_MIN,
  type DyDealFollowupChannel,
  type DyDealFollowupDraftResult,
  type DyStaleDealItem,
  type DyStaleDealPriority,
  type DyStaleDealsListResult,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { formatMoney } from '../lib/format.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { CoworkerAttribution, ProposalSurface } from './proposal-surface.tsx';
import { ErrorText, MoneyText } from './ui.tsx';

const MAILTO_SUBJECT_MAX_CHARS = 200;
const MAILTO_BODY_MAX_CHARS = 1_800;

function safeMailtoHref(email: string | null | undefined): string | null {
  if (!email) return null;
  const trimmed = email.trim();
  if (!trimmed || !trimmed.includes('@') || /[\s?#&<>,;]/.test(trimmed)) return null;
  return `mailto:${trimmed}`;
}

function isDyStaleDealsListResult(value: unknown): value is DyStaleDealsListResult {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.thresholdDays === 'number' &&
    typeof v.emailGuardPaused === 'boolean' &&
    typeof v.excludedSuppressedCount === 'number' &&
    Array.isArray(v.items)
  );
}

function priorityBadgeVariant(
  priority: DyStaleDealPriority,
): 'destructive' | 'warning' | 'outline' {
  if (priority === 'high') return 'destructive';
  if (priority === 'medium') return 'warning';
  return 'outline';
}

function stripLoneSurrogates(value: string): string {
  return Array.from(value)
    .filter((ch) => {
      const cp = ch.codePointAt(0);
      return cp !== undefined && (cp < 0xd800 || cp > 0xdfff);
    })
    .join('');
}

/**
 * Builds a safe mailto: URI with URL-encoded subject and full approved body for 1-tap human send.
 * Never silently truncates user-edited text: returns null when subject or body exceeds safe mailto: bounds
 * so the UI can guide the user to copy the full draft or shorten it before launching the email client.
 */
export function buildSafeFollowupMailtoHref(
  email: string | null | undefined,
  subject: string | null | undefined,
  body: string,
): string | null {
  const base = safeMailtoHref(email);
  if (!base) return null;
  const params: string[] = [];
  const trimmedSubject = subject?.trim();
  if (trimmedSubject) {
    const safeSubject = stripLoneSurrogates(trimmedSubject);
    if (Array.from(safeSubject).length > MAILTO_SUBJECT_MAX_CHARS) return null;
    if (safeSubject) params.push(`subject=${encodeURIComponent(safeSubject)}`);
  }
  const trimmedBody = body.trim();
  if (trimmedBody) {
    const safeBody = stripLoneSurrogates(trimmedBody);
    if (Array.from(safeBody).length > MAILTO_BODY_MAX_CHARS) return null;
    if (safeBody) params.push(`body=${encodeURIComponent(safeBody)}`);
  }
  return params.length > 0 ? `${base}?${params.join('&')}` : base;
}

export function DyStaleDealsBanner({
  canEdit,
  canManage,
  onOpenDeal,
}: {
  canEdit: boolean;
  canManage: boolean;
  onOpenDeal: (dealId: string) => void;
}) {
  const t = useTranslations('deals.dyStale');
  const { locale } = useLocaleSetting();
  const [expanded, setExpanded] = useState(false);
  const [thresholdDraft, setThresholdDraft] = useState<string | null>(null);

  const dyOrpc = (orpc as { crm?: { dyCskh?: typeof orpc.crm.dyCskh } }).crm?.dyCskh;
  const dyClient = (client as { crm?: { dyCskh?: typeof client.crm.dyCskh } }).crm?.dyCskh;
  const hasListApi = typeof dyOrpc?.staleDealsList?.queryOptions === 'function';

  const queryOptions = hasListApi
    ? dyOrpc!.staleDealsList.queryOptions({ input: { scope: 'all', limit: 20 } })
    : {
        queryKey: ['crm', 'dyCskh', 'staleDealsList'] as const,
        queryFn: async () => null as DyStaleDealsListResult | null,
      };

  const staleQuery = useQuery({
    ...queryOptions,
    enabled: hasListApi,
    staleTime: 60_000,
    retry: false,
    refetchOnWindowFocus: true,
    refetchInterval: 120_000,
  });

  const triageMutation = useMutation({
    mutationFn: async () => {
      if (!dyClient?.staleDealsTriage) throw new Error('crm.dyCskh.staleDealsTriage unavailable');
      return dyClient.staleDealsTriage({});
    },
    onSuccess: (res) => {
      void queryClient.invalidateQueries({ queryKey: queryOptions.queryKey });
      toast(
        res.triagedCount > 0
          ? t('banner.triagedToast', { count: String(res.triagedCount) })
          : t('banner.triageUpToDate'),
        'success',
      );
    },
  });

  const thresholdMutation = useMutation({
    mutationFn: async (days: number) => {
      if (!dyClient?.staleThresholdSet) throw new Error('crm.dyCskh.staleThresholdSet unavailable');
      return dyClient.staleThresholdSet({ thresholdDays: days });
    },
    onSuccess: (res) => {
      setThresholdDraft(null);
      void queryClient.invalidateQueries({ queryKey: queryOptions.queryKey });
      toast(t('banner.thresholdSaved', { days: String(res.thresholdDays) }), 'success');
    },
  });

  const data = isDyStaleDealsListResult(staleQuery.data) ? staleQuery.data : null;
  if (!hasListApi || !data) return null;

  const { items, thresholdDays, emailGuardPaused, excludedSuppressedCount } = data;
  if (items.length === 0 && !emailGuardPaused && !canManage) return null;

  const visibleItems: readonly DyStaleDealItem[] = expanded ? items : items.slice(0, 3);
  const effectiveThresholdInput = thresholdDraft ?? String(thresholdDays);
  const parsedDraft = Number.parseInt(effectiveThresholdInput, 10);
  const validDraft =
    Number.isInteger(parsedDraft) &&
    parsedDraft >= DY_STALE_DEAL_DAYS_MIN &&
    parsedDraft <= DY_STALE_DEAL_DAYS_MAX;

  if (items.length === 0 && !emailGuardPaused && canManage) {
    return (
      <section
        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/60 bg-muted/20 px-3.5 py-2 text-xs"
        aria-label={t('banner.regionLabel')}
        data-testid="dy-stale-deals-threshold-bar"
      >
        <span className="text-muted-foreground">
          {t('banner.thresholdHint', { days: String(thresholdDays) })}
        </span>
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (!validDraft) return;
            thresholdMutation.mutate(parsedDraft);
          }}
        >
          <label htmlFor="dy-stale-threshold-input" className="text-muted-foreground">
            {t('banner.thresholdLabel')}
          </label>
          <Input
            id="dy-stale-threshold-input"
            type="number"
            inputMode="numeric"
            min={DY_STALE_DEAL_DAYS_MIN}
            max={DY_STALE_DEAL_DAYS_MAX}
            value={effectiveThresholdInput}
            onChange={(e) => setThresholdDraft(e.target.value)}
            className={cn('w-20 text-center tabular-nums', PHONE_TARGET)}
            data-testid="dy-stale-threshold-input"
          />
          <span className="text-muted-foreground">{t('banner.daysUnit')}</span>
          <Button
            type="submit"
            size="sm"
            variant="outline"
            className={PHONE_TARGET}
            disabled={!validDraft || parsedDraft === thresholdDays}
            loading={thresholdMutation.isPending}
            data-testid="dy-stale-threshold-save"
          >
            {t('banner.saveThreshold')}
          </Button>
        </form>
        {thresholdMutation.error && <ErrorText>{errorMessage(thresholdMutation.error)}</ErrorText>}
      </section>
    );
  }

  return (
    <ProposalSurface
      as="section"
      proposed={!emailGuardPaused && items.length > 0}
      className="space-y-3 rounded-xl p-3.5 sm:p-4"
      aria-label={t('banner.regionLabel')}
      data-testid="dy-stale-deals-banner"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-1">
          <CoworkerAttribution
            coworker="sales"
            badgeLabel={
              emailGuardPaused
                ? t('banner.guardPausedBadge')
                : t('banner.countBadge', { count: String(items.length) })
            }
            badgeTestId="dy-stale-deals-count-badge"
            source={t('banner.thresholdHint', { days: String(thresholdDays) })}
            tag="rule"
          />
          {emailGuardPaused ? (
            <p className="text-xs text-muted-foreground" data-testid="dy-stale-deals-guard-paused">
              {t('banner.guardPausedNote')}
            </p>
          ) : (
            <p className="text-xs text-muted-foreground">
              {t('banner.summaryNote')}
              {excludedSuppressedCount > 0 && (
                <> {t('banner.excludedNote', { count: String(excludedSuppressedCount) })}</>
              )}
            </p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {canEdit && !emailGuardPaused && items.length > 0 && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              loading={triageMutation.isPending}
              data-testid="dy-stale-deals-triage-btn"
              onClick={() => triageMutation.mutate()}
            >
              {t('banner.runTriage')}
            </Button>
          )}
          {items.length > 3 && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className={PHONE_TARGET}
              data-testid="dy-stale-deals-toggle"
              onClick={() => setExpanded((prev) => !prev)}
            >
              {expanded
                ? t('banner.showLess')
                : t('banner.showAll', { count: String(items.length) })}
            </Button>
          )}
        </div>
      </div>

      {canManage && (
        <form
          className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-2.5 text-xs"
          onSubmit={(e) => {
            e.preventDefault();
            if (!validDraft) return;
            thresholdMutation.mutate(parsedDraft);
          }}
        >
          <label htmlFor="dy-stale-threshold-input" className="text-muted-foreground">
            {t('banner.thresholdLabel')}
          </label>
          <Input
            id="dy-stale-threshold-input"
            type="number"
            inputMode="numeric"
            min={DY_STALE_DEAL_DAYS_MIN}
            max={DY_STALE_DEAL_DAYS_MAX}
            value={effectiveThresholdInput}
            onChange={(e) => setThresholdDraft(e.target.value)}
            className={cn('w-20 text-center tabular-nums', PHONE_TARGET)}
            data-testid="dy-stale-threshold-input"
          />
          <span className="text-muted-foreground">{t('banner.daysUnit')}</span>
          <Button
            type="submit"
            size="sm"
            variant="outline"
            className={PHONE_TARGET}
            disabled={!validDraft || parsedDraft === thresholdDays}
            loading={thresholdMutation.isPending}
            data-testid="dy-stale-threshold-save"
          >
            {t('banner.saveThreshold')}
          </Button>
        </form>
      )}

      {(triageMutation.error || thresholdMutation.error) && (
        <ErrorText>{errorMessage(triageMutation.error ?? thresholdMutation.error)}</ErrorText>
      )}

      {!emailGuardPaused && visibleItems.length > 0 && (
        <ul className="divide-y divide-border/60 rounded-lg border border-border/60 bg-background/80" data-testid="dy-stale-deals-list">
          {visibleItems.map((item) => (
            <li
              key={item.dealId}
              className="flex flex-col gap-2 px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between"
              data-testid={`dy-stale-deal-row-${item.dealId}`}
            >
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => onOpenDeal(item.dealId)}
                    className={cn(
                      'inline-flex items-center truncate text-left text-sm font-medium text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                      PHONE_TARGET,
                    )}
                  >
                    {item.title}
                  </button>
                  <Badge variant={priorityBadgeVariant(item.priority)}>
                    {t(`priority.${item.priority}`)}
                  </Badge>
                  <Badge variant="outline" className="tabular-nums">
                    {t('banner.idleDays', { days: String(item.idleDays) })}
                  </Badge>
                  {item.triage !== null && (
                    <Badge variant="secondary" data-testid={`dy-stale-triaged-${item.dealId}`}>
                      {t('banner.triagedBadge')}
                    </Badge>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                  <span className="truncate">{item.partyName}</span>
                  <span aria-hidden="true">·</span>
                  <span>{item.stageName}</span>
                  <span aria-hidden="true">·</span>
                  <MoneyText className="font-medium text-foreground">
                    {formatMoney(item.amount, locale, item.currency)}
                  </MoneyText>
                </div>
                {item.tags.length > 0 && (
                  <div className="flex flex-wrap gap-1">
                    {item.tags.map((tag) => (
                      <Badge key={tag} variant="outline" className="text-xs font-normal">
                        {t(`tags.${tag}`)}
                      </Badge>
                    ))}
                  </div>
                )}
              </div>

              <Button
                type="button"
                size="sm"
                variant="outline"
                className={cn('shrink-0', PHONE_TARGET)}
                data-testid={`dy-stale-open-${item.dealId}`}
                onClick={() => onOpenDeal(item.dealId)}
              >
                {t('banner.openAndDraft')}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </ProposalSurface>
  );
}

type DyDealFollowupCardProps = {
  dealId: string;
  /** The customer on the deal now: a draft is written for one customer and carries their email. */
  partyId: string;
  stageKind?: string | undefined;
  canEdit: boolean;
  onInsertIntoNote?: ((text: string) => void) | undefined;
};

/**
 * Keyed on the deal and its customer here, not at the call sites: when the deal gets another customer, the open
 * draft, its recipient and a request still running for the old customer are dropped (#13710). A refresh of the
 * same deal with the same customer keeps the text the person edited.
 */
export function DyDealFollowupCard({ partyId, ...props }: DyDealFollowupCardProps) {
  return <DyDealFollowupCardBody key={`${props.dealId}:${partyId}`} {...props} />;
}

function DyDealFollowupCardBody({
  dealId,
  stageKind,
  canEdit,
  onInsertIntoNote,
}: Omit<DyDealFollowupCardProps, 'partyId'>) {
  const t = useTranslations('deals.dyStale');
  const uiLocale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';
  const [channel, setChannel] = useState<DyDealFollowupChannel>('email');
  const [result, setResult] = useState<DyDealFollowupDraftResult | null>(null);
  const [subjectDraft, setSubjectDraft] = useState('');
  const [bodyDraft, setBodyDraft] = useState('');

  const dyClient = (client as { crm?: { dyCskh?: typeof client.crm.dyCskh } }).crm?.dyCskh;
  const hasDraftApi = typeof dyClient?.dealFollowupDraft === 'function';

  const draftMutation = useMutation({
    mutationFn: async (nextChannel: DyDealFollowupChannel) => {
      if (!dyClient?.dealFollowupDraft) {
        throw new Error('crm.dyCskh.dealFollowupDraft unavailable');
      }
      return dyClient.dealFollowupDraft({
        dealId,
        channel: nextChannel,
        locale: uiLocale,
      });
    },
    onSuccess: (res) => {
      setResult(res);
      setSubjectDraft(res.subject ?? '');
      setBodyDraft(res.draft ?? '');
    },
  });

  if (!canEdit || !hasDraftApi || stageKind === 'won' || stageKind === 'lost') {
    return null;
  }

  const handleCopy = async () => {
    const text =
      result?.channel === 'email' && subjectDraft.trim()
        ? `${t('draft.subjectPrefix')}: ${subjectDraft.trim()}\n\n${bodyDraft.trim()}`
        : bodyDraft.trim();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      toast(t('draft.copied'), 'success');
    } catch {
      toast(t('draft.copyFailed'), 'error');
    }
  };

  const handleInsert = () => {
    const text = bodyDraft.trim();
    if (!text || !onInsertIntoNote) return;
    onInsertIntoNote(text);
    toast(t('draft.inserted'), 'success');
  };

  const hasValidEmail = Boolean(result?.eligible && result.channel === 'email' && safeMailtoHref(result.partyEmail));
  const mailtoHref =
    result?.eligible && result.channel === 'email'
      ? buildSafeFollowupMailtoHref(result.partyEmail, subjectDraft, bodyDraft)
      : null;
  const mailtoTooLong = hasValidEmail && mailtoHref === null;

  const isAiDraft = result?.ai === 'used';

  return (
    <ProposalSurface
      as="section"
      proposed={Boolean(result?.eligible && result.draft)}
      className="space-y-3 rounded-xl p-3.5 sm:p-4"
      aria-label={t('draft.regionLabel')}
      data-testid="dy-deal-followup-card"
    >
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-start sm:justify-between">
        <CoworkerAttribution
          coworker="sales"
          badgeLabel={
            result === null
              ? t('draft.badgeReady')
              : !result.eligible
                ? t('draft.badgeBlocked')
                : isAiDraft
                  ? t('draft.badgeAi')
                  : t('draft.badgeTemplate')
          }
          badgeTestId="dy-deal-followup-badge"
          source={t('draft.hint')}
          tag={isAiDraft ? 'ai' : 'rule'}
        />

        <div className="flex flex-wrap items-center gap-1.5">
          <div className="inline-flex rounded-lg border border-border bg-background p-0.5" role="group" aria-label={t('draft.channelLabel')}>
            <Button
              type="button"
              size="sm"
              variant={channel === 'email' ? 'secondary' : 'ghost'}
              aria-pressed={channel === 'email'}
              className={cn('h-8 px-2.5 text-xs', PHONE_TARGET)}
              data-testid="dy-deal-followup-channel-email"
              onClick={() => setChannel('email')}
            >
              {t('draft.channelEmail')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant={channel === 'chat' ? 'secondary' : 'ghost'}
              aria-pressed={channel === 'chat'}
              className={cn('h-8 px-2.5 text-xs', PHONE_TARGET)}
              data-testid="dy-deal-followup-channel-chat"
              onClick={() => setChannel('chat')}
            >
              {t('draft.channelChat')}
            </Button>
          </div>

          <Button
            type="button"
            size="sm"
            variant="outline"
            className={PHONE_TARGET}
            loading={draftMutation.isPending}
            data-testid="dy-deal-followup-generate"
            onClick={() => draftMutation.mutate(channel)}
          >
            {result ? t('draft.regenerate') : t('draft.generate')}
          </Button>
        </div>
      </div>

      {draftMutation.error && <ErrorText>{errorMessage(draftMutation.error)}</ErrorText>}

      {result && !result.eligible && (
        <div
          className="rounded-lg border border-border bg-muted/40 px-3 py-2.5 text-xs text-muted-foreground"
          role="status"
          data-testid="dy-deal-followup-blocked"
        >
          {result.blockedReason === 'guard_paused'
            ? t('draft.blockedGuardPaused')
            : result.blockedReason === 'closed_deal'
              ? t('draft.blockedClosed')
              : t('draft.blockedSuppressed')}
        </div>
      )}

      {result && result.eligible && result.draft !== null && (
        <div className="space-y-2.5" data-testid="dy-deal-followup-editor">
          {result.triage && (
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant={priorityBadgeVariant(result.triage.priority)}>
                {t(`priority.${result.triage.priority}`)}
              </Badge>
              <Badge variant="outline" className="tabular-nums">
                {t('banner.idleDays', { days: String(result.idleDays) })}
              </Badge>
              {result.triage.tags.map((tag) => (
                <Badge key={tag} variant="outline" className="text-xs font-normal">
                  {t(`tags.${tag}`)}
                </Badge>
              ))}
            </div>
          )}

          {result.channel === 'email' && (
            <div className="space-y-1">
              <label htmlFor={`dy-followup-subject-${dealId}`} className="text-xs font-medium text-foreground">
                {t('draft.subjectLabel')}
              </label>
              <Input
                id={`dy-followup-subject-${dealId}`}
                value={subjectDraft}
                onChange={(e) => setSubjectDraft(e.target.value)}
                className={PHONE_TARGET}
                data-testid="dy-deal-followup-subject"
              />
            </div>
          )}

          <div className="space-y-1">
            <label htmlFor={`dy-followup-body-${dealId}`} className="text-xs font-medium text-foreground">
              {t('draft.bodyLabel')}
            </label>
            <Textarea
              id={`dy-followup-body-${dealId}`}
              value={bodyDraft}
              onChange={(e) => setBodyDraft(e.target.value)}
              rows={5}
              data-testid="dy-deal-followup-body"
            />
          </div>

          <p className="rounded-md border border-border bg-muted/40 px-2.5 py-1.5 text-xs text-muted-foreground" data-testid="dy-deal-followup-approval-note">
            {t('draft.humanApprovalNote')}
          </p>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              disabled={!bodyDraft.trim()}
              data-testid="dy-deal-followup-copy"
              onClick={() => void handleCopy()}
            >
              {t('draft.copy')}
            </Button>

            {mailtoHref && (
              <a
                href={mailtoHref}
                className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), PHONE_TARGET)}
                data-testid="dy-deal-followup-mailto"
              >
                {t('draft.openEmail')}
              </a>
            )}

            {onInsertIntoNote && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                disabled={!bodyDraft.trim()}
                data-testid="dy-deal-followup-insert"
                onClick={handleInsert}
              >
                {t('draft.insertNote')}
              </Button>
            )}
          </div>

          {mailtoTooLong && (
            <p className="text-xs text-muted-foreground" role="status" data-testid="dy-deal-followup-mailto-too-long">
              {t('draft.mailtoTooLong')}
            </p>
          )}
        </div>
      )}
    </ProposalSurface>
  );
}
