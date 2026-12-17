// SPDX-License-Identifier: AGPL-3.0-only
// The meetings linked to a contact or a deal (L1, #2587, upgraded #9550): the title, the day, who may see it and, as the project's card shows them (L47), how many decisions are published and how many published action items are still open, plus quick actions to link an existing recorded meeting or start a new recording pre-tagged to this deal/contact.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import type { MeetingLinkKind } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { installedModules } from '../lib/org-modules.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { MeetingAskCustomer } from './meeting-ask-customer.tsx';
import { ErrorText } from './ui.tsx';

export const meetingsInstalled = (): boolean => installedModules().includes('meetings');

export function LinkedMeetings({
  kind,
  targetId,
  partyId,
}: {
  kind: Exclude<MeetingLinkKind, 'calendar_event'>;
  targetId: string;
  partyId?: string;
}) {
  const t = useTranslations('meetings');
  const f = useFormat();
  const { slug } = useParams({ strict: false }) as { slug: string };
  const [linkOpen, setLinkOpen] = useState(false);
  const [selectedMeetingId, setSelectedMeetingId] = useState('');
  const [linkError, setLinkError] = useState<string | null>(null);

  // The server answers owners, admins and members only: a viewer gets no list (and no refusal shown on every panel).
  const org = useQuery(orpc.org.get.queryOptions());
  const allowed = org.data !== undefined && org.data.role !== 'viewer';
  const meetings = useQuery({ ...orpc.meetings.links.byTarget.queryOptions({ input: { kind, targetId } }), enabled: allowed });

  const me = useQuery({ ...orpc.me.get.queryOptions(), enabled: allowed && linkOpen });
  const listMeetings = useQuery({
    ...orpc.meetings.list.queryOptions({ input: { limit: 100 } }),
    enabled: allowed && linkOpen,
  });

  const addLink = useMutation({
    mutationFn: (meetingId: string) => client.meetings.links.add({ meetingId, kind, targetId }),
    onSuccess: () => {
      setSelectedMeetingId('');
      setLinkError(null);
      setLinkOpen(false);
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.links.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.crm.deals.timeline.key() });
    },
    onError: (err) => setLinkError(errorMessage(err)),
  });

  if (!allowed) return null;

  const linkedIds = new Set((meetings.data ?? []).map((m) => m.meetingId));
  const currentUserId = me.data?.userId;
  const availableToLink = (listMeetings.data ?? []).filter(
    (m) => currentUserId !== undefined && !linkedIds.has(m.id) && m.recorderUserId === currentUserId,
  );

  const canRecordOrLink = kind === 'deal' || kind === 'party';
  const recordSearch =
    kind === 'deal'
      ? { dealId: targetId, ...(partyId ? { partyId } : {}) }
      : { partyId: targetId };

  const handleLinkSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!selectedMeetingId) return;
    addLink.mutate(selectedMeetingId);
  };

  return (
    <div data-testid="linked-meetings" className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-medium text-muted-foreground">{t('links.forTarget')}</p>
        {canRecordOrLink && (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={PHONE_TARGET}
              aria-expanded={linkOpen}
              onClick={() => {
                setLinkError(null);
                setLinkOpen((prev) => !prev);
              }}
              data-testid="linked-meetings-toggle-picker"
            >
              {linkOpen ? t('links.cancelLink') : t('links.linkExisting')}
            </Button>
            <Link
              to="/$slug/meetings/record"
              params={{ slug }}
              search={recordSearch}
              className={buttonVariants({ variant: 'outline', size: 'sm', className: PHONE_TARGET })}
              data-testid="linked-meetings-record-new"
            >
              {t('links.recordNew')}
            </Link>
          </div>
        )}
      </div>

      {linkOpen && canRecordOrLink && (
        <form onSubmit={handleLinkSubmit} className="space-y-2 rounded-md border border-border/70 p-3" data-testid="linked-meetings-picker">
          <Label htmlFor={`link-existing-${kind}-${targetId}`}>{t('links.linkSelectLabel')}</Label>
          <p className="text-xs text-muted-foreground">{t('links.linkRecorderHint')}</p>
          {listMeetings.isLoading || me.isLoading ? null : listMeetings.error ? (
            <ErrorText>{errorMessage(listMeetings.error)}</ErrorText>
          ) : availableToLink.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t('links.linkNoAvailable')}</p>
          ) : (
            <div className="flex flex-wrap gap-2">
              <NativeSelect
                id={`link-existing-${kind}-${targetId}`}
                value={selectedMeetingId}
                onChange={(e) => setSelectedMeetingId(e.target.value)}
                className={`min-w-48 flex-1 ${PHONE_TARGET}`}
                data-testid="linked-meetings-select"
              >
                <NativeSelectOption value="">{t('links.linkSelectPlaceholder')}</NativeSelectOption>
                {availableToLink.map((m) => (
                  <NativeSelectOption key={m.id} value={m.id}>
                    {m.startedAt ? `${m.title} (${f.date(m.startedAt)})` : m.title}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              <Button
                type="submit"
                size="sm"
                className={PHONE_TARGET}
                disabled={!selectedMeetingId || addLink.isPending}
                data-testid="linked-meetings-add-btn"
              >
                {t('links.linkAddBtn')}
              </Button>
            </div>
          )}
          {linkError && <ErrorText>{linkError}</ErrorText>}
        </form>
      )}

      {meetings.isLoading ? null : meetings.error ? (
        <ErrorText>{errorMessage(meetings.error)}</ErrorText>
      ) : (meetings.data?.length ?? 0) === 0 ? (
        <p className="text-sm text-subtle-foreground">{t('links.forTargetEmpty')}</p>
      ) : (
        <ul className="space-y-1 text-sm">
          {meetings.data?.map((m) => (
            <li key={m.linkId} className="flex flex-wrap items-baseline gap-x-3" data-testid="linked-meeting">
              <Link to="/$slug/meetings/$id" params={{ slug, id: m.meetingId }} className={`font-medium text-link underline-offset-4 hover:underline ${PHONE_TARGET}`}>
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
