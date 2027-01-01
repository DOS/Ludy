// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 7F Recruiting UI components (#5383):
// - PublicCareersLinkBar: copyable `/careers/<orgSlug>` link when at least one open role is published
// - CandidateCvAndConsentSummary: PDPL 91/2025/QH15 consent timestamp, referral attribution, and verified CV download
// - InterviewScorecardsPanel: standardized 3-to-5-criterion scorecards + pseudonymized C1 Ly synthesis
// - JobOffersPanel: Offer Letter creation, human approval gate, PDF download, and manual status transitions.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useId, useMemo, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  CAREERS_PAGE_PREFIX,
  HR_CONTRACT_TYPES,
  HR_SCORECARD_RECOMMENDATIONS,
  vietnamToday,
  type HrCandidateView,
  type HrContractType,
  type HrInterviewerOption,
  type HrJobOfferTransitionStatus,
  type HrJobOfferView,
  type HrOpeningView,
  type HrScorecardCriterion,
  type HrScorecardRecommendation,
  type HrScorecardSummaryResult,
  type HrScorecardView,
} from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import { Alert } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { Textarea } from '@ludy/ui/components/textarea';
import { NativeShareButton } from './native-share-button.tsx';
import { ErrorText, Notice } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import type { Locale } from '../i18n/locale.ts';
import {
  formatHrCanonicalForLocale,
  normalizeHrCurrencyInput,
  sanitizeHrMoneyInput,
  useHrCurrency,
} from '../lib/hr-currency.ts';
import { publicPortalUrl } from '../lib/public-portal-url.ts';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { toast } from '../lib/toast.ts';

const WAGE_RE = /^\d{1,16}(\.\d{1,2})?$/;

const refreshHr = () => queryClient.invalidateQueries({ queryKey: orpc.hr.key() });

export function computeOfferTotalPreview(offeredBaseWage: string, allowancesWage: string): string | null {
  const baseTrim = offeredBaseWage.trim();
  const allowTrim = allowancesWage.trim() || '0';
  if (!WAGE_RE.test(baseTrim) || !WAGE_RE.test(allowTrim)) return null;
  const total = money(baseTrim).plus(money(allowTrim));
  return total.isInteger() ? total.toFixed(0) : total.toFixed(2);
}

export function computeScorecardFormAverage(criteria: readonly HrScorecardCriterion[]): string | null {
  if (criteria.length === 0) return null;
  let sum = new Decimal(0);
  for (const item of criteria) {
    sum = sum.plus(item.score);
  }
  return sum.dividedBy(criteria.length).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
}

export function slugifyCriterionKey(label: string, index: number): string {
  const ascii = label
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(Boolean)
    .join('_')
    .slice(0, 48);
  return ascii ? `${ascii}_${index + 1}` : `criterion_${index + 1}`;
}

function triggerBase64Download(base64: string, filename: string, contentType: string): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  const bin = window.atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    bytes[i] = bin.charCodeAt(i);
  }
  const blob = new Blob([bytes], { type: contentType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 5_000);
}

export function publicCareersShareUrl(
  orgSlug: string,
  options?: { origin?: string; subdomainBase?: string | null },
): string {
  const slug = orgSlug.trim();
  const origin = options?.origin ?? (typeof window !== 'undefined' ? (window.location?.origin ?? '') : '');
  return publicPortalUrl({
    origin,
    orgSlug: slug,
    portalPath: '/careers',
    fallbackPath: `${CAREERS_PAGE_PREFIX}/${encodeURIComponent(slug)}`,
    subdomainBase: options?.subdomainBase,
  });
}

export function PublicCareersLinkBar({ orgSlug }: { orgSlug?: string | null | undefined }) {
  const t = useTranslations('hrRecruiting.stage7f');
  const [copied, setCopied] = useState(false);
  const slug = (orgSlug ?? '').trim();
  if (!slug) return null;

  const fullUrl = publicCareersShareUrl(slug);

  const copyLink = async () => {
    try {
      await navigator.clipboard?.writeText(fullUrl);
      setCopied(true);
      toast(t('copiedPublicLink'), 'success');
      window.setTimeout(() => setCopied(false), 2_000);
    } catch {
      // Clipboard API unavailable in restricted contexts.
    }
  };

  return (
    <Card padding="sm" className="flex flex-wrap items-center justify-between gap-3" data-testid="hr-public-careers-bar">
      <div className="min-w-0 flex-1">
        <p className="text-xs font-medium text-muted-foreground">{t('publicLinkLabel')}</p>
        <a
          href={fullUrl}
          target="_blank"
          rel="noreferrer"
          data-testid="hr-public-careers-link"
          className="inline-flex max-w-full max-md:min-h-11 items-center font-mono text-sm text-foreground underline-offset-4 hover:underline"
        >
          <span className="truncate">{fullUrl}</span>
        </a>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-11"
          onClick={() => void copyLink()}
          data-testid="hr-public-careers-copy"
        >
          {copied ? t('copiedPublicLink') : t('copyPublicLink')}
        </Button>
        <NativeShareButton
          url={fullUrl}
          title={t('sharePublicTitle')}
          label={t('sharePublicLink')}
          ariaLabel={t('sharePublicAria')}
          sharedToast={t('sharedPublicLink')}
          copiedToast={t('copiedPublicLink')}
          failedToast={t('sharePublicFailed')}
          testId="hr-public-careers-share"
          size="sm"
          createStaleCheck={() => {
            const startedOrg = getCurrentOrg();
            return () => getCurrentOrg() !== startedOrg;
          }}
        />
      </div>
    </Card>
  );
}

