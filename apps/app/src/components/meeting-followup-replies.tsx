// SPDX-License-Identifier: AGPL-3.0-only
// "Khách đã trả lời thư theo dõi" (Meetings #6102 step 1, #6299 step 2): under "Soạn thư cảm ơn", the recorder sees which recipients of the follow-up mail answered it, with the day and a link to the
// thread in Hộp thư (step 1, code only, zero reply text read). When at least one verified reply exists and Vy + org conversation_setting.auto_draft are enabled (#6299), the recorder may click once to
// have their own Vy check verified reply bodies per published action item (`confirmed`, `disputed`, `no_word`) with an exact quoted sentence from that verified reply. Read-only, never auto-writes action items.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { FOLLOWUP_REPLY_ITEMS_MAX, FOLLOWUP_REPLY_MESSAGE_CHARS_MAX, type FollowupReplies, type FollowupReplyCheckAnswer, type FollowupReplyStatus } from '@ludy/kernel-contract';
import { Alert } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { AiActionButton } from './ai-action-button.tsx';
import { conversationInboxInstalled } from './task-conversation-link.tsx';
import { useFormat, useLocaleSetting } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { formatDate } from '../lib/format.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { copyInsightsText } from '../lib/meeting-insights-workbench.ts';
import {
  FOLLOWUP_RECIPIENT_FILTERS,
  FOLLOWUP_VY_ITEM_FILTERS,
  countFollowupRecipients,
  countFollowupVyItems,
  filterFollowupRecipients,
  filterFollowupVyItems,
  formatFollowupAwaitingCopy,
  formatFollowupVyStatusCopy,
  type FollowupRecipientFilter,
  type FollowupVyItemFilter,
} from '../lib/meeting-share-governance-workbench.ts';
import { useModulesVersion } from '../lib/org-modules.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { useCopyFeedback } from '../lib/use-copy-feedback.ts';

// A reply can arrive while the page is open: the panel looks again when it is seen, never trusting an old answer for long.
const FRESH = { staleTime: 30_000, refetchOnWindowFocus: true } as const;

const RUN_CODES = [
  'AI_BUDGET_EXHAUSTED',
  'AI_STOPPED',
  'FOLLOWUP_REPLY_TIMEOUT',
  'FOLLOWUP_REPLY_FAILED',
  'FOLLOWUP_REPLY_TOO_LONG',
  'FOLLOWUP_REPLY_BUSY',
  'FOLLOWUP_REPLY_UNPARSABLE',
  'FOLLOWUP_REPLY_AUTO_DRAFT_OFF',
  'FOLLOWUP_REPLY_NO_INBOX',
] as const;

export const followupReplyRunCodeOf = (code: string | null): (typeof RUN_CODES)[number] | 'default' =>
  RUN_CODES.find((c) => c === code) ?? 'default';

// The org's slug as the address bar carries it: anything else makes no Inbox link.
const ORG_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

// Refusals that say the check is not available any more, so the status that offers the button is read again.
const TERMINAL_STATUSES: readonly number[] = [403, 404, 409, 422];
const TERMINAL_CODES: readonly string[] = ['AI_BUDGET_EXHAUSTED', 'AI_STOPPED', 'FOLLOWUP_REPLY_AUTO_DRAFT_OFF', 'FOLLOWUP_REPLY_NO_INBOX'];

// Addresses, titles and quotes come from outside (a customer's mail, a model's answer): shown on one line, NFC, without control, direction, zero-width, filler,
// variation selector or tag characters and without broken surrogates.
const LINE_BREAKS = /[\t\n\v\f\r\u0085\u2028\u2029]+/gu;
const UNSEEN = /\p{Cc}|\p{Cf}|\p{Cs}|[\u034F\u115F\u1160\u17B4\u17B5\u180B-\u180F\u2065\u2800\u3164\uFFA0]|[\uFE00-\uFE0F]|[\u{E0000}-\u{E0FFF}]/gu;

export function followupReplyText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.replace(LINE_BREAKS, ' ').replace(UNSEEN, '').normalize('NFC').replace(/\s+/gu, ' ').trim();
}

// An Inbox thread id fit for a link, or null: never one with a space, a control or a direction character in it.
export function followupThreadId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const id = value.trim();
  return id !== '' && !/\s/u.test(id) && followupReplyText(id) === id ? id : null;
}

