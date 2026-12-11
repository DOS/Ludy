// SPDX-License-Identifier: AGPL-3.0-only
// eSign Slice 46 (#8019, Refs #3318, #3319): org-level custom Zalo/Email reminder message
// templates per contract category (100% AI-off, owner/admin editable, member read-only).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useId, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  SIGN_REMINDER_TEMPLATE_BODY_MAX,
  SIGN_REMINDER_TEMPLATE_CATEGORIES,
  SIGN_REMINDER_TEMPLATE_SUBJECT_MAX,
  SIGN_REMINDER_TEMPLATE_ZALO_MAX,
  type SignReminderSettings,
  type SignReminderSettingsSaveInput,
  type SignReminderTemplateCategory,
  type SignReminderTemplatesMap,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import {
  SIGN_REMINDER_TEMPLATE_PLACEHOLDERS,
  getDefaultReminderTemplate,
  interpolateReminderTemplate,
  isCategoryCustomized,
  resolveReminderTemplate,
} from '../../lib/sign-reminder-templates.ts';
import { DEFAULT_REMINDER_CADENCE_VALUES } from '../../lib/sign-reminders.ts';
import { toast } from '../../lib/toast.ts';
import { ErrorText } from '../ui.tsx';

export function canManageSignReminderTemplates(role: string | null | undefined): boolean {
  return role === 'owner' || role === 'admin';
}

const DEFAULT_FALLBACK_SETTINGS: SignReminderSettings = {
  ...DEFAULT_REMINDER_CADENCE_VALUES,
  defaultExpiryDays: null,
  autoRemindBeforeExpiryDefault: true,
  zaloRemindEnabled: true,
  approvalThresholdEnabled: false,
  approvalThresholdVnd: null,
  reminderTemplates: {},
  version: 0,
  updatedAt: null,
};

type TemplateFieldKey = 'emailSubject' | 'emailBody' | 'zaloMessage';

export type ReminderTemplateDraftsMap = Partial<
  Record<SignReminderTemplateCategory, { emailSubject: string; emailBody: string; zaloMessage: string }>
>;

export type BuildReminderTemplatesSaveResult =
  | { ok: true; reminderTemplates: SignReminderTemplatesMap }
  | { ok: false; field: TemplateFieldKey; max: number; category: SignReminderTemplateCategory };

/**
 * Validates and merges all edited category drafts in `draftsByCategory` with untouched
 * `savedTemplates`, omitting a category only when its edited draft matches the locale default
 * or is empty.
 */
export function buildReminderTemplatesSavePayload(
  savedTemplates: SignReminderTemplatesMap,
  draftsByCategory: ReminderTemplateDraftsMap,
  locale: 'vi' | 'en',
): BuildReminderTemplatesSaveResult {
  const nextMap: SignReminderTemplatesMap = {};
  for (const cat of SIGN_REMINDER_TEMPLATE_CATEGORIES) {
    const draft = draftsByCategory[cat];
    if (!draft) {
      if (savedTemplates[cat]) {
        nextMap[cat] = savedTemplates[cat];
      }
      continue;
    }

    const subject = draft.emailSubject.trim();
    const body = draft.emailBody.trim();
    const zalo = draft.zaloMessage.trim();

    if (subject.length > SIGN_REMINDER_TEMPLATE_SUBJECT_MAX) {
      return { ok: false, field: 'emailSubject', max: SIGN_REMINDER_TEMPLATE_SUBJECT_MAX, category: cat };
    }
    if (body.length > SIGN_REMINDER_TEMPLATE_BODY_MAX) {
      return { ok: false, field: 'emailBody', max: SIGN_REMINDER_TEMPLATE_BODY_MAX, category: cat };
    }
    if (zalo.length > SIGN_REMINDER_TEMPLATE_ZALO_MAX) {
      return { ok: false, field: 'zaloMessage', max: SIGN_REMINDER_TEMPLATE_ZALO_MAX, category: cat };
    }

    const defaults = getDefaultReminderTemplate(cat, locale);
    const matchesDefault =
      subject === defaults.emailSubject &&
      body === defaults.emailBody &&
      zalo === defaults.zaloMessage;

    if (!matchesDefault && (subject.length > 0 || body.length > 0 || zalo.length > 0)) {
      nextMap[cat] = {
        ...(subject.length > 0 ? { emailSubject: subject } : {}),
        ...(body.length > 0 ? { emailBody: body } : {}),
        ...(zalo.length > 0 ? { zaloMessage: zalo } : {}),
      };
    }
  }
  return { ok: true, reminderTemplates: nextMap };
}

