// SPDX-License-Identifier: AGPL-3.0-only
// Org-level eSign automatic reminder cadence, default expiry, and Zalo OA preference card (#6520, #6593).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  SIGN_DEFAULT_EXPIRY_DAYS_MAX,
  SIGN_DEFAULT_EXPIRY_DAYS_MIN,
  SIGN_REMINDER_FIRST_DAYS_MAX,
  SIGN_REMINDER_FIRST_DAYS_MIN,
  SIGN_REMINDER_MAX_COUNT_MAX,
  SIGN_REMINDER_MAX_COUNT_MIN,
  SIGN_REMINDER_NOTE_MAX,
  SIGN_REMINDER_REPEAT_DAYS_MAX,
  SIGN_REMINDER_REPEAT_DAYS_MIN,
  type SignReminderSettings,
  type SignReminderSettingsSaveInput,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { Textarea } from '@ludy/ui/components/textarea';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import {
  canManageOrgReminders,
  DEFAULT_REMINDER_CADENCE_VALUES,
  SIGN_DEFAULT_EXPIRY_PRESETS,
  validateDefaultExpiryDaysInput,
  validateReminderCadenceInput,
} from '../../lib/sign-reminders.ts';
import { toast } from '../../lib/toast.ts';
import { ConfirmDialog } from '../confirm-dialog.tsx';
import { ErrorText, ListSkeleton } from '../ui.tsx';

export { canManageOrgReminders };

export interface SignReminderSettingsViewProps {
  role: string | null | undefined;
  slug?: string | null | undefined;
  saved: SignReminderSettings | null;
  configured: boolean;
  loading?: boolean | undefined;
  loadError?: unknown;
  saving?: boolean | undefined;
  resetting?: boolean | undefined;
  saveError?: unknown;
  resetError?: unknown;
  onSave?: ((input: Omit<SignReminderSettingsSaveInput, 'idempotencyKey'>) => Promise<void> | void) | undefined;
  onReset?: (() => Promise<void> | void) | undefined;
}

