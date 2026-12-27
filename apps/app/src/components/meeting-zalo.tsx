// SPDX-License-Identifier: AGPL-3.0-only
// "Gửi qua Zalo" (Meetings B5, #3169, docs/plan/meetings-integrations.md 5.3): on a published result of a meeting linked to a customer who has a Zalo conversation in Hộp thư, the recorder
// ticks the lines of the published minutes the customer needs and opens that thread with a short text in its reply box. Nothing is sent from here and no AI takes part: the text is built
// by code from the ticked lines (never the transcript, the audio, an attendee's details or an action item's owner), the person reads, edits and presses Hộp thư's own Send button, and the
// existing send path decides the rest (the 48-hour window, plan errors, `send_state`). When the thread's reply window is closed the button is disabled with the reason: Ludy sends no
// template and no paid message. The thread and its window come from the queries Hộp thư and the CRM already have; no Zalo client, webhook or connection is added.
import { useQueries, useQuery } from '@tanstack/react-query';
import { useNavigate, useParams } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { MEETING_ZALO_DRAFT_MAX, buildMeetingZaloDraft, type ActionItemView, type ConversationDetail } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { ErrorText } from './ui.tsx';
import { orpc } from '../lib/api.ts';
import { copyInsightsText } from '../lib/meeting-insights-workbench.ts';
import { computeZaloBudget, formatZaloCopyFallback, normalizeZaloKey, selectAllZaloKeys } from '../lib/meeting-share-governance-workbench.ts';
import { putReplyHandoff, takeReplyHandoff } from '../lib/reply-handoff.ts';
import { installedModules, useModulesVersion } from '../lib/org-modules.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { useCopyFeedback } from '../lib/use-copy-feedback.ts';

const ZALO = 'zalo_oa';
// A customer with many Zalo threads is rare; the panel offers the latest few.
const THREADS_MAX = 5;
// Bound linked-party fan-out so a meeting with many CRM links cannot issue unbounded conversation RPCs.
export const PARTY_IDS_MAX = 20;
const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/u;
// The window can close between two looks: the thread is read again when the panel is seen, never trusted for long.
const FRESH = { staleTime: 30_000, refetchOnWindowFocus: true } as const;
// A page left open is looked at again every minute only while the Zalo section is visible or focused, and the window is also compared with the clock below.
export const WINDOW_POLL_MS = 60_000;

const REPLY_BLOCKED_REASONS = {
  channel_inactive: 'replyBlocked.channel_inactive',
  not_supported: 'replyBlocked.not_supported',
  window_closed: 'replyBlocked.window_closed',
  business_stopped: 'replyBlocked.business_stopped',
  business_read_only: 'replyBlocked.business_read_only',
  window_closed_whatsapp: 'replyBlocked.window_closed_whatsapp',
} as const;

export type ZaloReplyBlockedReason = keyof typeof REPLY_BLOCKED_REASONS;

export function normalizeZaloReplyReason(reason: unknown): ZaloReplyBlockedReason {
  return typeof reason === 'string' && Object.hasOwn(REPLY_BLOCKED_REASONS, reason)
    ? (reason as ZaloReplyBlockedReason)
    : 'not_supported';
}

// Fail-closed reply-window expiry check: absent deadlines defer to reply.allowed, while any unparseable or elapsed timestamp treats the window as closed.
export function isZaloWindowExpired(windowEnd: string | null | undefined, nowMs: number = Date.now()): boolean {
  if (windowEnd == null) return false;
  if (!Number.isFinite(nowMs)) return true;
  const ts = typeof windowEnd === 'string' && windowEnd.trim() !== '' ? Date.parse(windowEnd) : Number.NaN;
  return !Number.isFinite(ts) || ts <= nowMs;
}

// Strict YYYY-MM-DD -> DD/MM/YYYY formatting matching dayText in @ludy/kernel-contract plus calendar validity.
export function formatZaloDueDate(whenDate: string | null | undefined): string | null {
  if (typeof whenDate !== 'string') return null;
  const match = ISO_DAY_RE.exec(whenDate);
  if (!match) return null;
  const yearPart = match[1];
  const monthPart = match[2];
  const dayPart = match[3];
  if (!yearPart || !monthPart || !dayPart) return null;
  const year = Number(yearPart);
  const month = Number(monthPart);
  const day = Number(dayPart);
  // A year before 100 is refused outright, as the open-actions filters do: Date.UTC reads 0-99 as 1900-1999, so no meeting names such a day.
  if (year < 100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) {
    return null;
  }
  return `${dayPart}/${monthPart}/${yearPart}`;
}

