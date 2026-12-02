// SPDX-License-Identifier: AGPL-3.0-only
// Signer-side public Clause Q&A drawer (#6022, Slice 7c-2):
// Shown only when the server enables comments (OTP verified when required, non-in-person,
// non-hr_contract, non-meeting_minutes). Displays only the requesting signer's own thread.
import { useMemo, useState, type FormEvent, type RefObject } from 'react';
import { useTranslations } from 'use-intl';
import {
  SIGN_COMMENT_BODY_MAX,
  SIGN_COMMENT_QUOTE_MAX,
  type SignPublicCommentItem,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@ludy/ui/components/sheet';
import { Textarea } from '@ludy/ui/components/textarea';
import { ErrorText } from '../ui.tsx';

export interface CeremonyCommentThread {
  root: SignPublicCommentItem;
  replies: SignPublicCommentItem[];
}

export function groupSignPublicCommentThreads(
  comments: readonly SignPublicCommentItem[],
): CeremonyCommentThread[] {
  const roots: SignPublicCommentItem[] = [];
  const repliesByParent = new Map<string, SignPublicCommentItem[]>();
  for (const item of comments) {
    if (!item.parentCommentId) {
      roots.push(item);
      continue;
    }
    const existing = repliesByParent.get(item.parentCommentId);
    if (existing) {
      existing.push(item);
    } else {
      repliesByParent.set(item.parentCommentId, [item]);
    }
  }
  return roots.map((root) => ({
    root,
    replies: repliesByParent.get(root.id) ?? [],
  }));
}

const STATUS_BADGE_VARIANT = {
  open: 'warning',
  answered: 'brand',
  resolved: 'success',
} as const;

export function CeremonyCommentsTrigger({
  count,
  open,
  onToggle,
  buttonRef,
}: {
  count: number;
  open: boolean;
  onToggle: () => void;
  buttonRef?: RefObject<HTMLButtonElement | null> | undefined;
}) {
  const t = useTranslations('sign.comments.public');
  return (
    <Button
      ref={buttonRef}
      type="button"
      variant="outline"
      size="sm"
      className="min-h-11 gap-1.5"
      aria-expanded={open}
      onClick={onToggle}
      data-testid="ceremony-comments-trigger"
    >
      <span>{t('triggerButton')}</span>
      {count > 0 ? (
        <Badge variant="secondary" data-testid="ceremony-comments-count">
          {count}
        </Badge>
      ) : null}
    </Button>
  );
}

export interface CeremonyCommentsDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  triggerRef?: RefObject<HTMLButtonElement | null> | undefined;
  comments: readonly SignPublicCommentItem[];
  activeDocIndex: number;
  activeDocTitle?: string | undefined;
  activePageNumber: number;
  submitting: boolean;
  submitError: string | null;
  onSubmitComment: (input: {
    docIndex: number;
    pageNumber: number;
    quoteExcerpt?: string | undefined;
    body: string;
  }) => Promise<boolean>;
}