export function SignReminderSettingsView({
  role,
  slug,
  saved,
  configured,
  loading = false,
  loadError,
  saving = false,
  resetting = false,
  saveError,
  resetError,
  onSave,
  onReset,
}: SignReminderSettingsViewProps) {
  const t = useTranslations('sign.reminders');
  const idPrefix = useId();
  const canEdit = canManageOrgReminders(role);
  const prevSlugRef = useRef(slug);

  const [enabledDraft, setEnabledDraft] = useState<boolean | undefined>(undefined);
  const [firstDaysDraft, setFirstDaysDraft] = useState<string | undefined>(undefined);
  const [repeatDaysDraft, setRepeatDaysDraft] = useState<string | undefined>(undefined);
  const [maxCountDraft, setMaxCountDraft] = useState<string | undefined>(undefined);
  const [noteDraft, setNoteDraft] = useState<string | undefined>(undefined);
  const [defaultExpiryDraft, setDefaultExpiryDraft] = useState<string | undefined>(undefined);
  const [preExpiryDefaultDraft, setPreExpiryDefaultDraft] = useState<boolean | undefined>(undefined);
  const [zaloRemindDraft, setZaloRemindDraft] = useState<boolean | undefined>(undefined);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [confirmResetOpen, setConfirmResetOpen] = useState(false);

  const clearDrafts = () => {
    setEnabledDraft(undefined);
    setFirstDaysDraft(undefined);
    setRepeatDaysDraft(undefined);
    setMaxCountDraft(undefined);
    setNoteDraft(undefined);
    setDefaultExpiryDraft(undefined);
    setPreExpiryDefaultDraft(undefined);
    setZaloRemindDraft(undefined);
    setValidationError(null);
  };

  useEffect(() => {
    if (prevSlugRef.current !== slug) {
      prevSlugRef.current = slug;
      clearDrafts();
      setConfirmResetOpen(false);
    }
  }, [slug]);

  const base = saved ?? {
    ...DEFAULT_REMINDER_CADENCE_VALUES,
    version: 0,
    updatedAt: null,
  };

  const shown = {
    autoRemindEnabled: enabledDraft ?? base.autoRemindEnabled,
    firstDaysRaw: firstDaysDraft ?? String(base.firstReminderDays),
    repeatDaysRaw: repeatDaysDraft ?? String(base.repeatEveryDays),
    maxCountRaw: maxCountDraft ?? String(base.maxReminders),
    noteRaw: noteDraft ?? base.defaultReminderNote ?? '',
    defaultExpiryRaw:
      defaultExpiryDraft ?? (base.defaultExpiryDays === null ? '' : String(base.defaultExpiryDays)),
    autoRemindBeforeExpiryDefault: preExpiryDefaultDraft ?? base.autoRemindBeforeExpiryDefault,
    zaloRemindEnabled: zaloRemindDraft ?? base.zaloRemindEnabled,
  };

  const dirty =
    enabledDraft !== undefined ||
    firstDaysDraft !== undefined ||
    repeatDaysDraft !== undefined ||
    maxCountDraft !== undefined ||
    noteDraft !== undefined ||
    defaultExpiryDraft !== undefined ||
    preExpiryDefaultDraft !== undefined ||
    zaloRemindDraft !== undefined;

  const busy = saving || resetting;

  const validation = validateReminderCadenceInput({
    firstDaysRaw: shown.firstDaysRaw,
    repeatDaysRaw: shown.repeatDaysRaw,
    maxCountRaw: shown.maxCountRaw,
    noteRaw: shown.noteRaw,
  });
  const expiryValidation = validateDefaultExpiryDaysInput(shown.defaultExpiryRaw);

  const validationErrorMessage = !validation.ok
    ? validation.error === 'firstDaysRange'
      ? t('validation.firstDaysRange', {
          min: String(SIGN_REMINDER_FIRST_DAYS_MIN),
          max: String(SIGN_REMINDER_FIRST_DAYS_MAX),
        })
      : validation.error === 'repeatDaysRange'
        ? t('validation.repeatDaysRange', {
            min: String(SIGN_REMINDER_REPEAT_DAYS_MIN),
            max: String(SIGN_REMINDER_REPEAT_DAYS_MAX),
          })
        : validation.error === 'maxCountRange'
          ? t('validation.maxCountRange', {
              min: String(SIGN_REMINDER_MAX_COUNT_MIN),
              max: String(SIGN_REMINDER_MAX_COUNT_MAX),
            })
          : t('validation.noteTooLong', { max: String(SIGN_REMINDER_NOTE_MAX) })
    : !expiryValidation.ok
      ? t('validation.defaultExpiryDaysRange', {
          min: String(SIGN_DEFAULT_EXPIRY_DAYS_MIN),
          max: String(SIGN_DEFAULT_EXPIRY_DAYS_MAX),
        })
      : null;

  const handleSave = async () => {
    if (!canEdit || !onSave || busy) return;
    if (!validation.ok || !expiryValidation.ok) {
      setValidationError(validationErrorMessage);
      return;
    }
    setValidationError(null);
    try {
      await onSave({
        autoRemindEnabled: shown.autoRemindEnabled,
        firstReminderDays: validation.value.firstDays,
        repeatEveryDays: validation.value.repeatDays,
        maxReminders: validation.value.maxCount,
        defaultReminderNote: validation.value.note,
        defaultExpiryDays: expiryValidation.value,
        autoRemindBeforeExpiryDefault: shown.autoRemindBeforeExpiryDefault,
        zaloRemindEnabled: shown.zaloRemindEnabled,
      });
      clearDrafts();
    } catch {
      // Mutation errors are surfaced via saveError and toast.
    }
  };

  const handleConfirmReset = async () => {
    if (!canEdit || !onReset || busy) return;
    try {
      await onReset();
      clearDrafts();
      setConfirmResetOpen(false);
    } catch {
      // Mutation errors are surfaced via resetError and toast.
    }
  };

  return (
    <Card data-testid="sign-reminder-settings-card">
      <CardHeader className="space-y-2">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 space-y-1">
            <CardTitle className="text-base [overflow-wrap:anywhere]">{t('title')}</CardTitle>
            <CardDescription className="[overflow-wrap:anywhere]">{t('subtitle')}</CardDescription>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge
              variant={base.autoRemindEnabled ? 'success' : 'secondary'}
              data-testid="sign-reminder-enabled-badge"
            >
              {base.autoRemindEnabled ? t('statusEnabled') : t('statusDisabled')}
            </Badge>
            <Badge
              variant={configured ? 'outline' : 'secondary'}
              data-testid="sign-reminder-status-badge"
            >
              {configured ? t('statusConfigured') : t('statusDefault')}
            </Badge>
          </div>
        </div>
      </CardHeader>

      <CardContent className="space-y-4">
        {loading ? (
          <ListSkeleton />
        ) : loadError ? (
          <ErrorText>{errorMessage(loadError)}</ErrorText>
        ) : (
          <>
            {!canEdit ? (
              <Alert data-testid="sign-reminder-readonly-notice">
                <AlertDescription className="[overflow-wrap:anywhere]">{t('readOnlyNotice')}</AlertDescription>
              </Alert>
            ) : null}

            <div className="space-y-4 rounded-lg border border-border bg-card p-3.5">
              <label
                htmlFor={`${idPrefix}-auto-remind`}
                className="flex min-h-11 cursor-pointer items-start gap-3 text-sm text-foreground"
              >
                <Checkbox
                  id={`${idPrefix}-auto-remind`}
                  checked={shown.autoRemindEnabled}
                  disabled={!canEdit || busy}
                  className="mt-0.5"
                  onCheckedChange={(checked) => {
                    setEnabledDraft(checked === true);
                    setValidationError(null);
                  }}
                  data-testid="sign-reminder-enabled-checkbox"
                />
                <span className="min-w-0 space-y-0.5">
                  <span className="block font-medium [overflow-wrap:anywhere]">{t('autoRemindLabel')}</span>
                  <span className="block text-xs text-muted-foreground [overflow-wrap:anywhere]">
                    {t('autoRemindHint')}
                  </span>
                </span>
              </label>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="min-w-0 space-y-1.5">
                  <Label htmlFor={`${idPrefix}-first-days`} className="text-xs font-medium">
                    {t('firstDaysLabel')}
                  </Label>
                  <Input
                    id={`${idPrefix}-first-days`}
                    type="number"
                    min={SIGN_REMINDER_FIRST_DAYS_MIN}
                    max={SIGN_REMINDER_FIRST_DAYS_MAX}
                    step={1}
                    className="min-h-11"
                    disabled={!canEdit || busy}
                    value={shown.firstDaysRaw}
                    onChange={(e) => {
                      setFirstDaysDraft(e.target.value);
                      setValidationError(null);
                    }}
                    data-testid="sign-reminder-first-days-input"
                  />
                  <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                    {t('firstDaysHint', {
                      min: String(SIGN_REMINDER_FIRST_DAYS_MIN),
                      max: String(SIGN_REMINDER_FIRST_DAYS_MAX),
                    })}
                  </p>
                </div>

                <div className="min-w-0 space-y-1.5">
                  <Label htmlFor={`${idPrefix}-repeat-days`} className="text-xs font-medium">
                    {t('repeatDaysLabel')}
                  </Label>
                  <Input
                    id={`${idPrefix}-repeat-days`}
                    type="number"
                    min={SIGN_REMINDER_REPEAT_DAYS_MIN}
                    max={SIGN_REMINDER_REPEAT_DAYS_MAX}
                    step={1}
                    className="min-h-11"
                    disabled={!canEdit || busy}
                    value={shown.repeatDaysRaw}
                    onChange={(e) => {
                      setRepeatDaysDraft(e.target.value);
                      setValidationError(null);
                    }}
                    data-testid="sign-reminder-repeat-days-input"
                  />
                  <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                    {t('repeatDaysHint', {
                      min: String(SIGN_REMINDER_REPEAT_DAYS_MIN),
                      max: String(SIGN_REMINDER_REPEAT_DAYS_MAX),
                    })}
                  </p>
                </div>

                <div className="min-w-0 space-y-1.5">
                  <Label htmlFor={`${idPrefix}-max-count`} className="text-xs font-medium">
                    {t('maxCountLabel')}
                  </Label>
                  <Input
                    id={`${idPrefix}-max-count`}
                    type="number"
                    min={SIGN_REMINDER_MAX_COUNT_MIN}
                    max={SIGN_REMINDER_MAX_COUNT_MAX}
                    step={1}
                    className="min-h-11"
                    disabled={!canEdit || busy}
                    value={shown.maxCountRaw}
                    onChange={(e) => {
                      setMaxCountDraft(e.target.value);
                      setValidationError(null);
                    }}
                    data-testid="sign-reminder-max-count-input"
                  />
                  <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                    {t('maxCountHint', {
                      min: String(SIGN_REMINDER_MAX_COUNT_MIN),
                      max: String(SIGN_REMINDER_MAX_COUNT_MAX),
                    })}
                  </p>
                </div>
              </div>

              <div className="min-w-0 space-y-1.5">
                <Label htmlFor={`${idPrefix}-default-note`} className="text-xs font-medium">
                  {t('defaultNoteLabel')}
                </Label>
                <Textarea
                  id={`${idPrefix}-default-note`}
                  rows={2}
                  maxLength={SIGN_REMINDER_NOTE_MAX}
                  disabled={!canEdit || busy}
                  value={shown.noteRaw}
                  placeholder={t('defaultNotePlaceholder')}
                  onChange={(e) => {
                    setNoteDraft(e.target.value);
                    setValidationError(null);
                  }}
                  data-testid="sign-reminder-note-input"
                />
                <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                  {t('defaultNoteHint', { max: String(SIGN_REMINDER_NOTE_MAX) })}
                </p>
              </div>
            </div>

            <div className="space-y-4 rounded-lg border border-border bg-card p-3.5">
              <div className="min-w-0 space-y-2">
                <div className="space-y-0.5">
                  <Label htmlFor={`${idPrefix}-default-expiry-days`} className="text-sm font-medium">
                    {t('defaultExpiryLabel')}
                  </Label>
                  <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                    {t('defaultExpiryHint', {
                      min: String(SIGN_DEFAULT_EXPIRY_DAYS_MIN),
                      max: String(SIGN_DEFAULT_EXPIRY_DAYS_MAX),
                    })}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {SIGN_DEFAULT_EXPIRY_PRESETS.map((preset) => {
                    const presetValue = preset === null ? '' : String(preset);
                    const isSelected = shown.defaultExpiryRaw.trim() === presetValue;
                    return (
                      <Button
                        key={preset === null ? 'none' : String(preset)}
                        type="button"
                        size="sm"
                        variant={isSelected ? 'default' : 'outline'}
                        className="min-h-11"
                        disabled={!canEdit || busy}
                        onClick={() => {
                          setDefaultExpiryDraft(presetValue);
                          setValidationError(null);
                        }}
                        data-testid={`sign-reminder-expiry-preset-${preset === null ? 'none' : String(preset)}`}
                      >
                        {preset === null
                          ? t('defaultExpiryPresetNone')
                          : t('defaultExpiryPresetDays', { days: String(preset) })}
                      </Button>
                    );
                  })}
                </div>

                <div className="max-w-xs space-y-1">
                  <Input
                    id={`${idPrefix}-default-expiry-days`}
                    type="number"
                    min={SIGN_DEFAULT_EXPIRY_DAYS_MIN}
                    max={SIGN_DEFAULT_EXPIRY_DAYS_MAX}
                    step={1}
                    className="min-h-11"
                    disabled={!canEdit || busy}
                    value={shown.defaultExpiryRaw}
                    placeholder={t('defaultExpiryPlaceholder')}
                    onChange={(e) => {
                      setDefaultExpiryDraft(e.target.value);
                      setValidationError(null);
                    }}
                    data-testid="sign-reminder-default-expiry-input"
                  />
                </div>
              </div>

              <label
                htmlFor={`${idPrefix}-pre-expiry-default`}
                className="flex min-h-11 cursor-pointer items-start gap-3 text-sm text-foreground"
              >
                <Checkbox
                  id={`${idPrefix}-pre-expiry-default`}
                  checked={shown.autoRemindBeforeExpiryDefault}
                  disabled={!canEdit || busy}
                  className="mt-0.5"
                  onCheckedChange={(checked) => {
                    setPreExpiryDefaultDraft(checked === true);
                    setValidationError(null);
                  }}
                  data-testid="sign-reminder-pre-expiry-checkbox"
                />
                <span className="min-w-0 space-y-0.5">
                  <span className="block font-medium [overflow-wrap:anywhere]">{t('preExpiryDefaultLabel')}</span>
                  <span className="block text-xs text-muted-foreground [overflow-wrap:anywhere]">
                    {t('preExpiryDefaultHint')}
                  </span>
                </span>
              </label>

              <label
                htmlFor={`${idPrefix}-zalo-remind-enabled`}
                className="flex min-h-11 cursor-pointer items-start gap-3 text-sm text-foreground"
              >
                <Checkbox
                  id={`${idPrefix}-zalo-remind-enabled`}
                  checked={shown.zaloRemindEnabled}
                  disabled={!canEdit || busy}
                  className="mt-0.5"
                  onCheckedChange={(checked) => {
                    setZaloRemindDraft(checked === true);
                    setValidationError(null);
                  }}
                  data-testid="sign-reminder-zalo-enabled-checkbox"
                />
                <span className="min-w-0 space-y-0.5">
                  <span className="block font-medium [overflow-wrap:anywhere]">{t('zaloRemindLabel')}</span>
                  <span className="block text-xs text-muted-foreground [overflow-wrap:anywhere]">
                    {t('zaloRemindHint')}
                  </span>
                </span>
              </label>
            </div>

            {validationError ? (
              <div data-testid="sign-reminder-validation-error">
                <ErrorText>{validationError}</ErrorText>
              </div>
            ) : null}
            {saveError ? <ErrorText>{errorMessage(saveError)}</ErrorText> : null}
            {resetError ? <ErrorText>{errorMessage(resetError)}</ErrorText> : null}

            {canEdit ? (
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    className="min-h-11"
                    loading={saving}
                    disabled={busy}
                    onClick={() => void handleSave()}
                    data-testid="sign-reminder-save-btn"
                  >
                    {t('saveButton')}
                  </Button>
                  {dirty ? (
                    <Button
                      type="button"
                      variant="ghost"
                      className="min-h-11"
                      disabled={busy}
                      onClick={clearDrafts}
                      data-testid="sign-reminder-cancel-btn"
                    >
                      {t('cancelButton')}
                    </Button>
                  ) : null}
                </div>
                {configured ? (
                  <Button
                    type="button"
                    variant="outline"
                    className="min-h-11"
                    loading={resetting}
                    disabled={busy}
                    onClick={() => setConfirmResetOpen(true)}
                    data-testid="sign-reminder-reset-btn"
                  >
                    {t('resetButton')}
                  </Button>
                ) : null}
              </div>
            ) : null}
          </>
        )}
      </CardContent>

      <ConfirmDialog
        open={confirmResetOpen}
        onOpenChange={setConfirmResetOpen}
        title={t('resetConfirmTitle')}
        description={t('resetConfirmDescription')}
        confirm={t('resetConfirmAction')}
        destructive
        disabled={resetting}
        onConfirm={() => void handleConfirmReset()}
      />
    </Card>
  );
}

