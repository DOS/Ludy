// SPDX-License-Identifier: AGPL-3.0-only
// 1-tap human approval card for sending the post-meeting summary email to linked external guests (#13619, Refs #13392 Slice 3).
// AI NEVER auto-emails external guests: this card surfaces unsent external guests from meetings.followup.draft and requires an
// explicit human tap to execute meetings.followup.send via Runtime.execute() with full audit trail.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import { FOLLOWUP_RECIPIENTS_MAX, type FollowupDraft } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { sanitizeFollowupDisplayInline } from './meeting-followup.tsx';
import { ErrorText } from './ui.tsx';
import { client, errorMessage, orpc } from '../lib/api.ts';
import { toast } from '../lib/toast.ts';

function stableUuidFromSeed(seed: string): string {
  // Deterministic UUID v4-shaped key per (meetingId, factsKey, recipients) so double-taps deduplicate cleanly.
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  let h3 = 0x85ebca77;
  let h4 = 0xc2b2ae3d;
  for (let i = 0; i < seed.length; i += 1) {
    const ch = seed.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ ch, 0x27d4eb2d) >>> 0;
    h3 = Math.imul(h3 ^ ch, 0x165667b1) >>> 0;
    h4 = Math.imul(h4 ^ ch, 0x01000193) >>> 0;
  }
  const hex = (n: number) => n.toString(16).padStart(8, '0');
  const raw = `${hex(h1)}${hex(h2)}${hex(h3)}${hex(h4)}`;
  return `${raw.slice(0, 8)}-${raw.slice(8, 12)}-4${raw.slice(13, 16)}-a${raw.slice(17, 20)}-${raw.slice(20, 32)}`;
}

export function MeetingExternalGuestApproval({ meetingId }: { meetingId: string }) {
  const t = useTranslations('meetings.externalGuestApproval');
  const queryClient = useQueryClient();
  const [sentCount, setSentCount] = useState<number | null>(null);

  const draftQuery = useQuery({
    ...orpc.meetings.followup.draft.queryOptions({ input: { meetingId } }),
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const draft: FollowupDraft | undefined = draftQuery.data;
  const externalGuests = useMemo(() => {
    if (!draft) return [];
    return draft.recipients
      .filter((r) => r.external === true && !r.alreadySent)
      .slice(0, FOLLOWUP_RECIPIENTS_MAX);
  }, [draft]);

  const recipientEmails = useMemo(() => externalGuests.map((r) => r.email), [externalGuests]);
  const confirmedOutsiders = useMemo(
    () => externalGuests.filter((r) => r.kind === 'attendee').map((r) => r.email),
    [externalGuests],
  );
  const idempotencyKey = useMemo(
    () => stableUuidFromSeed(`${meetingId}:${draft?.factsKey ?? ''}:${recipientEmails.join(',')}`),
    [meetingId, draft?.factsKey, recipientEmails],
  );

  const send = useMutation({
    mutationFn: async () => {
      if (!draft || recipientEmails.length === 0) return null;
      return client.meetings.followup.send({
        meetingId,
        idempotencyKey,
        style: 'structured',
        stage: draft.stage ?? 'published',
        factsKey: draft.factsKey,
        subject: draft.words.subject,
        greeting: draft.words.greeting,
        lead: draft.words.lead,
        closing: draft.words.closing,
        confirmUnpublished: (draft.stage ?? 'published') === 'draft',
        recipients: recipientEmails,
        confirmedOutsiders,
        confirmRepeat: false,
        fromVy: false,
        reviewed: true,
      });
    },
    onSuccess: (res) => {
      if (!res) return;
      setSentCount(res.queued);
      toast(t('sentToast', { count: res.queued }), 'success');
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.followup.draft.queryOptions({ input: { meetingId } }).queryKey });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.followupReplies.list.queryOptions({ input: { meetingId } }).queryKey });
    },
  });

  if (draftQuery.isPending || draftQuery.error || !draft) return null;
  if (externalGuests.length === 0 && sentCount === null) return null;

  return (
    <Card className="block space-y-3 border-amber-200 bg-amber-50/40 p-4 dark:border-amber-900/60 dark:bg-amber-950/20" data-testid="meeting-external-guest-approval">
      <div className="space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <h4 className="text-sm font-medium text-foreground">{t('title')}</h4>
          <Badge variant="outline">{t('badge')}</Badge>
        </div>
        <p className="text-xs text-muted-foreground">{t('hint')}</p>
      </div>

      {sentCount !== null && externalGuests.length === 0 ? (
        <p role="status" className="text-xs font-medium text-emerald-700 dark:text-emerald-400" data-testid="external-guest-sent-status">
          {t('sentStatus', { count: sentCount })}
        </p>
      ) : (
        <>
          <ul className="space-y-1.5" aria-label={t('listLabel')}>
            {externalGuests.map((guest) => {
              const displayName = sanitizeFollowupDisplayInline(guest.name);
              const displayEmail = sanitizeFollowupDisplayInline(guest.email);
              return (
                <li
                  key={guest.email}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/70 bg-background px-3 py-2 text-xs"
                >
                  <span className="min-w-0 break-all font-medium text-foreground">
                    {displayName !== '' ? `${displayName} (${displayEmail})` : displayEmail}
                  </span>
                  <Badge variant="secondary">{t('guestTag')}</Badge>
                </li>
              );
            })}
          </ul>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              className="min-h-11 px-4"
              disabled={send.isPending || externalGuests.length === 0 || draft.sendsLeftMeeting <= 0 || draft.sendsLeftMember <= 0}
              onClick={() => send.mutate()}
              data-testid="external-guest-approve-send"
            >
              {send.isPending ? t('sending') : t('approveButton', { count: externalGuests.length })}
            </Button>
            {draft.stage === 'draft' && <span className="text-xs text-muted-foreground">{t('draftNote')}</span>}
          </div>
        </>
      )}

      {send.error && <ErrorText>{errorMessage(send.error)}</ErrorText>}
    </Card>
  );
}
