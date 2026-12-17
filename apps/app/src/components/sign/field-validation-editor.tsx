// SPDX-License-Identifier: AGPL-3.0-only
// Per-field text validation mask inspector for eSign draft envelopes and templates (#9616).
import { useId } from 'react';
import { useTranslations } from 'use-intl';
import {
  SIGN_TEXT_VALIDATION_HINT_MAX,
  SIGN_TEXT_VALIDATION_MAX_LENGTH_MAX,
  SIGN_TEXT_VALIDATION_MIN_LENGTH_MAX,
  SIGN_TEXT_VALIDATION_PRESETS,
  isEffectiveTextValidation,
  type SignFieldValidation,
  type SignTextValidationPreset,
} from '@ludy/kernel-contract';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import type { SignFieldType } from '../../lib/sign-fields.ts';

export interface FieldValidationEditorProps {
  fieldType: SignFieldType;
  validation: SignFieldValidation | null | undefined;
  disabled?: boolean;
  onChangeValidation: (next: SignFieldValidation | null) => void;
}

function normalizeValidation(next: SignFieldValidation): SignFieldValidation | null {
  if (!isEffectiveTextValidation(next)) return null;
  const trimmedHint = next.hint ? next.hint.slice(0, SIGN_TEXT_VALIDATION_HINT_MAX) : null;
  return {
    preset: next.preset,
    ...(next.minLength !== undefined && next.minLength !== null ? { minLength: next.minLength } : {}),
    ...(next.maxLength !== undefined && next.maxLength !== null ? { maxLength: next.maxLength } : {}),
    ...(trimmedHint && trimmedHint.trim().length > 0 ? { hint: trimmedHint } : {}),
  };
}

function parseOptionalInt(raw: string, min: number, max: number): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed)) return null;
  return Math.max(min, Math.min(max, parsed));
}

export function FieldValidationEditor({
  fieldType,
  validation,
  disabled = false,
  onChangeValidation,
}: FieldValidationEditorProps) {
  const t = useTranslations('sign.fields.validation');
  const presetId = useId();
  const minId = useId();
  const maxId = useId();
  const hintId = useId();

  if (fieldType !== 'text') return null;

  const current: SignFieldValidation = validation ?? { preset: 'none' };
  const rangeInvalid =
    current.minLength !== undefined &&
    current.minLength !== null &&
    current.maxLength !== undefined &&
    current.maxLength !== null &&
    current.minLength > current.maxLength;

  const patch = (partial: Partial<SignFieldValidation>) => {
    const merged: SignFieldValidation = { ...current, ...partial };
    onChangeValidation(normalizeValidation(merged));
  };

  return (
    <div
      className="space-y-2 rounded-md border border-border bg-muted/20 p-2.5"
      data-testid="field-validation-editor"
    >
      <div className="space-y-1">
        <Label htmlFor={presetId} className="text-xs font-medium text-foreground">
          {t('heading')}
        </Label>
        <NativeSelect
          id={presetId}
          disabled={disabled}
          value={current.preset}
          onChange={(e) => patch({ preset: e.target.value as SignTextValidationPreset })}
          className="h-8 w-full text-xs max-md:min-h-11"
          data-testid="field-validation-preset"
        >
          {SIGN_TEXT_VALIDATION_PRESETS.map((preset) => (
            <NativeSelectOption key={preset} value={preset}>
              {t(`presets.${preset}`)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>

      <div className="grid grid-cols-2 gap-2">
        <div className="space-y-1">
          <Label htmlFor={minId} className="text-xs text-muted-foreground">
            {t('minLengthLabel')}
          </Label>
          <Input
            id={minId}
            type="number"
            min={0}
            max={SIGN_TEXT_VALIDATION_MIN_LENGTH_MAX}
            disabled={disabled}
            value={current.minLength ?? ''}
            placeholder="0"
            onChange={(e) =>
              patch({
                minLength: parseOptionalInt(e.target.value, 0, SIGN_TEXT_VALIDATION_MIN_LENGTH_MAX),
              })
            }
            className="h-8 text-xs max-md:min-h-11"
            data-testid="field-validation-min"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor={maxId} className="text-xs text-muted-foreground">
            {t('maxLengthLabel')}
          </Label>
          <Input
            id={maxId}
            type="number"
            min={1}
            max={SIGN_TEXT_VALIDATION_MAX_LENGTH_MAX}
            disabled={disabled}
            value={current.maxLength ?? ''}
            placeholder="500"
            onChange={(e) =>
              patch({
                maxLength: parseOptionalInt(e.target.value, 1, SIGN_TEXT_VALIDATION_MAX_LENGTH_MAX),
              })
            }
            className="h-8 text-xs max-md:min-h-11"
            data-testid="field-validation-max"
          />
        </div>
      </div>

      {rangeInvalid ? (
        <p className="text-xs text-destructive" role="alert">
          {t('rangeError')}
        </p>
      ) : null}

      <div className="space-y-1">
        <Label htmlFor={hintId} className="text-xs text-muted-foreground">
          {t('hintLabel')}
        </Label>
        <Input
          id={hintId}
          type="text"
          maxLength={SIGN_TEXT_VALIDATION_HINT_MAX}
          disabled={disabled}
          value={current.hint ?? ''}
          placeholder={t('hintPlaceholder')}
          onChange={(e) => patch({ hint: e.target.value || null })}
          className="h-8 text-xs max-md:min-h-11"
          data-testid="field-validation-hint"
        />
      </div>
    </div>
  );
}