export interface SignReminderTemplatesViewProps {
  role: string | null | undefined;
  orgName?: string | null | undefined;
  saved: SignReminderSettings | null;
  loading?: boolean | undefined;
  saving?: boolean | undefined;
  error?: string | null | undefined;
  onSave?: ((reminderTemplates: SignReminderTemplatesMap) => void) | undefined;
}

export function SignReminderTemplatesView({
  role,
  orgName = null,
  saved,
  loading = false,
  saving = false,
  error = null,
  onSave,
}: SignReminderTemplatesViewProps) {
  const t = useTranslations('sign.reminderTemplates');
  const locale: 'vi' | 'en' = useLocale().startsWith('en') ? 'en' : 'vi';
  const canEdit = canManageSignReminderTemplates(role);
  const idPrefix = useId();

  const savedTemplates: SignReminderTemplatesMap = saved?.reminderTemplates ?? {};
  const [selectedCategory, setSelectedCategory] = useState<SignReminderTemplateCategory>('service_contract');
  const [activeField, setActiveField] = useState<TemplateFieldKey>('emailBody');
  const [draftsByCategory, setDraftsByCategory] = useState<ReminderTemplateDraftsMap>({});
  const [validationError, setValidationError] = useState<string | null>(null);

  const resolvedSaved = resolveReminderTemplate(selectedCategory, savedTemplates, locale);
  const currentDraft = draftsByCategory[selectedCategory] ?? resolvedSaved;
  const categoryCustomized = isCategoryCustomized(selectedCategory, savedTemplates);

  const customizedCount = SIGN_REMINDER_TEMPLATE_CATEGORIES.filter((cat) =>
    isCategoryCustomized(cat, savedTemplates),
  ).length;

  const updateDraftField = (field: TemplateFieldKey, value: string) => {
    setDraftsByCategory((prev) => {
      const existing = prev[selectedCategory] ?? resolvedSaved;
      return {
        ...prev,
        [selectedCategory]: {
          ...existing,
          [field]: value,
        },
      };
    });
    setValidationError(null);
  };

  const handleAppendPlaceholder = (token: string) => {
    if (!canEdit || loading || saving) return;
    const currentValue = currentDraft[activeField];
    const separator = currentValue.length > 0 && !currentValue.endsWith(' ') && !currentValue.endsWith('\n') ? ' ' : '';
    updateDraftField(activeField, `${currentValue}${separator}${token}`);
  };

  const handleResetCategory = () => {
    if (!canEdit || !onSave) return;
    const nextMap: SignReminderTemplatesMap = {};
    for (const cat of SIGN_REMINDER_TEMPLATE_CATEGORIES) {
      if (cat === selectedCategory) continue;
      if (savedTemplates[cat]) {
        nextMap[cat] = savedTemplates[cat];
      }
    }
    setDraftsByCategory((prev) => {
      const next = { ...prev };
      delete next[selectedCategory];
      return next;
    });
    setValidationError(null);
    onSave(nextMap);
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canEdit || !onSave) return;

    const result = buildReminderTemplatesSavePayload(savedTemplates, draftsByCategory, locale);
    if (!result.ok) {
      setSelectedCategory(result.category);
      if (result.field === 'emailSubject') {
        setValidationError(t('validationSubjectTooLong', { max: String(result.max) }));
      } else if (result.field === 'emailBody') {
        setValidationError(t('validationBodyTooLong', { max: String(result.max) }));
      } else {
        setValidationError(t('validationZaloTooLong', { max: String(result.max) }));
      }
      return;
    }

    setValidationError(null);
    setDraftsByCategory({});
    onSave(result.reminderTemplates);
  };

  const sampleVars = {
    signerName: t('sampleSignerName'),
    contractTitle: t('sampleContractTitle'),
    deadlineText: t('sampleDeadline'),
    companyName: orgName?.trim() || t('sampleCompanyName'),
  };

  const previewSubject = interpolateReminderTemplate(currentDraft.emailSubject, sampleVars, locale);
  const previewEmailBody = interpolateReminderTemplate(currentDraft.emailBody, sampleVars, locale);
  const previewZalo = interpolateReminderTemplate(currentDraft.zaloMessage, sampleVars, locale);

  return (
    <Card data-testid="sign-reminder-templates-card">
      <CardHeader className="space-y-1">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-base">{t('title')}</CardTitle>
          <Badge
            variant={customizedCount > 0 ? 'brand' : 'secondary'}
            data-testid="sign-reminder-templates-count-badge"
          >
            {customizedCount > 0
              ? t('statusCustomized', {
                  count: String(customizedCount),
                  total: String(SIGN_REMINDER_TEMPLATE_CATEGORIES.length),
                })
              : t('statusDefault')}
          </Badge>
        </div>
        <CardDescription className="text-xs">{t('description')}</CardDescription>
      </CardHeader>

      <CardContent className="space-y-4 text-xs">
        {!canEdit ? (
          <Alert data-testid="sign-reminder-templates-readonly-banner">
            <AlertDescription className="text-xs">{t('readOnlyNotice')}</AlertDescription>
          </Alert>
        ) : null}

        {error ? <ErrorText>{error}</ErrorText> : null}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="max-w-md space-y-1.5">
            <Label htmlFor={`${idPrefix}-category`} className="text-xs font-medium text-foreground">
              {t('categoryLabel')}
            </Label>
            <NativeSelect
              id={`${idPrefix}-category`}
              className="min-h-11 w-full [&_select]:min-h-11"
              disabled={loading || saving}
              value={selectedCategory}
              onChange={(event) => {
                setSelectedCategory(event.target.value as SignReminderTemplateCategory);
                setValidationError(null);
              }}
              data-testid="sign-reminder-templates-category-select"
            >
              {SIGN_REMINDER_TEMPLATE_CATEGORIES.map((category) => (
                <NativeSelectOption key={category} value={category}>
                  {isCategoryCustomized(category, savedTemplates)
                    ? `${t(`categories.${category}`)} (${t('customTag')})`
                    : t(`categories.${category}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>

          <div className="space-y-1.5 rounded-lg border border-border bg-muted/20 p-3">
            <p className="text-xs font-medium text-foreground">{t('placeholdersTitle')}</p>
            <p className="text-xs text-muted-foreground">{t('placeholdersHint')}</p>
            <div className="flex flex-wrap gap-1.5 pt-1">
              {SIGN_REMINDER_TEMPLATE_PLACEHOLDERS.map((token) => (
                <Button
                  key={token}
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11 font-mono text-xs"
                  disabled={!canEdit || loading || saving}
                  onClick={() => handleAppendPlaceholder(token)}
                  data-testid={`sign-reminder-placeholder-${token.replace(/[{}]/g, '')}`}
                >
                  {token}
                </Button>
              ))}
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor={`${idPrefix}-subject`} className="text-xs font-medium text-foreground">
                {t('emailSubjectLabel')}
              </Label>
              <span className="text-xs text-muted-foreground tabular-nums">
                {t('charCount', {
                  count: String(currentDraft.emailSubject.length),
                  max: String(SIGN_REMINDER_TEMPLATE_SUBJECT_MAX),
                })}
              </span>
            </div>
            <Input
              id={`${idPrefix}-subject`}
              type="text"
              className="min-h-11 text-xs"
              maxLength={SIGN_REMINDER_TEMPLATE_SUBJECT_MAX}
              disabled={!canEdit || loading || saving}
              value={currentDraft.emailSubject}
              onFocus={() => setActiveField('emailSubject')}
              onChange={(event) => updateDraftField('emailSubject', event.target.value)}
              data-testid="sign-reminder-template-subject-input"
            />
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor={`${idPrefix}-email-body`} className="text-xs font-medium text-foreground">
                {t('emailBodyLabel')}
              </Label>
              <span className="text-xs text-muted-foreground tabular-nums">
                {t('charCount', {
                  count: String(currentDraft.emailBody.length),
                  max: String(SIGN_REMINDER_TEMPLATE_BODY_MAX),
                })}
              </span>
            </div>
            <Textarea
              id={`${idPrefix}-email-body`}
              rows={3}
              className="text-xs"
              maxLength={SIGN_REMINDER_TEMPLATE_BODY_MAX}
              disabled={!canEdit || loading || saving}
              value={currentDraft.emailBody}
              onFocus={() => setActiveField('emailBody')}
              onChange={(event) => updateDraftField('emailBody', event.target.value)}
              data-testid="sign-reminder-template-email-body-input"
            />
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor={`${idPrefix}-zalo-message`} className="text-xs font-medium text-foreground">
                {t('zaloMessageLabel')}
              </Label>
              <span className="text-xs text-muted-foreground tabular-nums">
                {t('charCount', {
                  count: String(currentDraft.zaloMessage.length),
                  max: String(SIGN_REMINDER_TEMPLATE_ZALO_MAX),
                })}
              </span>
            </div>
            <Textarea
              id={`${idPrefix}-zalo-message`}
              rows={3}
              className="text-xs"
              maxLength={SIGN_REMINDER_TEMPLATE_ZALO_MAX}
              disabled={!canEdit || loading || saving}
              value={currentDraft.zaloMessage}
              onFocus={() => setActiveField('zaloMessage')}
              onChange={(event) => updateDraftField('zaloMessage', event.target.value)}
              data-testid="sign-reminder-template-zalo-input"
            />
          </div>

          <div
            className="space-y-2 rounded-lg border border-border bg-muted/20 p-3"
            data-testid="sign-reminder-template-preview"
          >
            <p className="text-xs font-semibold text-foreground">{t('previewTitle')}</p>
            <div className="space-y-1">
              <p className="text-xs font-medium text-muted-foreground">{t('previewEmailLabel')}</p>
              <p className="text-xs font-medium text-foreground [overflow-wrap:anywhere]">{previewSubject}</p>
              <p className="whitespace-pre-line text-xs text-muted-foreground [overflow-wrap:anywhere]">
                {previewEmailBody}
              </p>
            </div>
            <div className="space-y-1 border-t border-border pt-2">
              <p className="text-xs font-medium text-muted-foreground">{t('previewZaloLabel')}</p>
              <p className="whitespace-pre-line text-xs text-muted-foreground [overflow-wrap:anywhere]">
                {previewZalo}
              </p>
            </div>
          </div>

          {validationError ? (
            <p
              className="text-xs font-medium text-destructive"
              role="alert"
              data-testid="sign-reminder-templates-error"
            >
              {validationError}
            </p>
          ) : null}

          {canEdit ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="submit"
                size="sm"
                className="min-h-11"
                disabled={loading || saving}
                data-testid="sign-reminder-templates-save-btn"
              >
                {saving ? t('saving') : t('saveButton')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11"
                disabled={loading || saving || (!categoryCustomized && !draftsByCategory[selectedCategory])}
                onClick={handleResetCategory}
                data-testid="sign-reminder-templates-reset-btn"
              >
                {t('resetCategoryButton')}
              </Button>
            </div>
          ) : null}
        </form>
      </CardContent>
    </Card>
  );
}

export function SignReminderTemplatesCard({
  slug,
  role,
  orgName,
}: {
  slug: string | null;
  role: string | null | undefined;
  orgName?: string | null | undefined;
}) {
  const t = useTranslations('sign.reminderTemplates');
  const reminderOrpc = (
    orpc as { sign?: { reminderSettings?: typeof orpc.sign.reminderSettings } } | undefined
  )?.sign?.reminderSettings;

  const settingsQuery = useQuery(
    reminderOrpc
      ? {
          ...reminderOrpc.get.queryOptions({ input: {} }),
          enabled: Boolean(slug),
        }
      : {
          queryKey: ['sign', 'reminderSettings', 'get', 'templates-noop'],
          queryFn: async () => ({
            configured: false,
            settings: DEFAULT_FALLBACK_SETTINGS,
          }),
          enabled: false,
        },
  );

  const saveMutation = useMutation(
    reminderOrpc
      ? {
          ...reminderOrpc.save.mutationOptions(),
          onSuccess: async () => {
            toast(t('savedToast'));
            await queryClient.invalidateQueries({ queryKey: reminderOrpc.get.key() });
          },
          onError: (err) => toast(errorMessage(err), 'error'),
        }
      : {
          mutationFn: async (_input: Omit<SignReminderSettingsSaveInput, 'idempotencyKey'>) => {
            throw new Error('sign.reminder_settings.save unavailable');
          },
        },
  );

  const current = settingsQuery.data?.settings ?? DEFAULT_FALLBACK_SETTINGS;

  return (
    <SignReminderTemplatesView
      role={role}
      orgName={orgName}
      saved={settingsQuery.data?.settings ?? null}
      loading={reminderOrpc ? settingsQuery.isPending : false}
      saving={saveMutation.isPending}
      error={settingsQuery.error ? errorMessage(settingsQuery.error) : null}
      onSave={(reminderTemplates) => {
        saveMutation.mutate({
          autoRemindEnabled: current.autoRemindEnabled,
          firstReminderDays: current.firstReminderDays,
          repeatEveryDays: current.repeatEveryDays,
          maxReminders: current.maxReminders,
          defaultReminderNote: current.defaultReminderNote,
          defaultExpiryDays: current.defaultExpiryDays,
          autoRemindBeforeExpiryDefault: current.autoRemindBeforeExpiryDefault,
          zaloRemindEnabled: current.zaloRemindEnabled,
          approvalThresholdEnabled: current.approvalThresholdEnabled,
          approvalThresholdVnd: current.approvalThresholdVnd,
          reminderTemplates,
        });
      }}
    />
  );
}
