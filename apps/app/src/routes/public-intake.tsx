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
  loadProjectIntakeView,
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
  onInvalidLink,
  testIdPrefix = 'public-intake',
}: {
  token: string;
  title: string;
  description: string | null;
  allowedFields: ProjectIntakeAllowedFields;
  customQuestions?: readonly ProjectIntakeCustomQuestion[] | undefined;
  onInvalidLink?: (() => void) | undefined;
  testIdPrefix?: string | undefined;
}) {
  const t = useTranslations('projects.intake.public');
  const tPriority = useTranslations('projects.triage.priorities');
  const idPrefix = useId();
  const [reqTitle, setReqTitle] = useState('');
  const [reqDesc, setReqDesc] = useState('');
  const [reqPriority, setReqPriority] = useState<ProjectIntakePriority>('none');
  const [submitterName, setSubmitterName] = useState('');
  const [submitterContact, setSubmitterContact] = useState('');
  const [customValues, setCustomValues] = useState<Record<string, string>>({});
  const [customErrors, setCustomErrors] = useState<Record<string, IntakeCustomAnswerErrorCode>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submittedAt, setSubmittedAt] = useState<string | null>(null);

  useEffect(() => {
    setReqTitle('');
    setReqDesc('');
    setReqPriority('none');
    setSubmitterName('');
    setSubmitterContact('');
    setError(null);
    setSubmittedAt(null);
    setCustomValues({});
    setCustomErrors({});
  }, [token]);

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
    if (!token.trim() || !reqTitle.trim()) return;

    const validatedCustom = validateIntakeCustomAnswers(customQuestions, customValues);
    if (!validatedCustom.ok) {
      setCustomErrors(validatedCustom.errors);
      setError(t('invalidInput'));
      return;
    }

    setBusy(true);
    setError(null);
    setCustomErrors({});
    try {
      const res = await submitProjectIntakeForm({
        token,
        title: reqTitle.trim(),
        ...(allowedFields.description && reqDesc.trim() ? { description: reqDesc.trim() } : {}),
        ...(allowedFields.priority ? { priority: reqPriority } : {}),
        ...(allowedFields.submitterName && submitterName.trim() ? { submitterName: submitterName.trim() } : {}),
        ...(allowedFields.submitterContact && submitterContact.trim()
          ? { submitterContact: submitterContact.trim() }
          : {}),
        ...(validatedCustom.answers.length > 0 ? { customAnswers: validatedCustom.answers } : {}),
      });
      if (res.kind === 'ok') {
        setSubmittedAt(res.submittedAt);
        setReqTitle('');
        setReqDesc('');
        setReqPriority('none');
        setSubmitterName('');
        setSubmitterContact('');
        setCustomValues({});
        setCustomErrors({});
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

  if (submittedAt) {
    return (
      <Card data-testid={`${testIdPrefix}-receipt`}>
        <CardHeader>
          <CardTitle className="text-lg">{t('receiptTitle')}</CardTitle>
          <CardDescription>{t('receiptBody')}</CardDescription>
        </CardHeader>
        <CardContent>
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            data-testid={`${testIdPrefix}-submit-another-btn`}
            onClick={() => {
              setSubmittedAt(null);
              setError(null);
            }}
          >
            {t('submitAnother')}
          </Button>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="break-words text-lg" data-testid={`${testIdPrefix}-title`}>
          {title}
        </CardTitle>
        {description && (
          <CardDescription className="break-words whitespace-pre-line">{description}</CardDescription>
        )}
      </CardHeader>
      <CardContent>
        <form
          noValidate
          onSubmit={(e) => void handleSubmit(e)}
          className="space-y-4"
          data-testid={`${testIdPrefix}-form`}
        >
          {error && <ErrorText>{error}</ErrorText>}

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
              maxLength={PROJECT_INTAKE_SUBMIT_TITLE_MAX}
              value={reqTitle}
              placeholder={t('fieldTitlePlaceholder')}
              onChange={(e) => setReqTitle(e.target.value)}
              className="min-h-11"
            />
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
            disabled={busy || !reqTitle.trim()}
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
