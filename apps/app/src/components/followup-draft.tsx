// SPDX-License-Identifier: AGPL-3.0-only
// The sales coworker's draft of the follow-up message for a "Cần theo dõi" step (#3101, docs/plan/crm.md 4.4a and docs/plan/crm-quotes.md section 7). A person asks ("Soạn tin nhắc") on a
// step of the deals screen or on the customer's conversation. The server builds the facts (the contact's name, the quote's number, its total, the days quiet) and the coworker writes
// only a lead-in and a closing; with no model, a spent budget or words that fail the checks, the fixed Vietnamese words stand with the same facts. The text lands in a box the person edits, or in
// the reply box of the conversation (the person presses Send), or in their own mail program. Nothing is sent from here, and the core works with AI off.
// The quote's link is made only when the person uses the text (copy, email, insert; #3114): the draft holds its place, and the person's own crm.quotes.createLink fills it then, so a
// draft asked for and dropped leaves no live link to the quote.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { fillCrmFollowupLink, holdsCrmFollowupLink, type FollowupDraftInput, type FollowupDrafted, type NextStep } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Textarea } from '@ludy/ui/components/textarea';
import { ErrorText } from './ui.tsx';
import { REPLY_INSERT_EVENT, quoteUrl, refreshQuoteQueries, type ReplyInsert } from './quote-send.tsx';
import { client, errorMessage, orpc } from '../lib/api.ts';

const REASON = {
  no_activity: 'noActivity',
  past_close: 'pastClose',
  quote_unanswered: 'quoteUnanswered',
  quote_expiring: 'quoteExpiring',
  quote_viewed: 'quoteViewed',
  customer_replied: 'customerReplied',
  customer_bounced: 'customerBounced',
  mst_status_changed: 'mstStatusChanged',
} as const;

// The mail program's own draft: the contact's address, the subject and the text, as the person has edited it. Nothing is sent by the page.
export const mailtoOf = (draft: Pick<FollowupDrafted, 'email' | 'subject'>, text: string): string =>
  `mailto:${draft.email ? encodeURIComponent(draft.email).replace(/%40/g, '@') : ''}?subject=${encodeURIComponent(draft.subject)}&body=${encodeURIComponent(text)}`;

export type FollowupDraftActionProps =
  | { stepId: string; dealTitle: string; buttonLabel?: string; buttonAriaLabel?: string }
  | { input: FollowupDraftInput; label: string; buttonLabel?: string; buttonAriaLabel?: string };

// The quote has the most live links, or its links can no longer open: the text leaves without a link, and the person is told why.
const LINK_GONE: ReadonlySet<string> = new Set(['QUOTE_LINK_LIMIT', 'QUOTE_LINK_EXPIRED']);

// The text as it leaves, with the quote's link in its place: the person's own crm.quotes.createLink makes it now, as they copy, mail or insert the text (#3114). linked is null when
// the text needs no link (no quote, or the person edited the place away), true when one was made, false when the quote can take no more.
export async function linkText(draft: Pick<FollowupDrafted, 'hasLink' | 'quoteId'>, text: string): Promise<{ text: string; linked: boolean | null }> {
  if (!draft.hasLink || draft.quoteId === null || !holdsCrmFollowupLink(text)) return { text, linked: null };
  try {
    const link = await client.crm.quotes.createLink({ quoteId: draft.quoteId });
    // The link just made shows in the quote's list of links.
    refreshQuoteQueries();
    return { text: fillCrmFollowupLink(text, quoteUrl(link)), linked: true };
  } catch (error: unknown) {
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code === 'string' && LINK_GONE.has(code)) return { text: fillCrmFollowupLink(text, null), linked: false };
    throw error;
  }
}

