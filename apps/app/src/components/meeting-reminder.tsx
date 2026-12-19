// SPDX-License-Identifier: AGPL-3.0-only
// "Soạn nhắc việc" (Meetings #6055, docs/plan/meetings-integrations.md): the published action items of a meeting that are past their due day and still open, with a button on each. The person
// picks an item and says by that click that the customer owes it (an item has no contact owner: Ludy cannot tell), the text is built by code from that ONE item's title and due day and fixed words
// (never the transcript, the summary, another item or an owner), and "Mở trong Hộp thư" leaves it in the reply box of the customer's Zalo thread. Nothing is sent from here and no AI takes part:
// the person reads, edits and presses Hộp thư's own Send button, and the existing send path decides the rest (the 48-hour window, plan errors, `send_state`). A closed window disables the button
// with the reason, as for "Gửi qua Zalo" (B5), whose thread and window rules this panel reuses; no template and no paid message is sent. On a click, the meetings coworker (Vy) may word the greeting and the
// closing instead of the fixed words (#6055 step 2): it is told the language and how late the work is as a coarse bucket and nothing else, its two lines are checked by code on the server, and the item and
// its due day stay the builder's; with AI off, busy, spent or failing the fixed words stay. The person reads the whole message in the preview and again in the reply box before pressing Send.
import { useMutation, useQueries, useQuery } from '@tanstack/react-query';
import { useNavigate, useParams } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { MEETING_REMINDER_DRAFT_MAX, buildMeetingReminderDraft, reminderLateOf, type ConversationDetail, type ReminderWording } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { ErrorText } from './ui.tsx';
import { zaloThreadsOf } from './meeting-zalo.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import {
  computeDaysOverdue,
  copyDeliveryText,
  filterReminderItems,
  formatReminderDraftCopy,
  sortReminderItemsByOverdue,
} from '../lib/meeting-delivery-workbench.ts';
import { putReplyHandoff, takeReplyHandoff } from '../lib/reply-handoff.ts';
import { installedModules, useModulesVersion } from '../lib/org-modules.ts';

// The window can close between two looks: the thread is read again when the panel is seen, never trusted for long.
const FRESH = { staleTime: 30_000, refetchOnWindowFocus: true } as const;
const WINDOW_POLL_MS = 60_000;
const MAX_EXPIRY_TIMER_MS = 2_147_483_647;
// The list of overdue items is a sensitive read that records an audit row: no refetch on window focus, and none on a remount within two minutes (an item finished since is still offered at most that long).
const READ_ONCE = { staleTime: 2 * 60_000, refetchOnWindowFocus: false } as const;

// This panel is mounted for every reader of published results, so it must never be the reason a results screen fails: when the org's apps are not known (the config is not loaded yet, or a screen is
// rendered without it) there is simply nothing to offer.
const installed = (): boolean => {
  try {
    const modules = installedModules();
    return modules.includes('meetings') && modules.includes('crm') && modules.includes('social');
  } catch {
    return false;
  }
};

const dayText = (day: string): string => day.split('-').reverse().join('/');

// Whole days since the due day began in Vietnam (UTC+7); never negative. Only its bucket (a few days, about a week, several weeks) ever leaves the browser.
export const daysOverdue = computeDaysOverdue;

export const WORDING = { used: 'wording.used', off: 'wording.off', busy: 'wording.busy', budget: 'wording.budget', failed: 'wording.failed' } as const;
type Words = NonNullable<ReminderWording['words']>;

// Fail-closed reply-window expiry check: absent deadlines defer to the server's reply.allowed flag, while any malformed or elapsed timestamp treats the window as closed.
export function isWindowExpired(windowEnd: string | null | undefined, nowMs: number = Date.now()): boolean {
  if (windowEnd == null) return false;
  if (!Number.isFinite(nowMs)) return true;
  const endMs = typeof windowEnd === 'string' ? Date.parse(windowEnd) : Number.NaN;
  return !Number.isFinite(endMs) || endMs <= nowMs;
}

const wordingStateKey = (ai: string): (typeof WORDING)[keyof typeof WORDING] =>
  typeof ai === 'string' && Object.hasOwn(WORDING, ai) ? WORDING[ai as keyof typeof WORDING] : WORDING.failed;