export function CeremonyCommentsDrawer(props: CeremonyCommentsDrawerProps) {
  const t = useTranslations('sign.comments.public');
  const tStatus = useTranslations('sign.comments.statuses');
  const common = useTranslations('common');
  const [quoteExcerpt, setQuoteExcerpt] = useState('');
  const [body, setBody] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);

  const threads = useMemo(() => groupSignPublicCommentThreads(props.comments), [props.comments]);

  const handleOpenChange = (next: boolean) => {
    props.onOpenChange(next);
    if (!next && props.triggerRef?.current) {
      window.setTimeout(() => {
        if (props.triggerRef?.current?.isConnected) {
          props.triggerRef.current.focus();
        }
      }, 0);
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmedBody = body.trim();
    if (!trimmedBody) {
      setLocalError(t('bodyRequired'));
      return;
    }
    setLocalError(null);
    const submittedQuote = quoteExcerpt;
    const submittedBody = body;
    const trimmedQuote = submittedQuote.trim();
    const ok = await props.onSubmitComment({
      docIndex: props.activeDocIndex,
      pageNumber: props.activePageNumber,
      ...(trimmedQuote ? { quoteExcerpt: trimmedQuote } : {}),
      body: trimmedBody,
    });
    if (ok) {
      setBody((prev) => (prev === submittedBody ? '' : prev));
      setQuoteExcerpt((prev) => (prev === submittedQuote ? '' : prev));
    }
  };

  return (
    <Sheet open={props.open} onOpenChange={handleOpenChange}>
      <SheetContent closeLabel={common('close')} className="w-full sm:max-w-md" data-testid="ceremony-comments-drawer">
        <SheetHeader>
          <SheetTitle>{t('drawerTitle')}</SheetTitle>
          <SheetDescription>{t('drawerDescription')}</SheetDescription>
        </SheetHeader>
        <SheetBody className="space-y-4">
          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3 rounded-lg border border-border bg-muted/20 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
              <span data-testid="ceremony-comment-context">
                {t('contextBadge', {
                  docIndex: String(props.activeDocIndex),
                  pageNumber: String(props.activePageNumber),
                })}
                {props.activeDocTitle ? ` - ${props.activeDocTitle}` : ''}
              </span>
            </div>
            <div className="space-y-1">
              <Label htmlFor="ceremony-comment-quote" className="text-xs">
                {t('quoteLabel')}
              </Label>
              <Input
                id="ceremony-comment-quote"
                value={quoteExcerpt}
                maxLength={SIGN_COMMENT_QUOTE_MAX}
                disabled={props.submitting}
                onChange={(e) => setQuoteExcerpt(e.target.value)}
                placeholder={t('quotePlaceholder')}
                className="min-h-11"
                data-testid="ceremony-comment-quote-input"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="ceremony-comment-body" className="text-xs">
                {t('bodyLabel')}
              </Label>
              <Textarea
                id="ceremony-comment-body"
                value={body}
                maxLength={SIGN_COMMENT_BODY_MAX}
                rows={3}
                disabled={props.submitting}
                onChange={(e) => {
                  setBody(e.target.value);
                  if (localError) setLocalError(null);
                }}
                placeholder={t('bodyPlaceholder')}
                data-testid="ceremony-comment-body-input"
              />
              <p className="text-right text-[11px] text-muted-foreground">
                {body.trim().length}/{SIGN_COMMENT_BODY_MAX}
              </p>
            </div>
            {localError || props.submitError ? (
              <div data-testid="ceremony-comment-error">
                <ErrorText>{localError ?? props.submitError}</ErrorText>
              </div>
            ) : null}
            <Button
              type="submit"
              className="min-h-11 w-full"
              loading={props.submitting}
              disabled={props.submitting}
              data-testid="ceremony-comment-submit-btn"
            >
              {t('submitButton')}
            </Button>
          </form>

          <div className="space-y-3" data-testid="ceremony-comments-list">
            {threads.length === 0 ? (
              <p className="rounded-lg border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
                {t('emptyState')}
              </p>
            ) : (
              threads.map(({ root, replies }) => (
                <div
                  key={root.id}
                  className="space-y-2 rounded-lg border border-border bg-card p-3"
                  data-testid={`ceremony-comment-thread-${root.id}`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-medium text-muted-foreground">
                      {t('contextBadge', {
                        docIndex: String(root.docIndex),
                        pageNumber: String(root.pageNumber),
                      })}
                    </span>
                    <Badge variant={STATUS_BADGE_VARIANT[root.status]}>
                      {tStatus(root.status)}
                    </Badge>
                  </div>
                  {root.quoteExcerpt ? (
                    <blockquote className="border-l-2 border-primary/50 pl-2 text-xs italic text-muted-foreground">
                      {root.quoteExcerpt}
                    </blockquote>
                  ) : null}
                  <p className="whitespace-pre-wrap break-words text-sm text-foreground">{root.body}</p>
                  {replies.length > 0 ? (
                    <div className="space-y-2 border-t border-border pt-2">
                      {replies.map((reply) => (
                        <div key={reply.id} className="rounded-md bg-muted/40 p-2 text-xs">
                          <p className="font-medium text-foreground">
                            {reply.authorLabel || t('senderLabel')}
                          </p>
                          <p className="mt-0.5 whitespace-pre-wrap break-words text-foreground">
                            {reply.body}
                          </p>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              ))
            )}
          </div>
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}
