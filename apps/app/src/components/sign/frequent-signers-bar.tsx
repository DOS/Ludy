// SPDX-License-Identifier: AGPL-3.0-only
// Modular UI chips for Top Frequent Signers, 1-click Vietnamese/English role presets,
// and inline Vietnam MST (10/13-digit) auto-format & validation (#12611).
import { useMemo } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import {
  MAX_FREQUENT_SIGNERS,
  SIGNER_ROLE_PRESETS,
  getSignerRolePresetLabel,
  rankFrequentSigners,
  validateVietnamMst,
  type FrequentSignerCandidate,
} from '../../features/sign/vietnam-mst.ts';

export interface FrequentSignersBarProps<T extends FrequentSignerCandidate = FrequentSignerCandidate> {
  options: readonly T[];
  onPick: (option: T) => void;
  maxItems?: number | undefined;
  disabled?: boolean | undefined;
}

export function FrequentSignersBar<T extends FrequentSignerCandidate>({
  options,
  onPick,
  maxItems = MAX_FREQUENT_SIGNERS,
  disabled = false,
}: FrequentSignersBarProps<T>) {
  const t = useTranslations('sign');

  const frequentOptions = useMemo(
    () => rankFrequentSigners(options, maxItems),
    [options, maxItems],
  );

  if (frequentOptions.length === 0) {
    return null;
  }

  return (
    <div
      className="space-y-1.5 rounded-md border border-border bg-muted/20 p-2"
      data-testid="frequent-signers-bar"
    >
      <p className="text-xs font-medium text-muted-foreground">
        {t('signer.frequentSignersLabel')}
      </p>
      <div
        className="flex flex-wrap gap-1.5"
        role="group"
        aria-label={t('signer.frequentSignersAriaLabel')}
      >
        {frequentOptions.map((option, idx) => (
          <Button
            key={option.key}
            type="button"
            size="sm"
            variant="outline"
            disabled={disabled}
            className="min-h-11 max-w-full justify-start gap-1.5 px-2.5 text-left text-xs"
            onClick={() => onPick(option)}
            data-testid={`frequent-signer-chip-${idx}`}
          >
            <span className="min-w-0 truncate font-medium text-foreground">{option.name}</span>
            {option.source === 'team' ? (
              <Badge variant="secondary" className="shrink-0 text-xs">
                {t('signer.directorySourceTeam')}
              </Badge>
            ) : option.source === 'crm' ? (
              <Badge variant="outline" className="shrink-0 text-xs">
                {t('signer.directorySourceCrm')}
              </Badge>
            ) : null}
          </Button>
        ))}
      </div>
    </div>
  );
}

export interface SignerRolePresetsBarProps {
  value: string;
  onSelect: (roleLabel: string) => void;
  disabled?: boolean | undefined;
}

export function SignerRolePresetsBar({
  value,
  onSelect,
  disabled = false,
}: SignerRolePresetsBarProps) {
  const t = useTranslations('sign');
  const rawLocale = useLocale();
  const locale: 'vi' | 'en' = rawLocale === 'en' ? 'en' : 'vi';
  const normalizedValue = value.trim().toLowerCase();

  return (
    <div className="space-y-1" data-testid="signer-role-presets-bar">
      <p className="text-xs text-muted-foreground">{t('signer.rolePresetsLabel')}</p>
      <div
        className="flex flex-wrap gap-1.5"
        role="group"
        aria-label={t('signer.rolePresetsAriaLabel')}
      >
        {SIGNER_ROLE_PRESETS.map((preset) => {
          const label = getSignerRolePresetLabel(preset, locale);
          const isSelected = normalizedValue === label.toLowerCase();
          return (
            <Button
              key={preset.id}
              type="button"
              size="sm"
              variant={isSelected ? 'secondary' : 'outline'}
              aria-pressed={isSelected}
              disabled={disabled}
              className="min-h-11 max-w-full px-2.5 text-xs"
              onClick={() => onSelect(label)}
              data-testid={`signer-role-preset-${preset.id}`}
            >
              <span className="truncate">{label}</span>
            </Button>
          );
        })}
      </div>
    </div>
  );
}

export interface VietnamMstFieldProps {
  value: string;
  onChange: (nextValue: string) => void;
  disabled?: boolean | undefined;
  inputId?: string | undefined;
}

export function VietnamMstField({
  value,
  onChange,
  disabled = false,
  inputId = 'signer-vietnam-mst',
}: VietnamMstFieldProps) {
  const t = useTranslations('sign');
  const trimmed = value.trim();
  const hasInput = trimmed.length > 0;
  const validation = useMemo(() => validateVietnamMst(trimmed), [trimmed]);
  const feedbackId = `${inputId}-feedback`;

  const errorMessage =
    hasInput && !validation.valid
      ? validation.errorCode === 'invalid_characters'
        ? t('signer.mstInvalidCharacters')
        : validation.errorCode === 'invalid_branch_suffix'
          ? t('signer.mstInvalidBranchSuffix')
          : t('signer.mstInvalidLength')
      : null;

  const checksumWarningMessage =
    hasInput && validation.valid && validation.checksumValid === false
      ? t('signer.mstChecksumWarning', { mst: validation.normalized })
      : null;

  const validMessage =
    hasInput && validation.valid && validation.checksumValid !== false
      ? validation.kind === 'branch'
        ? t('signer.mstValidBranch', { mst: validation.normalized })
        : validation.kind === 'individual'
          ? t('signer.mstValidIndividual', { mst: validation.normalized })
          : t('signer.mstValidEnterprise', { mst: validation.normalized })
      : null;

  return (
    <div className="space-y-1" data-testid="signer-vietnam-mst-field">
      <Label htmlFor={inputId} className="text-xs">
        {t('signer.mstLabel')}
      </Label>
      <Input
        id={inputId}
        type="text"
        inputMode="numeric"
        autoComplete="off"
        maxLength={24}
        disabled={disabled}
        value={value}
        placeholder={t('signer.mstPlaceholder')}
        aria-invalid={hasInput && !validation.valid ? true : undefined}
        aria-describedby={feedbackId}
        className="min-h-11 font-mono text-xs sm:min-h-9"
        onChange={(e) => {
          // Keep raw text during editing so mid-value edits preserve caret position
          // and overlong pastes are validated instead of silently truncated; format on blur.
          onChange(e.target.value);
        }}
        onBlur={() => {
          if (validation.valid && value !== validation.normalized) {
            onChange(validation.normalized);
          }
        }}
        data-testid="signer-vietnam-mst-input"
      />
      {errorMessage ? (
        <p
          id={feedbackId}
          role="alert"
          className="text-xs text-destructive"
          data-testid="signer-vietnam-mst-error"
        >
          {errorMessage}
        </p>
      ) : checksumWarningMessage ? (
        <p
          id={feedbackId}
          role="status"
          className="text-xs text-muted-foreground"
          data-testid="signer-vietnam-mst-warning"
        >
          <Badge variant="warning" className="mr-1.5 align-middle text-xs">
            {t('signer.mstChecksumWarningBadge')}
          </Badge>
          <span>{checksumWarningMessage}</span>
        </p>
      ) : validMessage ? (
        <p
          id={feedbackId}
          role="status"
          className="text-xs text-primary"
          data-testid="signer-vietnam-mst-valid"
        >
          {validMessage}
        </p>
      ) : (
        <p
          id={feedbackId}
          className="text-xs text-muted-foreground"
          data-testid="signer-vietnam-mst-hint"
        >
          {t('signer.mstHint')}
        </p>
      )}
    </div>
  );
}
