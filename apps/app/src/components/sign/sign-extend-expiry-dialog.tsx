// SPDX-License-Identifier: AGPL-3.0-only
// Active envelope signing deadline extension dialog (#6593, Slice 11B-b).
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  SIGN_DEFAULT_EXPIRY_DAYS_MAX,
  type SignEnvelopeExtendExpiryInput,
} from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage } from '../../lib/api.ts';
import {
  SIGN_EXTEND_EXPIRY_ADD_DAYS_PRESETS,
  validateExtendExpiryCustomInput,
} from '../../lib/sign-reminders.ts';
import { ErrorText } from '../ui.tsx';

type ExtendExpiryMode = 'preset' | 'custom' | 'clear';

function padTwo(value: number): string {
  return String(value).padStart(2, '0');
}

function formatDatetimeLocalInput(iso: string | null | undefined): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const yyyy = String(date.getFullYear()).padStart(4, '0');
  return `${yyyy}-${padTwo(date.getMonth() + 1)}-${padTwo(date.getDate())}T${padTwo(date.getHours())}:${padTwo(date.getMinutes())}`;
}

function parseDatetimeLocalInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = new Date(trimmed);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

export function resolveExtendExpiryErrorKey(err: unknown): 'versionConflict' | 'alreadyExpired' | 'invalidExpiry' | null {
  if (!err || typeof err !== 'object') return null;
  const code = (err as { code?: unknown }).code;
  if (code === 'SIGN_VERSION_CONFLICT') return 'versionConflict';
  if (code === 'SIGN_ENVELOPE_EXPIRED' || code === 'SIGN_ENVELOPE_NOT_ACTIVE') return 'alreadyExpired';
  if (code === 'SIGN_INVALID_EXPIRY') return 'invalidExpiry';
  return null;
}

export interface SignExtendExpiryDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  currentExpiresAt: string | null;
  autoRemindBeforeExpiry: boolean;
  expectedVersion: number;
  saving?: boolean | undefined;
  saveError?: unknown;
  onSubmit: (input: Omit<SignEnvelopeExtendExpiryInput, 'envelopeId' | 'idempotencyKey'>) => Promise<unknown>;
}

