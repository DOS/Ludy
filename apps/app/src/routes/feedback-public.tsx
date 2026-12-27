// SPDX-License-Identifier: AGPL-3.0-only
// Public Post-Order and Post-Booking CSAT Collector (/-/feedback#<token>, #12508, Wave G4).
// Token stays strictly in window.location.hash and goes to POST /api/feedback/view and
// POST /api/feedback/submit in a JSON body only with credentials: 'omit' and referrerPolicy: 'no-referrer'.
// Mobile-first 44 px touch targets, bounded comment (<= 1000 chars), safe display name/initials (<= 80 chars),
// and explicit public testimonial opt-in checkbox strictly gated on 4-5 star ratings.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, useSyncExternalStore, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  FEEDBACK_COMMENT_MAX,
  FEEDBACK_DISPLAY_NAME_MAX,
  FEEDBACK_TOKEN_PATTERN,
  isSafeFeedbackDisplayName,
  type FeedbackPublicSubmitResult,
  type FeedbackPublicView,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { Textarea } from '@ludy/ui/components/textarea';
import { ErrorText, Logo, PageSkeleton, ScreenTitle } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { apiUrl } from '../lib/api-base.ts';
import { errorMessage } from '../lib/api.ts';
import { apiErrorFromResponse } from '../lib/errors.ts';
import { subscribeToHash } from '../lib/quote-hash.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