// A whole count above 0, or 0 for anything that is not one: a note with "NaN" in it is never shown.
export function followupCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.min(Math.floor(value), Number.MAX_SAFE_INTEGER) : 0;
}

// The day of a reply, '' when its time is not a real one. The same reading as the counts and the filters, so a row never disagrees with them.
function replyDay(repliedAt: string | null, locale: Parameters<typeof formatDate>[1]): string {
  return repliedAt !== null && filterFollowupRecipients([{ repliedAt }], 'replied').length === 1 ? formatDate(repliedAt.trim(), locale) : '';
}

// Whether an error, or an error it wraps, is one of the terminal refusals above.
export function isTerminalFollowupError(error: unknown): boolean {
  let level: unknown[] = [error];
  for (let depth = 0; depth < 4 && level.length > 0; depth += 1) {
    const next: unknown[] = [];
    for (const entry of level) {
      if (typeof entry !== 'object' || entry === null) continue;
      try {
        const { code, status, statusCode, cause, data, error: inner, response } = entry as Record<string, unknown>;
        if (typeof code === 'string' && TERMINAL_CODES.includes(code)) return true;
        if ([status, statusCode].some((n) => typeof n === 'number' && TERMINAL_STATUSES.includes(n))) return true;
        next.push(cause, data, inner, response);
      } catch {
        // A field that throws when read tells nothing.
      }
    }
    level = next;
  }
  return false;
}

function readOrgScope(): string {
  try {
    return getCurrentOrg() ?? '';
  } catch {
    return '';
  }
}

const sameId = (a: unknown, b: unknown): boolean => typeof a === 'string' && typeof b === 'string' && a.trim().toLowerCase() === b.trim().toLowerCase();

// The copy feedback with one copy at a time: a click while one is running is ignored. `reset` also frees the lock.
function useLockedCopy() {
  const running = useRef<object | null>(null);
  const copy = useCallback(async (text: string) => {
    const mine = {};
    running.current = mine;
    try {
      return await copyInsightsText(text);
    } finally {
      if (running.current === mine) running.current = null;
    }
  }, []);
  const { state, run: runCopy, reset: resetCopy } = useCopyFeedback(copy);
  const run = useCallback(
    (text: string) => {
      if (running.current === null) runCopy(text);
    },
    [runCopy],
  );
  const reset = useCallback(() => {
    running.current = null;
    resetCopy();
  }, [resetCopy]);
  return { state, run, reset };
}

export function MeetingFollowupReplies({ meetingId }: { meetingId: string }) {
  const replies = useQuery({ ...orpc.meetings.followup.replies.queryOptions({ input: { meetingId } }), ...FRESH });
  // Nothing before it loads, nothing when it fails (the panel is an aid, not a gate), and nothing for a meeting whose follow-up never went out.
  if (replies.isPending || replies.isError || replies.data.recipients.length === 0) return null;
  // An answer about another meeting is never shown under this one.
  if (!sameId(replies.data.meetingId, meetingId)) return null;
  return <FollowupRepliesPanel replies={replies.data} />;
}

// What the caps left out of the check (#7509, #7511, #7629): said with the results and also with "nothing to check", so a cap is never hidden behind the empty answer.
function CutNotes({ answer }: { answer: FollowupReplyCheckAnswer }) {
  const t = useTranslations('meetings.followupReplies');
  const f = useFormat();
  const itemsCut = followupCount(answer.itemsCut);
  const repliesCut = followupCount(answer.repliesCut);
  const mailsCut = followupCount(answer.mailsCut);
  const repliesClipped = followupCount(answer.repliesClipped);
  return (
    <>
      {itemsCut > 0 && (
        <p className="text-xs text-muted-foreground" data-testid="followup-replies-vy-items-cut">
          {t('vy.cutItems', { count: itemsCut, max: String(FOLLOWUP_REPLY_ITEMS_MAX) })}
        </p>
      )}
      {repliesCut > 0 && (
        <p className="text-xs text-muted-foreground" data-testid="followup-replies-vy-replies-cut">
          {t('vy.cutReplies', { count: repliesCut })}
        </p>
      )}
      {mailsCut > 0 && (
        <p className="text-xs text-muted-foreground" data-testid="followup-replies-vy-mails-cut">
          {t('vy.cutMails', { count: mailsCut })}
        </p>
      )}
      {repliesClipped > 0 && (
        <p className="text-xs text-muted-foreground" data-testid="followup-replies-vy-replies-clipped">
          {t('vy.repliesClipped', { count: repliesClipped, max: f.number(FOLLOWUP_REPLY_MESSAGE_CHARS_MAX) })}
        </p>
      )}
    </>
  );
}

