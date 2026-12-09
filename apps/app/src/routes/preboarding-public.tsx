// SPDX-License-Identifier: AGPL-3.0-only
// Public Pre-boarding Portal (`/-/preboard#<token>`, #7795 Stage 17B S17-2):
// - Capability token is read ONLY from window.location.hash and cleared immediately from history.replaceState.
// - Zero query-string tokens, zero CAPTCHA, zero login required.
// - Explicit PDPL consent checkbox + 0-LLM ID OCR draft autofill + mobile-first 375px layout (>= 44px touch targets).
import {
  HR_PREBOARDING_PDPL_NOTICE_VERSION,
  HR_PREBOARDING_TOKEN_PATTERN,
  HR_RELATIONS,
  type HrIdOcrAutofillInput,
  type HrIdOcrAutofillResult,
  type HrIdOcrProposalDraftContract,
  type HrPreboardingDependentInput,
  type HrPublicPreboardingSubmitResult,
  type HrPublicPreboardingView,
  type HrRelation,
} from '@ludy/kernel-contract';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { BankSelect } from '../components/bank-select.tsx';
import { HrIdOcrAutofill } from '../components/hr-id-ocr-autofill.tsx';
import { Empty, ErrorText, ListSkeleton, Logo } from '../components/ui.tsx';
import type { Locale } from '../i18n/locale.ts';
import { translatorFor } from '../i18n/runtime.ts';
import { apiUrl } from '../lib/api-base.ts';
import { kernelErrorMessage } from '../lib/kernel-errors.ts';
import { useScreenTitle } from '../lib/screen-title.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

function readPreboardingTokenFromHash(): string | null {
  if (typeof window === 'undefined') return null;
  const raw = window.location.hash.startsWith('#') ? window.location.hash.slice(1).trim() : window.location.hash.trim();
  return HR_PREBOARDING_TOKEN_PATTERN.test(raw) ? raw : null;
}

class PreboardingFetchError extends Error {
  status: number;
  code: string | null;
  constructor(status: number, code: string | null, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function parseError(res: Response, locale: Locale): Promise<PreboardingFetchError> {
  const errJson = (await res.json().catch(() => null)) as { code?: string; message?: string } | null;
  const msg =
    (errJson?.code &&
      kernelErrorMessage(errJson.code, null, translatorFor(locale), { server: errJson.message ?? null })) ||
    errJson?.message ||
    'Request failed';
  return new PreboardingFetchError(res.status, errJson?.code ?? null, msg);
}

async function fetchPreboardingView(token: string, locale: Locale): Promise<HrPublicPreboardingView | null> {
  const res = await fetch(apiUrl('/api/hr/preboarding/view'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ token }),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw await parseError(res, locale);
  return (await res.json()) as HrPublicPreboardingView;
}

async function runPublicOcrRequest(token: string, input: HrIdOcrAutofillInput, locale: Locale): Promise<HrIdOcrAutofillResult> {
  const res = await fetch(apiUrl('/api/hr/preboarding/ocr-id'), {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ token, ...input }),
  });
  if (!res.ok) throw await parseError(res, locale);
  return (await res.json()) as HrIdOcrAutofillResult;
}

function formatExpiry(iso: string, locale: Locale): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  try {
    return new Intl.DateTimeFormat(locale === 'vi' ? 'vi-VN' : 'en-US', {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(ms));
  } catch {
    return iso;
  }
}

