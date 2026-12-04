// SPDX-License-Identifier: AGPL-3.0-only
// Internal Envelope Clause Q&A Thread Card (#6022, Slice 7c-2):
// Lists signer Q&A threads for an envelope, provides manual reply + resolve controls
// (100% functional with AI off), and optional Vy draft reply assist ('sign.negotiation_assist')
// displayed under a tainted 'De xuat' badge that requires human review before sending.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  SIGN_COMMENT_BODY_MAX,
  type SignEnvelopeCommentRecord,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Textarea } from '@ludy/ui/components/textarea';
import { ErrorText } from '../ui.tsx';
import { AiActionButton } from '../ai-action-button.tsx';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { errorMessage, queryClient } from '../../lib/api.ts';
import { signApi } from '../../lib/sign-api.ts';
import { extractPdfPagesText } from '../../lib/sign-pdf.ts';
import { toast } from '../../lib/toast.ts';

export interface InternalCommentThread {
  root: SignEnvelopeCommentRecord;
  replies: SignEnvelopeCommentRecord[];
}

export function groupEnvelopeCommentThreads(
  comments: readonly SignEnvelopeCommentRecord[],
): InternalCommentThread[] {
  const roots: SignEnvelopeCommentRecord[] = [];
  const repliesByParent = new Map<string, SignEnvelopeCommentRecord[]>();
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

export interface EnvelopeCommentsCardProps {
  envelopeId: string;
  canWrite: boolean;
  envelopeStatus?: string | undefined;
  signerStatusesById?: Readonly<Record<string, string>> | undefined;
  signerOtpRequiredById?: Readonly<Record<string, boolean>> | undefined;
  pdfBytes?: Uint8Array | null | undefined;
  activeDocIndex?: number | undefined;
  loadDocumentPdfBytes?: ((documentId: string | null, docIndex: number) => Promise<Uint8Array | null>) | undefined;
  onJumpToPage?: ((docIndex: number, pageNumber: number) => void) | undefined;
}

export function EnvelopeCommentsCard(props: EnvelopeCommentsCardProps) {
  const t = useTranslations('sign.comments.internal');
  const tStatus = useTranslations('sign.comments.statuses');
  const locale = useLocale();
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});
  const replyDraftsRef = useRef(replyDrafts);
  replyDraftsRef.current = replyDrafts;
  const threadEpochRef = useRef<Record<string, number>>({});
  const [aiProposedThreads, setAiProposedThreads] = useState<Record<string, boolean>>({});
  const [aiNotices, setAiNotices] = useState<Record<string, string>>({});
  const [draftingCommentId, setDraftingCommentId] = useState<string | null>(null);

  const commentsQuery = useQuery({
    queryKey: ['sign', 'comments', props.envelopeId],
    queryFn: () => signApi.listEnvelopeComments(props.envelopeId),
  });

  const threads = useMemo(
    () => groupEnvelopeCommentThreads(commentsQuery.data?.comments ?? []),
    [commentsQuery.data?.comments],
  );

  const replyMutation = useMutation({
    mutationFn: (input: { parentCommentId: string; body: string; submittedDraft: string; proposedByAi?: boolean }) =>
      signApi.replyEnvelopeComment({
        envelopeId: props.envelopeId,
        parentCommentId: input.parentCommentId,
        body: input.body,
        ...(input.proposedByAi !== undefined ? { proposedByAi: input.proposedByAi } : {}),
      }),
    onSuccess: (_res, vars) => {
      threadEpochRef.current[vars.parentCommentId] = (threadEpochRef.current[vars.parentCommentId] ?? 0) + 1;
      setReplyDrafts((prev) =>
        (prev[vars.parentCommentId] ?? '') === vars.submittedDraft
          ? { ...prev, [vars.parentCommentId]: '' }
          : prev,
      );
      setAiProposedThreads((prev) => ({ ...prev, [vars.parentCommentId]: false }));
      setAiNotices((prev) => {
        const next = { ...prev };
        delete next[vars.parentCommentId];
        return next;
      });
      void queryClient.invalidateQueries({ queryKey: ['sign', 'comments', props.envelopeId] });
      void queryClient.invalidateQueries({ queryKey: ['sign', 'events', props.envelopeId] });
      void queryClient.invalidateQueries({ queryKey: ['sign', 'verify', props.envelopeId] });
      toast(t('replySentToast'));
    },
  });

  const resolveMutation = useMutation({
    mutationFn: (commentId: string) =>
      signApi.resolveEnvelopeComment({
        envelopeId: props.envelopeId,
        commentId,
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['sign', 'comments', props.envelopeId] });
      void queryClient.invalidateQueries({ queryKey: ['sign', 'events', props.envelopeId] });
      void queryClient.invalidateQueries({ queryKey: ['sign', 'verify', props.envelopeId] });
      toast(t('resolvedToast'));
    },
  });

  const handleVyDraftReply = async (root: SignEnvelopeCommentRecord) => {
    const draftAtStart = replyDraftsRef.current[root.id] ?? '';
    const epochAtStart = threadEpochRef.current[root.id] ?? 0;
    setDraftingCommentId(root.id);
    setAiNotices((prev) => {
      const next = { ...prev };
      delete next[root.id];
      return next;
    });
    try {
      let pages: Array<{ page: number; text: string }> | undefined;
      const docBytes = props.loadDocumentPdfBytes
        ? await props.loadDocumentPdfBytes(root.documentId ?? null, root.docIndex)
        : props.activeDocIndex === undefined || props.activeDocIndex === root.docIndex
          ? (props.pdfBytes ?? null)
          : null;
      if (docBytes && docBytes.byteLength > 0) {
        try {
          pages = await extractPdfPagesText(docBytes, {
            priorityPages: [
              root.pageNumber,
              root.pageNumber - 1,
              root.pageNumber + 1,
              root.pageNumber - 2,
              root.pageNumber + 2,
            ],
            maxPages: 12,
            maxChars: 16_000,
          });
        } catch {
          pages = undefined;
        }
      }
      if (!pages || !pages.some((p) => p.page === root.pageNumber && p.text.trim().length > 0)) {
        setAiNotices((prev) => ({ ...prev, [root.id]: t('vyNoTextNotice') }));
        return;
      }
      const res = await signApi.draftCommentReply({
        envelopeId: props.envelopeId,
        commentId: root.id,
        language: locale === 'en' ? 'en' : 'vi',
        ...(pages && pages.length > 0 ? { pages } : {}),
      });
      if (res.ai === 'used' && res.draftText) {
        if (
          (threadEpochRef.current[root.id] ?? 0) !== epochAtStart ||
          (replyDraftsRef.current[root.id] ?? '') !== draftAtStart
        ) {
          return;
        }
        setReplyDrafts((prev) => ({ ...prev, [root.id]: res.draftText ?? '' }));
        setAiProposedThreads((prev) => ({ ...prev, [root.id]: true }));
        return;
      }
      if (res.ai === 'off' || res.ai === 'budget') {
        setAiNotices((prev) => ({ ...prev, [root.id]: t('vyAiOffNotice') }));
      } else if (res.ai === 'no_text') {
        setAiNotices((prev) => ({ ...prev, [root.id]: t('vyNoTextNotice') }));
      } else {
        setAiNotices((prev) => ({ ...prev, [root.id]: t('vyFailedNotice') }));
      }
    } catch (err) {
      setAiNotices((prev) => ({ ...prev, [root.id]: errorMessage(err) }));
    } finally {
      setDraftingCommentId(null);
    }
  };

  const openCount = threads.filter((item) => item.root.status !== 'resolved').length;

  return (
    <Card data-testid="envelope-comments-card">
      <CardHeader className="pb-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-sm">{t('cardTitle')}</CardTitle>
          {openCount > 0 ? (
            <Badge variant="warning" data-testid="envelope-comments-open-badge">
              {t('openCountBadge', { count: String(openCount) })}
            </Badge>
          ) : null}
        </div>
        <CardDescription className="text-xs">{t('cardDescription')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3 text-xs">
        {commentsQuery.isError ? (
          <ErrorText>{errorMessage(commentsQuery.error)}</ErrorText>
        ) : threads.length === 0 ? (
          <p className="text-muted-foreground">{t('emptyState')}</p>
        ) : (
          threads.map(({ root, replies }) => {
            const draftValue = replyDrafts[root.id] ?? '';
            const isAiProposed = Boolean(aiProposedThreads[root.id]);
            const aiNotice = aiNotices[root.id];
            const isResolved = root.status === 'resolved';
            const canResolveThread = props.canWrite && !isResolved;
            const signerStatus = props.signerStatusesById?.[root.signerId];
            const signerOtpEnabled = props.signerOtpRequiredById?.[root.signerId] !== false;
            const canReplyThread =
              canResolveThread &&
              root.canReply &&
              signerOtpEnabled &&
              (!props.envelopeStatus || props.envelopeStatus === 'sent' || props.envelopeStatus === 'in_progress') &&
              (!signerStatus || signerStatus === 'pending' || signerStatus === 'viewed');
            const isReplyingThisThread =
              replyMutation.isPending && replyMutation.variables?.parentCommentId === root.id;

            return (
              <div
                key={root.id}
                className="space-y-2 rounded-lg border border-border bg-muted/15 p-3"
                data-testid={`envelope-comment-thread-${root.id}`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <span className="font-medium text-foreground">{root.signerName}</span>
                    {root.signerRoleLabel ? (
                      <span className="text-muted-foreground"> ({root.signerRoleLabel})</span>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {props.onJumpToPage ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-7 px-2 text-xs max-md:min-h-11"
                        onClick={() => props.onJumpToPage?.(root.docIndex, root.pageNumber)}
                      >
                        {t('pageJumpButton', {
                          docIndex: String(root.docIndex),
                          pageNumber: String(root.pageNumber),
                        })}
                      </Button>
                    ) : null}
                    <Badge variant={STATUS_BADGE_VARIANT[root.status]}>{tStatus(root.status)}</Badge>
                  </div>
                </div>

                {root.quoteExcerpt ? (
                  <blockquote className="border-l-2 border-primary/50 pl-2 italic text-muted-foreground">
                    {root.quoteExcerpt}
                  </blockquote>
                ) : null}

                <p className="whitespace-pre-wrap break-words text-sm text-foreground">{root.body}</p>

                {replies.length > 0 ? (
                  <div className="space-y-1.5 border-t border-border pt-2">
                    {replies.map((reply) => (
                      <div key={reply.id} className="rounded-md bg-card p-2">
                        <p className="font-medium text-foreground">
                          {reply.authorLabel || t('teamMemberFallback')}
                        </p>
                        <p className="mt-0.5 whitespace-pre-wrap break-words text-foreground">
                          {reply.body}
                        </p>
                      </div>
                    ))}
                  </div>
                ) : null}

                {canReplyThread ? (
                  <div className="space-y-2 border-t border-border pt-2">
                    {isAiProposed ? (
                      <ProposalSurface proposed className="space-y-2 p-2.5">
                        <CoworkerAttribution
                          coworker="gm"
                          badgeLabel={t('vyProposedBadge')}
                          tag="ai"
                          source={t('vyProposedHint')}
                        />
                        <Textarea
                          value={draftValue}
                          maxLength={SIGN_COMMENT_BODY_MAX}
                          rows={3}
                          disabled={isReplyingThisThread}
                          onChange={(e) =>
                            setReplyDrafts((prev) => ({ ...prev, [root.id]: e.target.value }))
                          }
                          aria-label={t('replyPlaceholder')}
                          placeholder={t('replyPlaceholder')}
                          data-testid={`envelope-comment-reply-input-${root.id}`}
                        />
                      </ProposalSurface>
                    ) : (
                      <Textarea
                        value={draftValue}
                        maxLength={SIGN_COMMENT_BODY_MAX}
                        rows={2}
                        disabled={isReplyingThisThread}
                        onChange={(e) =>
                          setReplyDrafts((prev) => ({ ...prev, [root.id]: e.target.value }))
                        }
                        aria-label={t('replyPlaceholder')}
                        placeholder={t('replyPlaceholder')}
                        data-testid={`envelope-comment-reply-input-${root.id}`}
                      />
                    )}

                    {aiNotice ? (
                      <p className="text-[11px] text-muted-foreground" data-testid={`envelope-comment-ai-notice-${root.id}`}>
                        {aiNotice}
                      </p>
                    ) : null}
                    {replyMutation.isError ? <ErrorText>{errorMessage(replyMutation.error)}</ErrorText> : null}
                    {resolveMutation.isError ? <ErrorText>{errorMessage(resolveMutation.error)}</ErrorText> : null}

                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap gap-2">
                        <AiActionButton
                          aiModule="sign"
                          type="button"
                          variant="outline"
                          size="sm"
                          className="max-md:min-h-11"
                          loading={draftingCommentId === root.id}
                          disabled={draftingCommentId !== null || isReplyingThisThread}
                          onClick={() => void handleVyDraftReply(root)}
                          data-testid={`envelope-comment-vy-draft-${root.id}`}
                        >
                          {draftingCommentId === root.id ? t('vyDraftingButton') : t('vyDraftButton')}
                        </AiActionButton>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="max-md:min-h-11"
                          loading={resolveMutation.isPending}
                          onClick={() => resolveMutation.mutate(root.id)}
                          data-testid={`envelope-comment-resolve-${root.id}`}
                        >
                          {t('resolveButton')}
                        </Button>
                      </div>
                      <Button
                        type="button"
                        size="sm"
                        className="max-md:min-h-11"
                        disabled={!draftValue.trim() || replyMutation.isPending}
                        loading={isReplyingThisThread}
                        onClick={() =>
                          replyMutation.mutate({
                            parentCommentId: root.id,
                            body: draftValue.trim(),
                            submittedDraft: draftValue,
                            proposedByAi: isAiProposed,
                          })
                        }
                        data-testid={`envelope-comment-reply-submit-${root.id}`}
                      >
                        {t('sendReplyButton')}
                      </Button>
                    </div>
                  </div>
                ) : canResolveThread ? (
                  <div className="space-y-2 border-t border-border pt-2">
                    {resolveMutation.isError ? <ErrorText>{errorMessage(resolveMutation.error)}</ErrorText> : null}
                    <div className="flex justify-start">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="max-md:min-h-11"
                        loading={resolveMutation.isPending}
                        onClick={() => resolveMutation.mutate(root.id)}
                        data-testid={`envelope-comment-resolve-${root.id}`}
                      >
                        {t('resolveButton')}
                      </Button>
                    </div>
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </CardContent>
    </Card>
  );
}
