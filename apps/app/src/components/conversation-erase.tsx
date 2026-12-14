// SPDX-License-Identifier: AGPL-3.0-only
// Erasing a customer's conversation data (#3635, Engage audit IN-1). It is a personal-data action, not a working one: it lives in its own
// "Dữ liệu cá nhân" section at the foot of the contact panel (and under the thread where there is no panel), never beside Resolve, and the
// confirmation is a modal dialog that names the person, says what is lost and what stays, and gives the counts the screen already holds.
// Owners and admins only; the command, its step-up and its idempotency key are unchanged (kernel.conversation.erase_contact, R3).
import { useMutation } from '@tanstack/react-query';
import { useRef, useState, type RefObject } from 'react';
import { useTranslations } from 'use-intl';
import { CONVERSATION_OTHERS_MAX, type ConversationDetail, type ConversationMessage } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { cn } from '@ludy/ui/lib/utils';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { StepUpPrompt } from './two-factor.tsx';
import { ErrorText } from './ui.tsx';
import { client, errorMessage, isStepUpRequired, orpc, queryClient } from '../lib/api.ts';
import { focusElement, isFocusLost, useIsomorphicLayoutEffect } from '../lib/conversation-focus.ts';
import { TOUCH_BUTTON } from '../lib/conversation-touch.ts';
import { toast } from '../lib/toast.ts';

// The newest messages the thread read returns (the kernel's CONVERSATION_MESSAGES_MAX): a thread that shows this many may hold more.
const MESSAGES_SHOWN_MAX = 500;

export interface EraseTarget {
  // The customer: the thread's own, or (messageId) the author of one message in a comment thread.
  name: string;
  address: string | null;
  messageId?: string;
  // What the screen holds of them. `*More` means the figure is a floor (the read is capped).
  threads: number | null;
  threadsMore: boolean;
  messages: number;
  messagesMore: boolean;
  notes: number;
  // Comment threads are in play: a reply is stored with its thread, so erasing a thread's customer takes the others' replies in it too.
  inComments: boolean;
}

// Who can be erased from this thread: its own customer, and in a comment thread every other customer who commented in it (they have
// no thread of their own to erase from, so their message names them). Pure: the test reads it without a screen.
export function eraseTargets(detail: ConversationDetail, contactName: string, anonymous: (tail: string) => string): EraseTarget[] {
  const c = detail.conversation;
  const messagesMore = detail.messages.length >= MESSAGES_SHOWN_MAX;
  const own: EraseTarget = {
    name: contactName,
    address: c.contact.address ?? null,
    threads: 1 + detail.others.length,
    threadsMore: detail.others.length >= CONVERSATION_OTHERS_MAX,
    messages: detail.messages.length,
    messagesMore,
    notes: detail.notes.length,
    inComments: c.kind === 'comment_thread' || detail.others.some((o) => o.kind === 'comment_thread'),
  };
  const targets = [own];
  if (c.kind !== 'comment_thread') return targets;
  // An author is told apart by the tail of their platform id (the last four characters, all the screen has) and the name the platform gave: two people can
  // share a tail, so the tail alone would hide one of them. The thread's own customer is the first target and is not listed twice.
  const keyOf = (m: ConversationMessage) => `${m.authorTail}|${m.authorName ?? ''}`;
  const sameAsOwner = (m: ConversationMessage) => m.authorTail === c.contact.idTail && (m.authorName === null || m.authorName === c.contact.displayName);
  const seen = new Set<string>();
  for (const m of detail.messages) {
    if (m.direction !== 'in' || m.authorTail === null || seen.has(keyOf(m))) continue;
    seen.add(keyOf(m));
    if (sameAsOwner(m)) continue;
    targets.push({
      name: m.authorName ?? anonymous(m.authorTail),
      address: null,
      messageId: m.id,
      threads: null,
      threadsMore: false,
      messages: detail.messages.filter((x) => x.direction === 'in' && keyOf(x) === keyOf(m)).length,
      messagesMore,
      notes: 0,
      inComments: false,
    });
  }
  return targets;
}