type VyCheckVars = { meetingId: string; orgScope: string; seq: number };

export function FollowupRepliesPanel({
  replies,
  initialReplyStatus,
  initialVyAnswer,
}: {
  replies: FollowupReplies;
  initialReplyStatus?: FollowupReplyStatus | undefined;
  initialVyAnswer?: FollowupReplyCheckAnswer | undefined;
}) {
  const t = useTranslations('meetings.followupReplies');
  const titleId = useId();
  useModulesVersion(); // the apps of the org can change while this screen is open
  const { inboxAccess } = replies;
  const orgScope = readOrgScope();
  return (
    <section className="space-y-1 text-sm" aria-labelledby={titleId} data-testid="followup-replies">
      <h3 id={titleId} className="text-xs font-medium text-muted-foreground">
        {t('title')}
      </h3>
      {!inboxAccess ? (
        // Row security hid the Inbox's email threads from this member: nothing was looked up, so "no reply" would be a made-up fact. The recipients and counts are not shown either.
        <p className="text-xs text-muted-foreground" data-testid="followup-replies-no-access">
          {t('noAccess')}
        </p>
      ) : (
        <FollowupRepliesList key={`${orgScope}\0${replies.meetingId}`} orgScope={orgScope} replies={replies} initialReplyStatus={initialReplyStatus} initialVyAnswer={initialVyAnswer} />
      )}
    </section>
  );
}

