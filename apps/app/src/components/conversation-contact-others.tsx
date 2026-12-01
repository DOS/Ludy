// SPDX-License-Identifier: AGPL-3.0-only
// One row of "Hội thoại khác của khách này" in the Inbox's contact panel (#3722, Engage audit IN-13): two threads of the same customer on the same channel are
// told apart by the email subject or the first words of the last message, and an unread one carries a dot that is named for a screen reader, not shown by
// colour alone (the list row's own dot). What the reader may read of other threads is the database's decision: a thread they may not read is never listed.
import { useTranslations } from 'use-intl';
import type { ConversationOther } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../i18n/provider.tsx';
import { TOUCH_BUTTON } from '../lib/conversation-touch.ts';

/** The words that tell the thread apart: an email thread's subject, else the first words of its last message, else null when the server sent neither. */
export function otherThreadText(other: ConversationOther): string | null {
  const subject = other.kind === 'email' ? other.subject?.trim() : '';
  if (subject) return subject;
  return other.preview ?? null;
}

export function ContactOtherRow({ other: o, onOpen }: { other: ConversationOther; onOpen: (id: string) => void }) {
  const tc = useTranslations('conversations');
  const f = useFormat();
  const text = otherThreadText(o);
  const unread = o.unread === true;
  return (
    <li data-conversation-id={o.id}>
      <button type="button" className={cn('flex w-full flex-col gap-0.5 px-2 py-1.5 text-left hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring', TOUCH_BUTTON)} onClick={() => onOpen(o.id)} data-testid="contact-other">
        <span className="flex items-center justify-between gap-2">
          <span className="flex min-w-0 items-center gap-1.5">
            {unread && <span className="size-2 shrink-0 rounded-full bg-primary" role="img" aria-label={tc('unread')} data-testid="contact-other-unread" />}
            <span className={cn('truncate text-foreground', unread && 'font-semibold')}>{o.channel.displayName}</span>
          </span>
          <Badge variant="outline">{tc(`status.${o.status}`)}</Badge>
        </span>
        {text !== null && (
          <span className={cn('truncate', text === '' ? 'text-muted-foreground' : 'text-foreground', unread && 'font-medium')} data-testid="contact-other-text">
            {text === '' ? tc('noText') : text}
          </span>
        )}
        <span className="text-xs text-muted-foreground">
          {tc(`kind.${o.kind}`)}
          {o.lastMessageAt ? ` · ${f.dateTime(o.lastMessageAt)}` : ''}
        </span>
      </button>
    </li>
  );
}
