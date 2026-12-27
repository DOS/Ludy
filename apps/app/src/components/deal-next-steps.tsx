// SPDX-License-Identifier: AGPL-3.0-only
// "Việc tiếp theo" on the deals screen (#2381, docs/plan/crm.md): the next steps the daily stale-deal rule raised for open deals nobody changed for
// a while or that are past their expected close. Mine by default (a member's own deals; an owner or admin also reads those nobody owns), or
// everyone's. Done and snooze (3, 7 or 14 days) are one click each, for one step or for up to 20 picked at once, which is one action. A viewer reads
// and marks nothing. A step closes by itself when its deal is edited, moved or closed.
import { useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { DUE_BACK_SNOOZE_DAYS, NEXT_STEP_BULK_MAX, NEXT_STEP_SNOOZE_DAYS, type DueBackSnoozeDays, type NextStep, type NextStepCursor, type NextStepSnoozeDays } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { NativeSelect } from '@ludy/ui/components/native-select';
import { Tabs, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { formatDate, formatMoney } from '../lib/format.ts';
import { refreshDeals } from './deal-form.tsx';
import { FollowupDraftAction } from './followup-draft.tsx';
import { LifecycleRemindersSection } from './lifecycle-reminders-section.tsx';
import { Empty, ErrorText, MoneyText } from './ui.tsx';

type Scope = 'mine' | 'all';

// The number on the tab: how many next steps are mine to look at.
export function useNextStepCount(): number {
  const count = useQuery(orpc.crm.nextSteps.list.queryOptions({ input: { scope: 'mine', limit: 1 } }));
  return count.data?.counts.mine ?? 0;
}

// The words of each reason: the badge and the line under the deal (#2381, and the follow-up of a sent quote, #2699).
const BADGE = { no_activity: 'noActivityBadge', past_close: 'pastCloseBadge', quote_unanswered: 'quoteUnansweredBadge', quote_expiring: 'quoteExpiringBadge' } as const;
const REASON = { no_activity: 'noActivity', past_close: 'pastClose', quote_unanswered: 'quoteUnanswered', quote_expiring: 'quoteExpiring' } as const;

function Row({ step, canEdit, picked, busy, onPick, onDone, onSnooze }: { step: NextStep; canEdit: boolean; picked: boolean; busy: boolean; onPick: (on: boolean) => void; onDone: () => void; onSnooze: (days: NextStepSnoozeDays) => void }) {
  const t = useTranslations('deals.nextSteps');
  const { locale } = useLocaleSetting();
  return (
    <li data-testid="next-step" data-next-step-id={step.id} data-reason={step.reason} className="flex flex-wrap items-start gap-3 rounded-lg border border-border bg-card p-3 text-sm">
      {canEdit && <Checkbox className="mt-0.5" checked={picked} disabled={busy} aria-label={t('select', { title: step.dealTitle })} onCheckedChange={(on) => onPick(on === true)} />}
      <div className="min-w-0 flex-1">
        <p className="font-medium text-foreground">
          {step.dealTitle}{' '}
          <Badge variant={step.reason === 'past_close' || step.reason === 'quote_expiring' ? 'destructive' : 'warning'}>{t(BADGE[step.reason])}</Badge>
        </p>
        <p className="text-xs text-muted-foreground">
          {step.partyName} · {step.stageName} · <MoneyText>{formatMoney(step.amount, locale, step.currency)}</MoneyText>
          {step.assigneeUserId === null && <> · {t('unowned')}</>}
        </p>
        <p className="text-xs text-foreground">{t(REASON[step.reason], { date: formatDate(step.sinceOn, locale) })}</p>
      </div>
      {canEdit && (
        <div className="flex flex-wrap items-center gap-1">
          <Button type="button" size="sm" disabled={busy} aria-label={t('doneOne', { title: step.dealTitle })} onClick={onDone}>
            {t('done')}
          </Button>
          {/* One "Hoãn..." menu in place of three buttons (#3650): "Xong" is the main action, the draft the second, a snooze the rare one. */}
          <NativeSelect size="sm" value="" disabled={busy} aria-label={t('snoozeMenuOne', { title: step.dealTitle })} onChange={(e) => e.target.value && onSnooze(Number(e.target.value) as NextStepSnoozeDays)}>
            <option value="">{t('snoozeMenu')}</option>
            {NEXT_STEP_SNOOZE_DAYS.map((days) => (
              <option key={days} value={days}>
                {t('snoozeDays', { days: String(days) })}
              </option>
            ))}
          </NativeSelect>
        </div>
      )}
      {canEdit && <FollowupDraftAction stepId={step.id} dealTitle={step.dealTitle} />}
    </li>
  );
}

export function DealNextSteps({ canEdit, canManage, slug }: { canEdit: boolean; canManage: boolean; slug: string }) {
  const t = useTranslations('deals.nextSteps');
  const [scope, setScope] = useState<Scope>('mine');
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [notice, setNotice] = useState('');
  const list = useInfiniteQuery({
    ...orpc.crm.nextSteps.list.infiniteOptions({
      input: (cursor: NextStepCursor | undefined) => ({ scope, ...(cursor ? { cursor } : {}) }),
      initialPageParam: undefined as NextStepCursor | undefined,
      getNextPageParam: (page) => page.next ?? undefined,
    }),
  });
  // The note under the tabs is where the answer of an action is read out and where focus goes when the acted row leaves the list.
  const noticeRef = useRef<HTMLParagraphElement>(null);
  // What an action settled: the steps it acted on are no longer picked (the rest of a selection stays), and the answer is read out.
  const settled = (verb: 'done' | 'snoozed') => (result: { changed: string[]; skipped: string[] }, variables: { nextStepIds: string[] }) => {
    setPicked((prev) => new Set([...prev].filter((id) => !variables.nextStepIds.includes(id))));
    setNotice(t(verb === 'done' ? 'doneResult' : 'snoozeResult', { count: String(result.changed.length) }));
    refreshDeals();
    noticeRef.current?.focus();
  };
  const done = useMutation(orpc.crm.nextSteps.done.mutationOptions({ onSuccess: settled('done'), onError: () => refreshDeals() }));
  const snooze = useMutation(orpc.crm.nextSteps.snooze.mutationOptions({ onSuccess: settled('snoozed'), onError: () => refreshDeals() }));
  const busy = done.isPending || snooze.isPending;
  // A new action forgets the last one's error and answer.
  const begin = () => {
    done.reset();
    snooze.reset();
    setNotice('');
  };
  const items = list.data?.pages.flatMap((p) => p.items) ?? [];
  const counts = list.data?.pages[0]?.counts;
  // A step that left the list (done elsewhere, closed with its deal) is no longer picked, and does not count toward the 20.
  const chosen = items.filter((s) => picked.has(s.id)).map((s) => s.id);
  const pick = (id: string, on: boolean) =>
    setPicked(() => {
      const next = new Set(chosen);
      if (!on) next.delete(id);
      else if (next.size < NEXT_STEP_BULK_MAX) next.add(id);
      return next;
    });
  const failure = done.error ?? snooze.error ?? (list.error && items.length === 0 ? list.error : null);

  return (
    <section className="space-y-3" aria-labelledby="next-steps-title" data-testid="next-steps">
      <div>
        <h2 id="next-steps-title" className="text-base font-semibold text-foreground">
          {t('title')}
        </h2>
        <p className="text-sm text-muted-foreground">{t('hint')}</p>
      </div>
      <Tabs
        value={scope}
        onValueChange={(v) => {
          setScope(v as Scope);
          setPicked(new Set());
          begin();
        }}
      >
        <TabsList aria-label={t('scopeLabel')}>
          <TabsTrigger value="mine">{counts ? t('mineCount', { count: String(counts.mine) }) : t('mine')}</TabsTrigger>
          <TabsTrigger value="all">{counts ? t('allCount', { count: String(counts.all) }) : t('all')}</TabsTrigger>
        </TabsList>
      </Tabs>
      {canEdit && items.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg bg-muted/40 p-2 text-sm" data-testid="next-steps-bulk">
          <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setPicked(chosen.length > 0 ? new Set() : new Set(items.slice(0, NEXT_STEP_BULK_MAX).map((s) => s.id)))}>
            {chosen.length > 0 ? t('clearSelection') : t('selectAll', { max: String(NEXT_STEP_BULK_MAX) })}
          </Button>
          {chosen.length > 0 && (
            <>
              <span className="text-muted-foreground">{t('selected', { count: String(chosen.length) })}</span>
              <Button
                type="button"
                size="sm"
                disabled={busy}
                loading={done.isPending}
                onClick={() => {
                  begin();
                  done.mutate({ nextStepIds: chosen });
                }}
              >
                {t('bulkDone', { count: String(chosen.length) })}
              </Button>
              <NativeSelect
                size="sm"
                value=""
                disabled={busy}
                aria-label={t('bulkSnoozeMenu')}
                onChange={(e) => {
                  if (!e.target.value) return;
                  begin();
                  snooze.mutate({ nextStepIds: chosen, days: Number(e.target.value) as NextStepSnoozeDays });
                }}
              >
                <option value="">{t('bulkSnoozeMenu')}</option>
                {NEXT_STEP_SNOOZE_DAYS.map((days) => (
                  <option key={days} value={days}>
                    {t('bulkSnooze', { days: String(days) })}
                  </option>
                ))}
              </NativeSelect>
              <span role="status" className="text-xs text-muted-foreground">
                {chosen.length >= NEXT_STEP_BULK_MAX ? t('bulkMax', { max: String(NEXT_STEP_BULK_MAX) }) : ''}
              </span>
            </>
          )}
        </div>
      )}
      <p ref={noticeRef} tabIndex={-1} role="status" aria-live="polite" className="text-sm text-muted-foreground outline-none">
        {notice}
      </p>
      {failure !== null && <ErrorText>{errorMessage(failure)}</ErrorText>}
      {list.isPending ? (
        <p className="text-sm text-muted-foreground">{t('loading')}</p>
      ) : items.length === 0 ? (
        <Empty title={t('empty')} hint={t('emptyHint')} />
      ) : (
        <>
          <ul className="space-y-2" aria-label={t('title')}>
            {items.map((step) => (
              <Row
                key={step.id}
                step={step}
                canEdit={canEdit}
                picked={picked.has(step.id)}
                busy={busy}
                onPick={(on) => pick(step.id, on)}
                onDone={() => {
                  begin();
                  done.mutate({ nextStepIds: [step.id] });
                }}
                onSnooze={(days) => {
                  begin();
                  snooze.mutate({ nextStepIds: [step.id], days });
                }}
              />
            ))}
          </ul>
          {list.hasNextPage && (
            <Button variant="outline" size="sm" disabled={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>
              {t('loadMore')}
            </Button>
          )}
        </>
      )}
      {canManage && <QuietCustomersSection slug={slug} />}
      {canManage && <DueBackCustomersSection slug={slug} />}
      <LifecycleRemindersSection slug={slug} canEdit={canEdit} />
    </section>
  );
}

// Quiet past customers (won deal, 60+ days without contact, active email or Telegram thread, not opted out; #6831).
// Works with AI off so a person can review and open each thread directly; when Dy is connected, Dy wakes once per
// window per customer and proposes a one-to-one check-in reply for a person to approve.
function QuietCustomersSection({ slug }: { slug: string }) {
  const t = useTranslations('deals.quietCustomers');
  const { locale } = useLocaleSetting();
  const quiet = useQuery(orpc.crm.nextSteps.quietCustomers.queryOptions({ input: {} }));
  const rows = quiet.data?.items ?? [];
  const days = quiet.data?.thresholdDays ?? 60;

  return (
    <section className="space-y-3 border-t border-border pt-4" aria-labelledby="quiet-customers-title" data-testid="quiet-customers">
      <div>
        <h3 id="quiet-customers-title" className="text-base font-semibold text-foreground">
          {t('title')}
        </h3>
        <p className="text-sm text-muted-foreground">{t('subtitle', { days: String(days) })}</p>
      </div>
      {quiet.error !== null && <ErrorText>{errorMessage(quiet.error)}</ErrorText>}
      {quiet.isPending ? (
        <p className="text-sm text-muted-foreground">{t('loading')}</p>
      ) : rows.length === 0 ? (
        <Empty title={t('empty')} hint={t('emptyHint', { days: String(days) })} />
      ) : (
        <ul className="space-y-2" aria-label={t('title')}>
          {rows.map((item) => (
            <li
              key={item.partyId}
              data-testid="quiet-customer-row"
              data-party-id={item.partyId}
              data-channel={item.channel}
              className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-border bg-card p-3 text-sm"
            >
              <div className="min-w-0 flex-1 space-y-0.5">
                <p className="font-medium text-foreground">
                  {item.partyName}{' '}
                  <Badge variant="outline">{t(item.channel === 'email' ? 'channelEmail' : 'channelTelegram')}</Badge>
                </p>
                <p className="text-xs text-muted-foreground">
                  {item.dealTitle} · <span className="tabular-nums">{formatMoney(item.dealAmount, locale, item.dealCurrency)}</span> · {t('wonOn', { date: formatDate(item.wonOn, locale) })}
                </p>
                <p className="text-xs text-foreground">
                  {t('lastContact', { date: formatDate(item.lastContactOn, locale), days: String(item.daysQuiet) })}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Link
                  to="/$slug/social/inbox"
                  params={{ slug }}
                  search={{ c: item.conversationId }}
                  className={buttonVariants({ variant: 'outline', size: 'sm', className: 'max-md:min-h-11 max-md:min-w-11' })}
                  data-testid="quiet-customer-thread-link"
                >
                  {t('openThread')}
                </Link>
                <Link
                  to="/$slug/deals"
                  params={{ slug }}
                  search={{ deal: item.dealId }}
                  className={buttonVariants({ variant: 'ghost', size: 'sm', className: 'max-md:min-h-11 max-md:min-w-11' })}
                  data-testid="quiet-customer-deal-link"
                >
                  {t('openDeal')}
                </Link>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// Customers due back per booking event type (#8179): works with AI off so an owner or admin can open the thread or
// contact to invite them back, or snooze the reminder for 7, 14, or 30 days. When Dy is connected, Dy wakes once per
// customer and type per due window (`engage.customer_due_back`) and proposes a one-to-one invitation for approval.
function DueBackCustomersSection({ slug }: { slug: string }) {
  const t = useTranslations('deals.dueBackCustomers');
  const { locale } = useLocaleSetting();
  const [notice, setNotice] = useState('');
  const noticeRef = useRef<HTMLParagraphElement>(null);
  const dueBack = useQuery(orpc.crm.nextSteps.dueBackCustomers.queryOptions({ input: {} }));
  const snooze = useMutation(
    orpc.crm.nextSteps.snoozeDueBack.mutationOptions({
      onSuccess: (_res, vars) => {
        setNotice(t('snoozeResult', { days: String(vars.days) }));
        void queryClient.invalidateQueries({ queryKey: orpc.crm.nextSteps.dueBackCustomers.key() });
        noticeRef.current?.focus();
      },
    }),
  );
  const rows = dueBack.data?.items ?? [];

  return (
    <section className="space-y-3 border-t border-border pt-4" aria-labelledby="due-back-customers-title" data-testid="due-back-customers">
      <div>
        <h3 id="due-back-customers-title" className="text-base font-semibold text-foreground">
          {t('title')}
        </h3>
        <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
      </div>
      <p ref={noticeRef} tabIndex={-1} role="status" aria-live="polite" className="text-sm text-muted-foreground outline-none">
        {notice}
      </p>
      {dueBack.error !== null && <ErrorText>{errorMessage(dueBack.error)}</ErrorText>}
      {snooze.error !== null && <ErrorText>{errorMessage(snooze.error)}</ErrorText>}
      {dueBack.isPending ? (
        <p className="text-sm text-muted-foreground">{t('loading')}</p>
      ) : rows.length === 0 ? (
        <Empty title={t('empty')} hint={t('emptyHint')} />
      ) : (
        <ul className="space-y-2" aria-label={t('title')}>
          {rows.map((item) => (
            <li
              key={`${item.partyId}:${item.eventTypeId}`}
              data-testid="due-back-customer-row"
              data-party-id={item.partyId}
              data-event-type-id={item.eventTypeId}
              data-booking-id={item.lastBookingId}
              className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-border bg-card p-3 text-sm"
            >
              <div className="min-w-0 flex-1 space-y-0.5">
                <p className="font-medium text-foreground">
                  {item.partyName}{' '}
                  <Badge variant="outline">{item.eventTypeTitle}</Badge>
                </p>
                <p className="text-xs text-muted-foreground">
                  {t('lastVisit', { date: formatDate(item.lastVisitOn, locale) })}
                  {' · '}
                  {t(item.usesTypeDefault ? 'cadenceDefault' : 'cadencePersonal', { days: String(item.expectedGapDays) })}
                </p>
                <p className="text-xs text-foreground">
                  {item.daysOverdue > 0
                    ? t('dueOverdue', { date: formatDate(item.dueOn, locale), days: String(item.daysOverdue) })
                    : t('dueToday', { date: formatDate(item.dueOn, locale) })}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {item.conversationId !== null && (
                  <Link
                    to="/$slug/social/inbox"
                    params={{ slug }}
                    search={{ c: item.conversationId }}
                    className={buttonVariants({ variant: 'outline', size: 'sm', className: 'max-md:min-h-11 max-md:min-w-11' })}
                    data-testid="due-back-thread-link"
                  >
                    {t('openThread')}
                  </Link>
                )}
                <Link
                  to="/$slug/contacts"
                  params={{ slug }}
                  className={buttonVariants({ variant: item.conversationId === null ? 'outline' : 'ghost', size: 'sm', className: 'max-md:min-h-11 max-md:min-w-11' })}
                  data-testid="due-back-contact-link"
                >
                  {t('openContact')}
                </Link>
                <NativeSelect
                  size="sm"
                  value=""
                  disabled={snooze.isPending}
                  className="max-md:min-h-11"
                  aria-label={t('snoozeMenuOne', { name: item.partyName, type: item.eventTypeTitle })}
                  data-testid="due-back-snooze-select"
                  onChange={(e) => {
                    if (!e.target.value) return;
                    setNotice('');
                    snooze.reset();
                    snooze.mutate({ bookingId: item.lastBookingId, days: Number(e.target.value) as DueBackSnoozeDays });
                  }}
                >
                  <option value="">{t('snoozeMenu')}</option>
                  {DUE_BACK_SNOOZE_DAYS.map((days) => (
                    <option key={days} value={days}>
                      {t('snoozeDays', { days: String(days) })}
                    </option>
                  ))}
                </NativeSelect>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