export function dedupeZaloPartyIds(
  links: ReadonlyArray<{ kind: string; targetId: string }> | undefined,
  max: number = PARTY_IDS_MAX,
): string[] {
  const limit = typeof max === 'number' && Number.isFinite(max) ? Math.max(0, Math.floor(max)) : PARTY_IDS_MAX;
  if (limit === 0 || !links) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const link of links) {
    if (link.kind !== 'party' || typeof link.targetId !== 'string') continue;
    const id = link.targetId.trim();
    if (id === '' || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= limit) break;
  }
  return out;
}

function parseTimestampMs(value: string | null | undefined): number | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export function zaloWindowPollInterval(active: boolean): number | false {
  return active ? WINDOW_POLL_MS : false;
}

export function useZaloSectionActive(sectionEl: HTMLElement | null): boolean {
  const [inView, setInView] = useState(false);
  const [focused, setFocused] = useState(false);
  const [pageVisible, setPageVisible] = useState(() => (typeof document === 'undefined' ? false : document.visibilityState !== 'hidden'));

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibility = () => setPageVisible(document.visibilityState !== 'hidden');
    onVisibility();
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  useEffect(() => {
    if (!sectionEl) {
      setInView(false);
      setFocused(false);
      return;
    }
    const hasObserver = typeof IntersectionObserver === 'function';
    setInView(!hasObserver);
    setFocused(typeof document !== 'undefined' && document.activeElement instanceof Node ? sectionEl.contains(document.activeElement) : false);
    const onFocusIn = () => setFocused(true);
    const onFocusOut = (e: FocusEvent) => {
      const next = e.relatedTarget;
      if (!(next instanceof Node) || !sectionEl.contains(next)) setFocused(false);
    };
    sectionEl.addEventListener('focusin', onFocusIn);
    sectionEl.addEventListener('focusout', onFocusOut);
    let observer: IntersectionObserver | undefined;
    if (hasObserver) {
      observer = new IntersectionObserver((entries) => {
        const latest = entries[entries.length - 1];
        if (latest) setInView(latest.isIntersecting);
      });
      observer.observe(sectionEl);
    }
    return () => {
      sectionEl.removeEventListener('focusin', onFocusIn);
      sectionEl.removeEventListener('focusout', onFocusOut);
      observer?.disconnect();
    };
  }, [sectionEl]);

  return pageVisible && (inView || focused);
}

const installed = (): boolean => {
  const modules = installedModules();
  return modules.includes('crm') && modules.includes('social');
};

export interface ZaloThread {
  id: string;
  lastMessageAt: string | null;
}

// The customer's Zalo direct threads, newest first, from the contacts the meeting is linked to (the CRM's own query: it follows merged duplicates and the company, and the database's
// restrictive policy shows a member only the direct messages they may read).
export function zaloThreadsOf(lists: ReadonlyArray<ReadonlyArray<{ id: string; kind: string; channel: { provider: string }; lastMessageAt: string | null }> | undefined>): ZaloThread[] {
  const found = new Map<string, { thread: ZaloThread; ms: number | null }>();
  for (const list of lists) {
    for (const c of list ?? []) {
      if (c.kind !== 'direct' || c.channel.provider !== ZALO) continue;
      const nextMs = parseTimestampMs(c.lastMessageAt);
      const normalized: ZaloThread = { id: c.id, lastMessageAt: nextMs !== null ? c.lastMessageAt : null };
      const prev = found.get(c.id);
      if (!prev) {
        found.set(c.id, { thread: normalized, ms: nextMs });
      } else if (nextMs !== null && (prev.ms === null || nextMs > prev.ms)) {
        found.set(c.id, { thread: normalized, ms: nextMs });
      }
    }
  }
  return [...found.values()]
    .sort((a, b) => {
      const aMs = a.ms ?? Number.NEGATIVE_INFINITY;
      const bMs = b.ms ?? Number.NEGATIVE_INFINITY;
      if (aMs !== bMs) return bMs - aMs;
      if (a.thread.id === b.thread.id) return 0;
      return b.thread.id > a.thread.id ? 1 : -1;
    })
    .map((entry) => entry.thread)
    .slice(0, THREADS_MAX);
}

