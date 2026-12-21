// SPDX-License-Identifier: AGPL-3.0-only
// Public Client Portal Handover & Milestone CSAT Card (Wave 35A Slice 2, #10870).
// Accessible 1-5 star radiogroup (ArrowLeft/Right/Home/End keyboard navigation, >= 44x44px targets),
// testimonial consent checkbox gated strictly to rating >= 4, header-only token transport via
// POST /api/projects/portal/csat, double-submit guard, and immediate read-only submitted state.
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  PROJECT_PORTAL_CSAT_AUTHOR_MAX,
  PROJECT_PORTAL_CSAT_NOTE_MAX,
  vietnamToday,
  type ProjectPortalCsatTargetKind,
  type ProjectPortalPublicCsatRating,
  type ProjectPortalPublicCsatSection,
  type ProjectPortalPublicMilestone,
  type ProjectPortalPublicPaymentMilestone,
  type ProjectPortalPublicRetainerCycle,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { ErrorText } from '../ui.tsx';
import { useFormat } from '../../i18n/provider.tsx';
import { submitProjectPortalCsat } from '../../lib/project-portal.ts';
import { publicErrorMessage } from '../../lib/public-errors.ts';

export interface PortalHandoverCsatCardProps {
  csat: ProjectPortalPublicCsatSection;
  milestones: readonly ProjectPortalPublicMilestone[];
  paymentMilestones?: readonly ProjectPortalPublicPaymentMilestone[] | undefined;
  retainerCycles?: readonly ProjectPortalPublicRetainerCycle[] | undefined;
  token: string;
  defaultAuthorName?: string | undefined;
  onAuthorNameChange?: ((name: string) => void) | undefined;
  onSubmitted?: ((rating: ProjectPortalPublicCsatRating) => void) | undefined;
  onOtpRequired?: (() => void) | undefined;
  onInvalidLink?: (() => void) | undefined;
  onRefresh?: (() => void) | undefined;
  doFetch?: typeof fetch | undefined;
}

interface CsatTargetOption {
  key: string;
  targetKind: ProjectPortalCsatTargetKind;
  targetId: string;
  label: string;
}

const STAR_VALUES = [1, 2, 3, 4, 5] as const;

