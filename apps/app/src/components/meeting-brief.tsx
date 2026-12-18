// SPDX-License-Identifier: AGPL-3.0-only
// "Chuẩn bị cho buổi họp" (#3543): the facts before a meeting of a series, on the meeting's page and on the card of an upcoming calendar event: what was decided at the previous meeting, what is still
// open, and the linked customer's open deals with their stage. Every fact is numbered and links to where it comes from. They are read by code as the member (a member who did not read the previous
// meeting gets nothing of it, not even that it exists) and work with AI off; with nothing to say there is no card at all. On top, one click has the member's own Vy write two or three sentences from
// those numbered facts: code checked each sentence before it got here (it must cite facts above and write no figure they do not hold), the answer lives only in this component's state and is never stored.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  briefItemDue,
  briefLines,
  factsKeyOf,
  vnDateOf,
  type BriefAnswer,
  type BriefFacts,
  type BriefLine,
  type BriefTarget,
  type SeriesOpenItem,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { ErrorText } from './ui.tsx';
import { askBlocked } from './meeting-ask.tsx';
import { AiActionButton } from './ai-action-button.tsx';
import { useAiAvailability } from '../lib/ai-availability.ts';
import { formatBriefPrepPlainText } from '../lib/meeting-prep-copy.ts';
import {
  briefFactDomId,
  briefLineFilterBucket,
  countBriefSections,
  isBriefSectionVisible,
  type BriefFilter,
} from '../lib/meeting-recap-digest-workbench.ts';
import { copyPlainText, type OpenActionMemberLike } from '../lib/open-actions-filters.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { FactNumber } from './meeting-open-item.tsx';
import { useMe } from './conversation-inbox.tsx';
import { memberLabel } from './meeting-results.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';

// Reading the facts is a sensitive read that leaves an audit row: no refetch on focus or remount.
const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;
const COPY_RESET_MS = 2000;
const HIGHLIGHT_RESET_MS = 2500;
const EMPTY_MEMBERS: readonly OpenActionMemberLike[] = [];
const KNOWN_FAILURES = ['AI_BUDGET_EXHAUSTED', 'AI_STOPPED', 'BRIEF_TIMEOUT', 'BRIEF_FAILED', 'BRIEF_UNPARSABLE', 'BRIEF_TOO_LONG', 'BRIEF_NOTHING', 'BRIEF_BUSY'] as const;

export interface PrepCopyButtonProps {
  text: string;
  label: string;
  copiedLabel: string;
  copiedAnnouncement: string;
  failedAnnouncement: string;
  resetKey?: string | undefined;
  describedBy?: string | undefined;
  testId: string;
}

/**
 * 1-click clipboard copy button for pre-meeting prep notes with `role="status" aria-live="polite"`,
 * stale-async sequence guarding across event/meeting switches, and unmount timer cleanup (#9713).
 */
export function PrepCopyButton({
  text,
  label,
  copiedLabel,
  copiedAnnouncement,
  failedAnnouncement,
  resetKey = '',
  describedBy,
  testId,
}: PrepCopyButtonProps) {
  const [status, setStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const mountedRef = useRef(true);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seqRef = useRef(0);

  useEffect(() => {
    seqRef.current += 1;
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setStatus('idle');
  }, [text, resetKey]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      seqRef.current += 1;
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, []);

  const liveText =
    status === 'copied'
      ? copiedAnnouncement
      : status === 'failed'
        ? failedAnnouncement
        : '';

  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="max-md:min-h-11"
        disabled={text === ''}
        aria-describedby={describedBy}
        data-testid={testId}
        onClick={() => {
          const seq = ++seqRef.current;
          void (async () => {
            const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
            const ok = await copyPlainText(text, clipboard);
            if (!mountedRef.current || seqRef.current !== seq) return;
            if (timerRef.current !== null) {
              clearTimeout(timerRef.current);
              timerRef.current = null;
            }
            if (ok) {
              setStatus('copied');
              timerRef.current = setTimeout(() => {
                if (!mountedRef.current || seqRef.current !== seq) return;
                setStatus('idle');
                timerRef.current = null;
              }, COPY_RESET_MS);
            } else {
              setStatus('failed');
            }
          })();
        }}
      >
        {status === 'copied' ? copiedLabel : label}
      </Button>
      <span
        role="status"
        aria-live="polite"
        className={status === 'failed' ? 'text-xs text-destructive' : 'sr-only'}
        data-testid={`${testId}-status`}
      >
        {liveText}
      </span>
    </span>
  );
}

// How a fixed code of a failed answer reads: the codes this screen knows, else the general words.
export function briefFailureKey(code: string | null): (typeof KNOWN_FAILURES)[number] | 'default' {
  return (KNOWN_FAILURES as readonly string[]).includes(code ?? '') ? (code as (typeof KNOWN_FAILURES)[number]) : 'default';
}

const target = (t: { meetingId: string } | { agendaId: string }): BriefTarget => ('meetingId' in t ? { meetingId: t.meetingId, agendaId: null } : { meetingId: null, agendaId: t.agendaId });

