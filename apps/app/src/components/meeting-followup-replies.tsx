// SPDX-License-Identifier: AGPL-3.0-only
// "Khách đã trả lời thư theo dõi" (Meetings #6102 step 1, #6299 step 2): under "Soạn thư cảm ơn", the recorder sees which recipients of the follow-up mail answered it, with the day and a link to the
// thread in Hộp thư (step 1, code only, zero reply text read). When at least one verified reply exists and Vy + org conversation_setting.auto_draft are enabled (#6299), the recorder may click once to
// have their own Vy check verified reply bodies per published action item (`confirmed`, `disputed`, `no_word`) with an exact quoted sentence from that verified reply. Read-only, never auto-writes action items.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { FOLLOWUP_REPLY_ITEMS_MAX, FOLLOWUP_REPLY_MESSAGE_CHARS_MAX, type FollowupReplies, type FollowupReplyCheckAnswer, type FollowupReplyStatus } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { AiActionButton } from './ai-action-button.tsx';
import { conversationInboxInstalled } from './task-conversation-link.tsx';
import { ErrorText } from './ui.tsx';
import { useFormat, useLocaleSetting } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { formatDate } from '../lib/format.ts';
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

export function MeetingFollowupReplies({ meetingId }: { meetingId: string }) {
  const replies = useQuery({ ...orpc.meetings.followup.replies.queryOptions({ input: { meetingId } }), ...FRESH });
  // Nothing before it loads, nothing when it fails (the panel is an aid, not a gate), and nothing for a meeting whose follow-up never went out.
  if (replies.isPending || replies.isError || replies.data.recipients.length === 0) return null;
  return <FollowupRepliesPanel replies={replies.data} />;
}

// What the caps left out of the check (#7509, #7511, #7629): said with the results and also with "nothing to check", so a cap is never hidden behind the empty answer.
function CutNotes({ answer }: { answer: FollowupReplyCheckAnswer }) {
  const t = useTranslations('meetings.followupReplies');
  const f = useFormat();
  return (
    <>
      {answer.itemsCut !== undefined && (
        <p className="text-xs text-muted-foreground" data-testid="followup-replies-vy-items-cut">
          {t('vy.cutItems', { count: answer.itemsCut, max: String(FOLLOWUP_REPLY_ITEMS_MAX) })}
        </p>
      )}
      {answer.repliesCut !== undefined && (
        <p className="text-xs text-muted-foreground" data-testid="followup-replies-vy-replies-cut">
          {t('vy.cutReplies', { count: answer.repliesCut })}
        </p>
      )}
      {answer.mailsCut !== undefined && (
        <p className="text-xs text-muted-foreground" data-testid="followup-replies-vy-mails-cut">
          {t('vy.cutMails', { count: answer.mailsCut })}
        </p>
      )}
      {answer.repliesClipped !== undefined && (
        <p className="text-xs text-muted-foreground" data-testid="followup-replies-vy-replies-clipped">
          {t('vy.repliesClipped', { count: answer.repliesClipped, max: f.number(FOLLOWUP_REPLY_MESSAGE_CHARS_MAX) })}
        </p>
      )}
    </>
  );
}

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
  useModulesVersion(); // the apps of the org can change while this screen is open
  const { inboxAccess } = replies;
  return (
    <section className="space-y-1 text-sm" aria-labelledby="followup-replies-title" data-testid="followup-replies">
      <h3 id="followup-replies-title" className="text-xs font-medium text-muted-foreground">
        {t('title')}
      </h3>
      {!inboxAccess ? (
        // Row security hid the Inbox's email threads from this member: nothing was looked up, so "no reply" would be a made-up fact. The recipients and counts are not shown either.
        <p className="text-xs text-muted-foreground" data-testid="followup-replies-no-access">
          {t('noAccess')}
        </p>
      ) : (
        <FollowupRepliesList key={replies.meetingId} replies={replies} initialReplyStatus={initialReplyStatus} initialVyAnswer={initialVyAnswer} />
      )}
    </section>
  );
}