function StarSvg({ filled, className }: { filled: boolean; className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      className={className ?? 'size-5'}
      fill={filled ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
    </svg>
  );
}

function targetKeyOf(kind: ProjectPortalCsatTargetKind, id: string): string {
  return `${kind}:${id}`;
}

export function PortalHandoverCsatCard({
  csat,
  milestones,
  paymentMilestones = [],
  retainerCycles = [],
  token,
  defaultAuthorName = '',
  onAuthorNameChange,
  onSubmitted,
  onOtpRequired,
  onInvalidLink,
  onRefresh,
  doFetch,
}: PortalHandoverCsatCardProps) {
  const t = useTranslations('projects.portal.public.csat');
  const f = useFormat();
  const formatDay = useCallback(
    (iso: string) => {
      const parsed = new Date(iso);
      return Number.isNaN(parsed.getTime()) ? '' : f.date(vietnamToday(parsed));
    },
    [f],
  );

  const targetSelectId = useId();
  const authorInputId = useId();
  const noteInputId = useId();

  const activeTokenRef = useRef(token);
  activeTokenRef.current = token;
  const mountedRef = useRef(true);
  const submittingRef = useRef(false);
  const starButtonRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const [localSubmitted, setLocalSubmitted] = useState<ProjectPortalPublicCsatRating[]>([]);
  const [selectedTargetKey, setSelectedTargetKey] = useState<string>('');
  const [selectedRating, setSelectedRating] = useState<number | null>(null);
  const [authorName, setAuthorName] = useState(defaultAuthorName);
  const [note, setNote] = useState('');
  const [allowTestimonialUse, setAllowTestimonialUse] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successNotice, setSuccessNotice] = useState<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setAuthorName(defaultAuthorName);
  }, [defaultAuthorName]);

  useEffect(() => {
    submittingRef.current = false;
    setLocalSubmitted([]);
    setSelectedTargetKey('');
    setSelectedRating(null);
    setNote('');
    setAllowTestimonialUse(false);
    setSubmitting(false);
    setErrorMessage(null);
    setSuccessNotice(null);
  }, [token]);

  const allRatings = useMemo(() => {
    const byId = new Map<string, ProjectPortalPublicCsatRating>();
    for (const item of localSubmitted) {
      byId.set(item.id, item);
    }
    for (const item of csat.ratings) {
      if (!byId.has(item.id)) {
        byId.set(item.id, item);
      }
    }
    return [...byId.values()];
  }, [csat.ratings, localSubmitted]);

  const allTargets = useMemo<CsatTargetOption[]>(() => {
    const out: CsatTargetOption[] = [];
    const seen = new Set<string>();

    const addOption = (targetKind: ProjectPortalCsatTargetKind, targetId: string, label: string) => {
      const key = targetKeyOf(targetKind, targetId);
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ key, targetKind, targetId, label });
    };

    for (const pack of csat.publishedHandoverPacks) {
      const label =
        pack.kind === 'retainer_end'
          ? t('targetHandoverRetainer', { date: formatDay(pack.publishedAt) })
          : t('targetHandoverCompletion', { date: formatDay(pack.publishedAt) });
      addOption('handover_pack', pack.id, label);
    }

    for (const ms of milestones) {
      if (ms.status === 'archived') continue;
      addOption('milestone', ms.id, t('targetMilestone', { name: ms.name }));
    }
    for (const ms of paymentMilestones) {
      addOption('milestone', ms.milestoneId, t('targetMilestone', { name: ms.name }));
    }
    for (const cycle of retainerCycles) {
      addOption('milestone', cycle.milestoneId, t('targetMilestone', { name: cycle.name }));
    }

    addOption('project', csat.projectId, t('targetProject'));
    return out;
  }, [csat.projectId, csat.publishedHandoverPacks, formatDay, milestones, paymentMilestones, retainerCycles, t]);

  const targetLabelByKey = useMemo(
    () => new Map<string, string>(allTargets.map((item) => [item.key, item.label])),
    [allTargets],
  );

  const ratedKeys = useMemo(
    () => new Set<string>(allRatings.map((item) => targetKeyOf(item.targetKind, item.targetId))),
    [allRatings],
  );

  const unratedTargets = useMemo(
    () => allTargets.filter((option) => !ratedKeys.has(option.key)),
    [allTargets, ratedKeys],
  );

  const activeTarget = useMemo(() => {
    if (unratedTargets.length === 0) return null;
    return unratedTargets.find((item) => item.key === selectedTargetKey) ?? unratedTargets[0] ?? null;
  }, [selectedTargetKey, unratedTargets]);

  const limitReached = allRatings.length >= csat.maxRatings;

  const chooseRating = (nextRating: number) => {
    setSelectedRating(nextRating);
    if (nextRating <= 3) {
      setAllowTestimonialUse(false);
    }
    setErrorMessage(null);
  };

  const handleStarKeyDown = (e: KeyboardEvent<HTMLButtonElement>, currentStar: number) => {
    let nextStar: number | null = null;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      nextStar = currentStar >= 5 ? 1 : currentStar + 1;
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      nextStar = currentStar <= 1 ? 5 : currentStar - 1;
    } else if (e.key === 'Home') {
      nextStar = 1;
    } else if (e.key === 'End') {
      nextStar = 5;
    }
    if (nextStar !== null) {
      e.preventDefault();
      chooseRating(nextStar);
      starButtonRefs.current[nextStar - 1]?.focus();
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeTarget || limitReached || submittingRef.current) return;

    if (selectedRating === null || selectedRating < 1 || selectedRating > 5) {
      setErrorMessage(t('errors.ratingRequired'));
      return;
    }
    const trimmedAuthor = authorName.trim();
    if (!trimmedAuthor) {
      setErrorMessage(t('errors.authorRequired'));
      return;
    }

    const capturedToken = token;
    submittingRef.current = true;
    setSubmitting(true);
    setErrorMessage(null);
    setSuccessNotice(null);

    try {
      const res = await submitProjectPortalCsat(
        {
          token: capturedToken,
          targetKind: activeTarget.targetKind,
          targetId: activeTarget.targetId,
          rating: selectedRating,
          authorName: trimmedAuthor,
          note: note.trim() ? note.trim() : null,
          allowTestimonialUse: selectedRating >= 4 ? allowTestimonialUse : false,
        },
        doFetch,
      );

      if (!mountedRef.current || activeTokenRef.current !== capturedToken) return;

      if (res.kind === 'ok') {
        setLocalSubmitted((prev) => [res.rating, ...prev]);
        setSelectedRating(null);
        setNote('');
        setAllowTestimonialUse(false);
        setSuccessNotice(t('submittedToast'));
        onSubmitted?.(res.rating);
        return;
      }

      if (res.kind === 'alreadySubmitted') {
        setErrorMessage(t('errors.alreadySubmitted'));
        onRefresh?.();
        return;
      }
      if (res.kind === 'otpRequired') {
        setErrorMessage(t('errors.otpRequired'));
        onOtpRequired?.();
        return;
      }
      if (res.kind === 'disabled') {
        setErrorMessage(t('errors.disabled'));
        onRefresh?.();
        return;
      }
      if (res.kind === 'limitReached') {
        setErrorMessage(t('errors.limitReached'));
        onRefresh?.();
        return;
      }
      if (res.kind === 'rateLimited') {
        setErrorMessage(t('errors.rateLimited'));
        return;
      }
      if (res.kind === 'invalidLink') {
        setErrorMessage(t('errors.invalidLink'));
        onInvalidLink?.();
        return;
      }
      setErrorMessage(
        publicErrorMessage(res.code ? { code: res.code } : null, t('errors.submitFailed')),
      );
    } catch (err) {
      if (!mountedRef.current || activeTokenRef.current !== capturedToken) return;
      setErrorMessage(publicErrorMessage(err, t('errors.submitFailed')));
    } finally {
      submittingRef.current = false;
      if (mountedRef.current && activeTokenRef.current === capturedToken) {
        setSubmitting(false);
      }
    }
  };

  return (
    <section
      className="space-y-3"
      aria-label={t('sectionTitle')}
      data-testid="portal-handover-csat-section"
    >
      <div className="space-y-0.5">
        <h2 className="text-xs font-semibold text-muted-foreground">{t('sectionTitle')}</h2>
        <p className="text-xs text-muted-foreground">{t('sectionHint')}</p>
      </div>

      <Card>
        <CardContent className="space-y-4 p-4">
          {successNotice && (
            <p
              role="status"
              aria-live="polite"
              className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-foreground"
              data-testid="portal-csat-success"
            >
              {successNotice}
            </p>
          )}

          {errorMessage && (
            <div data-testid="portal-csat-error">
              <ErrorText>{errorMessage}</ErrorText>
            </div>
          )}

          {limitReached ? (
            <p className="text-xs text-muted-foreground" data-testid="portal-csat-limit-reached">
              {t('limitReachedBanner', { max: csat.maxRatings })}
            </p>
          ) : unratedTargets.length === 0 ? (
            <p className="text-xs text-muted-foreground" data-testid="portal-csat-all-rated">
              {t('allRatedHint')}
            </p>
          ) : (
            <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4" data-testid="portal-csat-form">
              {unratedTargets.length > 1 ? (
                <div className="space-y-1.5">
                  <Label htmlFor={targetSelectId}>{t('targetLabel')}</Label>
                  <NativeSelect
                    id={targetSelectId}
                    data-testid="portal-csat-target-select"
                    value={activeTarget?.key ?? ''}
                    disabled={submitting}
                    onChange={(e) => {
                      setSelectedTargetKey(e.target.value);
                      setErrorMessage(null);
                    }}
                    className="w-full [&>select]:min-h-11"
                  >
                    {unratedTargets.map((option) => (
                      <NativeSelectOption key={option.key} value={option.key}>
                        {option.label}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
              ) : (
                activeTarget && (
                  <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    <span>{t('targetLabel')}:</span>
                    <Badge variant="outline">{activeTarget.label}</Badge>
                  </div>
                )
              )}

              <div className="space-y-2">
                <span className="block text-sm font-medium text-foreground">{t('ratingLabel')}</span>
                <div
                  role="radiogroup"
                  aria-label={t('ratingGroupAria')}
                  className="flex flex-wrap items-center gap-2"
                  data-testid="portal-csat-radiogroup"
                >
                  {STAR_VALUES.map((star, index) => {
                    const checked = selectedRating === star;
                    const filled = selectedRating !== null && star <= selectedRating;
                    const tabIndex = selectedRating === null ? (star === 1 ? 0 : -1) : checked ? 0 : -1;
                    return (
                      <button
                        key={star}
                        ref={(el) => {
                          starButtonRefs.current[index] = el;
                        }}
                        type="button"
                        role="radio"
                        aria-checked={checked}
                        aria-label={t('starAria', { star })}
                        tabIndex={tabIndex}
                        disabled={submitting}
                        data-testid={`portal-csat-star-${star}`}
                        onClick={() => chooseRating(star)}
                        onKeyDown={(e) => handleStarKeyDown(e, star)}
                        className={`inline-flex min-h-11 min-w-11 items-center justify-center rounded-md border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 ${
                          filled
                            ? 'border-primary bg-primary/10 text-primary'
                            : 'border-border bg-card text-muted-foreground hover:bg-muted/40'
                        }`}
                      >
                        <StarSvg filled={filled} className="size-5" />
                      </button>
                    );
                  })}
                </div>
                {selectedRating !== null && (
                  <p className="text-xs font-medium text-foreground" data-testid="portal-csat-rating-label">
                    {selectedRating}/5 - {t(`starLabels.s${selectedRating as 1 | 2 | 3 | 4 | 5}`)}
                  </p>
                )}
              </div>

              <div className="space-y-1.5">
                <Label htmlFor={authorInputId}>{t('authorLabel')}</Label>
                <Input
                  id={authorInputId}
                  data-testid="portal-csat-author-input"
                  required
                  maxLength={PROJECT_PORTAL_CSAT_AUTHOR_MAX}
                  disabled={submitting}
                  value={authorName}
                  placeholder={t('authorPlaceholder')}
                  onChange={(e) => {
                    setAuthorName(e.target.value);
                    onAuthorNameChange?.(e.target.value);
                  }}
                  className="min-h-11"
                />
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor={noteInputId}>{t('noteLabel')}</Label>
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {t('noteCount', { current: note.length, max: PROJECT_PORTAL_CSAT_NOTE_MAX })}
                  </span>
                </div>
                <Textarea
                  id={noteInputId}
                  data-testid="portal-csat-note-input"
                  rows={3}
                  disabled={submitting}
                  maxLength={PROJECT_PORTAL_CSAT_NOTE_MAX}
                  value={note}
                  placeholder={t('notePlaceholder')}
                  onChange={(e) => setNote(e.target.value)}
                />
              </div>

              {selectedRating !== null && selectedRating >= 4 && (
                <label className="inline-flex min-h-11 cursor-pointer items-center gap-2.5 text-sm text-foreground">
                  <Checkbox
                    data-testid="portal-csat-testimonial-consent"
                    checked={allowTestimonialUse}
                    disabled={submitting}
                    onCheckedChange={(checked) => setAllowTestimonialUse(checked === true)}
                  />
                  <span>{t('testimonialConsentLabel')}</span>
                </label>
              )}

              <Button
                type="submit"
                className="min-h-11"
                data-testid="portal-csat-submit-btn"
                disabled={submitting || selectedRating === null || !authorName.trim()}
              >
                {submitting ? t('submittingBtn') : t('submitBtn')}
              </Button>
            </form>
          )}

          {allRatings.length > 0 && (
            <div className="space-y-2.5 border-t border-border pt-3" data-testid="portal-csat-submitted-list">
              <h3 className="text-xs font-semibold text-muted-foreground">{t('submittedListTitle')}</h3>
              <div className="space-y-2">
                {allRatings.map((item) => {
                  const targetLabel =
                    targetLabelByKey.get(targetKeyOf(item.targetKind, item.targetId)) ??
                    (item.targetKind === 'project'
                      ? t('targetProject')
                      : item.targetKind === 'handover_pack'
                        ? t('targetHandoverCompletion', { date: formatDay(item.createdAt) })
                        : t('targetMilestone', { name: formatDay(item.createdAt) }));
                  return (
                    <div
                      key={item.id}
                      data-testid={`portal-csat-rating-${item.id}`}
                      className="space-y-1.5 rounded-lg border border-border bg-muted/20 p-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-medium text-foreground">{item.authorName}</span>
                          <Badge variant={item.rating >= 4 ? 'success' : 'warning'} className="tabular-nums">
                            {item.rating}/5
                          </Badge>
                          <Badge variant="outline">{t('alreadyRatedBadge')}</Badge>
                          {item.allowTestimonialUse && (
                            <Badge variant="secondary">{t('testimonialConsentedBadge')}</Badge>
                          )}
                        </div>
                        <span className="text-xs text-muted-foreground">{formatDay(item.createdAt)}</span>
                      </div>
                      <p className="text-xs text-muted-foreground">{targetLabel}</p>
                      {item.note && (
                        <p className="break-words whitespace-pre-line text-sm text-foreground">{item.note}</p>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </CardContent>
      </Card>
    </section>
  );
}