export function MeetingReminder({ meetingId }: { meetingId: string }) {
  useModulesVersion(); // the apps of the org can change while this screen is open
  const on = installed();
  // The meeting's contacts and their Zalo threads first, as B5 does; the audited read of the overdue items only when there is a thread to remind on, so a meeting nobody can be reminded about leaves no audit row.
  const links = useQuery({ ...orpc.meetings.links.list.queryOptions({ input: { meetingId } }), enabled: on });
  const partyIds = Array.from(new Set((links.data ?? []).filter((l) => l.kind === 'party').map((l) => l.targetId)));
  const lists = useQueries({ queries: partyIds.map((partyId) => ({ ...orpc.crm.contacts.conversations.queryOptions({ input: { partyId } }), ...FRESH, enabled: on, retry: false })) });
  const threads = zaloThreadsOf(lists.map((q) => q.data));
  // Not for a viewer: the read refuses them, and a refusal is not shown on a panel that is only an offer.
  const overdue = useQuery({ ...orpc.meetings.reminder.overdueItems.queryOptions({ input: { meetingId } }), enabled: on && threads.length > 0, ...READ_ONCE, retry: false });
  const items = overdue.data && overdue.data.meetingId === meetingId ? overdue.data.items : [];
  if (!on || items.length === 0 || threads.length === 0) return null;
  return <ReminderPanel key={meetingId} meetingId={meetingId} items={items} threads={threads} />;
}