export function CandidateCvAndConsentSummary({
  candidate,
  isGlobalOrg = false,
}: {
  candidate: HrCandidateView;
  isGlobalOrg?: boolean;
}) {
  const t = useTranslations('hrRecruiting.stage7f');
  const tRecruit = useTranslations('hrRecruiting');
  const f = useFormat();
  const [cvNotice, setCvNotice] = useState<string | null>(null);

  const downloadCv = useMutation({
    onMutate: () => {
      setCvNotice(null);
      return { startedOrg: getCurrentOrg() };
    },
    mutationFn: () => client.hr.recruiting.candidates.cvDownload({ candidateId: candidate.id }),
    onSuccess: (res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      triggerBase64Download(res.cvBase64, res.filename, res.contentType);
      setCvNotice(res.filename);
      toast(t('cvDownloaded', { filename: res.filename }), 'success');
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(tRecruit('toast.actionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const hasInfo =
    candidate.appliedViaCareers ||
    Boolean(candidate.referredByEmployeeName) ||
    Boolean(candidate.pdplConsentedAt) ||
    candidate.hasCv;

  if (!hasInfo) return null;

  return (
    <section className="mt-4 space-y-2 rounded-md bg-muted/30 p-3 text-xs" data-testid="hr-candidate-stage7f-meta">
      <div className="flex flex-wrap items-center gap-2">
        {candidate.appliedViaCareers && <Badge variant="secondary">{t('appliedViaCareersBadge')}</Badge>}
        {candidate.referredByEmployeeName && (
          <Badge variant="outline">{t('referredByValue', { name: candidate.referredByEmployeeName })}</Badge>
        )}
        {candidate.pdplConsentedAt && (
          <span className="text-muted-foreground">
            {t(isGlobalOrg ? 'privacyConsentedLabelGlobal' : 'pdplConsentedLabel', {
              at: f.dateTime(candidate.pdplConsentedAt),
            })}
          </span>
        )}
      </div>

      {candidate.hasCv && candidate.cvFilename && (
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <span className="font-medium text-foreground">{t('cvSectionTitle')}</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11"
            loading={downloadCv.isPending}
            onClick={() => downloadCv.mutate()}
            data-testid="hr-candidate-cv-download"
          >
            {downloadCv.isPending
              ? t('cvDownloading')
              : t('cvDownloadButton', { filename: candidate.cvFilename })}
          </Button>
        </div>
      )}
      {downloadCv.error && <ErrorText>{errorMessage(downloadCv.error)}</ErrorText>}
      {cvNotice && (
        <div data-testid="hr-candidate-cv-notice">
          <Notice>{t('cvDownloaded', { filename: cvNotice })}</Notice>
        </div>
      )}
    </section>
  );
}

export function InterviewScorecardsPanel({
  candidate,
  interviewers,
}: {
  candidate: HrCandidateView;
  interviewers: readonly HrInterviewerOption[];
}) {
  const t = useTranslations('hrRecruiting.stage7f.scorecards');
  const tCommon = useTranslations('hrRecruiting');
  const tIntlCommon = useTranslations('common');
  const locale = useLocale();
  const f = useFormat();
  const uid = useId();

  const scorecardsQuery = useQuery(
    orpc.hr.recruiting.scorecards.list.queryOptions({ input: { candidateId: candidate.id } }),
  );
  const scorecards: readonly HrScorecardView[] = scorecardsQuery.data ?? [];

  const defaultRows = useMemo(
    (): Array<{ label: string; score: number }> => [
      { label: t('defaultCriteria.role_skill'), score: 4 },
      { label: t('defaultCriteria.problem_solving'), score: 4 },
      { label: t('defaultCriteria.collaboration'), score: 4 },
    ],
    [t],
  );

  const [formOpen, setFormOpen] = useState(false);
  const [editingScorecard, setEditingScorecard] = useState<HrScorecardView | null>(null);
  const [interviewerUserId, setInterviewerUserId] = useState('');
  const [recommendation, setRecommendation] = useState<HrScorecardRecommendation>('yes');
  const [rows, setRows] = useState<Array<{ label: string; score: number }>>(defaultRows);
  const [notes, setNotes] = useState('');

  const [includeNotesForLy, setIncludeNotesForLy] = useState(false);
  const [lySummary, setLySummary] = useState<HrScorecardSummaryResult | null>(null);

  const openNewForm = () => {
    setEditingScorecard(null);
    setInterviewerUserId(candidate.interviewerUserId ?? '');
    setRecommendation('yes');
    setRows(defaultRows.map((r) => ({ ...r })));
    setNotes('');
    setFormOpen(true);
  };

  const openEditForm = (sc: HrScorecardView) => {
    setEditingScorecard(sc);
    setInterviewerUserId(sc.interviewerUserId ?? '');
    setRecommendation(sc.recommendation);
    setRows(sc.criteria.map((c) => ({ label: c.label, score: c.score })));
    setNotes(sc.notes ?? '');
    setFormOpen(true);
  };

  const builtCriteria: HrScorecardCriterion[] = rows.map((r, idx) => ({
    key: slugifyCriterionKey(r.label, idx),
    label: r.label.trim(),
    score: r.score,
  }));

  const criteriaValid =
    builtCriteria.length >= 3 &&
    builtCriteria.length <= 5 &&
    builtCriteria.every((c) => c.label.length > 0 && c.score >= 1 && c.score <= 5);

  const previewAvg = computeScorecardFormAverage(builtCriteria);

  const saveScorecard = useMutation({
    mutationFn: () => {
      const cleanNotes = notes.trim() || null;
      if (editingScorecard) {
        return client.hr.recruiting.scorecards.update({
          scorecardId: editingScorecard.id,
          criteria: builtCriteria,
          recommendation,
          notes: cleanNotes,
        });
      }
      return client.hr.recruiting.scorecards.create({
        candidateId: candidate.id,
        ...(interviewerUserId ? { interviewerUserId } : {}),
        criteria: builtCriteria,
        recommendation,
        notes: cleanNotes,
      });
    },
    onMutate: () => ({
      startedOrg: getCurrentOrg(),
      wasEditing: Boolean(editingScorecard),
    }),
    onSuccess: async (_res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      setFormOpen(false);
      setEditingScorecard(null);
      toast(
        context?.wasEditing ? tCommon('toast.scorecardUpdated') : tCommon('toast.scorecardCreated'),
        'success',
      );
      await refreshHr();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(tCommon('toast.actionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const runSummary = useMutation({
    mutationFn: () =>
      client.hr.recruiting.scorecards.summary({
        candidateId: candidate.id,
        lang: locale === 'en' ? 'en' : 'vi',
        includeNotes: includeNotesForLy,
      }),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: (res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      setLySummary(res);
      toast(tCommon('toast.scorecardSummaryReady'), 'success');
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(tCommon('toast.actionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  return (
    <section className="mt-4 space-y-3 border-t border-border pt-4" data-testid="hr-scorecards-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-medium text-foreground">{t('title')}</h3>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>
        {!formOpen && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11"
            aria-expanded={formOpen}
            onClick={openNewForm}
            data-testid="hr-scorecard-new"
          >
            {t('newButton')}
          </Button>
        )}
      </div>

      {formOpen && (
        <div className="space-y-3 rounded-md bg-muted/30 p-3" data-testid="hr-scorecard-form">
          <div className="grid gap-3 sm:grid-cols-2">
            {!editingScorecard && (
              <div className="space-y-1">
                <Label htmlFor={`${uid}-interviewer`}>{t('interviewerLabel')}</Label>
                <NativeSelect
                  id={`${uid}-interviewer`}
                  className="[&_select]:min-h-11"
                  value={interviewerUserId}
                  onChange={(ev) => setInterviewerUserId(ev.target.value)}
                >
                  <NativeSelectOption value="">{tCommon('interview.defaultSelfInterviewer')}</NativeSelectOption>
                  {interviewers.map((iv) => (
                    <NativeSelectOption key={iv.userId} value={iv.userId}>
                      {iv.displayName}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            )}
            <div className="space-y-1">
              <Label htmlFor={`${uid}-rec`}>{t('recommendationLabel')}</Label>
              <NativeSelect
                id={`${uid}-rec`}
                className="[&_select]:min-h-11"
                value={recommendation}
                onChange={(ev) => setRecommendation(ev.target.value as HrScorecardRecommendation)}
                data-testid="hr-scorecard-recommendation"
              >
                {HR_SCORECARD_RECOMMENDATIONS.map((rec) => (
                  <NativeSelectOption key={rec} value={rec}>
                    {t(`recommendations.${rec}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>

          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium text-foreground">{t('criteriaTitle')}</span>
              {previewAvg && (
                <Badge variant="secondary" className="tabular-nums">
                  {t('averageBadge', { avg: f.decimal(previewAvg, 2) })}
                </Badge>
              )}
            </div>
            {rows.map((row, idx) => (
              <div key={idx} className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
                <Input
                  aria-label={`${t('criterionLabelPlaceholder')} ${idx + 1}`}
                  maxLength={120}
                  className="min-h-11 flex-1"
                  placeholder={t('criterionLabelPlaceholder')}
                  value={row.label}
                  onChange={(ev) =>
                    setRows((cur) => cur.map((it, i) => (i === idx ? { ...it, label: ev.target.value } : it)))
                  }
                  data-testid={`hr-scorecard-criterion-label-${idx}`}
                />
                <NativeSelect
                  aria-label={t('criterionScoreAria', { index: String(idx + 1) })}
                  className="w-24 [&_select]:min-h-11"
                  value={String(row.score)}
                  onChange={(ev) =>
                    setRows((cur) =>
                      cur.map((it, i) => (i === idx ? { ...it, score: Number(ev.target.value) } : it)),
                    )
                  }
                  data-testid={`hr-scorecard-criterion-score-${idx}`}
                >
                  {[5, 4, 3, 2, 1].map((n) => (
                    <NativeSelectOption key={n} value={String(n)}>
                      {n}/5
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
                {rows.length > 3 && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="min-h-11 max-md:min-w-11"
                    onClick={() => setRows((cur) => cur.filter((_, i) => i !== idx))}
                  >
                    {t('removeCriterion')}
                  </Button>
                )}
              </div>
            ))}
            {rows.length < 5 && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11"
                onClick={() => setRows((cur) => [...cur, { label: '', score: 4 }])}
              >
                {t('addCriterion')}
              </Button>
            )}
          </div>

          <div className="space-y-1">
            <Label htmlFor={`${uid}-notes`}>{t('notesLabel')}</Label>
            <Textarea
              id={`${uid}-notes`}
              rows={2}
              maxLength={2000}
              value={notes}
              onChange={(ev) => setNotes(ev.target.value)}
            />
          </div>

          {saveScorecard.error && <ErrorText>{errorMessage(saveScorecard.error)}</ErrorText>}

          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              className="min-h-11"
              disabled={!criteriaValid}
              loading={saveScorecard.isPending}
              onClick={() => saveScorecard.mutate()}
              data-testid="hr-scorecard-save"
            >
              {t('saveButton')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="min-h-11 max-md:min-w-11"
              onClick={() => {
                setFormOpen(false);
                setEditingScorecard(null);
              }}
            >
              {tCommon('cancel')}
            </Button>
          </div>
        </div>
      )}

      {scorecardsQuery.error && <ErrorText>{errorMessage(scorecardsQuery.error)}</ErrorText>}

      {scorecardsQuery.isPending ? (
        <div
          className="space-y-2 rounded-md bg-muted/30 p-3"
          aria-busy="true"
          data-testid="hr-scorecards-skeleton"
        >
          <span className="sr-only">{tIntlCommon('loading')}</span>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Skeleton className="h-4 w-32" />
              <Skeleton className="h-5 w-20 rounded-full" />
              <Skeleton className="h-5 w-16 rounded-full" />
            </div>
            <Skeleton className="h-7 w-16 rounded-md" />
          </div>
          <div className="flex flex-wrap gap-1.5">
            <Skeleton className="h-5 w-28 rounded-full" />
            <Skeleton className="h-5 w-28 rounded-full" />
            <Skeleton className="h-5 w-28 rounded-full" />
          </div>
        </div>
      ) : scorecards.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t('empty')}</p>
      ) : (
        <div className="space-y-3">
          <div className="divide-y divide-border rounded-md bg-muted/30">
            {scorecards.map((sc) => (
              <div key={sc.id} className="space-y-2 p-3 text-xs" data-testid="hr-scorecard-card">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-foreground">{sc.interviewerName ?? '-'}</span>
                    <Badge variant="outline">{t(`recommendations.${sc.recommendation}`)}</Badge>
                    {sc.averageScore && (
                      <Badge variant="secondary" className="tabular-nums">
                        {t('averageBadge', { avg: f.decimal(sc.averageScore, 2) })}
                      </Badge>
                    )}
                    <span className="text-muted-foreground">{f.dateTime(sc.updatedAt)}</span>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="min-h-11"
                    onClick={() => openEditForm(sc)}
                  >
                    {t('editButton')}
                  </Button>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {sc.criteria.map((c) => (
                    <Badge key={c.key} variant="outline" className="font-normal tabular-nums">
                      {c.label}: {c.score}/5
                    </Badge>
                  ))}
                </div>
                {sc.notes && <p className="whitespace-pre-wrap text-muted-foreground">{sc.notes}</p>}
              </div>
            ))}
          </div>

          <div
            className="space-y-3 rounded-lg border border-dashed border-proposal/70 bg-proposal/10 p-3 text-xs"
            data-testid="hr-scorecard-ly-summary"
          >
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <div className="flex items-center gap-2">
                  <h4 className="font-medium text-foreground">{t('lySummaryTitle')}</h4>
                  <Badge variant="proposal">C1</Badge>
                </div>
                <p className="mt-0.5 text-muted-foreground">{t('lySummarySubtitle')}</p>
              </div>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="min-h-11"
                loading={runSummary.isPending}
                onClick={() => runSummary.mutate()}
                data-testid="hr-scorecard-ly-run"
              >
                {t('lySummaryRun')}
              </Button>
            </div>

            <label className="flex min-h-11 cursor-pointer items-center gap-2 text-muted-foreground">
              <Checkbox
                checked={includeNotesForLy}
                onCheckedChange={(checked) => setIncludeNotesForLy(Boolean(checked))}
              />
              <span>{t('lyIncludeNotes')}</span>
            </label>

            {runSummary.error && <ErrorText>{errorMessage(runSummary.error)}</ErrorText>}

            {lySummary && (
              <div className="space-y-2 border-t border-border pt-2" data-testid="hr-scorecard-ly-result">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="outline">{t(`consensus.${lySummary.consensusSignal}`)}</Badge>
                  {lySummary.overallAverageScore && (
                    <span className="font-medium tabular-nums text-foreground">
                      {t('overallScore', {
                        avg: f.decimal(lySummary.overallAverageScore, 2),
                        count: String(lySummary.scorecardCount),
                      })}
                    </span>
                  )}
                </div>
                <p className="text-foreground">{lySummary.summary}</p>
                {lySummary.highlights.length > 0 && (
                  <div>
                    <p className="font-medium text-foreground">{t('strengths')}</p>
                    <ul className="list-inside list-disc text-muted-foreground">
                      {lySummary.highlights.map((item, i) => (
                        <li key={i}>{item}</li>
                      ))}
                    </ul>
                  </div>
                )}
                {lySummary.concerns.length > 0 && (
                  <div>
                    <p className="font-medium text-foreground">{t('concerns')}</p>
                    <ul className="list-inside list-disc text-muted-foreground">
                      {lySummary.concerns.map((item, i) => (
                        <li key={i}>{item}</li>
                      ))}
                    </ul>
                  </div>
                )}
                {lySummary.followUpQuestions.length > 0 && (
                  <div>
                    <p className="font-medium text-foreground">{t('followUps')}</p>
                    <ul className="list-inside list-disc text-muted-foreground">
                      {lySummary.followUpQuestions.map((item, i) => (
                        <li key={i}>{item}</li>
                      ))}
                    </ul>
                  </div>
                )}
                <p className="text-muted-foreground">{t('humanGateNotice')}</p>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

export function JobOffersPanel({
  candidate,
  opening,
  localToday,
  isGlobalOrg = false,
}: {
  candidate: HrCandidateView;
  opening: HrOpeningView | null;
  localToday?: string | undefined;
  isGlobalOrg?: boolean;
}) {
  const t = useTranslations('hrRecruiting.stage7f.offers');
  const tCommon = useTranslations('hrRecruiting');
  const tIntlCommon = useTranslations('common');
  const f = useFormat();
  const orgCurrency = useHrCurrency();
  const offerLocale: Locale = useLocale() === 'vi' ? 'vi' : 'en';
  const uid = useId();

  const offersQuery = useQuery(
    orpc.hr.recruiting.offers.list.queryOptions({ input: { candidateId: candidate.id } }),
  );
  const offers: readonly HrJobOfferView[] = offersQuery.data ?? [];

  const [formOpen, setFormOpen] = useState(false);
  const [editingOffer, setEditingOffer] = useState<HrJobOfferView | null>(null);
  const [jobTitle, setJobTitle] = useState('');
  const [departmentName, setDepartmentName] = useState('');
  const [contractType, setContractType] = useState<HrContractType>('indefinite');
  const [offeredBaseWage, setOfferedBaseWage] = useState('');
  const [allowancesWage, setAllowancesWage] = useState('0');
  const [probationWage, setProbationWage] = useState('');
  const [probationMonths, setProbationMonths] = useState('2');
  const [startOn, setStartOn] = useState('');
  const [expiresOn, setExpiresOn] = useState('');
  const [notes, setNotes] = useState('');
  const [pdfNotice, setPdfNotice] = useState<string | null>(null);

  const openNewOffer = () => {
    setEditingOffer(null);
    setJobTitle(opening?.title ?? candidate.openingTitle ?? '');
    setDepartmentName(opening?.departmentName ?? candidate.departmentName ?? '');
    setContractType(opening?.contractType ?? 'indefinite');
    setOfferedBaseWage(
      formatHrCanonicalForLocale(candidate.agreedWage ?? candidate.expectedWage, offerLocale, orgCurrency),
    );
    setAllowancesWage('0');
    setProbationWage('');
    setProbationMonths('2');
    setStartOn(candidate.plannedStartOn ?? localToday ?? vietnamToday());
    setExpiresOn('');
    setNotes('');
    setFormOpen(true);
  };

  const openEditOffer = (offer: HrJobOfferView) => {
    setEditingOffer(offer);
    setJobTitle(offer.jobTitle);
    setDepartmentName(offer.departmentName ?? '');
    setContractType(offer.contractType);
    setOfferedBaseWage(formatHrCanonicalForLocale(offer.offeredBaseWage, offerLocale, orgCurrency));
    setAllowancesWage(formatHrCanonicalForLocale(offer.allowancesWage, offerLocale, orgCurrency));
    setProbationWage(formatHrCanonicalForLocale(offer.probationWage, offerLocale, orgCurrency));
    setProbationMonths(offer.probationMonths !== null ? String(offer.probationMonths) : '');
    setStartOn(offer.startOn);
    setExpiresOn(offer.expiresOn ?? '');
    setNotes(offer.notes ?? '');
    setFormOpen(true);
  };

  const parsedOfferedBase = normalizeHrCurrencyInput(offeredBaseWage, orgCurrency, offerLocale, 2);
  const parsedAllowances =
    allowancesWage.trim() === ''
      ? '0'
      : normalizeHrCurrencyInput(allowancesWage, orgCurrency, offerLocale, 2);
  const parsedProbWage =
    probationWage.trim() === ''
      ? ''
      : normalizeHrCurrencyInput(probationWage, orgCurrency, offerLocale, 2);
  const baseOk = parsedOfferedBase !== '' && WAGE_RE.test(parsedOfferedBase);
  const allowOk = allowancesWage.trim() === '' || (parsedAllowances !== '' && WAGE_RE.test(parsedAllowances));
  const probWageOk = probationWage.trim() === '' || (parsedProbWage !== '' && WAGE_RE.test(parsedProbWage));
  const probMonthsNum = probationMonths.trim() === '' ? null : Number(probationMonths.trim());
  const probMonthsOk =
    probMonthsNum === null || (Number.isInteger(probMonthsNum) && probMonthsNum >= 0 && probMonthsNum <= 12);
  const canSaveOffer =
    jobTitle.trim().length > 0 &&
    startOn.trim().length === 10 &&
    baseOk &&
    allowOk &&
    probWageOk &&
    probMonthsOk;

  const totalCompPreview = computeOfferTotalPreview(parsedOfferedBase, parsedAllowances);

  const saveOffer = useMutation({
    mutationFn: () => {
      const cleanDept = departmentName.trim() || null;
      const cleanAllow = parsedAllowances || '0';
      const cleanProbWage = parsedProbWage || null;
      const cleanExpires = expiresOn.trim() || null;
      const cleanNotes = notes.trim() || null;
      if (editingOffer) {
        return client.hr.recruiting.offers.update({
          offerId: editingOffer.id,
          jobTitle: jobTitle.trim(),
          departmentName: cleanDept,
          contractType,
          offeredBaseWage: parsedOfferedBase,
          allowancesWage: cleanAllow,
          probationWage: cleanProbWage,
          probationMonths: probMonthsNum,
          startOn: startOn.trim(),
          expiresOn: cleanExpires,
          notes: cleanNotes,
        });
      }
      return client.hr.recruiting.offers.create({
        candidateId: candidate.id,
        jobTitle: jobTitle.trim(),
        departmentName: cleanDept,
        contractType,
        offeredBaseWage: parsedOfferedBase,
        allowancesWage: cleanAllow,
        probationWage: cleanProbWage,
        probationMonths: probMonthsNum,
        startOn: startOn.trim(),
        expiresOn: cleanExpires,
        notes: cleanNotes,
      });
    },
    onMutate: () => ({
      startedOrg: getCurrentOrg(),
      wasEditing: Boolean(editingOffer),
    }),
    onSuccess: async (_res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      setFormOpen(false);
      setEditingOffer(null);
      toast(
        context?.wasEditing ? tCommon('toast.offerUpdated') : tCommon('toast.offerCreated'),
        'success',
      );
      await refreshHr();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(tCommon('toast.actionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const approveOffer = useMutation({
    mutationFn: (offerId: string) => client.hr.recruiting.offers.approve({ offerId }),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, _offerId, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(tCommon('toast.offerApproved'), 'success');
      await refreshHr();
    },
    onError: (err, _offerId, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(tCommon('toast.actionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const markStatus = useMutation({
    mutationFn: (args: { offerId: string; status: HrJobOfferTransitionStatus }) =>
      client.hr.recruiting.offers.markStatus(args),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(tCommon('toast.offerStatusUpdated'), 'success');
      await refreshHr();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(tCommon('toast.actionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const downloadPdf = useMutation({
    onMutate: () => {
      setPdfNotice(null);
      return { startedOrg: getCurrentOrg() };
    },
    mutationFn: (offerId: string) => client.hr.recruiting.offers.pdf({ offerId, includeSignTags: true }),
    onSuccess: (res, _offerId, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      triggerBase64Download(res.pdfBase64, res.filename, res.contentType);
      setPdfNotice(res.filename);
      toast(t('pdfDownloaded', { filename: res.filename }), 'success');
    },
    onError: (err, _offerId, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(tCommon('toast.actionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const statusBusy = approveOffer.isPending || markStatus.isPending;

  return (
    <section className="mt-4 space-y-3 border-t border-border pt-4" data-testid="hr-offers-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-medium text-foreground">{t('title')}</h3>
          <p className="text-xs text-muted-foreground">{t(isGlobalOrg ? 'subtitleGlobal' : 'subtitle')}</p>
        </div>
        {!formOpen && candidate.stage !== 'rejected' && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11"
            aria-expanded={formOpen}
            onClick={openNewOffer}
            data-testid="hr-offer-new"
          >
            {t('newButton')}
          </Button>
        )}
      </div>

      <Alert className="text-xs">{t('manualSendNotice')}</Alert>

      {formOpen && (
        <div className="space-y-3 rounded-md bg-muted/30 p-3" data-testid="hr-offer-form">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <div className="space-y-1">
              <Label htmlFor={`${uid}-title`}>{t('jobTitleLabel')}</Label>
              <Input
                id={`${uid}-title`}
                maxLength={160}
                className="min-h-11"
                value={jobTitle}
                onChange={(ev) => setJobTitle(ev.target.value)}
                data-testid="hr-offer-job-title"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${uid}-dept`}>{t('departmentLabel')}</Label>
              <Input
                id={`${uid}-dept`}
                maxLength={120}
                className="min-h-11"
                value={departmentName}
                onChange={(ev) => setDepartmentName(ev.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${uid}-ct`}>{t('contractTypeLabel')}</Label>
              <NativeSelect
                id={`${uid}-ct`}
                className="[&_select]:min-h-11"
                value={contractType}
                onChange={(ev) => setContractType(ev.target.value as HrContractType)}
              >
                {HR_CONTRACT_TYPES.map((ct) => (
                  <NativeSelectOption key={ct} value={ct}>
                    {tCommon(`contracts.${ct}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${uid}-base`}>{t('offeredBaseWageLabel', { currency: orgCurrency })}</Label>
              <Input
                id={`${uid}-base`}
                inputMode="decimal"
                className="min-h-11"
                value={offeredBaseWage}
                onChange={(ev) => setOfferedBaseWage(sanitizeHrMoneyInput(ev.target.value))}
                data-testid="hr-offer-base-wage"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${uid}-allow`}>{t('allowancesWageLabel', { currency: orgCurrency })}</Label>
              <Input
                id={`${uid}-allow`}
                inputMode="decimal"
                className="min-h-11"
                value={allowancesWage}
                onChange={(ev) => setAllowancesWage(sanitizeHrMoneyInput(ev.target.value))}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${uid}-prob-wage`}>{t('probationWageLabel', { currency: orgCurrency })}</Label>
              <Input
                id={`${uid}-prob-wage`}
                inputMode="decimal"
                className="min-h-11"
                value={probationWage}
                onChange={(ev) => setProbationWage(sanitizeHrMoneyInput(ev.target.value))}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${uid}-prob-months`}>{t('probationMonthsLabel')}</Label>
              <Input
                id={`${uid}-prob-months`}
                inputMode="numeric"
                className="min-h-11"
                value={probationMonths}
                onChange={(ev) => setProbationMonths(ev.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${uid}-start`}>{t('startOnLabel')}</Label>
              <Input
                id={`${uid}-start`}
                type="date"
                className="min-h-11"
                value={startOn}
                onChange={(ev) => setStartOn(ev.target.value)}
                data-testid="hr-offer-start-on"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${uid}-expires`}>{t('expiresOnLabel')}</Label>
              <Input
                id={`${uid}-expires`}
                type="date"
                className="min-h-11"
                value={expiresOn}
                onChange={(ev) => setExpiresOn(ev.target.value)}
              />
            </div>
            <div className="space-y-1 sm:col-span-2 lg:col-span-3">
              <Label htmlFor={`${uid}-offer-notes`}>{t('notesLabel')}</Label>
              <Textarea
                id={`${uid}-offer-notes`}
                rows={2}
                maxLength={2000}
                value={notes}
                onChange={(ev) => setNotes(ev.target.value)}
              />
            </div>
          </div>

          {totalCompPreview && (
            <p className="text-xs font-medium tabular-nums text-foreground">
              {t('totalCompLabel', { amount: f.money(totalCompPreview) })}
            </p>
          )}

          {saveOffer.error && <ErrorText>{errorMessage(saveOffer.error)}</ErrorText>}

          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              className="min-h-11"
              disabled={!canSaveOffer}
              loading={saveOffer.isPending}
              onClick={() => saveOffer.mutate()}
              data-testid="hr-offer-save"
            >
              {t('saveDraftButton')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="min-h-11 max-md:min-w-11"
              onClick={() => {
                setFormOpen(false);
                setEditingOffer(null);
              }}
            >
              {tCommon('cancel')}
            </Button>
          </div>
        </div>
      )}

      {(approveOffer.error || markStatus.error || downloadPdf.error) && (
        <ErrorText>{errorMessage(approveOffer.error ?? markStatus.error ?? downloadPdf.error)}</ErrorText>
      )}
      {pdfNotice && (
        <div data-testid="hr-offer-pdf-notice">
          <Notice>{t('pdfDownloaded', { filename: pdfNotice })}</Notice>
        </div>
      )}

      {offersQuery.error && <ErrorText>{errorMessage(offersQuery.error)}</ErrorText>}

      {offersQuery.isPending ? (
        <div
          className="space-y-2 rounded-md bg-muted/30 p-3"
          aria-busy="true"
          data-testid="hr-offers-skeleton"
        >
          <span className="sr-only">{tIntlCommon('loading')}</span>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <Skeleton className="h-4 w-28" />
              <Skeleton className="h-4 w-36" />
              <Skeleton className="h-5 w-20 rounded-full" />
            </div>
            <Skeleton className="h-4 w-32" />
          </div>
          <Skeleton className="h-3.5 w-52 max-w-full" />
          <div className="flex flex-wrap gap-2 pt-1">
            <Skeleton className="h-8 w-28 rounded-md" />
            <Skeleton className="h-8 w-28 rounded-md" />
          </div>
        </div>
      ) : offers.length === 0 ? (
        <p className="text-xs text-muted-foreground">{t('empty')}</p>
      ) : (
        <div className="divide-y divide-border rounded-md bg-muted/30">
          {offers.map((offer) => (
            <div key={offer.id} className="space-y-2 p-3 text-xs" data-testid="hr-offer-card">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono font-medium text-foreground">{offer.offerNumber}</span>
                  <span className="font-medium text-foreground">{offer.jobTitle}</span>
                  <Badge variant={offer.status === 'accepted' ? 'default' : 'outline'}>
                    {t(`statuses.${offer.status}`)}
                  </Badge>
                </div>
                <span className="font-medium tabular-nums text-foreground">
                  {t('totalCompLabel', { amount: f.money(offer.totalMonthlyCompensation) })}
                </span>
              </div>
              <p className="text-muted-foreground">
                {t('startOnLabel')}: {f.date(offer.startOn)}
                {offer.expiresOn ? ` · ${t('expiresOnLabel')}: ${f.date(offer.expiresOn)}` : ''}
              </p>
              <div className="flex flex-wrap gap-2 pt-1">
                {offer.status !== 'draft' && offer.status !== 'voided' && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11"
                    loading={downloadPdf.isPending && downloadPdf.variables === offer.id}
                    disabled={downloadPdf.isPending}
                    onClick={() => downloadPdf.mutate(offer.id)}
                    data-testid={`hr-offer-pdf-${offer.id}`}
                  >
                    {t('downloadPdfButton')}
                  </Button>
                )}
                {offer.status === 'draft' && (
                  <>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="min-h-11"
                      disabled={statusBusy}
                      onClick={() => openEditOffer(offer)}
                    >
                      {t('editButton')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      className="min-h-11"
                      loading={approveOffer.isPending && approveOffer.variables === offer.id}
                      disabled={statusBusy}
                      onClick={() => approveOffer.mutate(offer.id)}
                      data-testid={`hr-offer-approve-${offer.id}`}
                    >
                      {t('approveButton')}
                    </Button>
                  </>
                )}
                {offer.status === 'approved' && (
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    className="min-h-11"
                    loading={
                      markStatus.isPending &&
                      markStatus.variables?.offerId === offer.id &&
                      markStatus.variables?.status === 'sent'
                    }
                    disabled={statusBusy}
                    onClick={() => markStatus.mutate({ offerId: offer.id, status: 'sent' })}
                    data-testid={`hr-offer-send-${offer.id}`}
                  >
                    {t('markSentButton')}
                  </Button>
                )}
                {(offer.status === 'approved' || offer.status === 'sent') && (
                  <>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="min-h-11"
                      loading={
                        markStatus.isPending &&
                        markStatus.variables?.offerId === offer.id &&
                        markStatus.variables?.status === 'accepted'
                      }
                      disabled={statusBusy}
                      onClick={() => markStatus.mutate({ offerId: offer.id, status: 'accepted' })}
                    >
                      {t('markAcceptedButton')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="min-h-11"
                      loading={
                        markStatus.isPending &&
                        markStatus.variables?.offerId === offer.id &&
                        markStatus.variables?.status === 'declined'
                      }
                      disabled={statusBusy}
                      onClick={() => markStatus.mutate({ offerId: offer.id, status: 'declined' })}
                    >
                      {t('markDeclinedButton')}
                    </Button>
                  </>
                )}
                {(offer.status === 'draft' || offer.status === 'approved' || offer.status === 'sent') && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="min-h-11"
                    loading={
                      markStatus.isPending &&
                      markStatus.variables?.offerId === offer.id &&
                      markStatus.variables?.status === 'voided'
                    }
                    disabled={statusBusy}
                    onClick={() => markStatus.mutate({ offerId: offer.id, status: 'voided' })}
                  >
                    {t('markVoidedButton')}
                  </Button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
