// SPDX-License-Identifier: AGPL-3.0-only
// The meetings of a project, on its page (#5887): the meetings the viewer may read that the recorder linked to this project, newest first, each with its day, how many decisions are published and how many
// published action items are still open. Counts and a title only. The server returns only the meetings the viewer reads (an attendees-only meeting is not a row for anyone else, and its title never reaches
// this screen), so a project with no meeting the viewer can read shows no card at all. The card lists with no model call; its button "Tóm tắt tiến độ" has the member's own Vy write a status from the published minutes (#9051).
import { useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { ErrorText } from './ui.tsx';
import { meetingsInstalled } from './linked-meetings.tsx';
import { formatSafeDate, resolveLinkedMeetingsSlug } from '../lib/linked-meetings-utils.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { MeetingProjectStatus } from './meeting-project-status.tsx';

export function ProjectMeetingsCard({ projectId }: { projectId: string }) {
  const t = useTranslations('meetings');
  const f = useFormat();
  const params = useParams({ strict: false }) as { slug?: unknown } | undefined;
  const slug = resolveLinkedMeetingsSlug(params?.slug);
  const normalizedProjectId = typeof projectId === 'string' ? projectId.trim() : '';
  const hasScope = meetingsInstalled() && slug !== null && normalizedProjectId !== '';
  // The server answers owners, admins and members only: a viewer gets no card (and no refusal shown on every project).
  const org = useQuery({ ...orpc.org.get.queryOptions(), enabled: hasScope });
  const allowed = hasScope && org.data !== undefined && org.data.role !== 'viewer';
  const meetings = useQuery({
    ...orpc.meetings.links.projectCard.queryOptions({ input: { projectId: normalizedProjectId } }),
    enabled: allowed,
  });
  if (!allowed || slug === null || meetings.isLoading) return null;
  if (meetings.error) return <ErrorText>{errorMessage(meetings.error)}</ErrorText>;
  const rows = meetings.data ?? [];
  if (rows.length === 0) return null;
  const orgId = typeof org.data?.orgId === 'string' && org.data.orgId.trim() !== '' ? org.data.orgId.trim() : '';
  const statusScopeKey = `${slug}\u0000${orgId}\u0000${normalizedProjectId}`;
  return (
    <Card data-testid="project-meetings">
      <CardHeader>
        <CardTitle role="heading" aria-level={2} className="text-sm font-medium">
          {t('links.forProject')}
        </CardTitle>
      </CardHeader>
      <CardContent>
        <ul className="space-y-1 text-sm">
          {rows.map((m) => {
            const dateLabel = formatSafeDate(m.startedAt, f.date);
            return (
              <li key={m.meetingId} className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1" data-testid="project-meeting">
                <Link
                  to="/$slug/meetings/$id"
                  params={{ slug, id: m.meetingId }}
                  className={`font-medium text-link underline-offset-4 hover:underline ${PHONE_TARGET}`}
                >
                  {m.title}
                </Link>
                {dateLabel !== null && <span className="text-xs text-muted-foreground">{dateLabel}</span>}
                {m.decisions > 0 && <Badge variant="outline">{t('links.projectDecisions', { count: String(m.decisions) })}</Badge>}
                {m.openItems > 0 && <Badge variant="outline">{t('links.projectOpen', { count: String(m.openItems) })}</Badge>}
              </li>
            );
          })}
        </ul>
        <MeetingProjectStatus key={statusScopeKey} projectId={normalizedProjectId} slug={slug} />
      </CardContent>
    </Card>
  );
}