function ReminderPanel({
  meetingId,
  items,
  threads,
}: {
  meetingId: string;
  items: ReadonlyArray<{ itemId: string; title: string; dueOn: string }>;
  threads: ReadonlyArray<{ id: string; lastMessageAt: string | null }>;
}) {
  const t = useTranslations('meetings.reminder');
  const tc = useTranslations('conversations');
  const params = useParams({ strict: false }) as { slug?: unknown } | undefined;
  const rawSlug = typeof params?.slug === 'string' ? params.slug.trim() : '';
  const inboxSlug = rawSlug.length > 0 ? rawSlug : null;
  const navigate = useNavigate();
  const threadSelectId = useId();
  const previewId = useId();
  const searchInputId = useId();
  const scopeRef = useRef(meetingId);
  const mountedRef = useRef(true);
  const copySeqRef = useRef(0);
  const copyingRef = useRef(false);
  const openEpochRef = useRef(0);
  const openingRef = useRef(false);
  // The picked item is kept by its id: when the list changes under an open panel (an item done in the meantime), the pick follows its item or goes.
  const [pickedItem, setPickedItem] = useState<string | null>(null);
  const [pickedThread, setPickedThread] = useState<string | null>(null);
  const [storageFailed, setStorageFailed] = useState(false);
  // The two lines Vy worded for the picked item, or none (the fixed words); they belong to that item and go when another is picked.
  const [words, setWords] = useState<Words | null>(null);
  const [opening, setOpening] = useState(false);
  const [copying, setCopying] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [sortByOverdue, setSortByOverdue] = useState(false);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const [windowTick, setWindowTick] = useState(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copySeqRef.current += 1;
      copyingRef.current = false;
      openEpochRef.current += 1;
      openingRef.current = false;
    };
  }, []);

  const clearCopyFeedback = () => {
    copySeqRef.current += 1;
    copyingRef.current = false;
    setCopying(false);
    setCopyState('idle');
  };

  const resetOpenState = () => {
    openEpochRef.current += 1;
    openingRef.current = false;
    setOpening(false);
    setStorageFailed(false);
  };

  useEffect(() => {
    if (scopeRef.current === meetingId) return;
    scopeRef.current = meetingId;
    setPickedItem(null);
    setPickedThread(null);
    setWords(null);
    setStorageFailed(false);
    openEpochRef.current += 1;
    openingRef.current = false;
    setOpening(false);
    setSearchQuery('');
    setSortByOverdue(false);
    copySeqRef.current += 1;
    copyingRef.current = false;
    setCopying(false);
    setCopyState('idle');
  }, [meetingId]);

  const sameMeeting = scopeRef.current === meetingId;
  const activePickedItem = sameMeeting ? pickedItem : null;
  const activePickedThread = sameMeeting ? pickedThread : null;
  const activeWords = sameMeeting ? words : null;
  const activeStorageFailed = sameMeeting && storageFailed;
  const activeOpening = sameMeeting && opening;
  const activeCopying = sameMeeting && copying;
  const activeSearchQuery = sameMeeting ? searchQuery : '';
  const activeSortByOverdue = sameMeeting && sortByOverdue;
  const activeCopyState = sameMeeting ? copyState : 'idle';

  const orderedItems = activeSortByOverdue ? sortReminderItemsByOverdue(items) : items;
  const showSearch = items.length > 4;
  const visibleItems = showSearch ? filterReminderItems(orderedItems, activeSearchQuery) : orderedItems;

  const item = items.find((i) => i.itemId === activePickedItem) ?? null;
  const draftOpen = item !== null;
  const details = useQueries({
    queries: threads.map((th) => ({
      ...orpc.conversations.get.queryOptions({ input: { conversationId: th.id } }),
      ...FRESH,
      enabled: draftOpen,
      refetchInterval: draftOpen ? WINDOW_POLL_MS : false,
      retry: false,
    })),
  });
  // One thread is the thread; with several the person picks, and nothing is offered before they do (the newest is not guessed).
  const index = threads.length === 1 ? 0 : threads.findIndex((th) => th.id === activePickedThread);
  const thread = index >= 0 ? threads[index] : undefined;
  const detail = (index >= 0 ? details[index]?.data : undefined) as ConversationDetail | undefined;
  const failed = index >= 0 ? details[index]?.error : undefined;

  const draft = item
    ? buildMeetingReminderDraft({
        title: item.title,
        dueOn: item.dueOn,
        labels: { greeting: activeWords?.greeting ?? t('greeting'), line: (title, date) => t('line', { title, date }), closing: activeWords?.closing ?? t('closing') },
      })
    : null;
  // Open only while the last read says so, the read did not fail, and the window's own end has not passed on the clock (a page left open); the send command checks again.
  const windowEnd = detail?.conversation.replyWindowUntil ?? null;
  const expired = isWindowExpired(windowEnd, Date.now());
  const replyAllowed = detail?.reply.allowed === true;
  const allowed = replyAllowed && !failed && !expired;
  const reason = failed ? 'not_supported' : detail ? (!replyAllowed ? (detail.reply.reason ?? 'not_supported') : expired ? 'window_closed' : null) : null;
  const canOpen = allowed && draft !== null && draft.ok && draft.fits && !activeOpening && thread !== undefined && inboxSlug !== null;

  useEffect(() => {
    if (!draftOpen || !replyAllowed || failed || expired || windowEnd == null) return;
    const endMs = typeof windowEnd === 'string' ? Date.parse(windowEnd) : Number.NaN;
    if (!Number.isFinite(endMs)) return;
    const remaining = endMs - Date.now();
    const delay = remaining <= 0 ? 0 : Math.min(remaining, MAX_EXPIRY_TIMER_MS);
    const timer = setTimeout(() => {
      if (mountedRef.current) setWindowTick((n) => n + 1);
    }, delay);
    return () => clearTimeout(timer);
  }, [draftOpen, replyAllowed, failed, expired, windowEnd, windowTick]);

  const name = (i: number): string => {
    const d = details[i]?.data as ConversationDetail | undefined;
    return t('threadOption', { name: d?.conversation.contact.partyName ?? d?.conversation.contact.displayName ?? t('noName'), channel: d?.conversation.channel.displayName ?? 'Zalo' });
  };

  const open = () => {
    if (openingRef.current || !canOpen || !thread || !draft || inboxSlug === null) return;
    if (isWindowExpired(windowEnd, Date.now())) {
      setStorageFailed(false);
      setWindowTick((n) => n + 1);
      return;
    }
    openingRef.current = true;
    const reqEpoch = ++openEpochRef.current;
    const reqMeetingId = meetingId;
    const threadId = thread.id;
    setOpening(true);
    // The text waits for the reply box of that thread (it only exists once the Inbox shows the thread); the address carries the thread, never the text. A second click puts the same text in the same
    // single slot: there is no stored draft to duplicate, and the Send there carries its own key.
    if (!putReplyHandoff(threadId, draft.text)) {
      openingRef.current = false;
      setStorageFailed(true);
      setOpening(false);
      return;
    }
    setStorageFailed(false);
    const clearFailedHandoff = () => {
      if (openEpochRef.current === reqEpoch) {
        takeReplyHandoff(threadId);
      }
    };
    const finish = () => {
      if (openEpochRef.current === reqEpoch) {
        openingRef.current = false;
      }
      if (mountedRef.current && openEpochRef.current === reqEpoch && scopeRef.current === reqMeetingId) {
        setOpening(false);
      }
    };
    let navResult: unknown;
    try {
      navResult = navigate({ to: '/$slug/social/inbox', params: { slug: inboxSlug }, search: { c: threadId } });
    } catch {
      clearFailedHandoff();
      finish();
      return;
    }
    Promise.resolve(navResult)
      .catch(() => {
        clearFailedHandoff();
      })
      .finally(finish);
  };

  const handleCopyDraft = () => {
    if (copyingRef.current || !draft || !draft.ok || draft.text.trim() === '') return;
    const text = formatReminderDraftCopy(draft.text);
    if (text.trim() === '') return;
    copyingRef.current = true;
    setCopying(true);
    const seq = ++copySeqRef.current;
    const reqMeetingId = meetingId;
    const settle = (ok: boolean) => {
      if (copySeqRef.current === seq) {
        copyingRef.current = false;
      }
      if (!mountedRef.current || copySeqRef.current !== seq || scopeRef.current !== reqMeetingId) return;
      setCopying(false);
      setCopyState(ok ? 'copied' : 'failed');
    };
    let copyResult: Promise<boolean>;
    try {
      copyResult = Promise.resolve(copyDeliveryText(text));
    } catch {
      settle(false);
      return;
    }
    void copyResult.then(settle, () => settle(false));
  };

  return (
    <section className="space-y-3 rounded-lg border border-border p-3" data-testid="meeting-reminder">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-1">
          <h3 className="text-sm font-medium text-foreground">{t('title')}</h3>
          <p className="text-xs text-muted-foreground">{t('desc')}</p>
        </div>
        {items.length > 1 && (
          <Button
            type="button"
            size="sm"
            variant={activeSortByOverdue ? 'default' : 'outline'}
            aria-pressed={activeSortByOverdue}
            className="max-md:min-h-11"
            onClick={() => setSortByOverdue((prev) => !prev)}
            data-testid="meeting-reminder-sort"
          >
            {t('workbench.sortOverdue')}
          </Button>
        )}
      </div>
      {showSearch && (
        <Input
          id={searchInputId}
          type="search"
          value={activeSearchQuery}
          aria-label={t('workbench.searchLabel')}
          placeholder={t('workbench.searchPlaceholder')}
          className="max-md:min-h-11"
          onChange={(e) => setSearchQuery(e.target.value)}
          data-testid="meeting-reminder-search"
        />
      )}
      {visibleItems.length === 0 ? (
        <div className="space-y-2 rounded-md border border-dashed p-3 text-xs text-muted-foreground" data-testid="meeting-reminder-filter-empty">
          <p>{t('workbench.filterEmpty')}</p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="max-md:min-h-11"
            onClick={() => setSearchQuery('')}
            data-testid="meeting-reminder-reset-search"
          >
            {t('workbench.resetSearch')}
          </Button>
        </div>
      ) : (
        <ul className="space-y-1">
          {visibleItems.map((it) => {
            const lateDays = daysOverdue(it.dueOn);
            return (
              <li key={it.itemId} className="flex flex-wrap items-center justify-between gap-2 text-sm" data-testid="meeting-reminder-item">
                <span className="flex min-w-0 flex-wrap items-center gap-1.5 break-words">
                  <span>{it.title}</span>
                  <span className="text-muted-foreground">{`(${t('due', { date: dayText(it.dueOn) })})`}</span>
                  <Badge variant="outline" data-testid="meeting-reminder-overdue-badge">
                    {lateDays > 0 ? t('workbench.daysOverdue', { count: String(lateDays) }) : t('workbench.dueToday')}
                  </Badge>
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant={activePickedItem === it.itemId ? 'default' : 'outline'}
                  className="max-md:min-h-11"
                  aria-pressed={activePickedItem === it.itemId}
                  aria-label={`${t('write')}: ${it.title}`}
                  onClick={() => {
                    setWords(null);
                    clearCopyFeedback();
                    resetOpenState();
                    setPickedItem(activePickedItem === it.itemId ? null : it.itemId);
                  }}
                  data-testid="meeting-reminder-write"
                >
                  {t('write')}
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      {item && draft && (
        <div className="space-y-3" data-testid="meeting-reminder-draft">
          <p className="text-xs text-muted-foreground">{t('forWhom')}</p>
          {threads.length > 1 && (
            <div className="space-y-1">
              <label htmlFor={threadSelectId} className="text-xs font-medium text-muted-foreground">
                {t('thread')}
              </label>
              <NativeSelect
                id={threadSelectId}
                className="max-md:min-h-11"
                value={thread?.id ?? ''}
                onChange={(e) => {
                  resetOpenState();
                  setPickedThread(e.target.value);
                }}
              >
                <NativeSelectOption value="" disabled>
                  {t('pickThread')}
                </NativeSelectOption>
                {threads.map((th, i) => (
                  <NativeSelectOption key={th.id} value={th.id}>
                    {name(i)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}
          <ReminderVy
            key={item.itemId}
            dueOn={item.dueOn}
            words={activeWords}
            onWords={(next) => {
              clearCopyFeedback();
              setWords(next);
            }}
          />
          <div className="space-y-1">
            <label htmlFor={previewId} className="text-xs font-medium text-muted-foreground">
              {t('preview')}
            </label>
            <Textarea id={previewId} readOnly rows={Math.min(10, Math.max(4, draft.text.split('\n').length))} value={draft.text} />
            <p className={draft.fits ? 'text-xs text-muted-foreground' : 'text-xs text-destructive'}>{t('count', { count: String(draft.length), max: String(MEETING_REMINDER_DRAFT_MAX) })}</p>
            {!draft.ok && <ErrorText>{t('cannotWrite')}</ErrorText>}
            {!draft.fits && <ErrorText>{t('tooLong')}</ErrorText>}
          </div>
          {thread !== undefined && !detail && !failed && <p className="text-xs text-muted-foreground">{t('loading')}</p>}
          {reason !== null && (
            <p className="text-xs text-foreground" role="status" data-testid="meeting-reminder-closed">
              {t('closed', { reason: tc(`replyBlocked.${reason}` as never) })}
            </p>
          )}
          {activeStorageFailed && <ErrorText>{t('storageFailed')}</ErrorText>}
          <p className="text-xs text-muted-foreground">{t('sendNote')}</p>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" className="max-md:min-h-11" disabled={!canOpen} loading={activeOpening} onClick={open} data-testid="meeting-reminder-open">
              {t('open')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11"
              disabled={!draft.ok || draft.text.trim() === '' || activeCopying}
              onClick={handleCopyDraft}
              data-testid="meeting-reminder-copy"
            >
              {t('workbench.copy')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="max-md:min-h-11"
              onClick={() => {
                setWords(null);
                clearCopyFeedback();
                resetOpenState();
                setPickedItem(null);
              }}
              data-testid="meeting-reminder-cancel"
            >
              {t('cancel')}
            </Button>
          </div>
          <div role="status" aria-live="polite" className="text-xs text-muted-foreground empty:hidden" data-testid="meeting-reminder-copy-status">
            {activeCopyState === 'copied' && t('workbench.copied')}
            {activeCopyState === 'failed' && t('workbench.copyFailed')}
          </div>
        </div>
      )}
    </section>
  );
}

// The click that has Vy word the greeting and the closing (#6055 step 2). It sends the language and a bucket of lateness, never the title or the day; whatever comes back is two checked lines or a fixed state, and
// every state but `used` leaves the fixed words as they are. The preview below is the whole message, so the person reads exactly what would go into the reply box.
export function ReminderVy({ dueOn, words, onWords }: { dueOn: string; words: Words | null; onWords: (words: Words | null) => void }) {
  const t = useTranslations('meetings.reminder');
  const locale = useLocale();
  const mountedRef = useRef(true);
  const epochRef = useRef(0);
  const inFlightRef = useRef(false);
  const wording = useMutation({
    mutationFn: () => orpc.meetings.reminder.words.call({ late: reminderLateOf(daysOverdue(dueOn)), language: locale === 'en' ? 'en' : 'vi' }),
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      epochRef.current += 1;
      inFlightRef.current = false;
    };
  }, []);

  return (
    <div className="space-y-1" data-testid="meeting-reminder-vy-box">
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="max-md:min-h-11"
          loading={wording.isPending}
          disabled={wording.isPending}
          onClick={() => {
            if (inFlightRef.current || wording.isPending) return;
            inFlightRef.current = true;
            const reqEpoch = ++epochRef.current;
            try {
              wording.mutate(undefined, {
                onSuccess: (answer: ReminderWording) => {
                  if (!mountedRef.current || epochRef.current !== reqEpoch) return;
                  onWords(answer.ai === 'used' && answer.words ? answer.words : null);
                },
                onSettled: () => {
                  if (epochRef.current === reqEpoch) {
                    inFlightRef.current = false;
                  }
                },
              });
            } catch {
              if (epochRef.current === reqEpoch) {
                inFlightRef.current = false;
              }
            }
          }}
          data-testid="meeting-reminder-vy"
        >
          {t('vy')}
        </Button>
        {words && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="max-md:min-h-11"
            onClick={() => {
              epochRef.current += 1;
              inFlightRef.current = false;
              onWords(null);
              wording.reset();
            }}
            data-testid="meeting-reminder-vy-undo"
          >
            {t('vyUndo')}
          </Button>
        )}
      </div>
      {wording.data && (
        <p className="text-xs text-subtle-foreground" role="status" data-testid="meeting-reminder-vy-state">
          {t(wordingStateKey(wording.data.ai))}
        </p>
      )}
      {wording.error && <ErrorText>{errorMessage(wording.error)}</ErrorText>}
    </div>
  );
}
