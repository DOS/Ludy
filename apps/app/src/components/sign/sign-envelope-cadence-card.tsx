// SPDX-License-Identifier: AGPL-3.0-only
// Per-envelope auto-reminder cadence editor and stalled-signing alert (#6520, Slice 11b).
import { useEffect, useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  SIGN_REMINDER_FIRST_DAYS_MAX,
  SIGN_REMINDER_FIRST_DAYS_MIN,
  SIGN_REMINDER_MAX_COUNT_MAX,
  SIGN_REMINDER_MAX_COUNT_MIN,
  SIGN_REMINDER_NOTE_MAX,
  SIGN_REMINDER_REPEAT_DAYS_MAX,
  SIGN_REMINDER_REPEAT_DAYS_MIN,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { Textarea } from '@ludy/ui/components/textarea';
import { errorMessage } from '../../lib/api.ts';
import { useFormat } from '../../i18n/provider.tsx';
import type { SignEnvelopeStatus } from '../../lib/sign-fields.ts';
import { DEFAULT_REMINDER_CADENCE_VALUES, validateReminderCadenceInput } from '../../lib/sign-reminders.ts';
import { ErrorText } from '../ui.tsx';

export interface SignEnvelopeCadenceCardProps {
  envelopeId: string;
  envelopeStatus: SignEnvelopeStatus;
  autoRemindCadenceEnabled?: boolean | undefined;
  reminderFirstDays?: number | undefined;
  reminderRepeatDays?: number | undefined;
  reminderMaxCount?: number | undefined;
  reminderCustomNote?: string | null | undefined;
  canEdit: boolean;
  expiresAt?: string | null | undefined;
  canExtendExpiry?: boolean | undefined;
  onOpenExtendExpiry?: (() => void) | undefined;
  hasStalledSigner?: boolean | undefined;
  canManualRemind?: boolean | undefined;
  onOpenSmartRemind?: (() => void) | undefined;
  saving?: boolean | undefined;
  saveError?: unknown;
  onSave?: (
    input: {
      autoRemindCadenceEnabled: boolean;
      reminderFirstDays: number;
      reminderRepeatDays: number;
      reminderMaxCount: number;
      reminderCustomNote: string | null;
    },
  ) => Promise<void> | void;
}

export function SignEnvelopeCadenceCard({
  envelopeId,
  envelopeStatus,
  autoRemindCadenceEnabled = DEFAULT_REMINDER_CADENCE_VALUES.autoRemindEnabled,
  reminderFirstDays = DEFAULT_REMINDER_CADENCE_VALUES.firstReminderDays,
  reminderRepeatDays = DEFAULT_REMINDER_CADENCE_VALUES.repeatEveryDays,
  reminderMaxCount = DEFAULT_REMINDER_CADENCE_VALUES.maxReminders,
  reminderCustomNote = null,
  canEdit,
  expiresAt = null,
  canExtendExpiry = false,
  onOpenExtendExpiry,
  hasStalledSigner = false,
  canManualRemind = false,
  onOpenSmartRemind,
  saving = false,
  saveError,
  onSave,
}: SignEnvelopeCadenceCardProps) {
  const t = useTranslations('sign.reminders');
  const f = useFormat();
  const idPrefix = useId();
  const prevEnvelopeIdRef = useRef(envelopeId);

  const [enabledDraft, setEnabledDraft] = useState<boolean | undefined>(undefined);
  const [firstDaysDraft, setFirstDaysDraft] = useState<string | undefined>(undefined);
  const [repeatDaysDraft, setRepeatDaysDraft] = useState<string | undefined>(undefined);
  const [maxCountDraft, setMaxCountDraft] = useState<string | undefined>(undefined);
  const [noteDraft, setNoteDraft] = useState<string | undefined>(undefined);
  const [validationError, setValidationError] = useState<string | null>(null);

  const clearDrafts = () => {
    setEnabledDraft(undefined);
    setFirstDaysDraft(undefined);
    setRepeatDaysDraft(undefined);
    setMaxCountDraft(undefined);
    setNoteDraft(undefined);
    setValidationError(null);
  };

  useEffect(() => {
    if (prevEnvelopeIdRef.current !== envelopeId) {
      prevEnvelopeIdRef.current = envelopeId;
      clearDrafts();
    }
  }, [envelopeId]);

  const isStatusEditable =
    envelopeStatus === 'draft' || envelopeStatus === 'sent' || envelopeStatus === 'in_progress';
  const editable = canEdit && isStatusEditable;

  const shown = {
    enabled: enabledDraft ?? autoRemindCadenceEnabled,
    firstDaysRaw: firstDaysDraft ?? String(reminderFirstDays),
    repeatDaysRaw: repeatDaysDraft ?? String(reminderRepeatDays),
    maxCountRaw: maxCountDraft ?? String(reminderMaxCount),
    noteRaw: noteDraft ?? reminderCustomNote ?? '',
  };

  const dirty =
    enabledDraft !== undefined ||
    firstDaysDraft !== undefined ||
    repeatDaysDraft !== undefined ||
    maxCountDraft !== undefined ||
    noteDraft !== undefined;

  const validation = validateReminderCadenceInput({
    firstDaysRaw: shown.firstDaysRaw,
    repeatDaysRaw: shown.repeatDaysRaw,
    maxCountRaw: shown.maxCountRaw,
    noteRaw: shown.noteRaw,
  });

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
    : null;

  const handleSave = async () => {
    if (!editable || !onSave || saving) return;
    if (!validation.ok) {
      setValidationError(validationErrorMessage);
      return;
    }
    setValidationError(null);
    try {
      await onSave({
        autoRemindCadenceEnabled: shown.enabled,
        reminderFirstDays: validation.value.firstDays,
        reminderRepeatDays: validation.value.repeatDays,
        reminderMaxCount: validation.value.maxCount,
        reminderCustomNote: validation.value.note,
      });
      clearDrafts();
    } catch {
      // Mutation errors are surfaced via saveError and toast.
    }
  };

  return (
    <Card data-testid="sign-envelope-cadence-card">
      <CardHeader className="space-y-2 pb-2">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 space-y-0.5">
            <CardTitle className="text-sm [overflow-wrap:anywhere]">{t('envelope.title')}</CardTitle>
            <CardDescription className="text-xs [overflow-wrap:anywhere]">{t('envelope.subtitle')}</CardDescription>
          </div>
          <Badge
            variant={autoRemindCadenceEnabled ? 'success' : 'secondary'}
            data-testid="env-cadence-status-badge"
          >
            {autoRemindCadenceEnabled
              ? t('envelope.enabledBadge', {
                  first: String(reminderFirstDays),
                  repeat: String(reminderRepeatDays),
                  max: String(reminderMaxCount),
                })
              : t('envelope.disabledBadge')}
          </Badge>
        </div>
      </CardHeader>

      <CardContent className="space-y-3 text-xs">
        {canExtendExpiry && onOpenExtendExpiry ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-card px-2.5 py-2"
            data-testid="env-cadence-expiry-row"
          >
            <div className="min-w-0 space-y-0.5">
              <p className="font-medium text-foreground [overflow-wrap:anywhere]">{t('extendExpiry.cardLabel')}</p>
              <p className="text-[11px] text-muted-foreground [overflow-wrap:anywhere]" data-testid="env-cadence-expiry-value">
                {expiresAt ? f.dateTime(expiresAt) : t('extendExpiry.noCurrentDeadline')}
              </p>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11 shrink-0"
              onClick={onOpenExtendExpiry}
              data-testid="env-cadence-extend-expiry-btn"
            >
              {t('extendExpiry.openButton')}
            </Button>
          </div>
        ) : null}

        {hasStalledSigner ? (
          <Alert variant="destructive" data-testid="env-cadence-stalled-alert">
            <AlertTitle className="[overflow-wrap:anywhere]">{t('envelope.stalledTitle')}</AlertTitle>
            <AlertDescription className="space-y-2 [overflow-wrap:anywhere]">
              <p>{t('envelope.stalledDescription')}</p>
              {canManualRemind && onOpenSmartRemind ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11"
                  onClick={onOpenSmartRemind}
                  data-testid="env-cadence-stalled-remind-btn"
                >
                  {t('envelope.stalledAction')}
                </Button>
              ) : null}
            </AlertDescription>
          </Alert>
        ) : null}

        {!isStatusEditable ? (
          <p className="text-muted-foreground [overflow-wrap:anywhere]" data-testid="env-cadence-closed-notice">
            {t('envelope.closedNotice')}
          </p>
        ) : !canEdit ? (
          <p className="text-muted-foreground [overflow-wrap:anywhere]" data-testid="env-cadence-readonly-notice">
            {t('envelope.readOnlyNotice')}
          </p>
        ) : null}

        <label
          htmlFor={`${idPrefix}-env-cadence-enabled`}
          className="flex min-h-11 cursor-pointer items-start gap-2.5 text-xs text-foreground"
        >
          <Checkbox
            id={`${idPrefix}-env-cadence-enabled`}
            checked={shown.enabled}
            disabled={!editable || saving}
            className="mt-0.5"
            onCheckedChange={(checked) => {
              setEnabledDraft(checked === true);
              setValidationError(null);
            }}
            data-testid="env-cadence-enabled-checkbox"
          />
          <span className="min-w-0 space-y-0.5">
            <span className="block font-medium [overflow-wrap:anywhere]">{t('envelope.toggleLabel')}</span>
            <span className="block text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
              {t('envelope.toggleHint')}
            </span>
          </span>
        </label>

        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          <div className="min-w-0 space-y-1">
            <Label htmlFor={`${idPrefix}-env-first-days`} className="text-xs">
              {t('firstDaysLabel')}
            </Label>
            <Input
              id={`${idPrefix}-env-first-days`}
              type="number"
              min={SIGN_REMINDER_FIRST_DAYS_MIN}
              max={SIGN_REMINDER_FIRST_DAYS_MAX}
              step={1}
              className="min-h-11"
              disabled={!editable || saving}
              value={shown.firstDaysRaw}
              onChange={(e) => {
                setFirstDaysDraft(e.target.value);
                setValidationError(null);
              }}
              data-testid="env-cadence-first-days-input"
            />
          </div>

          <div className="min-w-0 space-y-1">
            <Label htmlFor={`${idPrefix}-env-repeat-days`} className="text-xs">
              {t('repeatDaysLabel')}
            </Label>
            <Input
              id={`${idPrefix}-env-repeat-days`}
              type="number"
              min={SIGN_REMINDER_REPEAT_DAYS_MIN}
              max={SIGN_REMINDER_REPEAT_DAYS_MAX}
              step={1}
              className="min-h-11"
              disabled={!editable || saving}
              value={shown.repeatDaysRaw}
              onChange={(e) => {
                setRepeatDaysDraft(e.target.value);
                setValidationError(null);
              }}
              data-testid="env-cadence-repeat-days-input"
            />
          </div>

          <div className="min-w-0 space-y-1">
            <Label htmlFor={`${idPrefix}-env-max-count`} className="text-xs">
              {t('maxCountLabel')}
            </Label>
            <Input
              id={`${idPrefix}-env-max-count`}
              type="number"
              min={SIGN_REMINDER_MAX_COUNT_MIN}
              max={SIGN_REMINDER_MAX_COUNT_MAX}
              step={1}
              className="min-h-11"
              disabled={!editable || saving}
              value={shown.maxCountRaw}
              onChange={(e) => {
                setMaxCountDraft(e.target.value);
                setValidationError(null);
              }}
              data-testid="env-cadence-max-count-input"
            />
          </div>
        </div>

        <div className="min-w-0 space-y-1">
          <Label htmlFor={`${idPrefix}-env-custom-note`} className="text-xs">
            {t('envelope.customNoteLabel')}
          </Label>
          <Textarea
            id={`${idPrefix}-env-custom-note`}
            rows={2}
            maxLength={SIGN_REMINDER_NOTE_MAX}
            disabled={!editable || saving}
            value={shown.noteRaw}
            placeholder={t('envelope.customNotePlaceholder')}
            onChange={(e) => {
              setNoteDraft(e.target.value);
              setValidationError(null);
            }}
            data-testid="env-cadence-note-input"
          />
          <p className="text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
            {t('envelope.customNoteHint', { max: String(SIGN_REMINDER_NOTE_MAX) })}
          </p>
        </div>

        {validationError ? (
          <div data-testid="env-cadence-validation-error">
            <ErrorText>{validationError}</ErrorText>
          </div>
        ) : null}
        {saveError ? <ErrorText>{errorMessage(saveError)}</ErrorText> : null}

        {editable ? (
          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11"
              loading={saving}
              disabled={saving}
              onClick={() => void handleSave()}
              data-testid="env-cadence-save-btn"
            >
              {t('envelope.saveButton')}
            </Button>
            {dirty ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="min-h-11"
                disabled={saving}
                onClick={clearDrafts}
                data-testid="env-cadence-cancel-btn"
              >
                {t('envelope.cancelButton')}
              </Button>
            ) : null}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
