// SPDX-License-Identifier: AGPL-3.0-only
// The address customers write to, to reach the Inbox by email (#2439): its own address, apart from the one invoices go to, shown to the owners and
// admins of an org on a server that receives mail. It is made the first time the Inbox is opened (no setup), a customer writes to it or the org
// forwards its own mailbox to it, and the owner can replace it (the old one stops receiving for good).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { cn } from '@ludy/ui/lib/utils';
import { errorMessage, isStepUpRequired, orpc, queryClient } from '../lib/api.ts';
import { handleInlineEscape, useInlineDisclosureFocus } from '../lib/conversation-focus.ts';
import { TOUCH_BUTTON } from '../lib/conversation-touch.ts';
import { toast } from '../lib/toast.ts';
import { ErrorText } from './ui.tsx';
import { StepUpPrompt } from './two-factor.tsx';

function useConversationEmailAddress(enabled = true) {
  const t = useTranslations('conversations.inbox.email');
  const org = useQuery({ ...orpc.org.get.queryOptions(), enabled });
  const issueOpts = orpc.org.issueConversationAddress.mutationOptions({ onSuccess: () => void queryClient.invalidateQueries() });
  const issue = useMutation(issueOpts ?? { mutationFn: () => Promise.resolve({}) });
  const address = org.data?.conversationAddress ?? null;
  // The server shows the invoice address to owners and admins of a server that receives mail: that is who may have the Inbox's address made.
  const canIssue = enabled && Boolean(org.data?.inboundAddress) && !address;
  const { mutate: makeAddress, isIdle } = issue;
  useEffect(() => {
    if (canIssue && isIdle) makeAddress({});
  }, [canIssue, isIdle, makeAddress]);
  const copy = (value: string) =>
    void navigator.clipboard.writeText(value).then(
      () => toast(t('copied')),
      () => toast(t('copyRefused'), 'error'),
    );
  return { org, issue, address, copy };
}

// Compact copyable email forwarding chip shown in the empty Inbox state (#7071): auto-issues on first visit when the server receives mail, without duplicating the full card.
export function EmailAddressChip({ address: initialAddress }: { address?: string | null | undefined } = {}) {
  const t = useTranslations('conversations.inbox.email');
  const ti = useTranslations('conversations.inbox');
  const { issue, address: queriedAddress, copy } = useConversationEmailAddress(!initialAddress);
  const address = initialAddress ?? queriedAddress;
  if (!address) {
    return issue.error ? (
      <div className="flex flex-wrap items-center justify-center gap-2">
        <ErrorText>{t('issueFailed')}</ErrorText>
        <Button type="button" variant="outline" size="sm" className={TOUCH_BUTTON} onClick={() => issue.mutate({})}>
          {t('retry')}
        </Button>
      </div>
    ) : null;
  }
  return (
    <div className="w-full max-w-md rounded-xl border border-border bg-muted/30 p-3 text-left" data-testid="inbox-forward-address">
      <p className="text-xs font-medium text-muted-foreground">{ti('orForward')}</p>
      <div className="mt-1.5 flex items-center gap-2 rounded-lg border border-border bg-background px-2.5 py-1.5">
        <span className="min-w-0 flex-1 truncate font-mono text-xs text-foreground select-all" title={address} data-testid="email-address">
          {address}
        </span>
        <Button type="button" variant="secondary" size="sm" className={cn('h-7 shrink-0 px-2.5 text-xs', TOUCH_BUTTON)} onClick={() => copy(address)} data-testid="email-address-copy">
          {t('copy')}
        </Button>
      </div>
    </div>
  );
}

