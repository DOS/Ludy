// SPDX-License-Identifier: AGPL-3.0-only
// CRM Wave J4 (#13111): 2-Way Sales Rep Mailbox timeline + explicit human reply composer + Dy operational proposals.
// Mounted on both Contact Detail (Email tab) and Deal Detail.
// Security & product invariants:
// - Zero raw HTML sinks: renders sanitized plain text only inside `<p className="whitespace-pre-wrap">`.
// - Own-rep visibility toggle (`shared_with_crm` / `private_to_rep`) shown strictly when `message.isOwn`.
// - Explicit human Reply composer: Dy NEVER sends emails autonomously.
// - Dy proposals appear as structured Approve / Dismiss operational cards (ZERO "Hỏi Dy" or chatbot drawers).
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import type {
  RepMailboxMessageView,
  RepMailboxProposalView,
  RepMailboxVisibility,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { Empty, ErrorText, LoadError, RowsSkeleton } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

type RepMailboxTimelineProps =
  | {
      mode: 'contact';
      contactId: string;
      contactEmail: string | null;
      dealId?: undefined;
      canEdit: boolean;
    }
  | {
      mode: 'deal';
      dealId: string;
      contactId: string | null;
      contactEmail: string | null;
      canEdit: boolean;
    };

function ProposalRow({
  proposal,
  canEdit,
  onDecided,
}: {
  proposal: RepMailboxProposalView;
  canEdit: boolean;
  onDecided: () => void;
}) {
  const t = useTranslations('repMailbox');

  const approve = useMutation({
    mutationFn: () => client.crm.repMailbox.approveProposal({ proposalId: proposal.id }),
    onSuccess: () => onDecided(),
  });

  const dismiss = useMutation({
    mutationFn: () => client.crm.repMailbox.dismissProposal({ proposalId: proposal.id }),
    onSuccess: () => onDecided(),
  });

  const kindLabel =
    proposal.kind === 'follow_up_task'
      ? t('proposalKindTask')
      : proposal.kind === 'deal_stage_change'
        ? t('proposalKindStage')
        : t('proposalKindCommitment');

  const confidenceLabel =
    proposal.confidence === 'high'
      ? t('proposalConfidenceHigh')
      : proposal.confidence === 'medium'
        ? t('proposalConfidenceMedium')
        : t('proposalConfidenceLow');

  const busy = approve.isPending || dismiss.isPending;
  const err = approve.error ?? dismiss.error;

  return (
    <div
      className="space-y-2 rounded-md border border-border bg-muted/40 p-3"
      data-testid={`rep-mailbox-proposal-${proposal.id}`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="secondary">{t('proposalBadge')}</Badge>
        <Badge variant="outline">{kindLabel}</Badge>
        <Badge variant="outline">{confidenceLabel}</Badge>
      </div>
      <p className="text-sm text-foreground break-words">{proposal.summary}</p>
      {proposal.proposedTaskTitle && (
        <p className="text-xs font-medium text-foreground break-words">{proposal.proposedTaskTitle}</p>
      )}
      <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
        {proposal.proposedDueDate && <span>{t('proposalDue', { date: proposal.proposedDueDate })}</span>}
        {proposal.proposedStageName && <span>{t('proposalStage', { stage: proposal.proposedStageName })}</span>}
      </div>
      {canEdit && proposal.status === 'pending' && (
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button
            type="button"
            size="sm"
            className={PHONE_TARGET}
            disabled={busy}
            onClick={() => approve.mutate()}
            data-testid={`rep-mailbox-proposal-approve-${proposal.id}`}
          >
            {t('proposalApprove')}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={PHONE_TARGET}
            disabled={busy}
            onClick={() => dismiss.mutate()}
            data-testid={`rep-mailbox-proposal-dismiss-${proposal.id}`}
          >
            {t('proposalDismiss')}
          </Button>
        </div>
      )}
      {err && <ErrorText>{errorMessage(err)}</ErrorText>}
    </div>
  );
}

function MessageRow({
  message,
  canEdit,
  canReply,
  onReply,
  onVisibilityChanged,
}: {
  message: RepMailboxMessageView;
  canEdit: boolean;
  canReply: boolean;
  onReply: (message: RepMailboxMessageView) => void;
  onVisibilityChanged: () => void;
}) {
  const t = useTranslations('repMailbox');
  const f = useFormat();

  const toggleVisibility = useMutation({
    mutationFn: (visibility: RepMailboxVisibility) =>
      client.crm.repMailbox.setMessageVisibility({ messageId: message.id, visibility }),
    onSuccess: () => onVisibilityChanged(),
  });

  const nextVisibility: RepMailboxVisibility =
    message.visibility === 'shared_with_crm' ? 'private_to_rep' : 'shared_with_crm';

  return (
    <article
      className="space-y-2 rounded-md border border-border bg-card p-3"
      data-testid={`rep-mailbox-message-${message.id}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant={message.direction === 'inbound' ? 'secondary' : 'outline'}>
              {message.direction === 'inbound' ? t('directionInbound') : t('directionOutbound')}
            </Badge>
            <Badge variant="outline">
              {message.visibility === 'shared_with_crm' ? t('visibilityShared') : t('visibilityPrivate')}
            </Badge>
            {(message.deliveryStatus === 'pending_send' || message.deliveryStatus === 'sending') && (
              <Badge variant="outline">{t('deliveryPending')}</Badge>
            )}
            {message.deliveryStatus === 'send_failed' && (
              <Badge variant="outline" className="text-destructive">
                {t('deliveryFailed')}
              </Badge>
            )}
          </div>
          <h4 className="text-sm font-semibold text-foreground break-words">{message.subject || t('noSubject')}</h4>
          <p className="text-xs text-muted-foreground break-all">
            {message.fromEmail} &rarr; {message.toEmails.join(', ')}
          </p>
        </div>
        <time dateTime={message.sentAt} className="shrink-0 text-xs text-muted-foreground">
          {f.dateTime(message.sentAt)}
        </time>
      </div>

      {/* Sanitized plain text only: never render raw HTML */}
      <p className="whitespace-pre-wrap break-words text-sm text-foreground">{message.bodyText}</p>

      {message.sendError && <ErrorText>{message.sendError}</ErrorText>}

      {canEdit && (message.isOwn || canReply) && (
        <div className="flex flex-wrap items-center gap-2 border-t border-border pt-2">
          {canReply && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={PHONE_TARGET}
              onClick={() => onReply(message)}
              data-testid={`rep-mailbox-reply-btn-${message.id}`}
            >
              {t('replyAction')}
            </Button>
          )}
          {message.isOwn && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className={PHONE_TARGET}
              disabled={toggleVisibility.isPending}
              onClick={() => toggleVisibility.mutate(nextVisibility)}
              data-testid={`rep-mailbox-vis-toggle-${message.id}`}
            >
              {nextVisibility === 'private_to_rep' ? t('makePrivate') : t('makeShared')}
            </Button>
          )}
        </div>
      )}
      {toggleVisibility.error && <ErrorText>{errorMessage(toggleVisibility.error)}</ErrorText>}
    </article>
  );
}

/** Selects the active mailbox connection that matches the replied message, falling back to the first active connection. */
export function resolveReplyConnectionId(
  activeConnections: ReadonlyArray<{ id: string }>,
  messageConnectionId: string | null,
): string {
  const matched = messageConnectionId ? activeConnections.find((c) => c.id === messageConnectionId) : undefined;
  return (matched ?? activeConnections[0])?.id ?? '';
}

/**
 * Selects the reply recipient for a contact/deal timeline message.
 * On multi-recipient outbound emails, prefers the timeline's contactEmail (matching case-insensitively
 * on the message when present, or defaulting to contactEmail) instead of blindly picking toEmails[0]
 * which may belong to a colleague or unrelated third party.
 */
export function resolveReplyRecipientEmail(
  message: Pick<RepMailboxMessageView, 'direction' | 'fromEmail' | 'toEmails'>,
  contactEmail: string | null,
): string {
  const trimmedContact = contactEmail?.trim() ?? '';
  const normContact = trimmedContact.toLowerCase();
  if (message.direction === 'inbound') {
    const trimmedFrom = message.fromEmail.trim();
    if (normContact && trimmedFrom.toLowerCase() === normContact) return trimmedFrom;
    if (trimmedFrom.includes('@')) return trimmedFrom;
    return trimmedContact;
  }
  if (normContact) {
    const matchedTo = message.toEmails.find((addr) => addr.trim().toLowerCase() === normContact);
    if (matchedTo) return matchedTo.trim();
  }
  if (message.toEmails.length === 1) {
    const onlyTo = message.toEmails[0]?.trim() ?? '';
    if (onlyTo.includes('@')) return onlyTo;
  }
  return trimmedContact || message.toEmails[0]?.trim() || '';
}

export function RepMailboxTimeline(props: RepMailboxTimelineProps) {
  const t = useTranslations('repMailbox');
  const { slug } = useParams({ strict: false }) as { slug: string };
  const fromId = useId();
  const toId = useId();
  const subjectId = useId();
  const bodyId = useId();
  const visId = useId();

  const contactQuery = useQuery({
    ...orpc.crm.repMailbox.contactEmails.queryOptions({
      input: { contactId: props.contactId ?? '00000000-0000-0000-0000-000000000000', limit: 40 },
    }),
    enabled: props.canEdit && props.mode === 'contact' && Boolean(props.contactId),
  });

  const dealQuery = useQuery({
    ...orpc.crm.repMailbox.dealEmails.queryOptions({
      input: { dealId: props.mode === 'deal' ? props.dealId : '00000000-0000-0000-0000-000000000000', limit: 40 },
    }),
    enabled: props.canEdit && props.mode === 'deal',
  });

  const activeQuery = props.mode === 'contact' ? contactQuery : dealQuery;
  const data = activeQuery.data;
  const messages = data?.messages ?? [];
  const activeConnections = data?.activeConnections ?? [];
  const proposals = data?.proposals ?? [];

  const [composerOpen, setComposerOpen] = useState(false);
  const [replyToMessageId, setReplyToMessageId] = useState<string | null>(null);
  const [selectedConnectionId, setSelectedConnectionId] = useState<string>('');
  const [toEmail, setToEmail] = useState(props.contactEmail ?? '');
  const [subject, setSubject] = useState('');
  const [bodyText, setBodyText] = useState('');
  const [visibility, setVisibility] = useState<RepMailboxVisibility>('shared_with_crm');
  const [visibilityTouched, setVisibilityTouched] = useState(false);
  const [lockedPrivateReply, setLockedPrivateReply] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: orpc.crm.repMailbox.key() });
    if (props.mode === 'deal') {
      void queryClient.invalidateQueries({ queryKey: orpc.crm.deals.key() });
    }
  };

  const sendReply = useMutation({
    mutationFn: () => {
      if (!props.contactId) {
        throw new Error('Missing contact');
      }
      const connId = selectedConnectionId || activeConnections[0]?.id;
      return client.crm.repMailbox.sendReply({
        ...(connId ? { connectionId: connId } : {}),
        contactId: props.contactId,
        ...(props.mode === 'deal' ? { dealId: props.dealId } : {}),
        ...(replyToMessageId ? { replyToMessageId } : {}),
        toEmail: toEmail.trim(),
        subject: subject.trim(),
        bodyText: bodyText.trim(),
        visibility,
      });
    },
    onSuccess: () => {
      setBodyText('');
      setComposerOpen(false);
      setReplyToMessageId(null);
      setNotice(t('composerSent'));
      refresh();
    },
  });

  const openNewComposer = () => {
    const firstConn = activeConnections[0];
    setReplyToMessageId(null);
    setSelectedConnectionId(firstConn?.id ?? '');
    setToEmail(props.contactEmail ?? '');
    setSubject('');
    setBodyText('');
    setVisibility(firstConn?.defaultVisibility ?? 'shared_with_crm');
    setVisibilityTouched(false);
    setLockedPrivateReply(false);
    setNotice(null);
    setComposerOpen(true);
  };

  const openReplyComposer = (message: RepMailboxMessageView) => {
    setReplyToMessageId(message.id);
    setSelectedConnectionId(resolveReplyConnectionId(activeConnections, message.connectionId));
    setToEmail(resolveReplyRecipientEmail(message, props.contactEmail));
    setSubject(
      /^re:/i.test(message.subject)
        ? message.subject
        : t('replyToPrefix', { subject: message.subject || '' }).trim(),
    );
    setBodyText('');
    setVisibility(message.visibility);
    setVisibilityTouched(false);
    setLockedPrivateReply(message.visibility === 'private_to_rep');
    setNotice(null);
    setComposerOpen(true);
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!toEmail.trim() || !subject.trim() || !bodyText.trim()) return;
    sendReply.mutate();
  };

  const hasActiveMailbox = activeConnections.length > 0;
  const canCompose = props.canEdit && hasActiveMailbox && Boolean(props.contactId);
  const pendingProposals = proposals.filter((p) => p.status === 'pending');

  return (
    <section className="space-y-4" data-testid={`rep-mailbox-timeline-${props.mode}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-sm font-semibold text-foreground">{t('timelineTitle')}</h3>
          {messages.length > 0 && (
            <Badge variant="outline">{t('messageCount', { count: String(messages.length) })}</Badge>
          )}
        </div>

        {canCompose ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={PHONE_TARGET}
            onClick={openNewComposer}
            data-testid="rep-mailbox-compose-open"
          >
            {t('composeAction')}
          </Button>
        ) : props.canEdit && data && !hasActiveMailbox ? (
          <Link
            to="/$slug/settings/sales"
            params={{ slug }}
            hash="rep-mailbox"
            className={buttonVariants({ variant: 'outline', size: 'sm', className: PHONE_TARGET })}
            data-testid="rep-mailbox-setup-link"
          >
            {t('timelineConnectLink')}
          </Link>
        ) : null}
      </div>

      {notice && <p className="text-xs text-muted-foreground">{notice}</p>}

      {composerOpen && canCompose && data && (
        <form
          onSubmit={handleSubmit}
          className="space-y-3 rounded-md border border-border bg-muted/30 p-3"
          data-testid="rep-mailbox-reply-form"
        >
          <p className="text-xs font-semibold text-foreground">{t('composerTitle')}</p>

          {activeConnections.length > 1 && (
            <div className="space-y-1">
              <label htmlFor={fromId} className="block text-xs font-medium text-muted-foreground">
                {t('composerFromLabel')}
              </label>
              <NativeSelect
                id={fromId}
                value={selectedConnectionId || activeConnections[0]?.id || ''}
                onChange={(e) => {
                  const nextId = e.target.value;
                  setSelectedConnectionId(nextId);
                  // Preserve explicit user choice or private_to_rep reply visibility so switching mailboxes
                  // can never silently downgrade a private reply to shared_with_crm.
                  if (!visibilityTouched && !lockedPrivateReply) {
                    const nextConn = activeConnections.find((c) => c.id === nextId);
                    if (nextConn) {
                      setVisibility(nextConn.defaultVisibility);
                    }
                  }
                }}
                className="w-full"
                data-testid="rep-mailbox-reply-connection"
              >
                {activeConnections.map((c) => (
                  <NativeSelectOption key={c.id} value={c.id}>
                    {c.mailboxEmail}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <label htmlFor={toId} className="block text-xs font-medium text-muted-foreground">
                {t('composerToLabel')}
              </label>
              <Input
                id={toId}
                type="email"
                required
                value={toEmail}
                onChange={(e) => setToEmail(e.target.value)}
                data-testid="rep-mailbox-reply-to"
              />
            </div>

            <div className="space-y-1">
              <label htmlFor={visId} className="block text-xs font-medium text-muted-foreground">
                {t('composerVisibilityLabel')}
              </label>
              <NativeSelect
                id={visId}
                value={visibility}
                onChange={(e) => {
                  setVisibilityTouched(true);
                  setVisibility(e.target.value as RepMailboxVisibility);
                }}
                className="w-full"
                data-testid="rep-mailbox-reply-visibility"
              >
                <NativeSelectOption value="shared_with_crm">{t('visibilityShared')}</NativeSelectOption>
                <NativeSelectOption value="private_to_rep">{t('visibilityPrivate')}</NativeSelectOption>
              </NativeSelect>
            </div>
          </div>

          <div className="space-y-1">
            <label htmlFor={subjectId} className="block text-xs font-medium text-muted-foreground">
              {t('composerSubjectLabel')}
            </label>
            <Input
              id={subjectId}
              required
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              data-testid="rep-mailbox-reply-subject"
            />
          </div>

          <div className="space-y-1">
            <label htmlFor={bodyId} className="block text-xs font-medium text-muted-foreground">
              {t('composerBodyLabel')}
            </label>
            <Textarea
              id={bodyId}
              required
              rows={4}
              value={bodyText}
              onChange={(e) => setBodyText(e.target.value)}
              placeholder={t('composerBodyPlaceholder')}
              data-testid="rep-mailbox-reply-body"
            />
          </div>

          {sendReply.error && <ErrorText>{errorMessage(sendReply.error)}</ErrorText>}

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="submit"
              size="sm"
              className={PHONE_TARGET}
              disabled={sendReply.isPending}
              data-testid="rep-mailbox-reply-submit"
            >
              {t('composerSend')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className={PHONE_TARGET}
              disabled={sendReply.isPending}
              onClick={() => setComposerOpen(false)}
            >
              {t('composerCancel')}
            </Button>
          </div>
        </form>
      )}

      {!props.canEdit ? (
        <p className="text-xs text-muted-foreground">{t('viewerReadOnly')}</p>
      ) : activeQuery.isLoading ? (
        <RowsSkeleton rows={2} />
      ) : activeQuery.error ? (
        <LoadError
          error={activeQuery.error}
          refetch={activeQuery.refetch}
          isFetching={activeQuery.isFetching}
        />
      ) : data ? (
        <>
          {pendingProposals.length > 0 && (
            <div className="space-y-2" data-testid="rep-mailbox-proposals">
              <div className="space-y-0.5">
                <p className="text-xs font-semibold text-foreground">{t('proposalsHeading')}</p>
                <p className="text-xs text-muted-foreground">{t('proposalsNotice')}</p>
              </div>
              {pendingProposals.map((proposal) => (
                <ProposalRow
                  key={proposal.id}
                  proposal={proposal}
                  canEdit={props.canEdit}
                  onDecided={refresh}
                />
              ))}
            </div>
          )}

          {messages.length === 0 ? (
            <Empty
              compact
              title={t('timelineEmpty')}
              {...(!hasActiveMailbox && props.canEdit ? { description: t('timelineConnectHint') } : {})}
            />
          ) : (
            <div className="space-y-2.5">
              {messages.map((msg) => (
                <MessageRow
                  key={msg.id}
                  message={msg}
                  canEdit={props.canEdit}
                  canReply={canCompose}
                  onReply={openReplyComposer}
                  onVisibilityChanged={refresh}
                />
              ))}
            </div>
          )}
        </>
      ) : null}
    </section>
  );
}