export function SignReminderSettingsCard({
  slug,
  role,
}: {
  slug: string | null;
  role: string | null | undefined;
}) {
  const t = useTranslations('sign.reminders');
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
          queryKey: ['sign', 'reminderSettings', 'get', 'noop'],
          queryFn: async () => ({
            configured: false,
            settings: {
              ...DEFAULT_REMINDER_CADENCE_VALUES,
              defaultExpiryDays: null,
              autoRemindBeforeExpiryDefault: true,
              zaloRemindEnabled: true,
              approvalThresholdEnabled: false,
              approvalThresholdVnd: null,
              version: 0,
              updatedAt: null,
            },
          }),
          enabled: false,
        },
  );

  const invalidateSettings = async () => {
    if (!reminderOrpc) return;
    await queryClient.invalidateQueries({ queryKey: reminderOrpc.get.key() });
  };

  const saveMutation = useMutation(
    reminderOrpc
      ? {
          ...reminderOrpc.save.mutationOptions(),
          onSuccess: async () => {
            toast(t('savedToast'));
            await invalidateSettings();
          },
          onError: (err) => toast(errorMessage(err), 'error'),
        }
      : {
          mutationFn: async (_input: Omit<SignReminderSettingsSaveInput, 'idempotencyKey'>) => {
            throw new Error('sign.reminder_settings.save unavailable');
          },
        },
  );

  const resetMutation = useMutation(
    reminderOrpc
      ? {
          ...reminderOrpc.reset.mutationOptions(),
          onSuccess: async () => {
            toast(t('resetToast'));
            await invalidateSettings();
          },
          onError: (err) => toast(errorMessage(err), 'error'),
        }
      : {
          mutationFn: async (_input: Record<string, never>) => {
            throw new Error('sign.reminder_settings.reset unavailable');
          },
        },
  );

  return (
    <SignReminderSettingsView
      role={role}
      slug={slug}
      saved={settingsQuery.data?.settings ?? null}
      configured={Boolean(settingsQuery.data?.configured)}
      loading={reminderOrpc ? settingsQuery.isPending : false}
      loadError={settingsQuery.error}
      saving={saveMutation.isPending}
      resetting={resetMutation.isPending}
      saveError={saveMutation.error}
      resetError={resetMutation.error}
      onSave={async (input) => {
        await saveMutation.mutateAsync(input);
      }}
      onReset={async () => {
        await resetMutation.mutateAsync({});
      }}
    />
  );
}