function FollowupRepliesList({
  orgScope,
  replies,
  initialReplyStatus,
  initialVyAnswer,
}: {
  orgScope: string;
  replies: FollowupReplies;
  initialReplyStatus?: FollowupReplyStatus | undefined;
  initialVyAnswer?: FollowupReplyCheckAnswer | undefined;
}) {
  const t = useTranslations('meetings.followupReplies');
  const queryClient = useQueryClient();
  const { locale } = useLocaleSetting();
  const params = useParams({ strict: false }) as { slug?: unknown } | undefined;
  const rawSlug = typeof params?.slug === 'string' ? params.slug.trim() : '';
  const inboxSlug = ORG_SLUG.test(rawSlug) ? rawSlug : null;
  const { recipients } = replies;
  const unverified = followupCount(replies.unverified);
  const [recipientFilter, setRecipientFilter] = useState<FollowupRecipientFilter>('all');
  const [vyFilter, setVyFilter] = useState<FollowupVyItemFilter>('all');
  const [latestVyAnswer, setLatestVyAnswer] = useState<FollowupReplyCheckAnswer | undefined>(initialVyAnswer);
  const [vyError, setVyError] = useState<unknown>(null);
  const [vyPending, setVyPending] = useState(false);
  const [statusRetrying, setStatusRetrying] = useState(false);
  const awaitingCopy = useLockedCopy();
  const vyCopy = useLockedCopy();
  const { reset: resetAwaitingCopy } = awaitingCopy;
  const { reset: resetVyCopy } = vyCopy;

  const scope = `${orgScope}\0${replies.meetingId}`;
  const activeScopeRef = useRef(scope);
  activeScopeRef.current = scope;
  const mountedRef = useRef(true);
  const vyInFlightRef = useRef(false);
  const vySeqRef = useRef(0);
  const statusRetryInFlightRef = useRef(false);
  const statusRetrySeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      vySeqRef.current += 1;
      vyInFlightRef.current = false;
      statusRetrySeqRef.current += 1;
      statusRetryInFlightRef.current = false;
    };
  }, []);

  const prevResetKeyRef = useRef<{ scope: string; initialVyAnswer: FollowupReplyCheckAnswer | undefined }>({
    scope,
    initialVyAnswer,
  });
  useEffect(() => {
    const prev = prevResetKeyRef.current;
    if (prev.scope === scope && prev.initialVyAnswer === initialVyAnswer) return;
    prevResetKeyRef.current = { scope, initialVyAnswer };
    vySeqRef.current += 1;
    vyInFlightRef.current = false;
    setVyPending(false);
    setLatestVyAnswer(initialVyAnswer);
    setVyError(null);
    setVyFilter('all');
    resetVyCopy();
    if (prev.scope !== scope) {
      statusRetrySeqRef.current += 1;
      statusRetryInFlightRef.current = false;
      setStatusRetrying(false);
      setRecipientFilter('all');
      resetAwaitingCopy();
    }
  }, [scope, initialVyAnswer, resetVyCopy, resetAwaitingCopy]);

  const recipientCounts = countFollowupRecipients(recipients);
  const visibleRecipients = filterFollowupRecipients(recipients, recipientFilter);
  const replied = recipientCounts.replied;
  const awaiting = recipientCounts.awaiting;
  const canOpen = conversationInboxInstalled();

  const prevCountsRef = useRef({ replied, awaiting });
  useEffect(() => {
    const prev = prevCountsRef.current;
    prevCountsRef.current = { replied, awaiting };
    if (prev.awaiting !== awaiting && awaiting === 0) {
      resetAwaitingCopy();
    }
    if (prev.replied > 0 && replied === 0) {
      vySeqRef.current += 1;
      vyInFlightRef.current = false;
      setVyPending(false);
      setLatestVyAnswer(undefined);
      setVyError(null);
      setVyFilter('all');
      resetVyCopy();
    }
    if (
      (recipientFilter === 'awaiting' && prev.awaiting > 0 && awaiting === 0) ||
      (recipientFilter === 'replied' && prev.replied > 0 && replied === 0)
    ) {
      setRecipientFilter('all');
      resetAwaitingCopy();
    }
  }, [replied, awaiting, recipientFilter, resetAwaitingCopy, resetVyCopy]);

  const statusQuery = useQuery({
    ...orpc.meetings.followup.replyStatus.queryOptions({ input: { meetingId: replies.meetingId } }),
    enabled: replied > 0 && initialReplyStatus === undefined,
    ...FRESH,
    retry: false,
  });
  const showStatusError = replied > 0 && initialReplyStatus === undefined && statusQuery.isError;
  const replyStatus = initialReplyStatus ?? (!statusQuery.isError && sameId(statusQuery.data?.meetingId, replies.meetingId) ? statusQuery.data : undefined);

  const handleRetryStatus = () => {
    if (statusRetryInFlightRef.current || statusRetrying || statusQuery.isFetching) return;
    statusRetryInFlightRef.current = true;
    const seq = ++statusRetrySeqRef.current;
    setStatusRetrying(true);
    let refetchPromise: Promise<unknown>;
    try {
      refetchPromise = Promise.resolve(statusQuery.refetch());
    } catch {
      refetchPromise = Promise.resolve();
    }
    void refetchPromise.catch(() => undefined).finally(() => {
      if (seq === statusRetrySeqRef.current) {
        statusRetryInFlightRef.current = false;
        if (mountedRef.current) setStatusRetrying(false);
      }
    });
  };

  // The answer belongs to the meeting and the org on screen now, and to the newest click.
  const isCurrentVy = (vars: VyCheckVars): boolean =>
    mountedRef.current && `${vars.orgScope}\0${vars.meetingId}` === activeScopeRef.current && readOrgScope() === vars.orgScope && vars.seq === vySeqRef.current;

  // The run ended in a refusal: whether the button may still be offered is asked again.
  const refreshStatus = (targetMeetingId: string) => {
    const { queryKey } = orpc.meetings.followup.replyStatus.queryOptions({ input: { meetingId: targetMeetingId } });
    void queryClient.invalidateQueries({ queryKey, exact: true });
  };

  const vy = useMutation({
    mutationFn: ({ meetingId }: VyCheckVars) => orpc.meetings.followup.replyCheck.call({ meetingId }),
    onSuccess: (data, vars) => {
      if (!isCurrentVy(vars)) return;
      setVyError(null);
      setLatestVyAnswer(data);
      setVyFilter('all');
      resetVyCopy();
      if (data.state === 'failed' && isTerminalFollowupError({ code: data.errorCode })) refreshStatus(vars.meetingId);
    },
    onError: (err, vars) => {
      if (!isCurrentVy(vars)) return;
      setLatestVyAnswer(undefined);
      setVyError(err ?? new Error());
      resetVyCopy();
      if (isTerminalFollowupError(err)) refreshStatus(vars.meetingId);
    },
    onSettled: (_data, _err, vars) => {
      if (vars.seq === vySeqRef.current) {
        vyInFlightRef.current = false;
        if (mountedRef.current) setVyPending(false);
      }
    },
  });

  const handleVyCheck = () => {
    if (vyInFlightRef.current || vyPending) return;
    vyInFlightRef.current = true;
    const seq = ++vySeqRef.current;
    setVyPending(true);
    setVyFilter('all');
    setVyError(null);
    resetVyCopy();
    try {
      vy.mutate({ meetingId: replies.meetingId, orgScope, seq });
    } catch (err) {
      vyInFlightRef.current = false;
      setVyPending(false);
      setLatestVyAnswer(undefined);
      setVyError(err ?? new Error());
    }
  };

  // The feedback of a copy goes with the list it was made from.
  const chooseRecipientFilter = (key: FollowupRecipientFilter) => {
    if (key === recipientFilter) return;
    setRecipientFilter(key);
    resetAwaitingCopy();
  };
  const chooseVyFilter = (key: FollowupVyItemFilter) => {
    if (key === vyFilter) return;
    setVyFilter(key);
    resetVyCopy();
  };

  const vyAnswer = vyError !== null ? undefined : latestVyAnswer;

  return (
    <>
      <p data-testid="followup-replies-summary">{t('summary', { replied: String(replied), total: String(recipients.length) })}</p>
      <p className="text-xs text-muted-foreground" data-testid="followup-replies-counts">
        {t('countsSummary', { replied: String(recipientCounts.replied), awaiting: String(recipientCounts.awaiting) })}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <div role="group" aria-label={t('filterLabel')} className="flex flex-wrap items-center gap-1" data-testid="followup-replies-filters">
          {FOLLOWUP_RECIPIENT_FILTERS.map((key) => (
            <Button
              key={key}
              type="button"
              size="sm"
              variant={recipientFilter === key ? 'default' : 'outline'}
              aria-pressed={recipientFilter === key}
              className={PHONE_TARGET}
              onClick={() => chooseRecipientFilter(key)}
              data-testid={`followup-replies-filter-${key}`}
            >
              {`${t(`filter.${key}`)} (${recipientCounts[key]})`}
            </Button>
          ))}
        </div>
        {recipientCounts.awaiting > 0 && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={PHONE_TARGET}
            onClick={() => {
              const text = formatFollowupAwaitingCopy(recipients, {
                heading: t('copyAwaitingHeading'),
                status: t('notYet'),
              });
              if (text.trim() !== '') awaitingCopy.run(text);
            }}
            data-testid="followup-replies-copy-awaiting"
          >
            {t('copyAwaiting')}
          </Button>
        )}
      </div>
      <p role="status" aria-live="polite" className="text-xs text-muted-foreground empty:hidden" data-testid="followup-replies-copy-awaiting-status">
        {awaitingCopy.state === 'copied' ? t('copyAwaitingCopied') : awaitingCopy.state === 'failed' ? t('copyAwaitingFailed') : ''}
      </p>
      {visibleRecipients.length === 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2" data-testid="followup-replies-filter-empty">
          <p className="text-xs text-muted-foreground">{t('filterEmpty')}</p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={PHONE_TARGET}
            onClick={() => chooseRecipientFilter('all')}
            data-testid="followup-replies-filter-reset"
          >
            {t('filterReset')}
          </Button>
        </div>
      ) : (
        <ul className="space-y-0.5">
          {visibleRecipients.map((r, index) => {
            const day = replyDay(r.repliedAt, locale);
            const threadId = followupThreadId(r.conversationId);
            return (
              <li key={`${r.address}-${index}`} className="flex flex-wrap items-baseline gap-x-2" data-testid="followup-replies-recipient">
                <span className="break-all">{followupReplyText(r.address)}</span>
                {day === '' ? (
                  <span className="text-xs text-muted-foreground">{t('notYet')}</span>
                ) : (
                  <>
                    <span className="text-xs text-muted-foreground">{t('repliedOn', { date: day })}</span>
                    {canOpen && inboxSlug !== null && threadId !== null && (
                      <Link to="/$slug/social/inbox" params={{ slug: inboxSlug }} search={{ c: threadId }} className={`text-xs text-link underline ${PHONE_TARGET}`} data-testid="followup-replies-open">
                        {t('open')}
                      </Link>
                    )}
                  </>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {unverified > 0 && (
        <p className="text-xs text-muted-foreground" data-testid="followup-replies-unverified">
          {t('unverified', { count: String(unverified) })}
        </p>
      )}
      <p className="text-xs text-muted-foreground" data-testid="followup-replies-note">
        {replied === 0 ? t('why') : t('note')}
      </p>

      {showStatusError && (
        <Alert variant="destructive" className="mt-2 border-destructive/30 bg-destructive/10" data-testid="followup-replies-status-error">
          <p>{errorMessage(statusQuery.error)}</p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className={`mt-2 justify-self-start ${PHONE_TARGET}`}
            loading={statusRetrying || statusQuery.isFetching}
            disabled={statusRetrying || statusQuery.isFetching}
            onClick={handleRetryStatus}
            data-testid="followup-replies-status-retry"
          >
            {t('vy.retry')}
          </Button>
        </Alert>
      )}

      {replied > 0 && replyStatus?.reason === 'auto_draft_off' && (
        <p className="text-xs text-muted-foreground" data-testid="followup-replies-vy-auto-draft-off">
          {t('vy.autoDraftOff')}
        </p>
      )}

      {replied > 0 && (replyStatus?.reason === 'forbidden' || replyStatus?.reason === 'paused' || replyStatus?.reason === 'budget') && (
        <p className="text-xs text-muted-foreground" role="status" data-testid="followup-replies-vy-unavailable">
          {t(`vy.unavailable.${replyStatus.reason}`)}
        </p>
      )}

      {replied > 0 && replyStatus?.enabled && (
        <div className="space-y-2 pt-2" data-testid="followup-replies-vy">
          <AiActionButton
            aiModule="meetings"
            type="button"
            size="sm"
            variant="outline"
            className={PHONE_TARGET}
            loading={vyPending}
            disabled={vyPending}
            onClick={handleVyCheck}
            data-testid="followup-replies-vy-button"
          >
            {vyAnswer || vyError !== null ? t('vy.retry') : t('vy.ask')}
          </AiActionButton>
          <div role="status" aria-live="polite" className="space-y-1 empty:hidden">
            {vyPending && <p className="text-xs text-muted-foreground">{t('vy.running')}</p>}
            {vyAnswer?.state === 'none' && !vyPending && (
              <>
                <p className="text-xs text-muted-foreground" data-testid="followup-replies-vy-none">
                  {t('vy.none')}
                </p>
                <CutNotes answer={vyAnswer} />
              </>
            )}
          </div>
          {vyAnswer?.state === 'checked' && !vyPending && (() => {
            const vyCounts = countFollowupVyItems(vyAnswer.items);
            const dropped = followupCount(vyAnswer.dropped);
            const visibleVyItems = filterFollowupVyItems(vyAnswer.items, vyFilter);
            return (
              <div className="space-y-2 rounded-md border border-border p-2" data-testid="followup-replies-vy-results">
                <p className="text-xs font-medium text-foreground">{t('vy.resultsTitle')}</p>
                <p className="text-xs text-muted-foreground" data-testid="followup-replies-vy-counts">
                  {t('vy.countsSummary', {
                    confirmed: String(vyCounts.confirmed),
                    disputed: String(vyCounts.disputed),
                    noWord: String(vyCounts.no_word),
                  })}
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <div role="group" aria-label={t('vy.filterLabel')} className="flex flex-wrap items-center gap-1" data-testid="followup-replies-vy-filters">
                    {FOLLOWUP_VY_ITEM_FILTERS.map((key) => (
                      <Button
                        key={key}
                        type="button"
                        size="sm"
                        variant={vyFilter === key ? 'default' : 'outline'}
                        aria-pressed={vyFilter === key}
                        className={PHONE_TARGET}
                        onClick={() => chooseVyFilter(key)}
                        data-testid={`followup-replies-vy-filter-${key}`}
                      >
                        {`${t(`vy.filter.${key}`)} (${vyCounts[key]})`}
                      </Button>
                    ))}
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className={PHONE_TARGET}
                    disabled={vyAnswer.items.length === 0}
                    onClick={() => {
                      const text = formatFollowupVyStatusCopy(vyAnswer.items, {
                        heading: t('vy.resultsTitle'),
                        draftLabel: t('vy.copyDraftLabel'),
                        statusLabels: {
                          confirmed: t('vy.status.confirmed'),
                          disputed: t('vy.status.disputed'),
                          no_word: t('vy.status.no_word'),
                        },
                      });
                      if (text.trim() !== '') vyCopy.run(text);
                    }}
                    data-testid="followup-replies-vy-copy"
                  >
                    {t('vy.copySummary')}
                  </Button>
                </div>
                <p role="status" aria-live="polite" className="text-xs text-muted-foreground empty:hidden" data-testid="followup-replies-vy-copy-status">
                  {vyCopy.state === 'copied' ? t('vy.copySummaryCopied') : vyCopy.state === 'failed' ? t('vy.copySummaryFailed') : ''}
                </p>
                {dropped > 0 && (
                  <p className="text-xs text-muted-foreground" data-testid="followup-replies-vy-dropped">
                    {t('vy.dropped', { count: dropped })}
                  </p>
                )}
                <CutNotes answer={vyAnswer} />
                {visibleVyItems.length === 0 ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2" data-testid="followup-replies-vy-filter-empty">
                    <p className="text-xs text-muted-foreground">{t('vy.filterEmpty')}</p>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={PHONE_TARGET}
                      onClick={() => chooseVyFilter('all')}
                      data-testid="followup-replies-vy-filter-reset"
                    >
                      {t('vy.filterReset')}
                    </Button>
                  </div>
                ) : (
                  <ul className="space-y-2" data-testid="followup-replies-vy-items">
                    {visibleVyItems.map((item, index) => {
                      const variant = item.status === 'confirmed' ? 'success' : item.status === 'disputed' ? 'destructive' : 'outline';
                      const quote = followupReplyText(item.quote);
                      const day = replyDay(item.repliedAt, locale);
                      const threadId = followupThreadId(item.conversationId);
                      return (
                        <li key={`${item.itemId}-${index}`} className="space-y-1 text-xs" data-testid="followup-replies-vy-item" data-status={item.status}>
                          <div className="flex flex-wrap items-center gap-2">
                            <Badge variant={variant}>{t(`vy.status.${item.status}`)}</Badge>
                            <span className="font-medium text-foreground">{followupReplyText(item.title)}</span>
                          </div>
                          {quote !== '' && (
                            <blockquote className="border-l-2 border-border pl-2 text-muted-foreground" data-testid="followup-replies-vy-quote">
                              {quote}
                            </blockquote>
                          )}
                          {item.address !== null && item.repliedAt !== null && (
                            <div className="flex flex-wrap items-center gap-x-2 text-muted-foreground">
                              <span className="break-all">{followupReplyText(item.address)}</span>
                              {day !== '' && <span>{day}</span>}
                              {canOpen && inboxSlug !== null && threadId !== null && (
                                <Link
                                  to="/$slug/social/inbox"
                                  params={{ slug: inboxSlug }}
                                  search={{ c: threadId }}
                                  className={`text-link underline ${PHONE_TARGET}`}
                                  data-testid="followup-replies-vy-open"
                                >
                                  {t('open')}
                                </Link>
                              )}
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
                <p className="text-xs text-muted-foreground">{t('vy.readOnlyNote')}</p>
              </div>
            );
          })()}
        </div>
      )}

      {/* Outside the block above: when the refusal also takes the button away, the reason stays on screen. */}
      {replied > 0 && vyError !== null && !vyPending && (
        <Alert variant="destructive" className="border-destructive/30 bg-destructive/10" data-testid="followup-replies-vy-error">
          {errorMessage(vyError)}
        </Alert>
      )}
      {replied > 0 && vyAnswer?.state === 'failed' && !vyPending && (
        <Alert variant="destructive" className="border-destructive/30 bg-destructive/10" data-testid="followup-replies-vy-error">
          {`${t('vy.failed')} ${t(`vy.codes.${followupReplyRunCodeOf(vyAnswer.errorCode)}`)}`}
        </Alert>
      )}
    </>
  );
}