export function SignExtendExpiryDialog({
  open,
  onOpenChange,
  currentExpiresAt,
  autoRemindBeforeExpiry,
  expectedVersion,
  saving = false,
  saveError,
  onSubmit,
}: SignExtendExpiryDialogProps) {
  const t = useTranslations('sign.reminders.extendExpiry');
  const common = useTranslations('common');
  const f = useFormat();
  const idPrefix = useId();
  const wasOpenRef = useRef(false);

  const [mode, setMode] = useState<ExtendExpiryMode>('preset');
  const [selectedAddDays, setSelectedAddDays] = useState<(typeof SIGN_EXTEND_EXPIRY_ADD_DAYS_PRESETS)[number]>(7);
  const [customDatetime, setCustomDatetime] = useState<string>(() => formatDatetimeLocalInput(currentExpiresAt));
  const [autoRemindDraft, setAutoRemindDraft] = useState<boolean>(autoRemindBeforeExpiry);
  const [localError, setLocalError] = useState<string | null>(null);

  // Reset form ONLY on false -> true open transition so 8s background polls never wipe user input.
  useEffect(() => {
    const opening = open && !wasOpenRef.current;
    wasOpenRef.current = open;
    if (!opening) return;
    setMode('preset');
    setSelectedAddDays(7);
    setCustomDatetime(formatDatetimeLocalInput(currentExpiresAt));
    setAutoRemindDraft(autoRemindBeforeExpiry);
    setLocalError(null);
  }, [open, currentExpiresAt, autoRemindBeforeExpiry]);

  const formatServerError = (err: unknown): string => {
    const key = resolveExtendExpiryErrorKey(err);
    if (key === 'versionConflict') return t('errors.versionConflict');
    if (key === 'alreadyExpired') return t('errors.alreadyExpired');
    if (key === 'invalidExpiry') return t('errors.invalidExpiry', { max: String(SIGN_DEFAULT_EXPIRY_DAYS_MAX) });
    return errorMessage(err);
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving) return;

    let payload: Omit<SignEnvelopeExtendExpiryInput, 'envelopeId' | 'idempotencyKey'>;
    if (mode === 'preset') {
      payload = {
        addDays: selectedAddDays,
        autoRemindBeforeExpiry: autoRemindDraft,
        expectedVersion,
      };
    } else if (mode === 'clear') {
      payload = {
        expiresAt: null,
        autoRemindBeforeExpiry: autoRemindDraft,
        expectedVersion,
      };
    } else {
      const iso = parseDatetimeLocalInput(customDatetime);
      if (!iso) {
        setLocalError(t('errors.invalidDate'));
        return;
      }
      const checked = validateExtendExpiryCustomInput(iso);
      if (!checked.ok) {
        if (checked.error === 'mustBeFuture') {
          setLocalError(t('errors.mustBeFuture'));
        } else if (checked.error === 'exceedsMaxDays') {
          setLocalError(t('errors.exceedsMaxDays', { max: String(SIGN_DEFAULT_EXPIRY_DAYS_MAX) }));
        } else {
          setLocalError(t('errors.invalidDate'));
        }
        return;
      }
      payload = {
        expiresAt: checked.value,
        autoRemindBeforeExpiry: autoRemindDraft,
        expectedVersion,
      };
    }

    setLocalError(null);
    try {
      await onSubmit(payload);
    } catch (err) {
      setLocalError(formatServerError(err));
    }
  };

  const displayedError = localError ?? (saveError ? formatServerError(saveError) : null);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[90vh] overflow-y-auto sm:max-w-md"
        closeLabel={common('close')}
        data-testid="sign-extend-expiry-dialog"
      >
        <DialogHeader>
          <DialogTitle className="[overflow-wrap:anywhere]">{t('title')}</DialogTitle>
          <DialogDescription className="[overflow-wrap:anywhere]">{t('description')}</DialogDescription>
        </DialogHeader>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
          <p className="rounded-md border border-border bg-card px-3 py-2 text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {currentExpiresAt
              ? t('currentDeadline', { date: f.dateTime(currentExpiresAt) })
              : t('noCurrentDeadline')}
          </p>

          <div className="space-y-2">
            <p className="text-xs font-medium text-foreground">{t('presetsLabel')}</p>
            <div className="flex flex-wrap items-center gap-2">
              {SIGN_EXTEND_EXPIRY_ADD_DAYS_PRESETS.map((days) => {
                const active = mode === 'preset' && selectedAddDays === days;
                return (
                  <Button
                    key={days}
                    type="button"
                    size="sm"
                    variant={active ? 'default' : 'outline'}
                    className="min-h-11"
                    disabled={saving}
                    onClick={() => {
                      setMode('preset');
                      setSelectedAddDays(days);
                      setLocalError(null);
                    }}
                    data-testid={`extend-expiry-preset-${days}`}
                  >
                    {t('presetAddDays', { days: String(days) })}
                  </Button>
                );
              })}
              <Button
                type="button"
                size="sm"
                variant={mode === 'clear' ? 'destructive' : 'outline'}
                className="min-h-11"
                disabled={saving}
                onClick={() => {
                  setMode('clear');
                  setLocalError(null);
                }}
                data-testid="extend-expiry-clear-btn"
              >
                {t('clearDeadlineButton')}
              </Button>
            </div>
          </div>

          <div className="min-w-0 space-y-1.5">
            <Label htmlFor={`${idPrefix}-custom-expiry`} className="text-xs font-medium">
              {t('customDateLabel')}
            </Label>
            <Input
              id={`${idPrefix}-custom-expiry`}
              type="datetime-local"
              className="min-h-11"
              disabled={saving}
              value={customDatetime}
              onChange={(e) => {
                setCustomDatetime(e.target.value);
                setMode('custom');
                setLocalError(null);
              }}
              data-testid="extend-expiry-custom-input"
            />
            <p className="text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
              {t('customDateHint', { max: String(SIGN_DEFAULT_EXPIRY_DAYS_MAX) })}
            </p>
          </div>

          <label
            htmlFor={`${idPrefix}-pre-expiry-toggle`}
            className="flex min-h-11 cursor-pointer items-start gap-2.5 text-xs text-foreground"
          >
            <Checkbox
              id={`${idPrefix}-pre-expiry-toggle`}
              checked={autoRemindDraft}
              disabled={saving || mode === 'clear'}
              className="mt-0.5"
              onCheckedChange={(checked) => {
                setAutoRemindDraft(checked === true);
                setLocalError(null);
              }}
              data-testid="extend-expiry-pre-expiry-checkbox"
            />
            <span className="min-w-0 space-y-0.5">
              <span className="block font-medium [overflow-wrap:anywhere]">{t('preExpiryLabel')}</span>
              <span className="block text-[11px] text-muted-foreground [overflow-wrap:anywhere]">
                {t('preExpiryHint')}
              </span>
            </span>
          </label>

          {displayedError ? (
            <div data-testid="extend-expiry-error">
              <ErrorText>{displayedError}</ErrorText>
            </div>
          ) : null}

          <DialogFooter className="gap-2 pt-1">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={saving}
              onClick={() => onOpenChange(false)}
              data-testid="extend-expiry-cancel-btn"
            >
              {t('cancelButton')}
            </Button>
            <Button
              type="submit"
              className="min-h-11"
              loading={saving}
              disabled={saving}
              data-testid="extend-expiry-submit-btn"
            >
              {mode === 'clear' ? t('submitClearButton') : t('submitButton')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
