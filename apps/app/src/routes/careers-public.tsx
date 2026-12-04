// SPDX-License-Identifier: AGPL-3.0-only
// Opt-in public careers portal (/careers/$orgSlug, #5383, Stage 7F, ADR-0053, #203):
// - Zero CAPTCHA (#203)
// - Mobile-first layout with >= 44px (min-h-11) interactive touch targets
// - Mandatory Vietnam PDPL (91/2025/QH15) personal-data consent checkbox
// - Optional PDF/DOCX CV upload (<= 10 MB) and optional internal employee referral UUID.
import {
  HR_CAREERS_SLUG_PATTERN,
  HR_CV_MAX_BYTES,
  type HrPublicCareersApplyResult,
  type HrPublicCareersOpeningView,
  type HrPublicCareersView,
} from '@ludy/kernel-contract';
import { useParams } from '@tanstack/react-router';
import { useCallback, useEffect, useId, useMemo, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { Textarea } from '@ludy/ui/components/textarea';
import { Empty, ErrorText, ListSkeleton, Logo } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { translatorFor } from '../i18n/runtime.ts';
import { useLocale } from 'use-intl';
import type { Locale } from '../i18n/locale.ts';
import { apiUrl } from '../lib/api-base.ts';
import { kernelErrorMessage } from '../lib/kernel-errors.ts';
import { useScreenTitle } from '../lib/screen-title.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WAGE_RE = /^\d{1,16}(\.\d{1,2})?$/;

export function readInitialReferrerFromSearch(search?: string): string {
  const raw = search ?? (typeof window !== 'undefined' ? window.location.search : '');
  const ref = new URLSearchParams(raw).get('ref')?.trim() ?? '';
  return UUID_RE.test(ref) ? ref : '';
}

export function formatSalaryBandLabel(
  opening: Pick<HrPublicCareersOpeningView, 'budgetMinWage' | 'budgetMaxWage'>,
  formatMoney: (amount: string) => string,
  labels: {
    negotiable: string;
    band: (min: string, max: string) => string;
    from: (min: string) => string;
    upTo: (max: string) => string;
  },
): string {
  if (opening.budgetMinWage && opening.budgetMaxWage) {
    return labels.band(formatMoney(opening.budgetMinWage), formatMoney(opening.budgetMaxWage));
  }
  if (opening.budgetMinWage) {
    return labels.from(formatMoney(opening.budgetMinWage));
  }
  if (opening.budgetMaxWage) {
    return labels.upTo(formatMoney(opening.budgetMaxWage));
  }
  return labels.negotiable;
}

export function PublicCareersPage({ orgSlug: propOrgSlug }: { orgSlug?: string | undefined } = {}) {
  const t = useTranslations('careersPublic');
  const locale = useLocale() as Locale;
  const f = useFormat();
  const params = useParams({ strict: false }) as { orgSlug?: string };
  const orgSlug = (propOrgSlug ?? params.orgSlug ?? '').trim().toLowerCase();

  const [view, setView] = useState<HrPublicCareersView | null>(null);
  const [loading, setLoading] = useState(true);
  const [notFoundState, setNotFoundState] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedOpeningId, setSelectedOpeningId] = useState<string>('');
  // The page's name in the tab and for a screen reader (WCAG 2.4.2, DESIGN.md 7, #6230): the same words as the heading, in each state.
  const heading = view ? view.orgName : notFoundState ? t('notFoundTitle') : t('badge');
  useScreenTitle(heading);

  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [yearsExperience, setYearsExperience] = useState('');
  const [skillsText, setSkillsText] = useState('');
  const [expectedWage, setExpectedWage] = useState('');
  const [referrerEmployeeId, setReferrerEmployeeId] = useState(() => readInitialReferrerFromSearch());
  const [notes, setNotes] = useState('');
  const [cvFile, setCvFile] = useState<File | null>(null);
  const [pdplConsent, setPdplConsent] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState<HrPublicCareersApplyResult | null>(null);

  const formUid = useId();

  const loadPortal = useCallback(async () => {
    if (!orgSlug || !HR_CAREERS_SLUG_PATTERN.test(orgSlug)) {
      setNotFoundState(true);
      setLoading(false);
      return;
    }
    setLoading(true);
    setNotFoundState(false);
    setLoadError(null);
    try {
      const res = await fetch(apiUrl(`/api/hr/careers/${encodeURIComponent(orgSlug)}`), {
        method: 'GET',
        headers: { accept: 'application/json' },
      });
      if (res.status === 404) {
        setNotFoundState(true);
        setView(null);
        return;
      }
      if (!res.ok) {
        const errJson = (await res.json().catch(() => null)) as { code?: string; message?: string } | null;
        const msg =
          (errJson?.code &&
            kernelErrorMessage(errJson.code, null, translatorFor(locale), { server: errJson.message ?? null })) ||
          errJson?.message ||
          'Request failed';
        setLoadError(msg);
        return;
      }
      const data = (await res.json()) as HrPublicCareersView;
      setView(data);
      if (data.openings[0]) {
        setSelectedOpeningId((cur) => (cur && data.openings.some((o) => o.id === cur) ? cur : data.openings[0]!.id));
      }
    } catch {
      setLoadError('Network error');
    } finally {
      setLoading(false);
    }
  }, [locale, orgSlug]);

  useEffect(() => {
    void loadPortal();
  }, [loadPortal]);

  const selectedOpening = useMemo(
    () => view?.openings.find((o) => o.id === selectedOpeningId) ?? view?.openings[0] ?? null,
    [selectedOpeningId, view],
  );

  const wageOk = expectedWage.trim() === '' || WAGE_RE.test(expectedWage.trim());
  const yearsNum = yearsExperience.trim() === '' ? undefined : Number(yearsExperience.trim());
  const yearsOk = yearsNum === undefined || (Number.isInteger(yearsNum) && yearsNum >= 0 && yearsNum <= 80);
  const referrerOk = referrerEmployeeId.trim() === '' || UUID_RE.test(referrerEmployeeId.trim());
  const cvOk = !cvFile || (cvFile.size > 0 && cvFile.size <= HR_CV_MAX_BYTES);
  const canSubmit =
    Boolean(selectedOpening) &&
    displayName.trim().length > 0 &&
    email.trim().includes('@') &&
    wageOk &&
    yearsOk &&
    referrerOk &&
    cvOk &&
    pdplConsent &&
    !submitting;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedOpening || !canSubmit) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const matchedSkills = skillsText
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 30);

      const payload = {
        displayName: displayName.trim(),
        email: email.trim(),
        ...(phone.trim() ? { phone: phone.trim() } : {}),
        ...(yearsNum !== undefined ? { yearsExperience: yearsNum } : {}),
        ...(matchedSkills.length > 0 ? { matchedSkills } : {}),
        ...(expectedWage.trim() ? { expectedWage: expectedWage.trim() } : {}),
        ...(notes.trim() ? { notes: notes.trim() } : {}),
        ...(referrerEmployeeId.trim() ? { referredByEmployeeId: referrerEmployeeId.trim() } : {}),
        pdplConsent: true as const,
      };

      const endpoint = apiUrl(
        `/api/hr/careers/${encodeURIComponent(orgSlug)}/${encodeURIComponent(selectedOpening.id)}/apply`,
      );

      let res: Response;
      if (cvFile) {
        const form = new FormData();
        form.set('payload', JSON.stringify(payload));
        form.set('cv', cvFile);
        res = await fetch(endpoint, { method: 'POST', body: form });
      } else {
        res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(payload),
        });
      }

      if (res.status === 404) {
        setNotFoundState(true);
        return;
      }

      const raw = (await res.json().catch(() => null)) as
        | (HrPublicCareersApplyResult & { code?: string; message?: string })
        | null;
      if (!res.ok || !raw || !('candidateId' in raw)) {
        const msg =
          (raw?.code &&
            kernelErrorMessage(raw.code, null, translatorFor(locale), { server: raw.message ?? null })) ||
          raw?.message ||
          'Submission failed';
        setSubmitError(msg);
        return;
      }

      setSubmitted(raw);
      setCvFile(null);
      setNotes('');
    } catch {
      setSubmitError('Network error');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="min-h-screen bg-background px-4 py-8 text-foreground sm:px-6 lg:px-8" data-testid="public-careers-page">
      <div className="mx-auto max-w-5xl space-y-6">
        <header className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-4">
          <div className="flex items-center gap-3">
            <Logo />
            <div>
              <Badge variant="secondary">{t('badge')}</Badge>
              <h1 className="mt-1 text-xl font-semibold text-foreground sm:text-2xl">
                {heading}
              </h1>
            </div>
          </div>
          {view && (
            <Badge variant="outline" className="text-xs">
              {t('openPositionsCount', { count: String(view.openings.length) })}
            </Badge>
          )}
        </header>

        {loading ? (
          <div aria-busy="true" aria-label={t('loading')}>
            <ListSkeleton rows={4} />
          </div>
        ) : notFoundState ? (
          <Card className="p-6" data-testid="public-careers-not-found">
            <Empty title={t('notFoundTitle')} hint={t('notFoundBody')} />
          </Card>
        ) : loadError ? (
          <Card className="p-6">
            <ErrorText>{loadError}</ErrorText>
          </Card>
        ) : view ? (
          <>
            <p className="text-sm text-muted-foreground">{t('subtitle')}</p>

            <div className="grid gap-6 lg:grid-cols-12">
              <section className="space-y-3 lg:col-span-5" aria-label={t('badge')}>
                {view.openings.map((op) => {
                  const active = op.id === selectedOpening?.id;
                  const salaryText = formatSalaryBandLabel(op, (amt) => f.money(amt, 'VND'), {
                    negotiable: t('salaryNegotiable'),
                    band: (min, max) => t('salaryBand', { min, max }),
                    from: (min) => t('salaryFrom', { min }),
                    upTo: (max) => t('salaryUpTo', { max }),
                  });
                  return (
                    <Card
                      key={op.id}
                      className={`block p-4 transition-colors ${active ? 'border-primary bg-muted/40' : ''}`}
                      data-testid="public-careers-opening-card"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <h2 className="text-base font-semibold text-foreground">{op.title}</h2>
                          <p className="mt-0.5 text-xs text-muted-foreground">
                            {op.departmentName ? `${op.departmentName} · ` : ''}
                            {op.workLocation ?? t('workLocationFallback')}
                          </p>
                        </div>
                        <Badge variant="outline">{t(`contracts.${op.contractType}`)}</Badge>
                      </div>
                      <p className="mt-2 text-xs font-medium tabular-nums text-foreground">{salaryText}</p>
                      {op.requiredSkills.length > 0 && (
                        <div className="mt-2 flex flex-wrap gap-1">
                          {op.requiredSkills.map((sk) => (
                            <Badge key={sk} variant="secondary" className="text-xs">
                              {sk}
                            </Badge>
                          ))}
                        </div>
                      )}
                      <div className="mt-3">
                        <Button
                          type="button"
                          variant={active ? 'default' : 'outline'}
                          className="min-h-11 w-full sm:w-auto"
                          onClick={() => {
                            setSelectedOpeningId(op.id);
                            setSubmitted(null);
                            setSubmitError(null);
                          }}
                          data-testid={`public-careers-select-${op.id}`}
                        >
                          {t('applyAction')}
                        </Button>
                      </div>
                    </Card>
                  );
                })}
              </section>

              <section className="lg:col-span-7">
                {selectedOpening && (
                  <Card className="block space-y-5 p-5 sm:p-6" data-testid="public-careers-apply-panel">
                    <div>
                      <h2 className="text-lg font-semibold text-foreground">
                        {t('selectedRoleHeading', { title: selectedOpening.title })}
                      </h2>
                      <p className="mt-1 text-xs text-muted-foreground">
                        {selectedOpening.departmentName ? `${selectedOpening.departmentName} · ` : ''}
                        {selectedOpening.workLocation ?? t('workLocationFallback')} ·{' '}
                        {t(`contracts.${selectedOpening.contractType}`)}
                      </p>
                    </div>

                    {selectedOpening.publicDescription && (
                      <div className="space-y-1 rounded-md bg-muted/40 p-3 text-sm">
                        <h3 className="text-xs font-semibold text-muted-foreground">
                          {t('descriptionHeading')}
                        </h3>
                        <p className="whitespace-pre-wrap text-foreground">{selectedOpening.publicDescription}</p>
                      </div>
                    )}

                    {selectedOpening.requiredSkills.length > 0 && (
                      <div className="space-y-1">
                        <h3 className="text-xs font-semibold text-muted-foreground">
                          {t('skillsHeading')}
                        </h3>
                        <div className="flex flex-wrap gap-1.5">
                          {selectedOpening.requiredSkills.map((sk) => (
                            <Badge key={sk} variant="outline">
                              {sk}
                            </Badge>
                          ))}
                        </div>
                      </div>
                    )}

                    {submitted ? (
                      <Alert data-testid="public-careers-submitted">
                        <AlertTitle>{t('submittedTitle')}</AlertTitle>
                        <AlertDescription className="mt-2 space-y-3">
                          <p>{t('submittedBody', { org: view.orgName })}</p>
                          <Button
                            type="button"
                            variant="outline"
                            className="min-h-11"
                            onClick={() => setSubmitted(null)}
                          >
                            {t('applyAnotherButton')}
                          </Button>
                        </AlertDescription>
                      </Alert>
                    ) : (
                      <form className="space-y-4" onSubmit={(ev) => void handleSubmit(ev)} noValidate>
                        <div className="grid gap-4 sm:grid-cols-2">
                          <div className="space-y-1.5">
                            <Label htmlFor={`${formUid}-name`}>{t('fullNameLabel')}</Label>
                            <Input
                              id={`${formUid}-name`}
                              required
                              maxLength={200}
                              className="min-h-11"
                              value={displayName}
                              onChange={(ev) => setDisplayName(ev.target.value)}
                              data-testid="public-careers-name"
                            />
                          </div>
                          <div className="space-y-1.5">
                            <Label htmlFor={`${formUid}-email`}>{t('emailLabel')}</Label>
                            <Input
                              id={`${formUid}-email`}
                              type="email"
                              required
                              maxLength={320}
                              className="min-h-11"
                              value={email}
                              onChange={(ev) => setEmail(ev.target.value)}
                              data-testid="public-careers-email"
                            />
                          </div>
                          <div className="space-y-1.5">
                            <Label htmlFor={`${formUid}-phone`}>{t('phoneLabel')}</Label>
                            <Input
                              id={`${formUid}-phone`}
                              type="tel"
                              maxLength={40}
                              className="min-h-11"
                              value={phone}
                              onChange={(ev) => setPhone(ev.target.value)}
                            />
                          </div>
                          <div className="space-y-1.5">
                            <Label htmlFor={`${formUid}-exp`}>{t('yearsExpLabel')}</Label>
                            <Input
                              id={`${formUid}-exp`}
                              inputMode="numeric"
                              className="min-h-11"
                              value={yearsExperience}
                              onChange={(ev) => setYearsExperience(ev.target.value)}
                            />
                          </div>
                          <div className="space-y-1.5">
                            <Label htmlFor={`${formUid}-wage`}>{t('expectedWageLabel')}</Label>
                            <Input
                              id={`${formUid}-wage`}
                              inputMode="numeric"
                              className="min-h-11"
                              value={expectedWage}
                              onChange={(ev) => setExpectedWage(ev.target.value)}
                            />
                          </div>
                          <div className="space-y-1.5">
                            <Label htmlFor={`${formUid}-ref`}>{t('referrerIdLabel')}</Label>
                            <Input
                              id={`${formUid}-ref`}
                              maxLength={64}
                              className="min-h-11"
                              value={referrerEmployeeId}
                              onChange={(ev) => setReferrerEmployeeId(ev.target.value)}
                              data-testid="public-careers-referrer"
                            />
                          </div>
                          <div className="space-y-1.5 sm:col-span-2">
                            <Label htmlFor={`${formUid}-skills`}>{t('skillsInputLabel')}</Label>
                            <Input
                              id={`${formUid}-skills`}
                              className="min-h-11"
                              value={skillsText}
                              onChange={(ev) => setSkillsText(ev.target.value)}
                            />
                          </div>
                          <div className="space-y-1.5 sm:col-span-2">
                            <Label htmlFor={`${formUid}-cv`}>{t('cvFileLabel')}</Label>
                            <Input
                              id={`${formUid}-cv`}
                              type="file"
                              accept=".pdf,.docx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                              className="min-h-11 py-2"
                              onChange={(ev) => setCvFile(ev.target.files?.[0] ?? null)}
                              data-testid="public-careers-cv"
                            />
                          </div>
                          <div className="space-y-1.5 sm:col-span-2">
                            <Label htmlFor={`${formUid}-notes`}>{t('notesLabel')}</Label>
                            <Textarea
                              id={`${formUid}-notes`}
                              rows={3}
                              maxLength={2000}
                              value={notes}
                              onChange={(ev) => setNotes(ev.target.value)}
                            />
                          </div>
                        </div>

                        <label
                          htmlFor={`${formUid}-pdpl`}
                          className="flex min-h-11 cursor-pointer items-start gap-3 rounded-md border border-border bg-muted/30 p-3 text-xs leading-relaxed text-foreground"
                        >
                          <input
                            id={`${formUid}-pdpl`}
                            type="checkbox"
                            className="mt-0.5 size-5 shrink-0 accent-primary"
                            checked={pdplConsent}
                            onChange={(ev) => setPdplConsent(ev.target.checked)}
                            data-testid="public-careers-pdpl"
                          />
                          <span>{t('pdplConsentLabel')}</span>
                        </label>

                        {submitError && (
                          <div role="alert">
                            <ErrorText>{submitError}</ErrorText>
                          </div>
                        )}

                        <Button
                          type="submit"
                          className="min-h-11 w-full sm:w-auto"
                          disabled={!canSubmit}
                          loading={submitting}
                          data-testid="public-careers-submit"
                        >
                          {submitting ? t('submitting') : t('submitButton')}
                        </Button>
                      </form>
                    )}
                  </Card>
                )}
              </section>
            </div>
          </>
        ) : null}
      </div>
    </main>
  );
}