export function MeetingBrief({ slug, emptyNote = false, ...which }: { slug: string; emptyNote?: boolean } & ({ meetingId: string } | { agendaId: string })) {
  const t = useTranslations('meetings.brief');
  const input = target(which);
  const facts = useQuery({ ...orpc.meetings.brief.facts.queryOptions({ input }), ...READ_ONCE });
  const data = facts.data;
  // No fact, no card: nothing is shown for a meeting with nothing to say, or whose previous meeting the member did not read. Opened by a click (an upcoming event's card), one line says so.
  if (!data) return null;
  if (data.empty) {
    return emptyNote ? (
      <p className="text-xs text-muted-foreground" data-testid="brief-nothing">
        {t('nothing')}
      </p>
    ) : null;
  }
  return (
    <Card data-testid="meeting-brief">
      <CardHeader>
        <CardTitle role="heading" aria-level={2} className="text-base font-medium">{t('title')}</CardTitle>
        {data.previous && (
          <CardDescription className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>{t('from', { title: data.previous.title, date: vnDateOf(data.previous.startedAt) })}</span>
            <Link to="/$slug/meetings/$id" params={{ slug, id: data.previous.meetingId }} className={`font-medium text-link underline ${PHONE_TARGET}`} data-testid="brief-open-previous">
              {t('openPrevious')}
            </Link>
          </CardDescription>
        )}
      </CardHeader>
      <CardContent className="space-y-4">
        <BriefBody slug={slug} facts={data} target={input} />
      </CardContent>
    </Card>
  );
}

