// SPDX-License-Identifier: AGPL-3.0-only
// eSign Slice 42 (#7965, Refs #3318, #3319): org-level deterministic VND monetary threshold
// pre-send owner/director approval rule settings card (100% AI-off).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useId, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type { SignReminderSettings, SignReminderSettingsSaveInput } from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { DEFAULT_REMINDER_CADENCE_VALUES } from '../../lib/sign-reminders.ts';
import { toast } from '../../lib/toast.ts';
import { ErrorText } from '../ui.tsx';

export function formatVndGrouping(raw: string, locale: 'vi' | 'en'): string {
  const digits = raw.replace(/[^\d]/g, '');
  if (!digits) return raw;
  const sep = locale === 'en' ? ',' : '.';
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, sep);
}

export function normalizeVndThresholdInput(raw: string): string {
  return raw.replace(/[\s.,_]/g, '');
}

export function isValidVndThresholdInput(raw: string): boolean {
  const cleaned = normalizeVndThresholdInput(raw);
  if (!/^\d{1,18}$/.test(cleaned)) return false;
  return !/^0+$/.test(cleaned);
}

export function canManageSignApprovalThreshold(role: string | null | undefined): boolean {
  return role === 'owner' || role === 'admin';
}

const DEFAULT_FALLBACK_SETTINGS: SignReminderSettings = {
  ...DEFAULT_REMINDER_CADENCE_VALUES,
  defaultExpiryDays: null,
  autoRemindBeforeExpiryDefault: true,
  zaloRemindEnabled: true,
  approvalThresholdEnabled: false,
  approvalThresholdVnd: null,
  version: 0,
  updatedAt: null,
};

export interface SignApprovalThresholdViewProps {
  role: string | null | undefined;
  saved: SignReminderSettings | null;
  loading?: boolean | undefined;
  saving?: boolean | undefined;
  error?: string | null | undefined;
  onSave?: ((input: { approvalThresholdEnabled: boolean; approvalThresholdVnd: string | null }) => void) | undefined;
}

export function SignApprovalThresholdView({
  role,
  saved,
  loading = false,
  saving = false,
  error = null,
  onSave,
}: SignApprovalThresholdViewProps) {
  const t = useTranslations('sign.approvalThreshold');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const canEdit = canManageSignApprovalThreshold(role);

  const enableId = useId();
  const amountId = useId();
  const amountHintId = useId();

  const base = saved ?? DEFAULT_FALLBACK_SETTINGS;
  const [enabledDraft, setEnabledDraft] = useState<boolean | null>(null);
  const [amountDraft, setAmountDraft] = useState<string | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);

  const enabled = enabledDraft ?? base.approvalThresholdEnabled;
  const amountText = amountDraft ?? (base.approvalThresholdVnd ?? '');

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canEdit || !onSave) return;
    const cleaned = normalizeVndThresholdInput(amountText);
    if (enabled && !isValidVndThresholdInput(cleaned)) {
      setValidationError(t('validationPositive'));
      return;
    }
    if (!enabled && cleaned.length > 0 && !isValidVndThresholdInput(cleaned)) {
      setValidationError(t('validationPositive'));
      return;
    }
    setValidationError(null);
    onSave({
      approvalThresholdEnabled: enabled,
      approvalThresholdVnd: cleaned.length > 0 ? cleaned.replace(/^0+/, '') : null,
    });
  };

  return (
    <Card data-testid="sign-approval-threshold-card">
      <CardHeader className="space-y-1">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-base">{t('title')}</CardTitle>
          <Badge
            variant={base.approvalThresholdEnabled ? 'warning' : 'secondary'}
            data-testid="sign-approval-threshold-status-badge"
          >
            {base.approvalThresholdEnabled && base.approvalThresholdVnd
              ? t('statusEnabled', {
                  threshold: formatVndGrouping(base.approvalThresholdVnd, locale),
                })
              : t('statusDisabled')}
          </Badge>
        </div>
        <CardDescription className="text-xs">{t('description')}</CardDescription>
      </CardHeader>

      <CardContent className="space-y-4 text-xs">
        {!canEdit ? (
          <Alert data-testid="sign-approval-threshold-readonly-banner">
            <AlertDescription className="text-xs">{t('readOnlyNotice')}</AlertDescription>
          </Alert>
        ) : null}

        {error ? <ErrorText>{error}</ErrorText> : null}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="flex min-h-11 items-center gap-3">
            <Checkbox
              id={enableId}
              checked={enabled}
              disabled={!canEdit || loading || saving}
              onCheckedChange={(checked) => {
                setEnabledDraft(Boolean(checked));
                setValidationError(null);
              }}
              data-testid="sign-approval-threshold-enabled-checkbox"
            />
            <Label htmlFor={enableId} className="cursor-pointer text-xs font-medium text-foreground">
              {t('enableLabel')}
            </Label>
          </div>

          <div className="max-w-sm space-y-1.5">
            <Label htmlFor={amountId} className="text-xs font-medium text-foreground">
              {t('amountLabel')}
            </Label>
            <Input
              id={amountId}
              type="text"
              inputMode="numeric"
              value={amountText}
              disabled={!canEdit || loading || saving}
              placeholder={t('amountPlaceholder')}
              aria-describedby={amountHintId}
              onChange={(event) => {
                setAmountDraft(event.target.value);
                setValidationError(null);
              }}
              className="min-h-11 text-xs"
              data-testid="sign-approval-threshold-vnd-input"
            />
            <p id={amountHintId} className="text-xs text-muted-foreground">
              {t('amountHint')}
            </p>
            {validationError ? (
              <p className="text-xs font-medium text-destructive" role="alert" data-testid="sign-approval-threshold-error">
                {validationError}
              </p>
            ) : null}
          </div>

          {canEdit ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="submit"
                size="sm"
                className="min-h-11"
                disabled={loading || saving}
                data-testid="sign-approval-threshold-save-btn"
              >
                {saving ? t('saving') : t('saveButton')}
              </Button>
            </div>
          ) : null}
        </form>
      </CardContent>
    </Card>
  );
}

export function SignApprovalThresholdCard({
  slug,
  role,
}: {
  slug: string | null;
  role: string | null | undefined;
}) {
  const t = useTranslations('sign.approvalThreshold');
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
          queryKey: ['sign', 'reminderSettings', 'get', 'threshold-noop'],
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
    <SignApprovalThresholdView
      role={role}
      saved={settingsQuery.data?.settings ?? null}
      loading={reminderOrpc ? settingsQuery.isPending : false}
      saving={saveMutation.isPending}
      error={settingsQuery.error ? errorMessage(settingsQuery.error) : null}
      onSave={(input) => {
        saveMutation.mutate({
          autoRemindEnabled: current.autoRemindEnabled,
          firstReminderDays: current.firstReminderDays,
          repeatEveryDays: current.repeatEveryDays,
          maxReminders: current.maxReminders,
          defaultReminderNote: current.defaultReminderNote,
          defaultExpiryDays: current.defaultExpiryDays,
          autoRemindBeforeExpiryDefault: current.autoRemindBeforeExpiryDefault,
          zaloRemindEnabled: current.zaloRemindEnabled,
          approvalThresholdEnabled: input.approvalThresholdEnabled,
          approvalThresholdVnd: input.approvalThresholdVnd,
        });
      }}
    />
  );
}