function FollowupRepliesList({
  replies,
  initialReplyStatus,
  initialVyAnswer,
}: {
  replies: FollowupReplies;
  initialReplyStatus?: FollowupReplyStatus | undefined;
  initialVyAnswer?: FollowupReplyCheckAnswer | undefined;
}) {
  const t = useTranslations('meetings.followupReplies');
  const { locale } = useLocaleSetting();
  const { slug } = useParams({ strict: false }) as { slug: string };
  const { recipients, unverified } = replies;
  const [recipientFilter, setRecipientFilter] = useState<FollowupRecipientFilter>('all');
  const [vyFilter, setVyFilter] = useState<FollowupVyItemFilter>('all');
  const awaitingCopy = useCopyFeedback(copyInsightsText);
  const vyCopy = useCopyFeedback(copyInsightsText);
  const recipientCounts = countFollowupRecipients(recipients);
  const visibleRecipients = filterFollowupRecipients(recipients, recipientFilter);
  const replied = recipientCounts.replied;
  const canOpen = conversationInboxInstalled();

  const statusQuery = useQuery({
    ...orpc.meetings.followup.replyStatus.queryOptions({ input: { meetingId: replies.meetingId } }),
    enabled: replied > 0 && initialReplyStatus === undefined,
    ...FRESH,
    retry: false,
  });
  const replyStatus = initialReplyStatus ?? statusQuery.data;

  const vy = useMutation({
    mutationFn: () => orpc.meetings.followup.replyCheck.call({ meetingId: replies.meetingId }),
  });
  const vyAnswer = initialVyAnswer ?? vy.data;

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
              onClick={() => setRecipientFilter(key)}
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
              awaitingCopy.run(text);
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
            onClick={() => setRecipientFilter('all')}
            data-testid="followup-replies-filter-reset"
          >
            {t('filterReset')}
          </Button>
        </div>
      ) : (
        <ul className="space-y-0.5">
          {visibleRecipients.map((r) => (
            <li key={r.address} className="flex flex-wrap items-baseline gap-x-2" data-testid="followup-replies-recipient">
              <span className="break-all">{r.address}</span>
              {r.repliedAt === null ? (
                <span className="text-xs text-muted-foreground">{t('notYet')}</span>
              ) : (
                <>
                  <span className="text-xs text-muted-foreground">{t('repliedOn', { date: formatDate(r.repliedAt, locale) })}</span>
                  {canOpen && r.conversationId !== null && (
                    <Link to="/$slug/social/inbox" params={{ slug }} search={{ c: r.conversationId }} className={`text-xs text-link underline ${PHONE_TARGET}`} data-testid="followup-replies-open">
                      {t('open')}
                    </Link>
                  )}
                </>
              )}
            </li>
          ))}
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
            className="min-h-11 sm:min-h-9"
            loading={vy.isPending}
            disabled={vy.isPending}
            onClick={() => {
              setVyFilter('all');
              vy.mutate();
            }}
            data-testid="followup-replies-vy-button"
          >
            {vyAnswer ? t('vy.retry') : t('vy.ask')}
          </AiActionButton>
          <div role="status" aria-live="polite" className="space-y-1 empty:hidden">
            {vy.isPending && <p className="text-xs text-muted-foreground">{t('vy.running')}</p>}
            {vyAnswer?.state === 'none' && !vy.isPending && (
              <>
                <p className="text-xs text-muted-foreground" data-testid="followup-replies-vy-none">
                  {t('vy.none')}
                </p>
                <CutNotes answer={vyAnswer} />
              </>
            )}
          </div>
          {vy.error && (
            <div data-testid="followup-replies-vy-error">
              <ErrorText>{errorMessage(vy.error)}</ErrorText>
            </div>
          )}
          {vyAnswer?.state === 'failed' && !vy.isPending && (
            <div data-testid="followup-replies-vy-error">
              <ErrorText>{`${t('vy.failed')} ${t(`vy.codes.${followupReplyRunCodeOf(vyAnswer.errorCode)}`)}`}</ErrorText>
            </div>
          )}
          {vyAnswer?.state === 'checked' && !vy.isPending && (() => {
            const vyCounts = countFollowupVyItems(vyAnswer.items);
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
                        onClick={() => setVyFilter(key)}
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
                      vyCopy.run(text);
                    }}
                    data-testid="followup-replies-vy-copy"
                  >
                    {t('vy.copySummary')}
                  </Button>
                </div>
                <p role="status" aria-live="polite" className="text-xs text-muted-foreground empty:hidden" data-testid="followup-replies-vy-copy-status">
                  {vyCopy.state === 'copied' ? t('vy.copySummaryCopied') : vyCopy.state === 'failed' ? t('vy.copySummaryFailed') : ''}
                </p>
                {vyAnswer.dropped > 0 && (
                  <p className="text-xs text-muted-foreground" data-testid="followup-replies-vy-dropped">
                    {t('vy.dropped', { count: vyAnswer.dropped })}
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
                      onClick={() => setVyFilter('all')}
                      data-testid="followup-replies-vy-filter-reset"
                    >
                      {t('vy.filterReset')}
                    </Button>
                  </div>
                ) : (
                  <ul className="space-y-2" data-testid="followup-replies-vy-items">
                    {visibleVyItems.map((item) => {
                      const variant = item.status === 'confirmed' ? 'success' : item.status === 'disputed' ? 'destructive' : 'outline';
                      return (
                        <li key={item.itemId} className="space-y-1 text-xs" data-testid="followup-replies-vy-item" data-status={item.status}>
                          <div className="flex flex-wrap items-center gap-2">
                            <Badge variant={variant}>{t(`vy.status.${item.status}`)}</Badge>
                            <span className="font-medium text-foreground">{item.title}</span>
                          </div>
                          {item.quote !== null && (
                            <blockquote className="border-l-2 border-border pl-2 text-muted-foreground" data-testid="followup-replies-vy-quote">
                              {item.quote}
                            </blockquote>
                          )}
                          {item.address !== null && item.repliedAt !== null && (
                            <div className="flex flex-wrap items-center gap-x-2 text-muted-foreground">
                              <span className="break-all">{item.address}</span>
                              <span>{formatDate(item.repliedAt, locale)}</span>
                              {canOpen && item.conversationId !== null && (
                                <Link
                                  to="/$slug/social/inbox"
                                  params={{ slug }}
                                  search={{ c: item.conversationId }}
                                  className="inline-flex min-h-11 items-center text-link underline sm:min-h-0"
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
    </>
  );
}