// The facts of one brief and Vy's click under them, for a page that already read the facts (the Today view, #3955): the same numbered lists and the same button as the card above, with the same checks.
export function BriefBody({
  slug,
  facts,
  target: input,
  showSource = false,
  eventTitle,
  describedBy,
}: {
  slug: string;
  facts: BriefFacts;
  target: BriefTarget;
  showSource?: boolean;
  eventTitle?: string | undefined;
  describedBy?: string | undefined;
}) {
  const t = useTranslations('meetings.brief');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  // Subscribe to cached org members without triggering an extra RPC call.
  const orgQuery = useQuery({ ...orpc.org.get.queryOptions(), enabled: false });
  const members = (orgQuery.data?.members ?? EMPTY_MEMBERS) as readonly OpenActionMemberLike[];
  const lines = useMemo(() => briefLines(facts), [facts]);
  const counts = useMemo(() => countBriefSections(facts, lines), [facts, lines]);
  const pageKey = useMemo(() => factsKeyOf(lines.map((line) => line.text)), [lines]);
  const factScope = input.meetingId ? `m-${input.meetingId}` : `a-${input.agendaId ?? 'brief'}`;
  const scopeKey = `${slug}:${input.meetingId ? `m:${input.meetingId}` : `a:${input.agendaId ?? ''}`}`;
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;
  const [trackedScopeKey, setTrackedScopeKey] = useState(scopeKey);
  const [activeFilter, setActiveFilter] = useState<BriefFilter>('all');
  const [highlightedFact, setHighlightedFact] = useState<number | null>(null);
  const [pendingJump, setPendingJump] = useState<{ fact: number; seq: number } | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [vyState, setVyState] = useState<{ scopeKey: string; answer: BriefAnswer } | null>(null);
  const activeVyAnswer = vyState !== null && vyState.scopeKey === scopeKey ? vyState.answer : null;

  if (trackedScopeKey !== scopeKey) {
    setTrackedScopeKey(scopeKey);
    setActiveFilter('all');
    setHighlightedFact(null);
    setPendingJump(null);
  }

  useEffect(() => {
    if (highlightTimerRef.current !== null) {
      clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
    }
  }, [scopeKey]);

  useEffect(
    () => () => {
      if (highlightTimerRef.current !== null) {
        clearTimeout(highlightTimerRef.current);
        highlightTimerRef.current = null;
      }
    },
    [],
  );

  useEffect(() => {
    if (!pendingJump || typeof document === 'undefined') return;
    const el = document.getElementById(briefFactDomId(factScope, pendingJump.fact));
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [pendingJump, factScope]);

  const effectiveFilter: BriefFilter =
    counts.triageGroupCount >= 2 &&
    (activeFilter === 'all' ||
      (activeFilter === 'decisions' && counts.decisions > 0) ||
      (activeFilter === 'items' && counts.items > 0) ||
      (activeFilter === 'commercial' && counts.commercial > 0))
      ? activeFilter
      : 'all';

  const handleJumpToFact = (factNumber: number) => {
    const targetLine = lines.find((line) => line.n === factNumber);
    if (effectiveFilter !== 'all' && targetLine && briefLineFilterBucket(targetLine.kind) !== effectiveFilter) {
      setActiveFilter('all');
    }
    setHighlightedFact(factNumber);
    setPendingJump((prev) => ({ fact: factNumber, seq: (prev?.seq ?? 0) + 1 }));
    if (highlightTimerRef.current !== null) {
      clearTimeout(highlightTimerRef.current);
    }
    highlightTimerRef.current = setTimeout(() => {
      setHighlightedFact(null);
      highlightTimerRef.current = null;
    }, HIGHLIGHT_RESET_MS);
  };

  const prepText = useMemo(
    () =>
      formatBriefPrepPlainText(facts, {
        locale,
        members,
        vyAnswer: activeVyAnswer,
        eventTitle,
      }),
    [facts, locale, members, activeVyAnswer, eventTitle],
  );

  return (
    <>
      {/* Which meeting the decisions and items come from, with a link, where the card has no header to say it (the Today view). */}
      {showSource && facts.previous && (
        <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground" data-testid="brief-source">
          <span>{t('from', { title: facts.previous.title, date: vnDateOf(facts.previous.startedAt) })}</span>
          <Link to="/$slug/meetings/$id" params={{ slug, id: facts.previous.meetingId }} className={`font-medium text-link underline ${PHONE_TARGET}`} data-testid="brief-open-previous">
            {t('openPrevious')}
          </Link>
        </p>
      )}
      {counts.triageGroupCount >= 2 ? (
        <div
          role="group"
          aria-label={t('filterGroupLabel')}
          className="flex flex-wrap items-center gap-1.5"
          data-testid="brief-filters"
        >
          <Button
            type="button"
            size="sm"
            variant={effectiveFilter === 'all' ? 'default' : 'outline'}
            className="max-md:min-h-11"
            aria-pressed={effectiveFilter === 'all'}
            onClick={() => setActiveFilter('all')}
            data-testid="brief-filter-all"
          >
            {t('filterAll', { count: String(counts.all) })}
          </Button>
          {counts.decisions > 0 && (
            <Button
              type="button"
              size="sm"
              variant={effectiveFilter === 'decisions' ? 'default' : 'outline'}
              className="max-md:min-h-11"
              aria-pressed={effectiveFilter === 'decisions'}
              onClick={() => setActiveFilter('decisions')}
              data-testid="brief-filter-decisions"
            >
              {t('filterDecisions', { count: String(counts.decisions) })}
            </Button>
          )}
          {counts.items > 0 && (
            <Button
              type="button"
              size="sm"
              variant={effectiveFilter === 'items' ? 'default' : 'outline'}
              className="max-md:min-h-11"
              aria-pressed={effectiveFilter === 'items'}
              onClick={() => setActiveFilter('items')}
              data-testid="brief-filter-items"
            >
              {t('filterItems', { count: String(counts.items) })}
            </Button>
          )}
          {counts.commercial > 0 && (
            <Button
              type="button"
              size="sm"
              variant={effectiveFilter === 'commercial' ? 'default' : 'outline'}
              className="max-md:min-h-11"
              aria-pressed={effectiveFilter === 'commercial'}
              onClick={() => setActiveFilter('commercial')}
              data-testid="brief-filter-commercial"
            >
              {t('filterCommercial', { count: String(counts.commercial) })}
            </Button>
          )}
        </div>
      ) : counts.sectionCount >= 2 ? (
        <div className="flex flex-wrap items-center gap-1.5 text-xs" data-testid="brief-section-counts">
          {counts.decisions > 0 && (
            <Badge variant="secondary">{t('filterDecisions', { count: String(counts.decisions) })}</Badge>
          )}
          {counts.items > 0 && (
            <Badge variant="secondary">{t('filterItems', { count: String(counts.items) })}</Badge>
          )}
          {counts.commercial > 0 && (
            <Badge variant="secondary">{t('filterCommercial', { count: String(counts.commercial) })}</Badge>
          )}
        </div>
      ) : null}
      <Facts
        slug={slug}
        facts={facts}
        lines={lines}
        filter={effectiveFilter}
        factScope={factScope}
        highlightedFact={highlightedFact}
      />
      {prepText !== '' && (
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <PrepCopyButton
            text={prepText}
            label={t('copyPrep')}
            copiedLabel={t('copiedPrep')}
            copiedAnnouncement={t('copiedPrepStatus')}
            failedAnnouncement={t('copyPrepFailed')}
            resetKey={`${scopeKey}:${pageKey}`}
            describedBy={describedBy}
            testId="brief-copy-prep"
          />
        </div>
      )}
      <VyWords
        key={scopeKey}
        input={input}
        lines={lines}
        pageKey={pageKey}
        onJumpToFact={handleJumpToFact}
        onAnswerChange={(answer) => {
          if (scopeKeyRef.current !== scopeKey) return;
          setVyState(answer ? { scopeKey, answer } : null);
        }}
      />
    </>
  );
}

const HIGHLIGHT_CLASS = 'rounded bg-accent/60 px-1 ring-1 ring-ring transition-colors';

function BriefOpenItemRow({
  n,
  item,
  domId,
  highlighted,
}: {
  n: number;
  item: SeriesOpenItem;
  domId: string;
  highlighted: boolean;
}) {
  const series = useTranslations('meetings.series');
  const { members } = useMe();
  const who = item.whoUserId ? memberLabel(members, item.whoUserId, item.who) : (item.assigneeSeat ?? item.who);
  return (
    <li
      id={domId}
      className={highlighted ? `flex flex-wrap items-center gap-2 ${HIGHLIGHT_CLASS}` : 'flex flex-wrap items-center gap-2'}
      data-testid="brief-fact"
      data-assigned={item.assigned}
      data-highlighted={highlighted ? 'true' : undefined}
    >
      <FactNumber n={n} />
      <span className="font-medium">{item.title}</span>
      {who !== '' && <span className="text-muted-foreground">{who}</span>}
      {item.assigned ? item.taskStatus && <Badge variant="outline">{series(`status.${item.taskStatus}`)}</Badge> : <Badge variant="secondary">{series('unassigned')}</Badge>}
      {briefItemDue(item) !== null && <span className="text-xs text-muted-foreground">{series('due', { date: briefItemDue(item) as string })}</span>}
    </li>
  );
}

// The numbered facts, grouped: the number is the one a sentence of Vy cites.
function Facts({
  slug,
  facts,
  lines,
  filter,
  factScope,
  highlightedFact,
}: {
  slug: string;
  facts: BriefFacts;
  lines: readonly BriefLine[];
  filter: BriefFilter;
  factScope: string;
  highlightedFact: number | null;
}) {
  const t = useTranslations('meetings.brief');
  const f = useFormat();
  const of = (kind: BriefLine['kind']) => lines.filter((l) => l.kind === kind);
  const decisions = of('decision');
  const items = of('item');
  const deals = of('deal');
  const supplierPayable = of('supplier_payable');
  const supplierBills = of('supplier_bill');
  const hasSupplier = facts.supplier !== null && (supplierPayable.length > 0 || supplierBills.length > 0);
  const customerReceivable = of('customer_receivable');
  const customerInvoices = of('customer_invoice');
  const hasReceivable = facts.receivable !== null && (customerReceivable.length > 0 || customerInvoices.length > 0);
  const signContracts = of('sign_contract');
  const signObligations = of('sign_obligation');
  const hasSign = facts.sign !== null && (signContracts.length > 0 || signObligations.length > 0);
  const formatMoney = (amount: string, currency: string): string => f.money(amount, currency);
  const rowHighlight = (n: number) => highlightedFact === n;
  return (
    <div className="space-y-3 text-sm">
      {decisions.length > 0 && isBriefSectionVisible('decisions', filter) && (
        <section className="space-y-1" data-testid="brief-decisions">
          <h3 className="text-xs font-medium text-muted-foreground">{t('decisions')}</h3>
          <ol className="space-y-1">
            {decisions.map((line, index) => (
              <li
                key={line.n}
                id={briefFactDomId(factScope, line.n)}
                className={rowHighlight(line.n) ? `flex gap-2 ${HIGHLIGHT_CLASS}` : 'flex gap-2'}
                data-testid="brief-fact"
                data-highlighted={rowHighlight(line.n) ? 'true' : undefined}
              >
                <FactNumber n={line.n} />
                <span>{facts.decisions[index]}</span>
              </li>
            ))}
          </ol>
          {facts.omitted && facts.omitted.decisions > 0 && (
            <p className="text-xs text-muted-foreground" data-testid="brief-more-decisions">
              {t('moreDecisions', { count: String(facts.omitted.decisions) })}
            </p>
          )}
        </section>
      )}
      {items.length > 0 && isBriefSectionVisible('items', filter) && (
        <section className="space-y-1" data-testid="brief-items">
          <h3 className="text-xs font-medium text-muted-foreground">{t('items')}</h3>
          <ol className="space-y-1">
            {items.map((line, index) => {
              const item = facts.items[index];
              return item ? (
                <BriefOpenItemRow
                  key={line.n}
                  n={line.n}
                  item={item}
                  domId={briefFactDomId(factScope, line.n)}
                  highlighted={rowHighlight(line.n)}
                />
              ) : null;
            })}
          </ol>
          {facts.omitted && facts.omitted.items > 0 && (
            <p className="text-xs text-muted-foreground" data-testid="brief-more-items">
              {t('moreItems', { count: String(facts.omitted.items) })}
            </p>
          )}
        </section>
      )}
      {deals.length > 0 && isBriefSectionVisible('deals', filter) && (
        <section className="space-y-1" data-testid="brief-deals">
          <h3 className="text-xs font-medium text-muted-foreground">{facts.customer ? t('deals', { name: facts.customer.name }) : t('dealsNoName')}</h3>
          <ol className="space-y-1">
            {deals.map((line, index) => {
              const deal = facts.deals[index];
              if (!deal) return null;
              return (
                <li
                  key={line.n}
                  id={briefFactDomId(factScope, line.n)}
                  className={rowHighlight(line.n) ? `flex flex-wrap items-center gap-2 ${HIGHLIGHT_CLASS}` : 'flex flex-wrap items-center gap-2'}
                  data-testid="brief-fact"
                  data-highlighted={rowHighlight(line.n) ? 'true' : undefined}
                >
                  <FactNumber n={line.n} />
                  <Link to="/$slug/deals" params={{ slug }} className={`font-medium text-link underline ${PHONE_TARGET}`} title={t('openDeals')} data-testid="brief-deal-link">
                    {deal.title}
                  </Link>
                  {deal.stage !== '' && <Badge variant="outline">{deal.stage}</Badge>}
                  {deal.amount !== null && <span>{f.money(deal.amount)}</span>}
                  {deal.expectedClose && <span className="text-xs text-muted-foreground">{t('closeOn', { date: f.date(deal.expectedClose) })}</span>}
                </li>
              );
            })}
          </ol>
          {facts.omitted?.moreDeals === true && (
            <p className="text-xs text-muted-foreground" data-testid="brief-more-deals">
              {t('moreDeals')}
            </p>
          )}
        </section>
      )}
      {hasSupplier && facts.supplier && isBriefSectionVisible('supplier', filter) && (
        <section className="space-y-1" data-testid="brief-supplier">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-xs font-medium text-muted-foreground">{facts.customer ? t('supplier', { name: facts.customer.name }) : t('supplierNoName')}</h3>
            <Link to="/$slug/vendors" params={{ slug }} className={`text-xs font-medium text-link underline ${PHONE_TARGET}`} data-testid="brief-vendor-link">
              {t('openVendors')}
            </Link>
          </div>
          {facts.supplier.payableCount === 0 && (
            <p className="text-xs text-muted-foreground" data-testid="brief-supplier-settled">
              {t('supplierNoPayable')}
            </p>
          )}
          <ol className="space-y-1">
            {supplierPayable[0] && (
              <li
                key={supplierPayable[0].n}
                id={briefFactDomId(factScope, supplierPayable[0].n)}
                className={rowHighlight(supplierPayable[0].n) ? `flex flex-wrap items-center gap-2 ${HIGHLIGHT_CLASS}` : 'flex flex-wrap items-center gap-2'}
                data-testid="brief-fact"
                data-highlighted={rowHighlight(supplierPayable[0].n) ? 'true' : undefined}
              >
                <FactNumber n={supplierPayable[0].n} />
                <span className="font-medium">
                  {t('supplierPayable', {
                    totals: facts.supplier.payableTotals.map((total) => formatMoney(total.amount, total.currency)).join(', '),
                    count: facts.supplier.payableCount,
                  })}
                </span>
                {facts.supplier.omittedCurrencyCount > 0 && (
                  <Badge variant="outline" data-testid="brief-supplier-omitted-currencies">
                    {t('supplierPayableOmittedCurrencies', { count: facts.supplier.omittedCurrencyCount })}
                  </Badge>
                )}
                {facts.supplier.oldestPayableDate !== null && (
                  <span className="text-xs text-muted-foreground">{t('supplierPayableSince', { date: f.date(facts.supplier.oldestPayableDate) })}</span>
                )}
              </li>
            )}
            {supplierBills.map((line, index) => {
              const bill = facts.supplier?.recentBills[index];
              if (!bill) return null;
              return (
                <li
                  key={line.n}
                  id={briefFactDomId(factScope, line.n)}
                  className={rowHighlight(line.n) ? `flex flex-wrap items-center gap-2 ${HIGHLIGHT_CLASS}` : 'flex flex-wrap items-center gap-2'}
                  data-testid="brief-fact"
                  data-highlighted={rowHighlight(line.n) ? 'true' : undefined}
                >
                  <FactNumber n={line.n} />
                  <span className="font-medium">{bill.number !== '' ? bill.number : t('supplierBillNoNumber')}</span>
                  <span className="text-xs text-muted-foreground">{f.date(bill.date)}</span>
                  <span>{formatMoney(bill.total, bill.currency)}</span>
                  <Badge variant={bill.paid ? 'success' : 'outline'}>{bill.paid ? t('billPaid') : t('billUnpaid')}</Badge>
                </li>
              );
            })}
          </ol>
        </section>
      )}
      {hasReceivable && facts.receivable && isBriefSectionVisible('receivable', filter) && (
        <section className="space-y-1" data-testid="brief-receivable">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-xs font-medium text-muted-foreground">{facts.customer ? t('receivable', { name: facts.customer.name }) : t('receivableNoName')}</h3>
            <Link to="/$slug/customers" params={{ slug }} className={`text-xs font-medium text-link underline ${PHONE_TARGET}`} data-testid="brief-customer-receivables-link">
              {t('openCustomers')}
            </Link>
          </div>
          {facts.receivable.openCount === 0 && (
            <p className="text-xs text-muted-foreground" data-testid="brief-receivable-settled">
              {t('receivableNoOpen')}
              {facts.receivable.lastPaidDate !== null ? ` (${t('receivableLastPaid', { date: f.date(facts.receivable.lastPaidDate) })})` : ''}
            </p>
          )}
          <ol className="space-y-1">
            {customerReceivable[0] && (
              <li
                key={customerReceivable[0].n}
                id={briefFactDomId(factScope, customerReceivable[0].n)}
                className={rowHighlight(customerReceivable[0].n) ? `flex flex-wrap items-center gap-2 ${HIGHLIGHT_CLASS}` : 'flex flex-wrap items-center gap-2'}
                data-testid="brief-fact"
                data-highlighted={rowHighlight(customerReceivable[0].n) ? 'true' : undefined}
              >
                <FactNumber n={customerReceivable[0].n} />
                <span className="font-medium">
                  {t('receivableOpen', {
                    totals: facts.receivable.openTotals.map((total) => formatMoney(total.amount, total.currency)).join(', '),
                    count: facts.receivable.openCount,
                  })}
                </span>
                {facts.receivable.omittedCurrencyCount > 0 && (
                  <Badge variant="outline" data-testid="brief-receivable-omitted-currencies">
                    {t('receivableOmittedCurrencies', { count: facts.receivable.omittedCurrencyCount })}
                  </Badge>
                )}
                {facts.receivable.overdueCount > 0 && facts.receivable.overdueTotals.length > 0 && (
                  <Badge variant="warning" data-testid="brief-receivable-overdue">
                    {t('receivableOverdue', {
                      count: facts.receivable.overdueCount,
                      totals: facts.receivable.overdueTotals.map((total) => formatMoney(total.amount, total.currency)).join(', '),
                    })}
                  </Badge>
                )}
                {facts.receivable.oldestOverdueDate !== null && (
                  <span className="text-xs text-muted-foreground" data-testid="brief-receivable-oldest-overdue">
                    {t('receivableOldestOverdue', { date: f.date(facts.receivable.oldestOverdueDate) })}
                  </span>
                )}
                {facts.receivable.lastPaidDate !== null && (
                  <span className="text-xs text-muted-foreground" data-testid="brief-receivable-last-paid">
                    {t('receivableLastPaid', { date: f.date(facts.receivable.lastPaidDate) })}
                  </span>
                )}
              </li>
            )}
            {customerInvoices.map((line, index) => {
              const inv = facts.receivable?.recentInvoices[index];
              if (!inv) return null;
              const badgeVariant = inv.status === 'paid' ? 'success' : inv.status === 'overdue' ? 'warning' : 'outline';
              const statusLabel = inv.status === 'paid' ? t('invoicePaid') : inv.status === 'overdue' ? t('invoiceOverdue') : t('invoiceOpen');
              return (
                <li
                  key={line.n}
                  id={briefFactDomId(factScope, line.n)}
                  className={rowHighlight(line.n) ? `flex flex-wrap items-center gap-2 ${HIGHLIGHT_CLASS}` : 'flex flex-wrap items-center gap-2'}
                  data-testid="brief-fact"
                  data-highlighted={rowHighlight(line.n) ? 'true' : undefined}
                >
                  <FactNumber n={line.n} />
                  <Link to="/$slug/documents" params={{ slug }} className={`font-medium text-link underline ${PHONE_TARGET}`} data-testid="brief-receivable-invoice-link">
                    {inv.number !== '' ? inv.number : t('receivableInvoiceNoNumber')}
                  </Link>
                  <span className="text-xs text-muted-foreground">{f.date(inv.issuedOn)}</span>
                  <span className="text-xs text-muted-foreground">{t('receivableDueOn', { date: f.date(inv.dueOn) })}</span>
                  <span>{formatMoney(inv.total, inv.currency)}</span>
                  <Badge variant={badgeVariant}>{statusLabel}</Badge>
                </li>
              );
            })}
          </ol>
        </section>
      )}
      {hasSign && facts.sign && isBriefSectionVisible('sign', filter) && (
        <section className="space-y-1" data-testid="brief-sign">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-xs font-medium text-muted-foreground">{facts.customer ? t('sign', { name: facts.customer.name }) : t('signNoName')}</h3>
            <Link to="/$slug/sign/envelopes" params={{ slug }} className={`text-xs font-medium text-link underline ${PHONE_TARGET}`} data-testid="brief-sign-list-link">
              {t('openSign')}
            </Link>
          </div>
          <ol className="space-y-1">
            {signContracts.map((line, index) => {
              const contract = facts.sign?.contracts[index];
              if (!contract) return null;
              return (
                <li
                  key={line.n}
                  id={briefFactDomId(factScope, line.n)}
                  className={rowHighlight(line.n) ? `flex flex-wrap items-center gap-2 ${HIGHLIGHT_CLASS}` : 'flex flex-wrap items-center gap-2'}
                  data-testid="brief-fact"
                  data-highlighted={rowHighlight(line.n) ? 'true' : undefined}
                >
                  <FactNumber n={line.n} />
                  <Link
                    to="/$slug/sign/envelopes/$id"
                    params={{ slug, id: contract.id }}
                    className={`font-medium text-link underline ${PHONE_TARGET}`}
                    data-testid="brief-sign-contract-link"
                  >
                    {contract.title}
                  </Link>
                  <Badge variant={contract.status === 'completed' ? 'success' : 'outline'}>
                    {t(`signStatus.${contract.status}`)}
                  </Badge>
                  <span className="text-xs text-muted-foreground">
                    {t('signProgress', { signed: String(contract.signedCount), total: String(contract.signerCount) })}
                  </span>
                  {contract.expiresAt !== null && contract.status !== 'completed' && (
                    <span className="text-xs text-muted-foreground">
                      {t('signExpires', { date: f.date(vnDateOf(contract.expiresAt)) })}
                    </span>
                  )}
                  {contract.completedAt !== null && contract.status === 'completed' && (
                    <span className="text-xs text-muted-foreground">
                      {t('signCompleted', { date: f.date(vnDateOf(contract.completedAt)) })}
                    </span>
                  )}
                </li>
              );
            })}
            {signObligations.map((line, index) => {
              const obl = facts.sign?.obligations[index];
              if (!obl) return null;
              return (
                <li
                  key={line.n}
                  id={briefFactDomId(factScope, line.n)}
                  className={rowHighlight(line.n) ? `flex flex-wrap items-center gap-2 ${HIGHLIGHT_CLASS}` : 'flex flex-wrap items-center gap-2'}
                  data-testid="brief-fact"
                  data-highlighted={rowHighlight(line.n) ? 'true' : undefined}
                >
                  <FactNumber n={line.n} />
                  <Link
                    to="/$slug/sign/envelopes/$id"
                    params={{ slug, id: obl.envelopeId }}
                    className={`font-medium text-link underline ${PHONE_TARGET}`}
                    data-testid="brief-sign-obligation-link"
                  >
                    {obl.title}
                  </Link>
                  {obl.contractValue !== null && <span>{formatMoney(obl.contractValue, obl.currency)}</span>}
                  {obl.expiryDate !== null && (
                    <span className="text-xs text-muted-foreground">
                      {t('signObligationExpiry', { date: f.date(obl.expiryDate) })}
                    </span>
                  )}
                  {obl.renewalNoticeDate !== null && (
                    <span className="text-xs text-muted-foreground">
                      {t('signObligationNotice', { date: f.date(obl.renewalNoticeDate) })}
                    </span>
                  )}
                  {obl.autoRenew && <Badge variant="outline">{t('signAutoRenew')}</Badge>}
                  {obl.pendingCount > 0 && (
                    <Badge variant={obl.overdueCount > 0 ? 'warning' : 'outline'} data-testid="brief-sign-obligation-pending">
                      {t('signObligationPending', { count: obl.pendingCount })}
                      {obl.overdueCount > 0 ? ` (${t('signObligationOverdue', { count: String(obl.overdueCount) })})` : ''}
                    </Badge>
                  )}
                  {obl.pendingItems.map((item) => (
                    <span key={item.id} className="text-xs text-muted-foreground" data-testid="brief-sign-obligation-item">
                      {item.title}
                      {item.dueDate !== null ? ` (${t('signObligationDue', { date: f.date(item.dueDate) })})` : ''}
                    </span>
                  ))}
                </li>
              );
            })}
          </ol>
        </section>
      )}
      {facts.customer && deals.length === 0 && !hasSupplier && !hasReceivable && !hasSign && isBriefSectionVisible('deals', filter) && (
        <Link to="/$slug/contacts" params={{ slug }} className={`text-sm text-link underline ${PHONE_TARGET}`} title={t('openContacts')} data-testid="brief-customer-link">
          {facts.customer.name}
        </Link>
      )}
    </div>
  );
}

// The click: Vy's two or three sentences. Absent when AI is off (no model, the deployment's switch, no right to work with Vy), with the reason said when the member could expect it to be there.
function VyWords({
  input,
  lines,
  pageKey,
  onJumpToFact,
  onAnswerChange,
}: {
  input: BriefTarget;
  lines: BriefLine[];
  pageKey: string;
  onJumpToFact: (factNumber: number) => void;
  onAnswerChange: (answer: BriefAnswer | null) => void;
}) {
  const t = useTranslations('meetings.brief');
  const ask = useTranslations('meetings.ask');
  const f = useFormat();
  const status = useQuery({ ...orpc.meetings.brief.status.queryOptions({ input: {} }), ...READ_ONCE });
  const ai = useAiAvailability('meetings');
  const blockedId = useId();
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const write = useMutation({
    mutationFn: (): Promise<BriefAnswer> => orpc.meetings.brief.write.call(input),
    onMutate: () => {
      if (mountedRef.current) onAnswerChange(null);
    },
    onSuccess: (answer) => {
      if (mountedRef.current) onAnswerChange(answer);
    },
    onError: () => {
      if (mountedRef.current) onAnswerChange(null);
    },
  });
  if (!status.data || lines.length === 0) return null;
  const blocked = askBlocked(status.data, ai.status);
  // With AI off the facts above are the whole brief: no button and no message about what is not there.
  if (blocked === 'off' || blocked === 'noModel') return null;
  const cost = status.data.estimate?.cost ?? null;
  const tokens = status.data.estimate ? status.data.estimate.inputTokens + status.data.estimate.outputTokens : null;
  return (
    <div className="space-y-2 border-t border-border pt-3" data-testid="brief-vy">
      <div className="flex flex-wrap items-center gap-2">
        <AiActionButton
          size="sm"
          variant="outline"
          className="max-md:min-h-11"
          loading={write.isPending}
          disabled={write.isPending}
          blockedReason={blocked !== null ? ask(`blocked.${blocked}`) : null}
          blockedReasonId={blockedId}
          onClick={() => write.mutate()}
          data-testid="brief-write"
        >
          {t('submit')}
        </AiActionButton>
        {blocked !== null && (
          <span className="text-xs text-muted-foreground" role="status" id={blockedId} data-testid="brief-blocked">
            {ask(`blocked.${blocked}`)}
          </span>
        )}
        {blocked === null && cost !== null && <span className="text-xs text-muted-foreground">{t('estimate', { cost: f.aiAmount(cost) })}</span>}
        {blocked === null && cost === null && tokens !== null && <span className="text-xs text-muted-foreground">{t('estimateTokens', { tokens: f.number(tokens) })}</span>}
      </div>
      <div aria-live="polite" className="space-y-2">
        {write.isPending && <p className="text-xs">{t('running')}</p>}
        {write.error && <ErrorText>{errorMessage(write.error)}</ErrorText>}
        {write.data && <BriefResult answer={write.data} pageKey={pageKey} onJumpToFact={onJumpToFact} />}
      </div>
    </div>
  );
}

// The answer from the server's answer alone: the sentences with the numbers of the facts they rest on, or "nothing to add", or the fixed words of a failure.
export function BriefResult({
  answer,
  pageKey,
  onJumpToFact,
}: {
  answer: BriefAnswer;
  pageKey?: string;
  onJumpToFact?: ((factNumber: number) => void) | undefined;
}) {
  const t = useTranslations('meetings.brief');
  if (answer.state === 'written') {
    return (
      <div className="space-y-2 rounded-lg border border-border bg-card p-3" data-testid="brief-answer">
        <p className="text-sm font-semibold">{t('answerTitle')}</p>
        <ol className="space-y-2">
          {answer.sentences.map((sentence, index) => (
            <li key={index} className="space-y-1" data-testid="brief-sentence">
              <p className="whitespace-pre-wrap text-sm">{sentence.text}</p>
              {onJumpToFact ? (
                <div className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
                  <span>{`${t('citesLabel')} `}</span>
                  {sentence.facts.map((factNumber, factIndex) => (
                    <span key={`${index}-${factIndex}-${factNumber}`} className="inline-flex items-center">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-6 min-w-6 px-1.5 text-xs max-md:min-h-11 max-md:min-w-11"
                        aria-label={t('jumpToFact', { n: String(factNumber) })}
                        data-testid={`brief-cite-${factNumber}`}
                        onClick={() => onJumpToFact(factNumber)}
                      >
                        {String(factNumber)}
                      </Button>
                      {factIndex < sentence.facts.length - 1 && <span aria-hidden="true">{', '}</span>}
                    </span>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">{t('cites', { numbers: sentence.facts.join(', ') })}</p>
              )}
            </li>
          ))}
        </ol>
        {answer.dropped > 0 && <p className="text-xs text-muted-foreground">{t('dropped', { count: String(answer.dropped) })}</p>}
        {pageKey !== undefined && answer.factsKey !== undefined && answer.factsKey !== pageKey && (
          <p className="text-xs text-destructive" role="status" data-testid="brief-stale">
            {t('stale')}
          </p>
        )}
        <p className="text-xs text-muted-foreground">{t('private')}</p>
      </div>
    );
  }
  return answer.state === 'failed' ? (
    <div data-testid="brief-failed">
      <ErrorText>{`${t('failed')} ${t(`codes.${briefFailureKey(answer.errorCode)}`)}`}</ErrorText>
    </div>
  ) : (
    <p className="text-sm text-muted-foreground" data-testid="brief-none">
      {t('none')}
    </p>
  );
}

// On the card of an upcoming calendar event: the brief opens on a click, so listing the day's events reads nothing. The event is the member's own, not recorded yet.
export function AgendaBrief({ slug, agendaId, describedBy }: { slug: string; agendaId: string; describedBy?: string }) {
  const t = useTranslations('meetings.brief');
  const [open, setOpen] = useState(false);
  return (
    <div className="w-full space-y-2" data-testid="agenda-brief">
      {/* `describedBy` names the event the button acts on (a row of many "Show the brief" buttons, WCAG 2.4.6), and the target is 44 px on a phone. */}
      <Button size="sm" variant="ghost" className="max-md:min-h-11" onClick={() => setOpen((v) => !v)} aria-expanded={open} aria-describedby={describedBy}>
        {open ? t('hide') : t('show')}
      </Button>
      {open && <MeetingBrief slug={slug} agendaId={agendaId} emptyNote />}
    </div>
  );
}