export function EmailAddressCard({ embedded = false }: { embedded?: boolean | undefined } = {}) {
  const t = useTranslations('conversations.inbox.email');
  const tc = useTranslations('common');
  const { org, issue, address, copy } = useConversationEmailAddress(true);
  const [confirming, setConfirming] = useState(false);
  const rotateTriggerRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmDescId = useId();
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());
  const rotate = useMutation(
    orpc.org.rotateConversationAddress.mutationOptions({
      onSuccess: () => {
        setConfirming(false);
        setIdempotencyKey(crypto.randomUUID());
        void queryClient.invalidateQueries();
      },
    }),
  );
  // Opening the confirmation unmounts the rotate trigger: focus moves to Cancel (safe default) and returns to the trigger on cancel or rotate (#2358).
  useInlineDisclosureFocus({
    open: confirming,
    openTargetRef: cancelRef,
    returnTargetRef: rotateTriggerRef,
    recoverFocusWhen: Boolean(rotate.error) && !rotate.isPending && !isStepUpRequired(rotate.error),
  });
  const rotateNow = () => rotate.mutate({ idempotencyKey });

  if (!address) {
    return issue.error ? (
      <div className="flex flex-wrap items-center gap-2">
        <ErrorText>{t('issueFailed')}</ErrorText>
        <Button type="button" variant="outline" size="sm" className={TOUCH_BUTTON} onClick={() => issue.mutate({})}>
          {t('retry')}
        </Button>
      </div>
    ) : null;
  }
  const body = (
    <>
      {embedded ? <h3 className="text-sm font-medium text-foreground">{t('title')}</h3> : <h2 className="text-sm font-medium text-foreground">{t('title')}</h2>}
      <p className="text-xs text-subtle-foreground">{t('hint')}</p>
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 font-mono text-xs break-all text-foreground" data-testid="email-address">
          {address}
        </span>
        <Button type="button" variant="outline" size="sm" className={TOUCH_BUTTON} onClick={() => copy(address)}>
          {t('copy')}
        </Button>
        {org.data?.role === 'owner' && !confirming && (
          <Button
            ref={rotateTriggerRef}
            type="button"
            variant="ghost"
            size="sm"
            className={TOUCH_BUTTON}
            data-testid="email-address-rotate"
            onClick={() => {
              rotate.reset();
              setConfirming(true);
            }}
          >
            {t('rotate')}
          </Button>
        )}
      </div>
      {confirming && (
        <div
          className="space-y-2 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm"
          role="alertdialog"
          aria-label={t('rotateTitle')}
          aria-describedby={confirmDescId}
          data-testid="email-address-rotate-confirm-dialog"
          onKeyDown={(e) =>
            handleInlineEscape(
              e,
              () => {
                rotate.reset();
                setConfirming(false);
              },
              rotate.isPending,
            )
          }
        >
          <p className="font-medium text-foreground">{t('rotateTitle')}</p>
          <p id={confirmDescId} className="text-muted-foreground">
            {t('rotateBody')}
          </p>
          <div className="flex gap-2">
            <Button type="button" variant="destructive" size="sm" className={TOUCH_BUTTON} loading={rotate.isPending} data-testid="email-address-rotate-confirm" onClick={rotateNow}>
              {t('rotateConfirm')}
            </Button>
            <Button
              ref={cancelRef}
              type="button"
              variant="ghost"
              size="sm"
              className={TOUCH_BUTTON}
              disabled={rotate.isPending}
              data-testid="email-address-rotate-cancel"
              onClick={() => {
                rotate.reset();
                setConfirming(false);
              }}
            >
              {tc('cancel')}
            </Button>
          </div>
          {rotate.error &&
            (isStepUpRequired(rotate.error) ? <StepUpPrompt enroll={false} action={t('stepUp')} onVerified={rotateNow} /> : <ErrorText>{errorMessage(rotate.error)}</ErrorText>)}
        </div>
      )}
    </>
  );
  if (embedded) {
    return (
      <section className="space-y-2" aria-label={t('title')} data-testid="email-address-card">
        {body}
      </section>
    );
  }
  return (
    <Card className="block space-y-2 p-3" data-testid="email-address-card">
      {body}
    </Card>
  );
}