export function PreboardingPublicPage({ initialToken }: { initialToken?: string | null } = {}) {
  const t = useTranslations('preboardingPublic');

  const [token, setToken] = useState<string | null>(() => initialToken ?? readPreboardingTokenFromHash());

  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (window.location.hash) {
      const nextFromHash = readPreboardingTokenFromHash();
      if (nextFromHash && nextFromHash !== token) {
        setToken(nextFromHash);
      }
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
    }
    const onHashChange = () => {
      const nextToken = readPreboardingTokenFromHash();
      if (nextToken) {
        setToken(nextToken);
        window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
      }
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, [token]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const meta = document.createElement('meta');
    meta.name = 'robots';
    meta.content = 'noindex, nofollow';
    document.head.appendChild(meta);
    return () => {
      meta.remove();
    };
  }, []);

  useScreenTitle(token === null ? t('title') : null);

  if (token === null) {
    return (
      <main className="mx-auto max-w-xl px-4 py-10">
        <div className="mb-6 flex items-center gap-2">
          <Logo />
          <Badge variant="outline">{t('badge')}</Badge>
        </div>
        <Card className="p-6" data-testid="preboarding-public-invalid">
          <Empty title={t('invalidTitle')} hint={t('invalidBody')} />
        </Card>
      </main>
    );
  }

  return <PreboardingPublicSession key={token} token={token} />;
}