function EraseCustomer({
  conversation,
  target,
  kind,
  onErased,
  onAuthorErased,
  triggerRef: externalTriggerRef,
}: {
  conversation: { id: string; channelName: string };
  target: EraseTarget;
  kind: 'contact' | 'author';
  onErased: () => void;
  onAuthorErased?: () => void;
  triggerRef?: RefObject<HTMLButtonElement | null>;
}) {
  const t = useTranslations('conversations.erase');
  const [open, setOpen] = useState(false);
  const internalTriggerRef = useRef<HTMLButtonElement>(null);
  const triggerRef = externalTriggerRef ?? internalTriggerRef;
  const confirmedCloseRef = useRef(false);
  const restoreAfterEraseRef = useRef(false);
  const wasStepUpRef = useRef(false);
  // One key per confirmed attempt, kept across the step-up retry, so a lost answer is retried to the same result.
  const [attempt] = useState(() => crypto.randomUUID());
  const erase = useMutation({
    mutationFn: () => client.conversations.eraseContact({ conversationId: conversation.id, ...(target.messageId ? { messageId: target.messageId } : {}), confirm: true, idempotencyKey: attempt }),
    onSuccess: (done) => {
      restoreAfterEraseRef.current = false;
      toast(t('done', { threads: done.threads, messages: done.messages, name: target.name }));
      // The thread's own customer going takes the thread with them; another commenter going leaves it, shorter, and moves focus to a control that stays mounted.
      if (kind === 'contact') onErased();
      else onAuthorErased?.();
      void queryClient.invalidateQueries({ queryKey: orpc.conversations.key() });
    },
  });
  const stepUp = isStepUpRequired(erase.error);
  const hasNonStepUpErrorRef = useRef(false);
  hasNonStepUpErrorRef.current = Boolean(erase.error && !stepUp);
  // Return keyboard focus to the erase trigger if step-up is cancelled or a non-step-up erase error settles once the trigger re-enables (#2358).
  useIsomorphicLayoutEffect(() => {
    if (stepUp) {
      wasStepUpRef.current = true;
      return;
    }
    const stepUpClosed = wasStepUpRef.current;
    wasStepUpRef.current = false;
    if (erase.isPending) return;
    if (!stepUpClosed && !(restoreAfterEraseRef.current && erase.error)) return;
    restoreAfterEraseRef.current = false;
    if (isFocusLost(triggerRef.current?.ownerDocument)) {
      focusElement(triggerRef.current);
    }
  }, [stepUp, erase.isPending, erase.error, triggerRef]);
  const more = (flag: boolean) => (flag ? 'yes' : 'no');
  const values = {
    name: target.name,
    channel: conversation.channelName,
    at: target.address ? ` (${target.address})` : '',
    threads: target.threads ?? 0,
    threadsMore: more(target.threadsMore),
    messages: target.messages,
    messagesMore: more(target.messagesMore),
    notes: target.notes,
  };
  const body = `${t(kind === 'contact' ? 'warnContact' : 'warnAuthor', values)}${target.inComments ? ` ${t('warnComments')}` : ''} ${t('stays')} ${t('irreversible')}`;
  return (
    <div className="space-y-2">
      <ConfirmDialog
        open={open}
        onOpenChange={(next) => {
          if (next) confirmedCloseRef.current = false;
          setOpen(next);
        }}
        finalFocus={() => (confirmedCloseRef.current && !hasNonStepUpErrorRef.current ? false : (triggerRef.current ?? true))}
        destructive
        title={t('title', { name: target.name })}
        description={body}
        confirm={kind === 'contact' ? t('confirmContact', values) : t('confirmAuthor', { name: target.name })}
        cancel={t('keep')}
        onConfirm={() => {
          confirmedCloseRef.current = true;
          restoreAfterEraseRef.current = true;
          hasNonStepUpErrorRef.current = false;
          erase.mutate();
        }}
        render={
          <Button
            ref={triggerRef}
            type="button"
            size="sm"
            variant="ghost"
            disabled={erase.isPending}
            className={cn(
              'h-auto min-h-8 w-full justify-start whitespace-normal px-2 py-1.5 text-left text-xs font-normal text-muted-foreground hover:bg-destructive/10 hover:text-destructive',
              TOUCH_BUTTON,
            )}
            data-testid={kind === 'contact' ? 'conversation-erase-open' : 'conversation-message-erase-open'}
          />
        }
      >
        {kind === 'contact' ? t('open') : t('openAuthor', { name: target.name })}
      </ConfirmDialog>
      {stepUp && (
        <StepUpPrompt
          action={t('stepUp')}
          onVerified={() => erase.mutate()}
          onCancel={() => {
            restoreAfterEraseRef.current = true;
            erase.reset();
          }}
        />
      )}
      {erase.error && !stepUp && <ErrorText>{errorMessage(erase.error)}</ErrorText>}
    </div>
  );
}

// The section itself. The caller shows it to owners and admins only (the server decides anyway).
export function PersonalDataSection({ detail, contactName, onErased }: { detail: ConversationDetail; contactName: string; onErased: () => void }) {
  const t = useTranslations('conversations.erase');
  const ta = useTranslations('conversations');
  const sectionRef = useRef<HTMLElement>(null);
  const ownTriggerRef = useRef<HTMLButtonElement>(null);
  const c = detail.conversation;
  const [own, ...commenters] = eraseTargets(detail, contactName, (tail) => ta('anonymous', { tail }));
  if (!own) return null;
  const conversation = { id: c.id, channelName: c.channel.displayName };
  return (
    <section ref={sectionRef} className="mt-1 space-y-1.5 border-t border-border/60 pt-3" aria-labelledby={`personal-data-${c.id}`} data-testid="conversation-personal-data">
      <div className="flex items-center justify-between gap-1">
        <h3 id={`personal-data-${c.id}`} className="text-xs font-medium text-muted-foreground">
          {t('heading')}
        </h3>
        <InfoPopover label={t('hintInfoLabel')} side="top" align="end" className="size-6 md:min-h-6 md:min-w-6">
          {t('hintInfo')}
        </InfoPopover>
      </div>
      <EraseCustomer conversation={conversation} target={own} kind="contact" onErased={onErased} triggerRef={ownTriggerRef} />
      {commenters.length > 0 && (
        <div className="space-y-1 pt-1">
          <p className="text-xs font-medium text-muted-foreground">{t('commenters')}</p>
          {commenters.map((target) => (
            <EraseCustomer
              key={target.messageId}
              conversation={conversation}
              target={target}
              kind="author"
              onErased={onErased}
              onAuthorErased={() => {
                const doc = ownTriggerRef.current?.ownerDocument ?? (typeof document === 'undefined' ? undefined : document);
                if (isFocusLost(doc) || Boolean(doc?.activeElement && sectionRef.current?.contains(doc.activeElement))) {
                  focusElement(ownTriggerRef.current);
                }
              }}
            />
          ))}
        </div>
      )}
    </section>
  );
}