// On a step of the deals screen or an attention item on a contact: the button, and under it the draft in a box the person edits, with copy and "open email".
export function FollowupDraftAction(props: FollowupDraftActionProps) {
  const t = useTranslations('deals.nextSteps.followup');
  const [draft, setDraft] = useState<FollowupDrafted | null>(null);
  const [text, setText] = useState('');
  const [copied, setCopied] = useState(false);
  const [linked, setLinked] = useState<boolean | null>(null);
  const draftInput: FollowupDraftInput = 'input' in props ? props.input : { nextStepId: props.stepId };
  const label = 'input' in props ? props.label : props.dealTitle;
  // Copy or open the email: the link is made first when the text still holds its place, and the box then shows the text as it left.
  const share = useMutation({
    mutationFn: async ({ how, current, typed }: { how: 'copy' | 'mail'; current: FollowupDrafted; typed: string }) => {
      const done = await linkText(current, typed);
      if (done.linked !== null) {
        setText(done.text);
        setLinked(done.linked);
      }
      if (how === 'mail') {
        window.location.assign(mailtoOf(current, done.text));
        return;
      }
      try {
        await navigator.clipboard.writeText(done.text);
        setCopied(true);
      } catch {
        setCopied(false);
      }
    },
  });
  const ask = useMutation({
    mutationFn: () => client.crm.nextSteps.draft(draftInput),
    onSuccess: (done) => {
      setDraft(done);
      setText(done.text);
      setCopied(false);
      setLinked(null);
      share.reset();
    },
  });
  return (
    <div className="basis-full space-y-2" data-testid="followup-action">
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="max-md:min-h-11"
        loading={ask.isPending}
        disabled={ask.isPending || share.isPending}
        aria-label={props.buttonAriaLabel ?? t('askOne', { title: label })}
        onClick={() => ask.mutate()}
        data-testid="followup-ask"
      >
        {props.buttonLabel ?? t('ask')}
      </Button>
      {ask.error && <ErrorText>{errorMessage(ask.error)}</ErrorText>}
      {draft !== null && (
        <div className="space-y-2 rounded-lg border border-dashed border-proposal/60 p-3" data-testid="followup-draft">
          <p className="text-xs text-foreground" role="status" data-testid="followup-state" data-state={draft.ai}>
            {t(`state.${draft.ai}`)}
          </p>
          <label className="block space-y-1 text-sm font-medium text-foreground">
            {t('textLabel')}
            <Textarea
              rows={9}
              maxLength={4000}
              readOnly={share.isPending || ask.isPending}
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                setCopied(false);
              }}
              data-testid="followup-text"
            />
          </label>
          {linked === null && draft.hasLink && holdsCrmFollowupLink(text) && <p className="text-xs text-muted-foreground" data-testid="followup-link-later">{t('linkLater')}</p>}
          {linked === true && <p className="text-xs text-muted-foreground" role="status" data-testid="followup-link-made">{t('linkMade')}</p>}
          {linked === false && <p className="text-xs text-muted-foreground" role="status" data-testid="followup-no-link">{t('noLink')}</p>}
          <p className="text-xs text-muted-foreground">{t('sendHint')}</p>
          {draft.email === null && <p className="text-xs text-muted-foreground">{t('noEmail')}</p>}
          {share.error && <ErrorText>{errorMessage(share.error)}</ErrorText>}
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              className="max-md:min-h-11"
              loading={share.isPending && share.variables?.how === 'copy'}
              disabled={text.trim() === '' || share.isPending || ask.isPending}
              onClick={() => share.mutate({ how: 'copy', current: draft, typed: text })}
              data-testid="followup-copy"
            >
              {copied ? t('copied') : t('copy')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="max-md:min-h-11"
              loading={share.isPending && share.variables?.how === 'mail'}
              disabled={text.trim() === '' || share.isPending || ask.isPending}
              onClick={() => share.mutate({ how: 'mail', current: draft, typed: text })}
              data-testid="followup-mail"
            >
              {t('email')}
            </Button>
            <Button type="button" size="sm" variant="ghost" className="max-md:min-h-11" disabled={share.isPending || ask.isPending} onClick={() => setDraft(null)}>
              {t('close')}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

// In the conversation's contact panel: the open follow-up steps of the customer's deals, each with a button that puts the draft into the reply box for the person to read, edit and send.
// Where the conversation cannot be answered from here (the platform's window is closed), the email way of the deals screen is the offer. Inserting is using the text, so the quote's link
// is made at that press (#3114).
export function FollowupReplyInsert({ conversationId, partyId, canReply, paused = false }: { conversationId: string; partyId: string; canReply: boolean; paused?: boolean }) {
  const t = useTranslations('deals.nextSteps.followup');
  const list = useQuery({ ...orpc.crm.nextSteps.list.queryOptions({ input: { scope: 'all', partyId, limit: 5 } }), enabled: !paused });
  const insert = useMutation({
    mutationFn: async (step: NextStep) => {
      const done = await client.crm.nextSteps.draft({ nextStepId: step.id });
      const used = await linkText(done, done.text);
      window.dispatchEvent(new CustomEvent<ReplyInsert>(REPLY_INSERT_EVENT, { detail: { conversationId, text: used.text } }));
      return { ai: done.ai, linked: used.linked };
    },
  });
  const steps = list.data?.items ?? [];
  if (steps.length === 0) return null;
  return (
    <div className="space-y-1" data-testid="followup-reply-insert">
      <h3 className="text-sm font-semibold text-foreground">{t('replyTitle')}</h3>
      {!canReply && <p className="text-xs text-muted-foreground">{t('replyClosed')}</p>}
      <ul className="divide-y divide-border rounded-md border border-border">
        {steps.map((s) => (
          <li key={s.id} className="flex items-center justify-between gap-2 px-2 py-1.5">
            <span className="min-w-0 text-xs text-muted-foreground">
              <span className="block truncate text-foreground">{s.dealTitle}</span>
              {t(`reason.${REASON[s.reason]}`)}
            </span>
            <Button type="button" size="sm" variant="outline" className="max-md:min-h-11" disabled={!canReply || insert.isPending} loading={insert.isPending && insert.variables?.id === s.id} onClick={() => insert.mutate(s)} aria-label={t('insertOne', { title: s.dealTitle })}>
              {t('replyInsert')}
            </Button>
          </li>
        ))}
      </ul>
      {insert.data && (
        <p className="text-xs text-foreground" role="status" data-testid="followup-reply-state" data-state={insert.data.ai}>
          {t(`state.${insert.data.ai}`)}
        </p>
      )}
      {insert.data?.linked === true && <p className="text-xs text-muted-foreground" role="status" data-testid="followup-reply-link-made">{t('linkMade')}</p>}
      {insert.data?.linked === false && <p className="text-xs text-muted-foreground" role="status" data-testid="followup-reply-no-link">{t('noLink')}</p>}
      {insert.error && <ErrorText>{errorMessage(insert.error)}</ErrorText>}
    </div>
  );
}
