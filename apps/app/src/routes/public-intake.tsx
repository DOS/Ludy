// SPDX-License-Identifier: AGPL-3.0-only
// Public shareable Project Intake Form page (/-/intake/:token and /-/intake#<token>, #8342 Wave 17F, #8703 Wave 19A Slice 3).
// Zero internal workspace chrome, zero CAPTCHA (#203), POST-only capability token lookup,
// allowlisted fields & custom questions, writes tainted = true triage rows, and noindex meta.
import { useQuery } from '@tanstack/react-query';
import { useEffect, useId, useState, useSyncExternalStore, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  PROJECT_INTAKE_CUSTOM_ANSWER_VALUE_MAX,
  PROJECT_INTAKE_PRIORITIES,
  PROJECT_INTAKE_SUBMIT_CONTACT_MAX,
  PROJECT_INTAKE_SUBMIT_DESC_MAX,
  PROJECT_INTAKE_SUBMIT_NAME_MAX,
  PROJECT_INTAKE_SUBMIT_TITLE_MAX,
  vietnamToday,
  type ProjectIntakeAllowedFields,
  type ProjectIntakeCustomQuestion,
  type ProjectIntakePriority,
  type ProjectIntakePublicView,
  type ProjectPortalBrand,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { ErrorText, PageSkeleton, ScreenTitle } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { addNoindexMeta } from '../lib/minutes-link.ts';
import { publicErrorMessage } from '../lib/public-errors.ts';
import {
  intakeTokenOfHash,
  isSafePortalBrandLogo,
  loadProjectIntakeView,
  normalizePortalBrandAccent,
  portalBrandAccentStyle,
  readOwnRecordValue,
  submitProjectIntakeForm,
  subscribeToPortalHash,
  validateIntakeCustomAnswers,
  type IntakeCustomAnswerErrorCode,
} from '../lib/project-portal.ts';

export type PublicIntakeState =
  | { kind: 'loading' }
  | { kind: 'ok'; view: ProjectIntakePublicView }
  | { kind: 'invalid' }
  | { kind: 'rateLimited' }
  | { kind: 'error' };

export function PublicIntakeFormCard({
  token,
  title,
  description,
  allowedFields,
  customQuestions = [],
  brand = null,
  onInvalidLink,
  testIdPrefix = 'public-intake',
  initialSubmittedReceipt = null,
  initialValidationErrors = [],
}: {
  token: string;
  title: string;
  description: string | null;
  allowedFields: ProjectIntakeAllowedFields;
  customQuestions?: readonly ProjectIntakeCustomQuestion[] | undefined;
  brand?: ProjectPortalBrand | null | undefined;
  onInvalidLink?: (() => void) | undefined;
  testIdPrefix?: string | undefined;
  initialSubmittedReceipt?: { submittedAt: string; title: string } | null | undefined;
  initialValidationErrors?: readonly string[] | undefined;
}) {
  const t = useTranslations('projects.intake.public');
  const tPriority = useTranslations('projects.triage.priorities');
  const f = useFormat();
  const idPrefix = useId();
  const [reqTitle, setReqTitle] = useState('');
  const [reqDesc, setReqDesc] = useState('');
  const [reqPriority, setReqPriority] = useState<ProjectIntakePriority>('none');
  const [submitterName, setSubmitterName] = useState('');
  const [submitterContact, setSubmitterContact] = useState('');
  const [customValues, setCustomValues] = useState<Record<string, string>>({});
  const [customErrors, setCustomErrors] = useState<Record<string, IntakeCustomAnswerErrorCode>>({});
  const [titleError, setTitleError] = useState<string | null>(null);
  const [validationMessages, setValidationMessages] = useState<string[]>([...initialValidationErrors]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submittedReceipt, setSubmittedReceipt] = useState<{ submittedAt: string; title: string } | null>(
    initialSubmittedReceipt,
  );

  useEffect(() => {
    setReqTitle('');
    setReqDesc('');
    setReqPriority('none');
    setSubmitterName('');
    setSubmitterContact('');
    setError(null);
    setTitleError(null);
    setValidationMessages([...initialValidationErrors]);
    setSubmittedReceipt(initialSubmittedReceipt);
    setCustomValues({});
    setCustomErrors({});
  }, [token]);

  const safeAccent = normalizePortalBrandAccent(brand?.accent);
  const safeLogo = isSafePortalBrandLogo(brand?.logo) ? brand.logo : null;
  const accentStyle = portalBrandAccentStyle(safeAccent);

  const requiredCustomQuestions = customQuestions.filter((q) => q.required);
  const totalRequiredFields = 1 + requiredCustomQuestions.length;
  const completedRequiredFields =
    (reqTitle.trim().length > 0 ? 1 : 0) +
    requiredCustomQuestions.filter((q) => (readOwnRecordValue(customValues, q.key) ?? '').trim().length > 0).length;
  const requiredProgressPct = Math.round((completedRequiredFields / totalRequiredFields) * 100);

  const handleCustomValueChange = (key: string, value: string) => {
    setCustomValues((prev) => ({ ...prev, [key]: value }));
    setCustomErrors((prev) => {
      if (!Object.hasOwn(prev, key)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const customErrorLabel = (code: IntakeCustomAnswerErrorCode): string => {
    switch (code) {
      case 'required':
        return t('customErrors.required');
      case 'invalidUrl':
        return t('customErrors.invalidUrl');
      case 'invalidDate':
        return t('customErrors.invalidDate');
      case 'invalidOption':
        return t('customErrors.invalidOption');
      case 'tooLong':
        return t('customErrors.tooLong', { max: PROJECT_INTAKE_CUSTOM_ANSWER_VALUE_MAX });
    }
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!token.trim()) return;

    const trimmedTitle = reqTitle.trim();
    const validatedCustom = validateIntakeCustomAnswers(customQuestions, customValues);
    const nextMessages: string[] = [];

    if (!trimmedTitle) {
      const msg = t('titleRequiredError');
      setTitleError(msg);
      nextMessages.push(msg);
    } else {
      setTitleError(null);
    }

    if (!validatedCustom.ok) {
      setCustomErrors(validatedCustom.errors);
      for (const question of customQuestions) {
        const code = readOwnRecordValue(validatedCustom.errors, question.key);
        if (code) {
          nextMessages.push(`${question.label}: ${customErrorLabel(code)}`);
        }
      }
    } else {
      setCustomErrors({});
    }

    if (nextMessages.length > 0 || !validatedCustom.ok) {
      setValidationMessages(nextMessages);
      setError(null);
      return;
    }

    setBusy(true);
    setError(null);
    setTitleError(null);
    setValidationMessages([]);
    setCustomErrors({});
    try {
      const res = await submitProjectIntakeForm({
        token,
        title: trimmedTitle,
        ...(allowedFields.description && reqDesc.trim() ? { description: reqDesc.trim() } : {}),
        ...(allowedFields.priority ? { priority: reqPriority } : {}),
        ...(allowedFields.submitterName && submitterName.trim() ? { submitterName: submitterName.trim() } : {}),
        ...(allowedFields.submitterContact && submitterContact.trim()
          ? { submitterContact: submitterContact.trim() }
          : {}),
        ...(validatedCustom.answers.length > 0 ? { customAnswers: validatedCustom.answers } : {}),
      });
      if (res.kind === 'ok') {
        setSubmittedReceipt({ submittedAt: res.submittedAt, title: trimmedTitle });
        setReqTitle('');
        setReqDesc('');
        setReqPriority('none');
        setSubmitterName('');
        setSubmitterContact('');
        setCustomValues({});
        setCustomErrors({});
        setValidationMessages([]);
      } else if (res.kind === 'invalidLink') {
        setError(t('invalid'));
        onInvalidLink?.();
      } else if (res.kind === 'rateLimited') {
        setError(t('rateLimited'));
      } else {
        setError(publicErrorMessage(res.code ? { code: res.code } : null, t('invalidInput')));
      }
    } catch (err) {
      setError(publicErrorMessage(err, t('error')));
    } finally {
      setBusy(false);
    }
  };

  if (submittedReceipt) {
    return (
      <Card
        className="overflow-hidden"
        style={accentStyle}
        data-testid={`${testIdPrefix}-receipt`}
      >
        {safeAccent && (
          <div
            aria-hidden="true"
            data-testid={`${testIdPrefix}-brand-stripe`}
            className="h-1.5 w-full bg-[var(--portal-brand-accent)]"
          />
        )}
        <CardHeader className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="success" data-testid={`${testIdPrefix}-receipt-badge`}>
              {t('receiptConfirmedBadge')}
            </Badge>
          </div>
          <CardTitle className="text-lg">{t('receiptTitle')}</CardTitle>
          <CardDescription>{t('receiptBody')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="space-y-1 rounded-lg border border-border bg-muted/30 p-3 text-xs text-muted-foreground">
            <p className="font-medium text-foreground" data-testid={`${testIdPrefix}-receipt-title`}>
              {t('receiptSubmittedTitle', { title: submittedReceipt.title })}
            </p>
            <p data-testid={`${testIdPrefix}-receipt-time`}>
              {t('receiptSubmittedAt', { time: f.dateTime(submittedReceipt.submittedAt) })}
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            data-testid={`${testIdPrefix}-submit-another-btn`}
            onClick={() => {
              setSubmittedReceipt(null);
              setError(null);
              setValidationMessages([]);
            }}
          >
            {t('submitAnother')}
          </Button>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className="overflow-hidden" style={accentStyle}>
      {safeAccent && (
        <div
          aria-hidden="true"
          data-testid={`${testIdPrefix}-brand-stripe`}
          className="h-1.5 w-full bg-[var(--portal-brand-accent)]"
        />
      )}
      <CardHeader className="space-y-2">
        {(safeLogo || brand?.name) && (
          <div className="flex items-center gap-2" data-testid={`${testIdPrefix}-brand-header`}>
            {safeLogo && (
              <img
                src={safeLogo}
                alt={brand?.name ?? title}
                className="h-7 w-auto max-w-32 shrink-0 rounded object-contain"
                data-testid={`${testIdPrefix}-brand-logo`}
              />
            )}
            {brand?.name && (
              <span className="truncate text-xs font-medium text-muted-foreground">{brand.name}</span>
            )}
          </div>
        )}
        <CardTitle className="break-words text-lg" data-testid={`${testIdPrefix}-title`}>
          {title}
        </CardTitle>
        {description && (
          <CardDescription className="break-words whitespace-pre-line">{description}</CardDescription>
        )}
        <div className="space-y-1.5 pt-1" data-testid={`${testIdPrefix}-required-progress`}>
          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground tabular-nums">
            <span>{t('requiredProgressLabel', { done: completedRequiredFields, total: totalRequiredFields })}</span>
            <span className="font-medium text-foreground">{`${requiredProgressPct}%`}</span>
          </div>
          <div
            role="progressbar"
            aria-label={t('requiredProgressAria', { done: completedRequiredFields, total: totalRequiredFields })}
            aria-valuenow={completedRequiredFields}
            aria-valuemin={0}
            aria-valuemax={totalRequiredFields}
            className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
          >
            <div
              className={`h-full rounded-full transition-all ${completedRequiredFields >= totalRequiredFields ? 'bg-success' : 'bg-primary'}`}
              style={{ width: `${requiredProgressPct}%` }}
            />
          </div>
        </div>
      </CardHeader>
      <CardContent>
        <form
          noValidate
          onSubmit={(e) => void handleSubmit(e)}
          className="space-y-4"
          data-testid={`${testIdPrefix}-form`}
        >
          <div
            aria-live="polite"
            aria-atomic="true"
            data-testid={`${testIdPrefix}-validation-summary`}
          >
            {validationMessages.length > 0 && (
              <div
                role="alert"
                className="space-y-1 rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive"
              >
                <p className="font-medium">
                  {t('validationSummaryHeading', { count: validationMessages.length })}
                </p>
                <ul className="list-disc space-y-0.5 pl-4">
                  {validationMessages.map((msg, idx) => (
                    <li key={`${idx}-${msg}`}>{msg}</li>
                  ))}
                </ul>
              </div>
            )}
            {error && <ErrorText>{error}</ErrorText>}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-title`}>
              <span>{t('fieldTitleLabel')}</span>
              <span className="text-destructive" aria-hidden="true"> *</span>
            </Label>
            <Input
              id={`${idPrefix}-title`}
              data-testid={`${testIdPrefix}-title-input`}
              required
              aria-required="true"
              aria-invalid={titleError ? 'true' : undefined}
              aria-describedby={titleError ? `${idPrefix}-title-error` : undefined}
              maxLength={PROJECT_INTAKE_SUBMIT_TITLE_MAX}
              value={reqTitle}
              placeholder={t('fieldTitlePlaceholder')}
              onChange={(e) => {
                setReqTitle(e.target.value);
                if (titleError && e.target.value.trim()) setTitleError(null);
              }}
              className="min-h-11"
            />
            {titleError && (
              <p
                id={`${idPrefix}-title-error`}
                role="alert"
                className="text-xs text-destructive"
                data-testid={`${testIdPrefix}-title-error`}
              >
                {titleError}
              </p>
            )}
          </div>

          {allowedFields.description && (
            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-description`}>{t('fieldDescriptionLabel')}</Label>
              <Textarea
                id={`${idPrefix}-description`}
                data-testid={`${testIdPrefix}-description-input`}
                rows={4}
                maxLength={PROJECT_INTAKE_SUBMIT_DESC_MAX}
                value={reqDesc}
                placeholder={t('fieldDescriptionPlaceholder')}
                onChange={(e) => setReqDesc(e.target.value)}
              />
            </div>
          )}

          {allowedFields.priority && (
            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-priority`}>{t('fieldPriorityLabel')}</Label>
              <NativeSelect
                id={`${idPrefix}-priority`}
                data-testid={`${testIdPrefix}-priority-select`}
                value={reqPriority}
                onChange={(e) => setReqPriority(e.target.value as ProjectIntakePriority)}
                className="w-full [&>select]:min-h-11"
              >
                {PROJECT_INTAKE_PRIORITIES.map((priority) => (
                  <NativeSelectOption key={priority} value={priority}>
                    {tPriority(priority)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}

          {(allowedFields.submitterName || allowedFields.submitterContact) && (
            <div className="grid gap-3 sm:grid-cols-2">
              {allowedFields.submitterName && (
                <div className="space-y-1.5">
                  <Label htmlFor={`${idPrefix}-name`}>{t('fieldNameLabel')}</Label>
                  <Input
                    id={`${idPrefix}-name`}
                    data-testid={`${testIdPrefix}-name-input`}
                    maxLength={PROJECT_INTAKE_SUBMIT_NAME_MAX}
                    value={submitterName}
                    placeholder={t('fieldNamePlaceholder')}
                    onChange={(e) => setSubmitterName(e.target.value)}
                    className="min-h-11"
                  />
                </div>
              )}
              {allowedFields.submitterContact && (
                <div className="space-y-1.5">
                  <Label htmlFor={`${idPrefix}-contact`}>{t('fieldContactLabel')}</Label>
                  <Input
                    id={`${idPrefix}-contact`}
                    data-testid={`${testIdPrefix}-contact-input`}
                    maxLength={PROJECT_INTAKE_SUBMIT_CONTACT_MAX}
                    value={submitterContact}
                    placeholder={t('fieldContactPlaceholder')}
                    onChange={(e) => setSubmitterContact(e.target.value)}
                    className="min-h-11"
                  />
                </div>
              )}
            </div>
          )}

          {customQuestions.length > 0 && (
            <div className="space-y-4 border-t border-border pt-4" data-testid={`${testIdPrefix}-custom-questions`}>
              {customQuestions.map((question) => {
                const inputId = `${idPrefix}-custom-${question.key}`;
                const errorId = `${inputId}-error`;
                const fieldValue = readOwnRecordValue(customValues, question.key) ?? '';
                const fieldError = readOwnRecordValue(customErrors, question.key);

                return (
                  <div
                    key={question.key}
                    className="space-y-1.5"
                    data-testid={`${testIdPrefix}-custom-field-${question.key}`}
                  >
                    <Label htmlFor={inputId} className="break-words">
                      <span>{question.label}</span>
                      {question.required && (
                        <>
                          <span className="text-destructive" aria-hidden="true"> *</span>
                          <span className="sr-only"> ({t('requiredMarker')})</span>
                        </>
                      )}
                    </Label>

                    {question.type === 'textarea' ? (
                      <Textarea
                        id={inputId}
                        data-testid={`${testIdPrefix}-custom-input-${question.key}`}
                        rows={3}
                        required={question.required}
                        aria-required={question.required ? 'true' : undefined}
                        aria-invalid={fieldError ? 'true' : undefined}
                        aria-describedby={fieldError ? errorId : undefined}
                        maxLength={PROJECT_INTAKE_CUSTOM_ANSWER_VALUE_MAX}
                        value={fieldValue}
                        placeholder={question.placeholder}
                        onChange={(e) => handleCustomValueChange(question.key, e.target.value)}
                      />
                    ) : question.type === 'select' ? (
                      <NativeSelect
                        id={inputId}
                        data-testid={`${testIdPrefix}-custom-input-${question.key}`}
                        required={question.required}
                        aria-required={question.required ? 'true' : undefined}
                        aria-invalid={fieldError ? 'true' : undefined}
                        aria-describedby={fieldError ? errorId : undefined}
                        value={fieldValue}
                        onChange={(e) => handleCustomValueChange(question.key, e.target.value)}
                        className="w-full [&>select]:min-h-11"
                      >
                        <NativeSelectOption value="">
                          {question.placeholder || t('customSelectPlaceholder')}
                        </NativeSelectOption>
                        {(question.options ?? []).map((opt) => (
                          <NativeSelectOption key={opt} value={opt}>
                            {opt}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    ) : (
                      <Input
                        id={inputId}
                        data-testid={`${testIdPrefix}-custom-input-${question.key}`}
                        type={question.type === 'date' ? 'date' : question.type === 'url' ? 'url' : 'text'}
                        required={question.required}
                        aria-required={question.required ? 'true' : undefined}
                        aria-invalid={fieldError ? 'true' : undefined}
                        aria-describedby={fieldError ? errorId : undefined}
                        maxLength={PROJECT_INTAKE_CUSTOM_ANSWER_VALUE_MAX}
                        value={fieldValue}
                        placeholder={
                          question.placeholder ??
                          (question.type === 'url' ? 'https://example.com' : undefined)
                        }
                        onChange={(e) => handleCustomValueChange(question.key, e.target.value)}
                        className="min-h-11"
                      />
                    )}

                    {fieldError && (
                      <p
                        id={errorId}
                        role="alert"
                        className="text-xs text-destructive"
                        data-testid={`${testIdPrefix}-custom-error-${question.key}`}
                      >
                        {customErrorLabel(fieldError)}
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          <p className="text-xs text-muted-foreground">{t('triageHint')}</p>

          <Button
            type="submit"
            className="min-h-11"
            data-testid={`${testIdPrefix}-submit-btn`}
            disabled={busy}
          >
            {busy ? t('submittingBtn') : t('submitBtn')}
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}

export function PublicIntakeView({
  state,
  token = '',
  onRetry,
}: {
  state: PublicIntakeState;
  token?: string | undefined;
  onRetry?: (() => void) | undefined;
}) {
  const t = useTranslations('projects.intake.public');
  const f = useFormat();
  const formatDay = (iso: string) => f.date(vietnamToday(new Date(iso)));
  const view = state.kind === 'ok' ? state.view : null;

  return (
    <main
      className="mx-auto min-h-screen max-w-2xl space-y-6 bg-background px-4 py-6 text-foreground"
      data-testid="public-intake-page"
    >
      <ScreenTitle name={view ? view.title : t('heading')} />
      {!view && (
        <header className="space-y-1">
          <h1 className="break-words text-xl font-semibold text-foreground">{t('heading')}</h1>
        </header>
      )}

      {state.kind === 'loading' && (
        <div data-testid="public-intake-loading">
          <PageSkeleton />
        </div>
      )}

      {state.kind === 'invalid' && (
        <div
          className="space-y-2 rounded-lg border border-border bg-card p-6 text-sm text-muted-foreground"
          role="alert"
          data-testid="public-intake-invalid"
        >
          <p className="font-medium text-foreground">{t('invalid')}</p>
          <p>{t('invalidHint')}</p>
        </div>
      )}

      {state.kind === 'rateLimited' && (
        <div className="space-y-3 rounded-lg border border-border bg-card p-6" data-testid="public-intake-rate-limited">
          <ErrorText>{t('rateLimited')}</ErrorText>
          {onRetry && (
            <Button variant="outline" className="min-h-11" onClick={onRetry}>
              {t('retry')}
            </Button>
          )}
        </div>
      )}

      {state.kind === 'error' && (
        <div className="space-y-3 rounded-lg border border-border bg-card p-6" data-testid="public-intake-error">
          <ErrorText>{t('error')}</ErrorText>
          {onRetry && (
            <Button variant="outline" className="min-h-11" onClick={onRetry}>
              {t('retry')}
            </Button>
          )}
        </div>
      )}

      {view && (
        <article className="space-y-4">
          <header className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-card px-5 py-4">
            <div className="min-w-0 space-y-0.5">
              <p className="text-xs font-medium text-muted-foreground" data-testid="public-intake-org">
                {t('sharedBy', { org: view.org })}
              </p>
              <h1 className="break-words text-base font-semibold text-foreground" data-testid="public-intake-project">
                {view.projectName}
              </h1>
            </div>
            {view.expiresAt && (
              <Badge variant="outline" data-testid="public-intake-expiry">
                {t('expiresOn', { date: formatDay(view.expiresAt) })}
              </Badge>
            )}
          </header>

          <PublicIntakeFormCard
            token={token}
            title={view.title}
            description={view.description}
            allowedFields={view.allowedFields}
            customQuestions={view.customQuestions}
            onInvalidLink={onRetry}
          />
        </article>
      )}
    </main>
  );
}

export function PublicIntakePage({ token }: { token: string }) {
  useEffect(() => addNoindexMeta(document), []);

  const query = useQuery({
    queryKey: ['projects.intake.public.view', token],
    queryFn: () => loadProjectIntakeView(token),
    enabled: token.trim().length > 0,
    retry: false,
    staleTime: 30_000,
  });

  let state: PublicIntakeState;
  if (token.trim().length === 0) {
    state = { kind: 'invalid' };
  } else if (query.isPending) {
    state = { kind: 'loading' };
  } else if (query.isError) {
    state = { kind: 'error' };
  } else if (query.data.kind === 'invalid') {
    state = { kind: 'invalid' };
  } else if (query.data.kind === 'rateLimited') {
    state = { kind: 'rateLimited' };
  } else {
    state = { kind: 'ok', view: query.data.view };
  }

  return <PublicIntakeView state={state} token={token} onRetry={() => void query.refetch()} />;
}

export function PublicIntakeHashPage() {
  const token = useSyncExternalStore(subscribeToPortalHash, intakeTokenOfHash, () => null);
  return <PublicIntakePage token={token ?? ''} />;
}