function feedbackTokenOfHash(): string | null {
  if (typeof window === 'undefined') return null;
  const raw = window.location.hash.replace(/^#/, '');
  return FEEDBACK_TOKEN_PATTERN.test(raw) ? raw : null;
}

async function loadFeedbackView(token: string): Promise<FeedbackPublicView | null> {
  const res = await fetch(apiUrl('/api/feedback/view'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  });
  if (res.status === 404) return null;
  if (!res.ok) throw await apiErrorFromResponse(res);
  return (await res.json()) as FeedbackPublicView;
}

async function submitPublicFeedback(payload: {
  token: string;
  rating: number;
  comment: string | null;
  publicConsent: boolean;
  displayName: string | null;
}): Promise<FeedbackPublicSubmitResult> {
  const res = await fetch(apiUrl('/api/feedback/submit'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  });
  if (!res.ok) throw await apiErrorFromResponse(res);
  return (await res.json()) as FeedbackPublicSubmitResult;
}

const RATINGS = [1, 2, 3, 4, 5] as const;

function FeedbackPublicViewContent({ token }: { token: string | null }) {
  const t = useTranslations('feedbackPublic');
  const f = useFormat();
  const queryClient = useQueryClient();

  const [rating, setRating] = useState<(typeof RATINGS)[number] | null>(null);
  const [comment, setComment] = useState('');
  const [publicConsent, setPublicConsent] = useState(false);
  const [displayName, setDisplayName] = useState('');
  const [validationError, setValidationError] = useState<string | null>(null);
  const [submittedResult, setSubmittedResult] = useState<FeedbackPublicSubmitResult | null>(null);

  const page = useQuery({
    queryKey: ['public-feedback', token],
    queryFn: () => loadFeedbackView(token as string),
    enabled: token !== null,
    retry: false,
  });

  const submitMutation = useMutation({
    mutationFn: submitPublicFeedback,
    onSuccess: (res) => {
      setSubmittedResult(res);
      setValidationError(null);
      if (token) {
        void queryClient.invalidateQueries({ queryKey: ['public-feedback', token] });
      }
    },
  });

  if (token !== null && page.isLoading) {
    return (
      <main className="mx-auto max-w-xl px-4 py-12" data-testid="feedback-public-loading">
        <ScreenTitle name={t('pageTitle')} />
        <PageSkeleton />
      </main>
    );
  }

  if (page.error) {
    return (
      <main className="mx-auto max-w-xl space-y-4 px-4 py-12" data-testid="feedback-public-error">
        <ScreenTitle name={t('pageTitle')} />
        <Card className="block space-y-3 p-6 text-center">
          <div className="flex justify-center"><Logo /></div>
          <ErrorText>{errorMessage(page.error)}</ErrorText>
          <Button type="button" variant="outline" className={PHONE_TARGET} onClick={() => void page.refetch()}>
            {t('retry')}
          </Button>
        </Card>
      </main>
    );
  }

  const data = page.data;
  if (!token || !data) {
    return (
      <main className="mx-auto max-w-xl px-4 py-12" data-testid="feedback-public-invalid">
        <ScreenTitle name={t('pageTitle')} />
        <Card className="block space-y-3 p-6 text-center">
          <div className="flex justify-center"><Logo /></div>
          <h1 className="text-base font-semibold text-foreground">{t('invalidTitle')}</h1>
          <p className="text-sm text-muted-foreground">{t('invalidBody')}</p>
        </Card>
      </main>
    );
  }

  const effectiveSubmitted = submittedResult !== null || data.alreadySubmitted;
  const effectiveRating = submittedResult?.rating ?? data.submittedRating;
  const effectiveSubmittedAt = submittedResult?.submittedAt ?? data.submittedAt;
  const showConsentToggle = rating !== null && rating >= 4;

  const handleRatingPick = (stars: (typeof RATINGS)[number]) => {
    setRating(stars);
    if (stars < 4) {
      setPublicConsent(false);
    }
    setValidationError(null);
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (rating === null) {
      setValidationError(t('ratingRequired'));
      return;
    }
    const cleanName = displayName.trim();
    if (cleanName.length > 0 && !isSafeFeedbackDisplayName(cleanName)) {
      setValidationError(t('displayNameUnsafe'));
      return;
    }
    setValidationError(null);
    submitMutation.mutate({
      token,
      rating,
      comment: comment.trim() || null,
      publicConsent: rating >= 4 ? publicConsent : false,
      displayName: cleanName || null,
    });
  };

  return (
    <main className="mx-auto max-w-xl space-y-4 px-4 py-8 sm:py-12" data-testid="feedback-public-page">
      <ScreenTitle name={t('title', { seller: data.sellerName })} />
      <Card className="block space-y-5 p-5 sm:p-6">
        <header className="space-y-1.5 border-b border-border pb-4">
          <div className="flex items-center justify-between gap-2">
            <Logo />
            <Badge variant="outline">{t(`sourceKind.${data.sourceKind}`)}</Badge>
          </div>
          <h1 className="pt-2 text-lg font-semibold text-foreground">
            {t('heading', { seller: data.sellerName })}
          </h1>
          <p className="text-sm text-muted-foreground">
            {data.sourceLabel} · {f.date(data.sourceDate)}
          </p>
        </header>

        {effectiveSubmitted ? (
          <section className="space-y-3 py-2 text-center" role="status" data-testid="feedback-public-thankyou">
            {effectiveRating !== null && (
              <p className="text-2xl tracking-wider text-warning" aria-label={t('starsAria', { count: String(effectiveRating) })}>
                {'★'.repeat(effectiveRating)}
                {'☆'.repeat(5 - effectiveRating)}
              </p>
            )}
            <h2 className="text-base font-semibold text-foreground">
              {submittedResult?.status === 'already_submitted' || data.alreadySubmitted
                ? t('alreadySubmittedTitle')
                : t('thankYouTitle')}
            </h2>
            <p className="text-sm text-muted-foreground">
              {effectiveRating !== null && effectiveRating <= 3
                ? t('thankYouLowBody')
                : t('thankYouHighBody')}
            </p>
            {effectiveSubmittedAt && (
              <p className="text-xs text-muted-foreground tabular-nums">
                {t('submittedAt', { date: f.dateTime(effectiveSubmittedAt) })}
              </p>
            )}
          </section>
        ) : (
          <form className="space-y-4" noValidate onSubmit={handleSubmit} data-testid="feedback-public-form">
            <fieldset className="space-y-2">
              <legend className="text-sm font-medium text-foreground">{t('ratingPrompt')}</legend>
              <div className="grid grid-cols-5 gap-2" role="radiogroup" aria-label={t('ratingPrompt')}>
                {RATINGS.map((stars) => {
                  const selected = rating === stars;
                  return (
                    <button
                      key={stars}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      aria-label={t('starOptionAria', { count: String(stars) })}
                      data-testid={`feedback-star-${stars}`}
                      onClick={() => handleRatingPick(stars)}
                      className={`flex min-h-11 flex-col items-center justify-center rounded-lg border px-2 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                        selected
                          ? 'border-warning bg-warning/10 text-warning'
                          : 'border-border bg-background text-foreground hover:bg-muted/60'
                      }`}
                    >
                      <span className="text-lg leading-none" aria-hidden="true">
                        {rating !== null && stars <= rating ? '★' : '☆'}
                      </span>
                      <span className="mt-1 text-xs tabular-nums">{stars}</span>
                    </button>
                  );
                })}
              </div>
              {rating !== null && (
                <p className="text-xs text-muted-foreground" role="status">
                  {rating === 1
                    ? t('ratingLabel.s1')
                    : rating === 2
                      ? t('ratingLabel.s2')
                      : rating === 3
                        ? t('ratingLabel.s3')
                        : rating === 4
                          ? t('ratingLabel.s4')
                          : t('ratingLabel.s5')}
                </p>
              )}
            </fieldset>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="feedback-comment">{t('commentLabel')}</Label>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {comment.length}/{FEEDBACK_COMMENT_MAX}
                </span>
              </div>
              <Textarea
                id="feedback-comment"
                rows={4}
                maxLength={FEEDBACK_COMMENT_MAX}
                placeholder={t('commentPlaceholder')}
                value={comment}
                onChange={(e) => setComment(e.target.value)}
                data-testid="feedback-comment-input"
              />
            </div>

            {showConsentToggle && (
              <div className="space-y-3 rounded-lg border border-border bg-muted/30 p-3.5" data-testid="feedback-consent-box">
                <label htmlFor="feedback-public-consent" className="flex min-h-11 cursor-pointer items-start gap-2.5 text-sm text-foreground">
                  <Checkbox
                    id="feedback-public-consent"
                    className="mt-1"
                    checked={publicConsent}
                    onCheckedChange={(checked) => setPublicConsent(checked === true)}
                    data-testid="feedback-consent-checkbox"
                  />
                  <span>{t('publicConsentLabel')}</span>
                </label>
                {publicConsent && (
                  <div className="space-y-1.5">
                    <Label htmlFor="feedback-display-name">{t('displayNameLabel')}</Label>
                    <Input
                      id="feedback-display-name"
                      maxLength={FEEDBACK_DISPLAY_NAME_MAX}
                      placeholder={t('displayNamePlaceholder')}
                      value={displayName}
                      onChange={(e) => setDisplayName(e.target.value)}
                      data-testid="feedback-display-name-input"
                    />
                    <p className="text-xs text-muted-foreground">{t('displayNameHint')}</p>
                  </div>
                )}
              </div>
            )}

            {validationError && <ErrorText>{validationError}</ErrorText>}
            {submitMutation.error && <ErrorText>{errorMessage(submitMutation.error)}</ErrorText>}

            <Button
              type="submit"
              className={`w-full ${PHONE_TARGET}`}
              loading={submitMutation.isPending}
              disabled={submitMutation.isPending}
              data-testid="feedback-submit-button"
            >
              {t('submit')}
            </Button>
          </form>
        )}
      </Card>
    </main>
  );
}

export function FeedbackPublicPage() {
  const token = useSyncExternalStore(subscribeToHash, feedbackTokenOfHash, () => null);
  return <FeedbackPublicViewContent key={token ?? 'none'} token={token} />;
}
