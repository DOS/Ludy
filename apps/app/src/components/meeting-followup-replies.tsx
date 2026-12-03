// SPDX-License-Identifier: AGPL-3.0-only
// "Khách đã trả lời thư theo dõi" (Meetings #6102, step 1 of proposal 4 on #932): under "Soạn thư cảm ơn", the recorder sees which recipients of the follow-up mail answered it, with the day and a link to the
// thread in Hộp thư. Code only, no AI, and nothing is sent from here. A reply counts only when the receiving server vouched for its sender and it came from the exact address the mail went to; an unverified
// reply is counted in one line and never listed. The panel never shows reply text (the kernel does not read it). It is shown only once a follow-up mail has gone out; when nobody has answered, one plain line
// says what Ludy can and cannot see (the tenant role cannot read the receiving address, so the screen cannot tell "inbound is off" from "no reply yet" and says the rule instead).
import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import type { FollowupReplies } from '@ludy/kernel-contract';
import { conversationInboxInstalled } from './task-conversation-link.tsx';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { orpc } from '../lib/api.ts';
import { formatDate } from '../lib/format.ts';
import { useModulesVersion } from '../lib/org-modules.ts';

// A reply can arrive while the page is open: the panel looks again when it is seen, never trusting an old answer for long.
const FRESH = { staleTime: 30_000, refetchOnWindowFocus: true } as const;

export function MeetingFollowupReplies({ meetingId }: { meetingId: string }) {
  const replies = useQuery({ ...orpc.meetings.followup.replies.queryOptions({ input: { meetingId } }), ...FRESH });
  // Nothing before it loads, nothing when it fails (the panel is an aid, not a gate), and nothing for a meeting whose follow-up never went out.
  if (replies.isPending || replies.isError || replies.data.recipients.length === 0) return null;
  return <FollowupRepliesPanel replies={replies.data} />;
}

export function FollowupRepliesPanel({ replies }: { replies: FollowupReplies }) {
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
        <FollowupRepliesList replies={replies} />
      )}
    </section>
  );
}

function FollowupRepliesList({ replies }: { replies: FollowupReplies }) {
  const t = useTranslations('meetings.followupReplies');
  const { locale } = useLocaleSetting();
  const { slug } = useParams({ strict: false }) as { slug: string };
  const { recipients, unverified } = replies;
  const replied = recipients.filter((r) => r.repliedAt !== null).length;
  const canOpen = conversationInboxInstalled();
  return (
    <>
      <p data-testid="followup-replies-summary">{t('summary', { replied: String(replied), total: String(recipients.length) })}</p>
      <ul className="space-y-0.5">
        {recipients.map((r) => (
          <li key={r.address} className="flex flex-wrap items-baseline gap-x-2" data-testid="followup-replies-recipient">
            <span className="break-all">{r.address}</span>
            {r.repliedAt === null ? (
              <span className="text-xs text-muted-foreground">{t('notYet')}</span>
            ) : (
              <>
                <span className="text-xs text-muted-foreground">{t('repliedOn', { date: formatDate(r.repliedAt, locale) })}</span>
                {canOpen && r.conversationId !== null && (
                  <Link to="/o/$slug/social/inbox" params={{ slug }} search={{ c: r.conversationId }} className="text-xs text-link underline" data-testid="followup-replies-open">
                    {t('open')}
                  </Link>
                )}
              </>
            )}
          </li>
        ))}
      </ul>
      {unverified > 0 && (
        <p className="text-xs text-muted-foreground" data-testid="followup-replies-unverified">
          {t('unverified', { count: String(unverified) })}
        </p>
      )}
      <p className="text-xs text-muted-foreground" data-testid="followup-replies-note">
        {replied === 0 ? t('why') : t('note')}
      </p>
    </>
  );
}