export function MeetingZalo({
  meetingId,
  title,
  summary,
  decisions,
  items,
  idPrefix = '',
}: {
  meetingId: string;
  title: string;
  summary: string | null;
  decisions: readonly string[];
  items: readonly ActionItemView[];
  idPrefix?: string | undefined;
}) {
  useModulesVersion(); // the apps of the org can change while this screen is open
  const on = installed();
  const links = useQuery({ ...orpc.meetings.links.list.queryOptions({ input: { meetingId } }), enabled: on });
  const partyIds = on ? dedupeZaloPartyIds(links.data) : [];
  const lists = useQueries({ queries: partyIds.map((partyId) => ({ ...orpc.crm.contacts.conversations.queryOptions({ input: { partyId } }), ...FRESH, enabled: on, retry: false })) });
  const threads = zaloThreadsOf(lists.map((q) => q.data));
  if (!on || threads.length === 0) return null;
  return (
    <ZaloPanelHost
      meetingId={meetingId}
      title={title}
      summary={summary}
      decisions={decisions}
      items={items}
      threads={threads}
      idPrefix={idPrefix}
    />
  );
}

// Keep router hook access behind the `on && threads.length > 0` gate so screens rendered without a router context (when the panel is hidden) never throw in useParams().
function ZaloPanelHost({
  meetingId,
  title,
  summary,
  decisions,
  items,
  threads,
  idPrefix = '',
}: {
  meetingId: string;
  title: string;
  summary: string | null;
  decisions: readonly string[];
  items: readonly ActionItemView[];
  threads: readonly ZaloThread[];
  idPrefix?: string | undefined;
}) {
  const params = useParams({ strict: false }) as { slug?: unknown } | undefined;
  const rawSlug = typeof params?.slug === 'string' ? params.slug.trim() : '';
  const slug = rawSlug.length > 0 ? rawSlug : null;
  return (
    <ZaloPanel
      key={`${slug ?? ''}:${meetingId}`}
      slug={slug}
      title={title}
      summary={summary}
      decisions={decisions}
      items={items}
      threads={threads}
      idPrefix={idPrefix}
    />
  );
}

