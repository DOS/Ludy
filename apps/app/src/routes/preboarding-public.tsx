// SPDX-License-Identifier: AGPL-3.0-only
// Public Pre-boarding & Employee Self-Onboarding Portal (`/-/preboard#<token>`, #7795 Stage 17B + #11946 Stage 41):
// - Capability token is read ONLY from window.location.hash and cleared immediately from history.replaceState.
// - Zero query-string tokens, zero CAPTCHA, zero login required.
// - Adapts automatically between Vietnam (ludy.vn: CCCD/BHXH/MST/BankSelect/OCR/PDPL) and Global (ludy.so:
//   Government ID / Passport, TIN/SSN/UTR, Bank Name + Routing/SWIFT + IBAN/Account, Emergency Contact, Global Privacy).
// - Skips or clearly marks fields already on file (`existingFieldFlags`) with a completion progress bar.
import {
  HR_PREBOARDING_GLOBAL_PRIVACY_NOTICE_VERSION,
  HR_PREBOARDING_PDPL_NOTICE_VERSION,
  HR_PREBOARDING_TOKEN_PATTERN,
  HR_RELATIONS,
  type HrIdOcrAutofillInput,
  type HrIdOcrAutofillResult,
  type HrIdOcrProposalDraftContract,
  type HrPreboardingDependentInput,
  type HrPreboardingRequestableField,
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
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    gcTime: 0,
  });

  const data = viewQuery.data ?? null;
  const isGlobal = data?.localizationPack === 'global';
  const isSelfOnboarding = data?.inviteKind === 'employee_self_onboarding';
  const existingFlags = data?.existingFieldFlags;
  const requestedSet =
    data?.requestedFields && data.requestedFields.length > 0
      ? new Set<HrPreboardingRequestableField>(data.requestedFields)
      : null;
  const isFieldRequested = (field: HrPreboardingRequestableField): boolean =>
    requestedSet === null || requestedSet.has(field);
  const portalBadge = isSelfOnboarding ? t('selfOnboardingBadge') : t('badge');
  const portalHeading = isSelfOnboarding ? t('selfOnboardingTitle') : t('title');
  const pageTitle = data ? `${portalHeading} - ${data.orgName}` : t('title');
  useScreenTitle(pageTitle);

  const [displayName, setDisplayName] = useState('');
  const [prefilledNameDone, setPrefilledNameDone] = useState(false);
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [birthDate, setBirthDate] = useState('');
  const [address, setAddress] = useState('');
  const [emergencyContact, setEmergencyContact] = useState('');
  const [nationalId, setNationalId] = useState('');
  const [taxCode, setTaxCode] = useState('');
  const [insuranceNumber, setInsuranceNumber] = useState('');
  const [bankCode, setBankCode] = useState('');
  const [bankName, setBankName] = useState('');
  const [bankRoutingCode, setBankRoutingCode] = useState('');
  const [bankAccount, setBankAccount] = useState('');
  const [dependents, setDependents] = useState<Array<{ fullName: string; relationship: HrRelation; birthDate: string }>>([]);
  const [showAlreadyFilled, setShowAlreadyFilled] = useState(false);
  const [pdplConsentAccepted, setPdplConsentAccepted] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState<{
    result: HrPublicPreboardingSubmitResult;
    orgName: string;
    portalBadge: string;
  } | null>(null);

  useEffect(() => {
    if (data?.displayName && !prefilledNameDone && !displayName) {
      setDisplayName(data.displayName);
      setPrefilledNameDone(true);
    }
  }, [data?.displayName, displayName, prefilledNameDone]);

  const submitMutation = useMutation({
    mutationFn: async () => {
      const cleanedDependents: HrPreboardingDependentInput[] =
        isGlobal || !isFieldRequested('dependents')
          ? []
          : dependents
              .filter((d) => d.fullName.trim().length > 0)
              .map((d) => ({
                fullName: d.fullName.trim(),
                relationship: d.relationship,
                ...(d.birthDate.trim() ? { birthDate: d.birthDate.trim() } : {}),
              }));

      const bankRequested = isFieldRequested('bankPayout');
      const globalBankPayload =
        bankRequested && isGlobal && bankAccount.trim() && (bankName.trim() || bankRoutingCode.trim())
          ? {
              ...(bankName.trim() ? { bankName: bankName.trim() } : {}),
              ...(bankRoutingCode.trim() ? { bankRoutingCode: bankRoutingCode.trim() } : {}),
              bankAccount: bankAccount.trim(),
            }
          : {};
      const vnBankPayload =
        bankRequested && !isGlobal && bankCode.trim() && bankAccount.trim()
          ? { bankCode: bankCode.trim(), bankAccount: bankAccount.trim() }
          : {};

      const payload = {
        token,
        pdplConsentAccepted,
        pdplNoticeVersion: isGlobal
          ? HR_PREBOARDING_GLOBAL_PRIVACY_NOTICE_VERSION
          : HR_PREBOARDING_PDPL_NOTICE_VERSION,
        displayName: displayName.trim(),
        ...(email.trim() ? { email: email.trim() } : {}),
        ...(isFieldRequested('phone') && phone.trim() ? { phone: phone.trim() } : {}),
        ...(isFieldRequested('address') && address.trim() ? { address: address.trim() } : {}),
        ...(isFieldRequested('emergencyContact') && emergencyContact.trim()
          ? { emergencyContact: emergencyContact.trim() }
          : {}),
        ...(isFieldRequested('birthDate') && birthDate.trim() ? { birthDate: birthDate.trim() } : {}),
        ...(isFieldRequested('nationalId') && nationalId.trim() ? { nationalId: nationalId.trim() } : {}),
        ...(isFieldRequested('taxCode') && taxCode.trim() ? { taxCode: taxCode.trim() } : {}),
        ...(!isGlobal && isFieldRequested('insuranceNumber') && insuranceNumber.trim()
          ? { insuranceNumber: insuranceNumber.trim() }
          : {}),
        ...vnBankPayload,
        ...globalBankPayload,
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
      setEmail('');
      setPhone('');
      setBirthDate('');
      setAddress('');
      setNationalId('');
      setTaxCode('');
      setInsuranceNumber('');
      setBankCode('');
      setBankName('');
      setBankRoutingCode('');
      setBankAccount('');
      setEmergencyContact('');
      setDependents([]);
      setSubmitted({
        result: res,
        orgName: data?.orgName ?? '',
        portalBadge,
      });
    },
    onError: (err) => {
      setFormError(err instanceof Error ? err.message : t('submitFailed'));
    },
  });

  const handleApplyOcrDraft = (draft: HrIdOcrProposalDraftContract) => {
    let touchesHiddenFilled = false;
    if (draft.displayName && !displayName.trim()) setDisplayName(draft.displayName);
    if (draft.idNumber && isFieldRequested('nationalId')) {
      setNationalId(draft.idNumber);
      if (existingFlags?.hasNationalId) touchesHiddenFilled = true;
    }
    if (draft.birthDate && isFieldRequested('birthDate')) {
      setBirthDate(draft.birthDate);
      if (existingFlags?.hasBirthDate) touchesHiddenFilled = true;
    }
    if (draft.address && isFieldRequested('address')) {
      setAddress(draft.address);
      if (existingFlags?.hasAddress) touchesHiddenFilled = true;
    }
    if (draft.socialInsuranceNo && !isGlobal && isFieldRequested('insuranceNumber')) {
      setInsuranceNumber(draft.socialInsuranceNo);
      if (existingFlags?.hasInsuranceNumber) touchesHiddenFilled = true;
    }
    if (touchesHiddenFilled) {
      setShowAlreadyFilled(true);
    }
  };

  const toggleAlreadyFilled = () => {
    setShowAlreadyFilled((currentlyShown) => {
      if (currentlyShown && existingFlags) {
        if (existingFlags.hasPhone) setPhone('');
        if (existingFlags.hasBirthDate) setBirthDate('');
        if (existingFlags.hasNationalId) setNationalId('');
        if (existingFlags.hasAddress) setAddress('');
        if (existingFlags.hasEmergencyContact) setEmergencyContact('');
        if (existingFlags.hasTaxCode) setTaxCode('');
        if (existingFlags.hasInsuranceNumber) setInsuranceNumber('');
        if (existingFlags.hasBankPayout) {
          setBankCode('');
          setBankName('');
          setBankRoutingCode('');
          setBankAccount('');
        }
      }
      return !currentlyShown;
    });
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    setFormError(null);
    if (!displayName.trim()) {
      setFormError(t('displayNameRequired'));
      return;
    }
    if (isFieldRequested('bankPayout')) {
      if (isGlobal) {
        const hasBankIdentifier = bankName.trim() !== '' || bankRoutingCode.trim() !== '';
        const hasAccount = bankAccount.trim() !== '';
        if (hasBankIdentifier !== hasAccount) {
          if (existingFlags?.hasBankPayout) setShowAlreadyFilled(true);
          setFormError(t('globalBankPairRequired'));
          return;
        }
      } else if ((bankCode.trim() !== '') !== (bankAccount.trim() !== '')) {
        if (existingFlags?.hasBankPayout) setShowAlreadyFilled(true);
        setFormError(t('bankPairRequired'));
        return;
      }
    }
    if (!pdplConsentAccepted) {
      setFormError(isGlobal ? t('globalPrivacyRequiredError') : t('pdplRequiredError'));
      return;
    }
    submitMutation.mutate();
  };

  if (submitted) {
    return (
      <main className="mx-auto max-w-xl px-4 py-10">
        <div className="mb-6 flex items-center gap-2">
          <Logo />
          <Badge variant="outline">{submitted.portalBadge}</Badge>
        </div>
        <Alert data-testid="preboarding-public-submitted">
          <AlertTitle>{t('submittedTitle')}</AlertTitle>
          <AlertDescription className="mt-2 space-y-1.5 text-sm">
            <p>{t('submittedBody', { orgName: submitted.orgName })}</p>
            <p className="text-xs text-muted-foreground">
              {t('submittedAtLabel', { at: formatExpiry(submitted.result.submittedAt, locale) })}
            </p>
          </AlertDescription>
        </Alert>
      </main>
    );
  }

  if (viewQuery.isPending) {
    return (
      <main className="mx-auto max-w-2xl px-4 py-8">
        <div className="mb-6 flex items-center gap-2">
          <Logo />
          <Badge variant="outline">{t('badge')}</Badge>
        </div>
        <p className="mb-4 text-sm text-muted-foreground">{t('loading')}</p>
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

  const hasBankInput = isGlobal
    ? (bankName.trim() !== '' || bankRoutingCode.trim() !== '') && bankAccount.trim() !== ''
    : bankCode.trim() !== '' && bankAccount.trim() !== '';

  const allTrackedFieldItems: Array<{
    key: HrPreboardingRequestableField;
    label: string;
    alreadyOnFile: boolean;
    filled: boolean;
  }> = [
    { key: 'phone', label: t('phoneLabel'), alreadyOnFile: Boolean(existingFlags?.hasPhone), filled: phone.trim() !== '' },
    { key: 'birthDate', label: t('birthDateLabel'), alreadyOnFile: Boolean(existingFlags?.hasBirthDate), filled: birthDate.trim() !== '' },
    {
      key: 'nationalId',
      label: isGlobal ? t('globalNationalIdLabel') : t('nationalIdLabel'),
      alreadyOnFile: Boolean(existingFlags?.hasNationalId),
      filled: nationalId.trim() !== '',
    },
    { key: 'address', label: t('addressLabel'), alreadyOnFile: Boolean(existingFlags?.hasAddress), filled: address.trim() !== '' },
    {
      key: 'emergencyContact',
      label: t('emergencyContactLabel'),
      alreadyOnFile: Boolean(existingFlags?.hasEmergencyContact),
      filled: emergencyContact.trim() !== '',
    },
    {
      key: 'taxCode',
      label: isGlobal ? t('globalTaxCodeLabel') : t('taxCodeLabel'),
      alreadyOnFile: Boolean(existingFlags?.hasTaxCode),
      filled: taxCode.trim() !== '',
    },
    ...(!isGlobal
      ? [
          {
            key: 'insuranceNumber' as const,
            label: t('insuranceNumberLabel'),
            alreadyOnFile: Boolean(existingFlags?.hasInsuranceNumber),
            filled: insuranceNumber.trim() !== '',
          },
        ]
      : []),
    {
      key: 'bankPayout',
      label: isGlobal ? t('globalBankAccountLabel') : t('bankAccountLabel'),
      alreadyOnFile: Boolean(existingFlags?.hasBankPayout),
      filled: hasBankInput,
    },
  ];
  const trackedFieldItems = allTrackedFieldItems.filter((item) => isFieldRequested(item.key));
  const progressDone = trackedFieldItems.filter((item) => item.alreadyOnFile || item.filled).length;
  const progressTotal = trackedFieldItems.length;
  const progressPercent = progressTotal > 0 ? Math.round((progressDone / progressTotal) * 100) : 0;
  const alreadyFilledItems = trackedFieldItems.filter((item) => item.alreadyOnFile);
  const showField = (field: HrPreboardingRequestableField, alreadyOnFile: boolean | undefined) =>
    isFieldRequested(field) && (!alreadyOnFile || showAlreadyFilled);

  const renderFieldLabel = (htmlFor: string, text: string, alreadyOnFile: boolean | undefined) => (
    <div className="flex flex-wrap items-center justify-between gap-1.5">
      <Label htmlFor={htmlFor}>{text}</Label>
      {alreadyOnFile && (
        <Badge variant="secondary" className="text-xs" data-testid="preboarding-already-on-file-badge">
          {t('alreadyOnFileBadge')}
        </Badge>
      )}
    </div>
  );

  return (
    <main className="mx-auto max-w-2xl px-4 py-6 sm:py-8" data-localization-pack={isGlobal ? 'global' : 'vn'}>
      <div className="mb-5 flex flex-wrap items-center gap-2">
        <Logo />
        <Badge variant="outline" data-testid="preboarding-public-badge">
          {portalBadge}
        </Badge>
      </div>

      <Card className="mb-5 space-y-2 p-5" data-testid="preboarding-welcome-card">
        <h1 className="text-xl font-semibold text-foreground">{data.orgName}</h1>
        <p className="text-sm text-muted-foreground">
          {t('legalEntityLabel')}: <span className="font-medium text-foreground">{data.legalEntityName}</span>
        </p>
        {data.jobTitle && (
          <p className="text-sm text-muted-foreground">
            {t('jobTitleLabel')}: <span className="font-medium text-foreground">{data.jobTitle}</span>
          </p>
        )}
        {data.expectedStartDate && (
          <p className="text-sm text-muted-foreground">
            {t('expectedStartLabel')}: <span className="font-medium text-foreground">{data.expectedStartDate}</span>
          </p>
        )}
        {isGlobal && data.baseCurrency && (
          <p className="text-xs text-muted-foreground" data-testid="preboarding-currency-hint">
            {t('currencyHint', { currency: data.baseCurrency })}
          </p>
        )}
        {data.welcomeNote && (
          <p className="rounded-md bg-muted/50 px-3 py-2 text-sm text-foreground">{data.welcomeNote}</p>
        )}
        <p className="text-xs text-muted-foreground">
          {t('expiresHint', { at: formatExpiry(data.expiresAt, locale) })}
        </p>
      </Card>

      <Card className="mb-5 space-y-3 p-4" data-testid="preboarding-public-progress-card">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="font-medium text-foreground">
            {t('progressSummary', { done: String(progressDone), total: String(progressTotal) })}
          </span>
          <span className="tabular-nums text-muted-foreground">{progressPercent}%</span>
        </div>
        <div
          className="h-2 w-full overflow-hidden rounded-full bg-muted"
          role="progressbar"
          aria-label={t('progressAria')}
          aria-valuemin={0}
          aria-valuemax={progressTotal}
          aria-valuenow={progressDone}
          data-testid="preboarding-public-progress"
        >
          <div
            className="h-full rounded-full bg-primary transition-all"
            style={{ width: `${progressPercent}%` }}
          />
        </div>
        {alreadyFilledItems.length > 0 && (
          <div className="space-y-2 border-t border-border pt-2.5" data-testid="preboarding-public-already-filled">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs text-muted-foreground">
                {t('alreadyOnFileSummary', { count: String(alreadyFilledItems.length) })}
              </span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className={PHONE_TARGET}
                aria-expanded={showAlreadyFilled}
                onClick={toggleAlreadyFilled}
                data-testid="preboarding-public-toggle-filled"
              >
                {showAlreadyFilled ? t('hideAlreadyFilledButton') : t('showAlreadyFilledButton')}
              </Button>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {alreadyFilledItems.map((item) => (
                <Badge key={item.key} variant="secondary" className="text-xs">
                  {item.label}
                </Badge>
              ))}
            </div>
          </div>
        )}
      </Card>

      {!isGlobal && (
        <div className="mb-5" data-testid="preboarding-vn-ocr-wrap">
          <HrIdOcrAutofill
            mode="self"
            disabled={submitMutation.isPending}
            onRunOcr={(ocrInput) => runPublicOcrRequest(token, ocrInput, locale)}
            onApplyDraft={handleApplyOcrDraft}
          />
        </div>
      )}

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

            {showField('phone', existingFlags?.hasPhone) && (
              <div className="space-y-1.5">
                {renderFieldLabel(`${formIdPrefix}-phone`, t('phoneLabel'), existingFlags?.hasPhone)}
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
            )}

            {showField('birthDate', existingFlags?.hasBirthDate) && (
              <div className="space-y-1.5">
                {renderFieldLabel(`${formIdPrefix}-birth`, t('birthDateLabel'), existingFlags?.hasBirthDate)}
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
            )}

            {showField('nationalId', existingFlags?.hasNationalId) && (
              <div className="space-y-1.5">
                {renderFieldLabel(
                  `${formIdPrefix}-national-id`,
                  isGlobal ? t('globalNationalIdLabel') : t('nationalIdLabel'),
                  existingFlags?.hasNationalId,
                )}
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
            )}

            {showField('address', existingFlags?.hasAddress) && (
              <div className="space-y-1.5 sm:col-span-2">
                {renderFieldLabel(`${formIdPrefix}-address`, t('addressLabel'), existingFlags?.hasAddress)}
                <Input
                  id={`${formIdPrefix}-address`}
                  className={PHONE_TARGET}
                  value={address}
                  onChange={(e) => setAddress(e.target.value)}
                  disabled={submitMutation.isPending}
                  data-testid="preboarding-address"
                />
              </div>
            )}

            {showField('emergencyContact', existingFlags?.hasEmergencyContact) && (
              <div className="space-y-1.5 sm:col-span-2">
                {renderFieldLabel(
                  `${formIdPrefix}-emergency-contact`,
                  t('emergencyContactLabel'),
                  existingFlags?.hasEmergencyContact,
                )}
                <Input
                  id={`${formIdPrefix}-emergency-contact`}
                  className={PHONE_TARGET}
                  value={emergencyContact}
                  maxLength={200}
                  placeholder={t('emergencyContactPlaceholder')}
                  onChange={(e) => setEmergencyContact(e.target.value)}
                  disabled={submitMutation.isPending}
                  data-testid="preboarding-emergency-contact"
                />
              </div>
            )}

            {showField('taxCode', existingFlags?.hasTaxCode) && (
              <div className="space-y-1.5">
                {renderFieldLabel(
                  `${formIdPrefix}-tax-code`,
                  isGlobal ? t('globalTaxCodeLabel') : t('taxCodeLabel'),
                  existingFlags?.hasTaxCode,
                )}
                <Input
                  id={`${formIdPrefix}-tax-code`}
                  className={PHONE_TARGET}
                  value={taxCode}
                  maxLength={30}
                  onChange={(e) => setTaxCode(e.target.value)}
                  disabled={submitMutation.isPending}
                  autoComplete="off"
                  data-testid="preboarding-tax-code"
                />
              </div>
            )}

            {!isGlobal && showField('insuranceNumber', existingFlags?.hasInsuranceNumber) && (
              <div className="space-y-1.5">
                {renderFieldLabel(
                  `${formIdPrefix}-bhxh`,
                  t('insuranceNumberLabel'),
                  existingFlags?.hasInsuranceNumber,
                )}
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
            )}

            {showField('bankPayout', existingFlags?.hasBankPayout) &&
              (isGlobal ? (
                <>
                  <div className="space-y-1.5">
                    {renderFieldLabel(
                      `${formIdPrefix}-bank-name`,
                      t('globalBankNameLabel'),
                      existingFlags?.hasBankPayout,
                    )}
                    <Input
                      id={`${formIdPrefix}-bank-name`}
                      className={PHONE_TARGET}
                      value={bankName}
                      maxLength={120}
                      onChange={(e) => setBankName(e.target.value)}
                      disabled={submitMutation.isPending}
                      autoComplete="off"
                      data-testid="preboarding-global-bank-name"
                    />
                  </div>

                  <div className="space-y-1.5">
                    <Label htmlFor={`${formIdPrefix}-bank-routing`}>{t('globalBankRoutingLabel')}</Label>
                    <Input
                      id={`${formIdPrefix}-bank-routing`}
                      className={PHONE_TARGET}
                      value={bankRoutingCode}
                      maxLength={40}
                      onChange={(e) => setBankRoutingCode(e.target.value)}
                      disabled={submitMutation.isPending}
                      autoComplete="off"
                      data-testid="preboarding-global-bank-routing"
                    />
                  </div>

                  <div className="space-y-1.5 sm:col-span-2">
                    <Label htmlFor={`${formIdPrefix}-bank-account`}>{t('globalBankAccountLabel')}</Label>
                    <Input
                      id={`${formIdPrefix}-bank-account`}
                      className={PHONE_TARGET}
                      value={bankAccount}
                      maxLength={34}
                      onChange={(e) => setBankAccount(e.target.value)}
                      disabled={submitMutation.isPending}
                      autoComplete="off"
                      data-testid="preboarding-bank-account"
                    />
                  </div>
                </>
              ) : (
                <>
                  <div className="space-y-1.5">
                    {renderFieldLabel(
                      `${formIdPrefix}-bank-code`,
                      t('bankCodeLabel'),
                      existingFlags?.hasBankPayout,
                    )}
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
                </>
              ))}
          </div>

          {!isGlobal && isFieldRequested('dependents') && (
            <div className="space-y-2 rounded-lg border p-3" data-testid="preboarding-vn-dependents">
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
          )}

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
              <span>
                {isGlobal
                  ? t('globalPrivacyConsentLabel', { orgName: data.orgName })
                  : t('pdplConsentLabel', { orgName: data.orgName })}
              </span>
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