function PreboardingPublicSession({ token }: { token: string }) {
  const t = useTranslations('preboardingPublic');
  const tRel = useTranslations('hrEmployees');
  const locale = useLocale() as Locale;
  const formIdPrefix = useId();

  const viewQuery = useQuery({
    queryKey: ['public-preboarding-view', token],
    queryFn: () => fetchPreboardingView(token, locale),
    retry: false,
    staleTime: 60_000,
  });

  const data = viewQuery.data ?? null;
  const pageTitle = data ? `${t('title')} - ${data.orgName}` : t('title');
  useScreenTitle(pageTitle);

  const [displayName, setDisplayName] = useState('');
  const [prefilledNameDone, setPrefilledNameDone] = useState(false);
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [birthDate, setBirthDate] = useState('');
  const [address, setAddress] = useState('');
  const [nationalId, setNationalId] = useState('');
  const [taxCode, setTaxCode] = useState('');
  const [insuranceNumber, setInsuranceNumber] = useState('');
  const [bankCode, setBankCode] = useState('');
  const [bankAccount, setBankAccount] = useState('');
  const [dependents, setDependents] = useState<Array<{ fullName: string; relationship: HrRelation; birthDate: string }>>([]);
  const [pdplConsentAccepted, setPdplConsentAccepted] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState<HrPublicPreboardingSubmitResult | null>(null);

  useEffect(() => {
    if (data?.displayName && !prefilledNameDone && !displayName) {
      setDisplayName(data.displayName);
      setPrefilledNameDone(true);
    }
  }, [data?.displayName, displayName, prefilledNameDone]);

  const submitMutation = useMutation({
    mutationFn: async () => {
      const cleanedDependents: HrPreboardingDependentInput[] = dependents
        .filter((d) => d.fullName.trim().length > 0)
        .map((d) => ({
          fullName: d.fullName.trim(),
          relationship: d.relationship,
          ...(d.birthDate.trim() ? { birthDate: d.birthDate.trim() } : {}),
        }));

      const payload = {
        token,
        pdplConsentAccepted,
        pdplNoticeVersion: HR_PREBOARDING_PDPL_NOTICE_VERSION,
        displayName: displayName.trim(),
        ...(email.trim() ? { email: email.trim() } : {}),
        ...(phone.trim() ? { phone: phone.trim() } : {}),
        ...(address.trim() ? { address: address.trim() } : {}),
        ...(birthDate.trim() ? { birthDate: birthDate.trim() } : {}),
        ...(nationalId.trim() ? { nationalId: nationalId.trim() } : {}),
        ...(taxCode.trim() ? { taxCode: taxCode.trim() } : {}),
        ...(insuranceNumber.trim() ? { insuranceNumber: insuranceNumber.trim() } : {}),
        ...(bankCode.trim() && bankAccount.trim()
          ? { bankCode: bankCode.trim(), bankAccount: bankAccount.trim() }
          : {}),
        ...(cleanedDependents.length > 0 ? { dependents: cleanedDependents } : {}),
      };

      const res = await fetch(apiUrl('/api/hr/preboarding/submit'), {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) throw await parseError(res, locale);
      return (await res.json()) as HrPublicPreboardingSubmitResult;
    },
    onSuccess: (res) => {
      setFormError(null);
      setNationalId('');
      setTaxCode('');
      setInsuranceNumber('');
      setBankAccount('');
      setSubmitted(res);
    },
    onError: (err) => {
      setFormError(err instanceof Error ? err.message : t('submitFailed'));
    },
  });

  const handleApplyOcrDraft = (draft: HrIdOcrProposalDraftContract) => {
    if (draft.displayName && !displayName.trim()) setDisplayName(draft.displayName);
    if (draft.idNumber) setNationalId(draft.idNumber);
    if (draft.birthDate) setBirthDate(draft.birthDate);
    if (draft.address) setAddress(draft.address);
    if (draft.socialInsuranceNo) setInsuranceNumber(draft.socialInsuranceNo);
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    setFormError(null);
    if (!displayName.trim()) {
      setFormError(t('displayNameRequired'));
      return;
    }
    if ((bankCode.trim() !== '') !== (bankAccount.trim() !== '')) {
      setFormError(t('bankPairRequired'));
      return;
    }
    if (!pdplConsentAccepted) {
      setFormError(t('pdplRequiredError'));
      return;
    }
    submitMutation.mutate();
  };

  if (viewQuery.isPending) {
    return (
      <main className="mx-auto max-w-2xl px-4 py-8">
        <div className="mb-6 flex items-center gap-2">
          <Logo />
          <Badge variant="outline">{t('badge')}</Badge>
        </div>
        <p className="mb-4 text-sm text-subtle-foreground">{t('loading')}</p>
        <ListSkeleton rows={4} />
      </main>
    );
  }

  if (viewQuery.isError) {
    const err = viewQuery.error;
    const msg = err instanceof PreboardingFetchError && err.status === 429 ? t('rateLimited') : err.message;
    return (
      <main className="mx-auto max-w-2xl px-4 py-8">
        <div className="mb-6 flex items-center gap-2">
          <Logo />
          <Badge variant="outline">{t('badge')}</Badge>
        </div>
        <Card className="p-6">
          <ErrorText>{msg}</ErrorText>
        </Card>
      </main>
    );
  }

  if (!data) {
    return (
      <main className="mx-auto max-w-xl px-4 py-10">
        <div className="mb-6 flex items-center gap-2">
          <Logo />
          <Badge variant="outline">{t('badge')}</Badge>
        </div>
        <Card className="p-6" data-testid="preboarding-public-invalid">
          <Empty title={t('invalidTitle')} hint={t('invalidBody')} />
        </Card>
      </main>
    );
  }

  if (submitted) {
    return (
      <main className="mx-auto max-w-xl px-4 py-10">
        <div className="mb-6 flex items-center gap-2">
          <Logo />
          <Badge variant="outline">{t('badge')}</Badge>
        </div>
        <Alert data-testid="preboarding-public-submitted">
          <AlertTitle>{t('submittedTitle')}</AlertTitle>
          <AlertDescription className="mt-2 space-y-1.5 text-sm">
            <p>{t('submittedBody', { orgName: data.orgName })}</p>
            <p className="text-xs text-subtle-foreground">
              {t('submittedAtLabel', { at: formatExpiry(submitted.submittedAt, locale) })}
            </p>
          </AlertDescription>
        </Alert>
      </main>
    );
  }

  return (
    <main className="mx-auto max-w-2xl px-4 py-6 sm:py-8">
      <div className="mb-5 flex flex-wrap items-center gap-2">
        <Logo />
        <Badge variant="outline">{t('badge')}</Badge>
      </div>

      <Card className="mb-5 space-y-2 p-5" data-testid="preboarding-welcome-card">
        <h1 className="text-xl font-semibold text-foreground">{data.orgName}</h1>
        <p className="text-sm text-subtle-foreground">
          {t('legalEntityLabel')}: <span className="font-medium text-foreground">{data.legalEntityName}</span>
        </p>
        {data.jobTitle && (
          <p className="text-sm text-subtle-foreground">
            {t('jobTitleLabel')}: <span className="font-medium text-foreground">{data.jobTitle}</span>
          </p>
        )}
        {data.expectedStartDate && (
          <p className="text-sm text-subtle-foreground">
            {t('expectedStartLabel')}: <span className="font-medium text-foreground">{data.expectedStartDate}</span>
          </p>
        )}
        {data.welcomeNote && (
          <p className="rounded-md bg-muted/50 px-3 py-2 text-sm text-foreground">{data.welcomeNote}</p>
        )}
        <p className="text-xs text-subtle-foreground">
          {t('expiresHint', { at: formatExpiry(data.expiresAt, locale) })}
        </p>
      </Card>

      <div className="mb-5">
        <HrIdOcrAutofill
          mode="self"
          disabled={submitMutation.isPending}
          onRunOcr={(ocrInput) => runPublicOcrRequest(token, ocrInput, locale)}
          onApplyDraft={handleApplyOcrDraft}
        />
      </div>

      <Card className="p-5">
        <form onSubmit={handleSubmit} className="space-y-4" data-testid="preboarding-public-form">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor={`${formIdPrefix}-name`}>{t('displayNameLabel')}</Label>
              <Input
                id={`${formIdPrefix}-name`}
                className={PHONE_TARGET}
                required
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                disabled={submitMutation.isPending}
                data-testid="preboarding-display-name"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${formIdPrefix}-email`}>{t('emailLabel')}</Label>
              <Input
                id={`${formIdPrefix}-email`}
                type="email"
                className={PHONE_TARGET}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                disabled={submitMutation.isPending}
                data-testid="preboarding-email"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${formIdPrefix}-phone`}>{t('phoneLabel')}</Label>
              <Input
                id={`${formIdPrefix}-phone`}
                type="tel"
                className={PHONE_TARGET}
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                disabled={submitMutation.isPending}
                data-testid="preboarding-phone"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${formIdPrefix}-birth`}>{t('birthDateLabel')}</Label>
              <Input
                id={`${formIdPrefix}-birth`}
                type="date"
                className={PHONE_TARGET}
                value={birthDate}
                onChange={(e) => setBirthDate(e.target.value)}
                disabled={submitMutation.isPending}
                data-testid="preboarding-birth-date"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${formIdPrefix}-national-id`}>{t('nationalIdLabel')}</Label>
              <Input
                id={`${formIdPrefix}-national-id`}
                className={PHONE_TARGET}
                value={nationalId}
                onChange={(e) => setNationalId(e.target.value)}
                disabled={submitMutation.isPending}
                autoComplete="off"
                data-testid="preboarding-national-id"
              />
            </div>

            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor={`${formIdPrefix}-address`}>{t('addressLabel')}</Label>
              <Input
                id={`${formIdPrefix}-address`}
                className={PHONE_TARGET}
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                disabled={submitMutation.isPending}
                data-testid="preboarding-address"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${formIdPrefix}-tax-code`}>{t('taxCodeLabel')}</Label>
              <Input
                id={`${formIdPrefix}-tax-code`}
                className={PHONE_TARGET}
                value={taxCode}
                onChange={(e) => setTaxCode(e.target.value)}
                disabled={submitMutation.isPending}
                autoComplete="off"
                data-testid="preboarding-tax-code"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${formIdPrefix}-bhxh`}>{t('insuranceNumberLabel')}</Label>
              <Input
                id={`${formIdPrefix}-bhxh`}
                className={PHONE_TARGET}
                value={insuranceNumber}
                onChange={(e) => setInsuranceNumber(e.target.value)}
                disabled={submitMutation.isPending}
                autoComplete="off"
                data-testid="preboarding-insurance-number"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${formIdPrefix}-bank-code`}>{t('bankCodeLabel')}</Label>
              <BankSelect
                id={`${formIdPrefix}-bank-code`}
                value={bankCode}
                disabled={submitMutation.isPending}
                onChange={setBankCode}
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${formIdPrefix}-bank-account`}>{t('bankAccountLabel')}</Label>
              <Input
                id={`${formIdPrefix}-bank-account`}
                className={PHONE_TARGET}
                value={bankAccount}
                onChange={(e) => setBankAccount(e.target.value)}
                disabled={submitMutation.isPending}
                autoComplete="off"
                data-testid="preboarding-bank-account"
              />
            </div>
          </div>

          <div className="space-y-2 rounded-lg border p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm font-medium text-foreground">{t('dependentsHeading')}</p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={PHONE_TARGET}
                disabled={submitMutation.isPending || dependents.length >= 10}
                onClick={() =>
                  setDependents((prev) => [...prev, { fullName: '', relationship: 'child', birthDate: '' }])
                }
                data-testid="preboarding-add-dependent"
              >
                {t('addDependent')}
              </Button>
            </div>
            {dependents.map((dep, idx) => (
              <div key={idx} className="grid grid-cols-1 gap-2 rounded-md bg-muted/30 p-2.5 sm:grid-cols-3">
                <div>
                  <Label htmlFor={`${formIdPrefix}-dep-name-${idx}`} className="text-xs">
                    {t('dependentNameLabel')}
                  </Label>
                  <Input
                    id={`${formIdPrefix}-dep-name-${idx}`}
                    className={PHONE_TARGET}
                    value={dep.fullName}
                    onChange={(e) =>
                      setDependents((prev) =>
                        prev.map((item, i) => (i === idx ? { ...item, fullName: e.target.value } : item)),
                      )
                    }
                  />
                </div>
                <div>
                  <Label htmlFor={`${formIdPrefix}-dep-rel-${idx}`} className="text-xs">
                    {t('dependentRelationLabel')}
                  </Label>
                  <NativeSelect
                    id={`${formIdPrefix}-dep-rel-${idx}`}
                    className={PHONE_TARGET}
                    value={dep.relationship}
                    onChange={(e) =>
                      setDependents((prev) =>
                        prev.map((item, i) =>
                          i === idx ? { ...item, relationship: e.target.value as HrRelation } : item,
                        ),
                      )
                    }
                  >
                    {HR_RELATIONS.map((rel) => (
                      <NativeSelectOption key={rel} value={rel}>
                        {tRel(`relations.${rel}`)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
                <div className="flex items-end gap-2">
                  <div className="min-w-0 flex-1">
                    <Label htmlFor={`${formIdPrefix}-dep-dob-${idx}`} className="text-xs">
                      {t('dependentBirthLabel')}
                    </Label>
                    <Input
                      id={`${formIdPrefix}-dep-dob-${idx}`}
                      type="date"
                      className={PHONE_TARGET}
                      value={dep.birthDate}
                      onChange={(e) =>
                        setDependents((prev) =>
                          prev.map((item, i) => (i === idx ? { ...item, birthDate: e.target.value } : item)),
                        )
                      }
                    />
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className={PHONE_TARGET}
                    onClick={() => setDependents((prev) => prev.filter((_, i) => i !== idx))}
                  >
                    {t('removeDependent')}
                  </Button>
                </div>
              </div>
            ))}
          </div>

          <div className="rounded-lg border border-primary/25 bg-primary/5 p-3">
            <Label
              htmlFor={`${formIdPrefix}-pdpl`}
              className="flex min-h-11 cursor-pointer items-start gap-2.5 text-sm font-normal text-foreground"
            >
              <Checkbox
                id={`${formIdPrefix}-pdpl`}
                checked={pdplConsentAccepted}
                onCheckedChange={(checked) => setPdplConsentAccepted(checked === true)}
                disabled={submitMutation.isPending}
                className="mt-1 shrink-0"
                data-testid="preboarding-pdpl-consent"
              />
              <span>{t('pdplConsentLabel', { orgName: data.orgName })}</span>
            </Label>
          </div>

          {formError && <ErrorText>{formError}</ErrorText>}

          <Button
            type="submit"
            className="min-h-11 w-full"
            disabled={submitMutation.isPending}
            loading={submitMutation.isPending}
            data-testid="preboarding-submit-button"
          >
            {t('submitButton')}
          </Button>
        </form>
      </Card>
    </main>
  );
}
