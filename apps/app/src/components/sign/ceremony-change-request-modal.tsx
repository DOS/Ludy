// SPDX-License-Identifier: AGPL-3.0-only
// Public signing ceremony clause change-request modal (#11871 Wave 38B Slice 108).
// Zero AI on public route; submits sanitized plain-text clause feedback via POST /api/public/sign/change-request.
import { useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  SIGN_CHANGE_REQUEST_MAX_COMMENT,
  SIGN_CHANGE_REQUEST_MAX_EXCERPT,
  SIGN_CHANGE_REQUEST_MAX_PAGE,
} from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { Textarea } from '@ludy/ui/components/textarea';
import { ErrorText } from '../ui.tsx';
import { PublicSignError, publicSignApi } from '../../lib/sign-api.ts';
import { toast } from '../../lib/toast.ts';

export interface CeremonyChangeRequestModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  token: string;
  currentPage: number;
  pageCount: number;
}

export function CeremonyChangeRequestModal(props: CeremonyChangeRequestModalProps) {
  const { open, onOpenChange, token, currentPage, pageCount } = props;
  const t = useTranslations('sign.changeRequests');
  const common = useTranslations('common');
  const maxPage = Math.max(1, Math.min(SIGN_CHANGE_REQUEST_MAX_PAGE, pageCount || 1));

  const [pageInput, setPageInput] = useState(String(Math.max(1, Math.min(maxPage, currentPage || 1))));
  const [clauseExcerpt, setClauseExcerpt] = useState('');
  const [comment, setComment] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setPageInput(String(Math.max(1, Math.min(maxPage, currentPage || 1))));
      setError(null);
    }
  }, [open, currentPage, maxPage]);

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (submitting) return;

    const parsedPage = Number.parseInt(pageInput, 10);
    if (!Number.isInteger(parsedPage) || parsedPage < 1 || parsedPage > maxPage) {
      setError(t('invalidPageError', { max: String(maxPage) }));
      return;
    }
    const trimmedComment = comment.trim();
    if (!trimmedComment) {
      setError(t('commentRequiredError'));
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      await publicSignApi.submitChangeRequest({
        token,
        pageNumber: parsedPage,
        clauseExcerpt: clauseExcerpt.trim().slice(0, SIGN_CHANGE_REQUEST_MAX_EXCERPT),
        comment: trimmedComment.slice(0, SIGN_CHANGE_REQUEST_MAX_COMMENT),
      });
      toast(t('submittedToast'));
      setClauseExcerpt('');
      setComment('');
      onOpenChange(false);
    } catch (err) {
      if (err instanceof PublicSignError && err.code === 'SIGN_CHANGE_REQUEST_LIMIT_REACHED') {
        setError(t('limitReachedError'));
      } else {
        setError(err instanceof Error && err.message ? err.message : t('submitFailedError'));
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg" closeLabel={common('close')} data-testid="ceremony-change-request-dialog">
        <DialogHeader>
          <DialogTitle>{t('modalTitle')}</DialogTitle>
          <DialogDescription>{t('modalDescription')}</DialogDescription>
        </DialogHeader>
        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="change-request-page">{t('pageLabel')}</Label>
            <Input
              id="change-request-page"
              type="number"
              min={1}
              max={maxPage}
              value={pageInput}
              onChange={(e) => setPageInput(e.target.value)}
              className="min-h-11 w-32"
              required
              data-testid="change-request-page-input"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="change-request-excerpt">{t('excerptLabel')}</Label>
            <Textarea
              id="change-request-excerpt"
              value={clauseExcerpt}
              onChange={(e) => setClauseExcerpt(e.target.value.slice(0, SIGN_CHANGE_REQUEST_MAX_EXCERPT))}
              placeholder={t('excerptPlaceholder')}
              rows={2}
              maxLength={SIGN_CHANGE_REQUEST_MAX_EXCERPT}
              data-testid="change-request-excerpt-input"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="change-request-comment">{t('commentLabel')}</Label>
            <Textarea
              id="change-request-comment"
              value={comment}
              onChange={(e) => setComment(e.target.value.slice(0, SIGN_CHANGE_REQUEST_MAX_COMMENT))}
              placeholder={t('commentPlaceholder')}
              rows={4}
              maxLength={SIGN_CHANGE_REQUEST_MAX_COMMENT}
              required
              data-testid="change-request-comment-input"
            />
          </div>

          {error ? <ErrorText>{error}</ErrorText> : null}

          <DialogFooter className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => onOpenChange(false)}
              disabled={submitting}
            >
              {common('cancel')}
            </Button>
            <Button
              type="submit"
              className="min-h-11"
              disabled={submitting}
              data-testid="change-request-submit-btn"
            >
              {submitting ? t('submittingButton') : t('submitButton')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
