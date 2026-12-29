// SPDX-License-Identifier: AGPL-3.0-only
// 1-tap human approval card for sending the post-meeting summary email to linked external guests (#13619, Refs #13392 Slice 3).
// AI NEVER auto-emails external guests: this card surfaces unsent linked external contacts (kind === 'party') from
// meetings.followup.draft with an inline + expandable full preview of the exact email content (subject, greeting, lead,
// summary, decisions, action items, closing), and requires an explicit human tap (plus an explicit unpublished-draft tick
// when stage === 'draft') to execute meetings.followup.send via Runtime.execute().
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { FOLLOWUP_RECIPIENTS_MAX, type FollowupDraft } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { sanitizeFollowupDisplayInline } from './meeting-followup.tsx';
import { ErrorText } from './ui.tsx';
import { client, errorMessage, orpc } from '../lib/api.ts';
import { toast } from '../lib/toast.ts';

function freshUuid(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function MeetingExternalGuestApproval({ meetingId }: { meetingId: string }) {
  const t = useTranslations('meetings.externalGuestApproval');
  const queryClient = useQueryClient();
  const [sendOutcome, setSendOutcome] = useState<{
    factsKey: string;
    queued: number;
    suppressed: number;
    attemptedEmails: readonly string[];
  } | null>(null);
  const [confirmUnpublished, setConfirmUnpublished] = useState(false);
  const [showFullPreview, setShowFullPreview] = useState(false);
  const [staleRefreshed, setStaleRefreshed] = useState(false);

  const draftQuery = useQuery({
    ...orpc.meetings.followup.draft.queryOptions({ input: { meetingId } }),
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const draft: FollowupDraft | undefined = draftQuery.data;
  // Require fresh confirmation whenever the underlying draft content or stage changes.
  useEffect(() => {
    setConfirmUnpublished(false);
  }, [draft?.factsKey, draft?.stage]);

  // Restrict 1-tap approval to linked external party contacts (kind === 'party'), which meetings.followup.send
  // does not require per-outsider ticks for; external-domain attendee readers stay in the full follow-up dialog
  // so per-address outsider confirmation is never bypassed.
  const externalGuests = useMemo(() => {
    if (!draft) return [];
    return draft.recipients
      .filter((r) => r.kind === 'party' && r.external === true && !r.alreadySent)
      .slice(0, FOLLOWUP_RECIPIENTS_MAX);
  }, [draft]);

  const recipientEmails = useMemo(() => externalGuests.map((r) => r.email), [externalGuests]);
  const attemptSignature = `${meetingId}:${draft?.factsKey ?? ''}:${recipientEmails.join(',')}`;
  const attemptRef = useRef<{ signature: string; key: string } | null>(null);
  const getAttemptKey = () => {
    if (!attemptRef.current || attemptRef.current.signature !== attemptSignature) {
      attemptRef.current = { signature: attemptSignature, key: freshUuid() };
    }
    return attemptRef.current.key;
  };

  const stage = draft?.stage ?? 'published';
  const needsUnpublishedTick = stage === 'draft';

  const send = useMutation({
    mutationFn: async () => {
      if (!draft || recipientEmails.length === 0) return null;
      if (needsUnpublishedTick && !confirmUnpublished) return null;
      const factsKey = draft.factsKey;
      const attemptedEmails = [...recipientEmails];
      const result = await client.meetings.followup.send({
        meetingId,
        idempotencyKey: getAttemptKey(),
        style: 'structured',
        stage,
        factsKey,
        subject: draft.words.subject,
        greeting: draft.words.greeting,
        lead: draft.words.lead,
        closing: draft.words.closing,
        confirmUnpublished: needsUnpublishedTick ? confirmUnpublished : false,
        recipients: attemptedEmails,
        confirmedOutsiders: [],
        confirmRepeat: false,
        fromVy: false,
        reviewed: false,
      });
      return { result, factsKey, attemptedEmails };
    },
    onSuccess: (payload) => {
      if (!payload) return;
      const { result: res, factsKey, attemptedEmails } = payload;
      // Rotate key after a completed send so a later retry after a delivery failure creates a fresh mail.
      attemptRef.current = null;
      setStaleRefreshed(false);
      const suppressed = res.suppressed ?? 0;
      setSendOutcome({ factsKey, queued: res.queued, suppressed, attemptedEmails });
      if (suppressed > 0 && res.queued === 0) {
        toast(t('allSuppressedToast', { suppressed }), 'error');
      } else if (suppressed > 0) {
        toast(t('partialSuppressedToast', { queued: res.queued, suppressed }), 'error');
      } else {
        toast(t('sentToast', { count: res.queued }), 'success');
      }
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.followup.draft.queryOptions({ input: { meetingId } }).queryKey });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.followup.replies.queryOptions({ input: { meetingId } }).queryKey });
    },
    onError: (err) => {
      const code = (err as { code?: string } | null)?.code;
      if (code === 'STALE_FOLLOWUP') {
        attemptRef.current = null;
        setConfirmUnpublished(false);
        setStaleRefreshed(true);
        void draftQuery.refetch();
      }
    },
  });

  const activeOutcome = sendOutcome !== null && sendOutcome.factsKey === (draft?.factsKey ?? '') ? sendOutcome : null;
  const blockedBySuppression =
    activeOutcome !== null &&
    activeOutcome.suppressed > 0 &&
    recipientEmails.length > 0 &&
    recipientEmails.every((email) => activeOutcome.attemptedEmails.includes(email));

  if (draftQuery.isPending || draftQuery.error || !draft) return null;
  if (externalGuests.length === 0 && activeOutcome === null) return null;

  const subjectPreview = sanitizeFollowupDisplayInline(draft.words.subject);
  const greetingPreview = sanitizeFollowupDisplayInline(draft.words.greeting);
  const leadPreview = sanitizeFollowupDisplayInline(draft.words.lead);
  const closingPreview = sanitizeFollowupDisplayInline(draft.words.closing);
  const summaryPreview = sanitizeFollowupDisplayInline(draft.facts.summary);
  const clippedSummary = summaryPreview.length > 180 ? `${summaryPreview.slice(0, 177).trimEnd()}...` : summaryPreview;
  const sendCode = (send.error as { code?: string } | null)?.code;

  return (
    <Card className="block space-y-3 border-warning/40 bg-warning/10 p-4" data-testid="meeting-external-guest-approval">
      <div className="space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <h4 className="text-sm font-medium text-foreground">{t('title')}</h4>
          <Badge variant="outline">{t('badge')}</Badge>
        </div>
        <p className="text-xs text-muted-foreground">{t('hint')}</p>
      </div>

      {activeOutcome !== null && activeOutcome.suppressed === 0 && externalGuests.length === 0 ? (
        <p role="status" className="text-xs font-medium text-success" data-testid="external-guest-sent-status">
          {t('sentStatus', { count: activeOutcome.queued })}
        </p>
      ) : (
        <>
          <div className="space-y-1.5 rounded-md border border-border/70 bg-background/80 p-3 text-xs" data-testid="external-guest-email-preview">
            <p className="font-medium text-foreground">{subjectPreview}</p>
            {clippedSummary !== '' && <p className="text-muted-foreground">{clippedSummary}</p>}
            <p className="text-muted-foreground">
              {t('previewMeta', {
                decisions: draft.facts.decisions.length,
                actions: draft.facts.items.length,
              })}
            </p>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-auto min-h-11 px-0 text-xs font-medium underline underline-offset-4"
              aria-expanded={showFullPreview}
              onClick={() => setShowFullPreview((prev) => !prev)}
              data-testid="external-guest-preview-toggle"
            >
              {showFullPreview ? t('hideFullPreview') : t('showFullPreview')}
            </Button>
            {showFullPreview && (
              <div className="mt-2 space-y-2 border-t border-border/70 pt-2 text-xs text-foreground" data-testid="external-guest-full-preview">
                {greetingPreview !== '' && <p>{greetingPreview}</p>}
                {leadPreview !== '' && <p>{leadPreview}</p>}
                {draft.facts.summary.trim() !== '' && (
                  <p className="whitespace-pre-line">{draft.facts.summary.trim()}</p>
                )}
                {draft.facts.decisions.length > 0 && (
                  <ul className="list-disc space-y-1 pl-4">
                    {draft.facts.decisions.map((decision, idx) => (
                      <li key={idx}>{sanitizeFollowupDisplayInline(decision)}</li>
                    ))}
                  </ul>
                )}
                {draft.facts.items.length > 0 && (
                  <ul className="list-disc space-y-1 pl-4">
                    {draft.facts.items.map((item, idx) => {
                      const title = sanitizeFollowupDisplayInline(item.title);
                      const who = sanitizeFollowupDisplayInline(item.who);
                      const when = sanitizeFollowupDisplayInline(item.when);
                      const meta = [who, when].filter((v) => v !== '').join(' · ');
                      return (
                        <li key={idx}>
                          {title}
                          {meta !== '' ? ` (${meta})` : ''}
                        </li>
                      );
                    })}
                  </ul>
                )}
                {closingPreview !== '' && <p className="text-muted-foreground">{closingPreview}</p>}
              </div>
            )}
          </div>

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

          {needsUnpublishedTick && (
            <label className="flex min-h-11 cursor-pointer items-center gap-2.5 text-xs text-foreground">
              <Checkbox
                checked={confirmUnpublished}
                onCheckedChange={(checked) => setConfirmUnpublished(checked === true)}
                disabled={send.isPending}
                data-testid="external-guest-confirm-unpublished"
              />
              <span>{t('confirmUnpublished')}</span>
            </label>
          )}

          {activeOutcome !== null && activeOutcome.suppressed > 0 && (
            <p role="status" className="text-xs font-medium text-warning" data-testid="external-guest-suppressed-status">
              {activeOutcome.queued === 0
                ? t('allSuppressedStatus', { suppressed: activeOutcome.suppressed })
                : t('partialSuppressedStatus', { queued: activeOutcome.queued, suppressed: activeOutcome.suppressed })}
            </p>
          )}

          {staleRefreshed && (
            <p role="status" className="text-xs font-medium text-warning" data-testid="external-guest-stale-notice">
              {t('staleRefreshed')}
            </p>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              className="min-h-11 px-4"
              disabled={send.isPending || draftQuery.isFetching || externalGuests.length === 0 || draft.sendsLeft <= 0 || blockedBySuppression || (needsUnpublishedTick && !confirmUnpublished)}
              onClick={() => {
                setStaleRefreshed(false);
                send.mutate();
              }}
              data-testid="external-guest-approve-send"
            >
              {send.isPending ? t('sending') : t('approveButton', { count: externalGuests.length })}
            </Button>
            {sendCode === 'STALE_FOLLOWUP' && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 px-3"
                disabled={draftQuery.isFetching}
                onClick={() => void draftQuery.refetch()}
                data-testid="external-guest-reload-draft"
              >
                {t('reloadDraft')}
              </Button>
            )}
            {draft.sendsLeft <= 0 && <span className="text-xs text-muted-foreground">{t('limitReached')}</span>}
          </div>
        </>
      )}

      {send.error && sendCode !== 'STALE_FOLLOWUP' && <ErrorText>{errorMessage(send.error)}</ErrorText>}
    </Card>
  );
}