function ZaloPanel({
  slug,
  title,
  summary,
  decisions,
  items,
  threads,
  idPrefix = '',
}: {
  slug: string | null;
  title: string;
  summary: string | null;
  decisions: readonly string[];
  items: readonly ActionItemView[];
  threads: readonly ZaloThread[];
  idPrefix?: string | undefined;
}) {
  const t = useTranslations('meetings.zalo');
  const tc = useTranslations('conversations');
  const navigate = useNavigate();
  const [sectionEl, setSectionEl] = useState<HTMLElement | null>(null);
  const sectionActive = useZaloSectionActive(sectionEl);
  const pollInterval = zaloWindowPollInterval(sectionActive);
  const details = useQueries({ queries: threads.map((th) => ({ ...orpc.conversations.get.queryOptions({ input: { conversationId: th.id } }), ...FRESH, refetchInterval: pollInterval, retry: false })) });
  const [picked, setPicked] = useState<string | null>(null);
  const [includeSummary, setIncludeSummary] = useState(false);
  // Ticks are kept by what was ticked (a decision's text, an item's id), never by position: when the results change under an open panel (a new publish), a tick follows its line or goes.
  const [tickedDecisions, setTickedDecisions] = useState<readonly string[]>([]);
  const [tickedItems, setTickedItems] = useState<readonly string[]>([]);
  const [storageFailed, setStorageFailed] = useState(false);
  const [opening, setOpening] = useState(false);
  const [, setWindowTick] = useState(0);
  const mountedRef = useRef(true);
  const openingRef = useRef(false);
  const copyFallback = useCopyFeedback(copyInsightsText);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      openingRef.current = false;
    };
  }, []);

  const index = Math.max(0, threads.findIndex((th) => th.id === picked));
  const thread = threads[index];
  const detail = details[index]?.data as ConversationDetail | undefined;
  const failed = details[index]?.error;

  const draft = buildMeetingZaloDraft({
    title,
    summary,
    includeSummary,
    decisions,
    tickedDecisions: decisions.flatMap((d, i) => {
      const key = normalizeZaloKey(d);
      return key !== '' && tickedDecisions.includes(key) ? [i] : [];
    }),
    items: items.map((i) => ({ title: i.title, whenDate: i.whenDate })),
    tickedItems: items.flatMap((it, i) => {
      const key = normalizeZaloKey(it.id);
      return key !== '' && tickedItems.includes(key) ? [i] : [];
    }),
    labels: {
      heading: (name) => t('heading', { title: name }),
      summary: t('draftSummary'),
      decisions: t('draftDecisions'),
      items: t('draftItems'),
      due: (date) => t('draftDue', { date }),
    },
  });

  const copyContextKey = `${thread?.id ?? ''}\0${draft.text}`;
  const prevCopyContextRef = useRef(copyContextKey);
  const { reset: resetCopyFallback } = copyFallback;

  useEffect(() => {
    if (prevCopyContextRef.current === copyContextKey) return;
    prevCopyContextRef.current = copyContextKey;
    resetCopyFallback();
  }, [copyContextKey, resetCopyFallback]);

  if (!thread) return null;
  const toggle = (list: readonly string[], key: string, on: boolean): string[] => (on ? [...new Set([...list, key])] : list.filter((x) => x !== key));
  // Open only while the last read says so, the read did not fail, and the window's own end has not passed on the clock (a page left open); the send command checks again.
  const windowEnd = detail?.conversation.replyWindowUntil ?? null;
  const expired = isZaloWindowExpired(windowEnd, Date.now());
  const replyAllowed = detail?.reply.allowed === true;
  const allowed = replyAllowed && !failed && !expired;
  // A thread that cannot be read now (access taken away, a network error) is not offered: the button stays off and says the channel cannot be answered from here.
  const reason: ZaloReplyBlockedReason | null = failed
    ? 'not_supported'
    : detail
      ? !replyAllowed
        ? normalizeZaloReplyReason(detail.reply.reason)
        : expired
          ? 'window_closed'
          : null
      : null;
  const canOpen = Boolean(slug) && allowed && draft.hasLines && draft.fits && !opening;
  const copyableText = draft.hasLines ? formatZaloCopyFallback(draft.text) : '';
  const canCopyFallback = draft.hasLines && copyableText !== '';
  const budget = computeZaloBudget(draft.length, MEETING_ZALO_DRAFT_MAX);
  const selectableDecisionKeys = selectAllZaloKeys(decisions);
  const allDecisionsSelected = selectableDecisionKeys.length > 0 && selectableDecisionKeys.every((k) => tickedDecisions.includes(k));
  const anyDecisionsSelected = selectableDecisionKeys.some((k) => tickedDecisions.includes(k));
  const itemIds = items.map((it) => it.id);
  const selectableItemKeys = selectAllZaloKeys(itemIds);
  const allItemsSelected = selectableItemKeys.length > 0 && selectableItemKeys.every((k) => tickedItems.includes(k));
  const anyItemsSelected = selectableItemKeys.some((k) => tickedItems.includes(k));
  const name = (i: number): string => {
    const d = details[i]?.data as ConversationDetail | undefined;
    return t('threadOption', { name: d?.conversation.contact.partyName ?? d?.conversation.contact.displayName ?? t('noName'), channel: d?.conversation.channel.displayName ?? 'Zalo' });
  };

  const open = async () => {
    if (openingRef.current || !canOpen || !slug) return;
    if (isZaloWindowExpired(windowEnd, Date.now())) {
      setStorageFailed(false);
      setWindowTick((n) => n + 1);
      return;
    }
    openingRef.current = true;
    setOpening(true);
    const threadId = thread.id;
    // The text waits for the reply box of that thread (it only exists once the Inbox shows the thread); the address carries the thread, never the text.
    if (!putReplyHandoff(threadId, draft.text)) {
      openingRef.current = false;
      setStorageFailed(true);
      setOpening(false);
      return;
    }
    setStorageFailed(false);
    try {
      await Promise.resolve(navigate({ to: '/$slug/social/inbox', params: { slug }, search: { c: threadId } }));
    } catch {
      if (mountedRef.current) takeReplyHandoff(threadId);
    } finally {
      openingRef.current = false;
      if (mountedRef.current) setOpening(false);
    }
  };

  return (
    <section ref={setSectionEl} className="space-y-3 rounded-lg border border-border p-3" data-testid="meeting-zalo">
      <div className="space-y-1">
        <h3 className="text-sm font-medium text-foreground">{t('title')}</h3>
        <p className="text-xs text-muted-foreground">{t('desc')}</p>
      </div>
      {threads.length > 1 && (
        <div className="space-y-1">
          <label htmlFor={`${idPrefix}zalo-thread`} className="text-xs font-medium text-muted-foreground">
            {t('thread')}
          </label>
          <NativeSelect
            id={`${idPrefix}zalo-thread`}
            className={PHONE_TARGET}
            value={thread.id}
            onChange={(e) => {
              setPicked(e.target.value);
              setStorageFailed(false);
            }}
          >
            {threads.map((th, i) => (
              <NativeSelectOption key={th.id} value={th.id}>
                {name(i)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      )}
      {decisions.length > 0 && (
        <fieldset className="space-y-1">
          <legend className="text-xs font-medium text-muted-foreground">{t('decisions')}</legend>
          <div className="flex flex-wrap items-center gap-1">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className={PHONE_TARGET}
              aria-label={`${t('selectAll')}: ${t('decisions')}`}
              disabled={selectableDecisionKeys.length === 0 || allDecisionsSelected}
              onClick={() => {
                setTickedDecisions(selectableDecisionKeys);
                setStorageFailed(false);
              }}
              data-testid="meeting-zalo-decisions-select-all"
            >
              {t('selectAll')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className={PHONE_TARGET}
              aria-label={`${t('clearAll')}: ${t('decisions')}`}
              disabled={!anyDecisionsSelected}
              onClick={() => {
                setTickedDecisions([]);
                setStorageFailed(false);
              }}
              data-testid="meeting-zalo-decisions-clear-all"
            >
              {t('clearAll')}
            </Button>
          </div>
          {decisions.map((d, i) => {
            const decisionKey = normalizeZaloKey(d);
            return (
              <label key={`d${i}`} className={`flex items-start gap-2 text-sm ${PHONE_TARGET}`}>
                <Checkbox
                  checked={decisionKey !== '' && tickedDecisions.includes(decisionKey)}
                  disabled={decisionKey === ''}
                  onCheckedChange={(on) => {
                    if (decisionKey === '') return;
                    setTickedDecisions((prev) => toggle(prev, decisionKey, on === true));
                    setStorageFailed(false);
                  }}
                />
                <span className="min-w-0 whitespace-pre-wrap break-words">{d}</span>
              </label>
            );
          })}
        </fieldset>
      )}
      {items.length > 0 && (
        <fieldset className="space-y-1">
          <legend className="text-xs font-medium text-muted-foreground">{t('items')}</legend>
          <div className="flex flex-wrap items-center gap-1">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className={PHONE_TARGET}
              aria-label={`${t('selectAll')}: ${t('items')}`}
              disabled={selectableItemKeys.length === 0 || allItemsSelected}
              onClick={() => {
                setTickedItems(selectableItemKeys);
                setStorageFailed(false);
              }}
              data-testid="meeting-zalo-items-select-all"
            >
              {t('selectAll')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className={PHONE_TARGET}
              aria-label={`${t('clearAll')}: ${t('items')}`}
              disabled={!anyItemsSelected}
              onClick={() => {
                setTickedItems([]);
                setStorageFailed(false);
              }}
              data-testid="meeting-zalo-items-clear-all"
            >
              {t('clearAll')}
            </Button>
          </div>
          {items.map((it) => {
            const dueDate = formatZaloDueDate(it.whenDate);
            const itemKey = normalizeZaloKey(it.id);
            return (
              <label key={it.id} className={`flex items-start gap-2 text-sm ${PHONE_TARGET}`}>
                <Checkbox
                  checked={itemKey !== '' && tickedItems.includes(itemKey)}
                  disabled={itemKey === ''}
                  onCheckedChange={(on) => {
                    if (itemKey === '') return;
                    setTickedItems((prev) => toggle(prev, itemKey, on === true));
                    setStorageFailed(false);
                  }}
                />
                <span className="min-w-0 break-words">
                  {it.title}
                  {dueDate !== null && <span className="text-muted-foreground">{` (${t('itemDue', { date: dueDate })})`}</span>}
                </span>
              </label>
            );
          })}
        </fieldset>
      )}
      {summary !== null && summary.trim() !== '' && (
        <div className="space-y-1">
          <label className={`flex items-start gap-2 text-sm ${PHONE_TARGET}`}>
            <Checkbox
              checked={includeSummary}
              onCheckedChange={(on) => {
                setIncludeSummary(on === true);
                setStorageFailed(false);
              }}
            />
            <span>{t('summary')}</span>
          </label>
          <p className="text-xs text-muted-foreground">{t('summaryHint')}</p>
        </div>
      )}
      <div className="space-y-1">
        <label htmlFor={`${idPrefix}zalo-preview`} className="text-xs font-medium text-muted-foreground">
          {t('preview')}
        </label>
        <Textarea
          id={`${idPrefix}zalo-preview`}
          readOnly
          aria-invalid={!draft.fits}
          rows={Math.min(12, Math.max(4, draft.text.split('\n').length))}
          value={draft.text}
        />
        <div className="space-y-1">
          <div
            role="meter"
            aria-label={t('budgetLabel')}
            aria-valuemin={0}
            aria-valuemax={budget.max}
            aria-valuenow={Math.min(budget.length, budget.max)}
            aria-valuetext={t('count', { count: String(draft.length), max: String(MEETING_ZALO_DRAFT_MAX) })}
            className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
            data-testid="meeting-zalo-budget"
            data-tone={budget.tone}
          >
            <div
              className={`h-full transition-all ${budget.tone === 'over' ? 'bg-destructive' : budget.tone === 'near' ? 'bg-warning' : 'bg-primary'}`}
              style={{ width: `${budget.percent}%` }}
            />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className={draft.fits ? 'text-xs text-muted-foreground' : 'text-xs text-destructive'}>{t('count', { count: String(draft.length), max: String(MEETING_ZALO_DRAFT_MAX) })}</p>
            <p className={budget.tone === 'over' ? 'text-xs text-destructive' : 'text-xs text-muted-foreground'} data-testid="meeting-zalo-budget-remaining">
              {budget.remaining >= 0
                ? t('budgetRemaining', { count: String(budget.remaining) })
                : t('budgetOver', { count: String(Math.abs(budget.remaining)) })}
            </p>
          </div>
        </div>
        {!draft.fits && <ErrorText>{t('tooLong')}</ErrorText>}
        {!draft.hasLines && <p className="text-xs text-muted-foreground">{t('nothing')}</p>}
      </div>
      {!detail && !failed && (
        <p role="status" aria-live="polite" className="text-xs text-muted-foreground" data-testid="meeting-zalo-loading">
          {t('loading')}
        </p>
      )}
      {reason !== null && (
        <div className="space-y-1">
          <p className="text-xs text-foreground" role="status" data-testid="meeting-zalo-closed">
            {t('closed', { reason: tc(REPLY_BLOCKED_REASONS[reason]) })}
          </p>
          <p className="text-xs text-muted-foreground" data-testid="meeting-zalo-copy-fallback-hint">
            {t('copyFallbackHint')}
          </p>
        </div>
      )}
      {storageFailed && <ErrorText>{t('storageFailed')}</ErrorText>}
      <p className="text-xs text-muted-foreground">{t('sendNote')}</p>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" className={PHONE_TARGET} disabled={!canOpen} loading={opening} onClick={() => void open()} data-testid="meeting-zalo-open">
          {t('open')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className={PHONE_TARGET}
          disabled={!canCopyFallback}
          onClick={() => {
            if (copyableText !== '') copyFallback.run(copyableText);
          }}
          data-testid="meeting-zalo-copy"
        >
          {t('copyFallback')}
        </Button>
      </div>
      <p role="status" aria-live="polite" className="text-xs text-muted-foreground empty:hidden" data-testid="meeting-zalo-copy-status">
        {copyFallback.state === 'copied' ? t('copied') : copyFallback.state === 'failed' ? t('copyFailed') : ''}
      </p>
    </section>
  );
}
