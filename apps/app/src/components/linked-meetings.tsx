// SPDX-License-Identifier: AGPL-3.0-only
// The meetings linked to a contact or a deal (L1, #2587): the title, the day, who may see it and, as the project's card shows them (L47), how many decisions are published and how many published action items are still open. The server returns only the meetings the viewer may read
// (an attendees-only meeting is not a row for anyone else, and its title never reaches this screen), so an empty list may also mean "none you can read".
import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import type { MeetingLinkKind } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { ErrorText } from './ui.tsx';
import { MeetingAskCustomer } from './meeting-ask-customer.tsx';
import { installedModules } from '../lib/org-modules.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

export const meetingsInstalled = (): boolean => installedModules().includes('meetings');

export function LinkedMeetings({ kind, targetId }: { kind: Exclude<MeetingLinkKind, 'calendar_event'>; targetId: string }) {
  const t = useTranslations('meetings');
  const f = useFormat();
  const { slug } = useParams({ strict: false }) as { slug: string };
  // The server answers owners, admins and members only: a viewer gets no list (and no refusal shown on every panel).
  const org = useQuery(orpc.org.get.queryOptions());
  const allowed = org.data !== undefined && org.data.role !== 'viewer';
  const meetings = useQuery({ ...orpc.meetings.links.byTarget.queryOptions({ input: { kind, targetId } }), enabled: allowed });
  if (!allowed) return null;
  return (
    <div data-testid="linked-meetings">
      <p className="mb-2 text-sm font-medium text-muted-foreground">{t('links.forTarget')}</p>
      {meetings.isLoading ? null : meetings.error ? (
        <ErrorText>{errorMessage(meetings.error)}</ErrorText>
      ) : (meetings.data?.length ?? 0) === 0 ? (
        <p className="text-sm text-subtle-foreground">{t('links.forTargetEmpty')}</p>
      ) : (
        <ul className="space-y-1 text-sm">
          {meetings.data?.map((m) => (
            <li key={m.linkId} className="flex flex-wrap items-baseline gap-x-3" data-testid="linked-meeting">
              <Link to="/o/$slug/meetings/$id" params={{ slug, id: m.meetingId }} className={`font-medium text-link underline-offset-4 hover:underline ${PHONE_TARGET}`}>
                {m.title}
              </Link>
              {m.startedAt && <span className="text-xs text-muted-foreground">{f.date(m.startedAt)}</span>}
              <Badge variant="outline">{m.visibility === 'org' ? t('badgeOrg') : t('badgeAttendees')}</Badge>
              {/* The counts of the project's card (L47): what was decided and what is still open, so a customer's panel says it without opening each meeting. Absent or zero draws nothing. */}
              {(m.decisions ?? 0) > 0 && <Badge variant="outline">{t('links.projectDecisions', { count: String(m.decisions) })}</Badge>}
              {(m.openItems ?? 0) > 0 && <Badge variant="outline">{t('links.projectOpen', { count: String(m.openItems) })}</Badge>}
            </li>
          ))}
        </ul>
      )}
      {/* The question box (#5980): only for a party or a deal that has a meeting the member reads, since there is nothing to ask about otherwise. */}
      {(kind === 'party' || kind === 'deal') && (meetings.data?.length ?? 0) > 0 && (
        <div className="mt-3">
          <MeetingAskCustomer kind={kind} targetId={targetId} />
        </div>
      )}
    </div>
  );
}
