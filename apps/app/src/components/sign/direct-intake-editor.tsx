// SPDX-License-Identifier: AGPL-3.0-only
// Direct Link self-service intake schema editor with Vietnam B2B presets (#11264).
import { useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  SIGN_DIRECT_INTAKE_DEFAULT_MAX_LENGTH,
  SIGN_DIRECT_INTAKE_FIELD_TYPES,
  SIGN_DIRECT_INTAKE_MAX_FIELDS,
  SIGN_DIRECT_INTAKE_MAX_LENGTH,
  type SignDirectIntakeField,
  type SignDirectIntakeFieldType,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ErrorText } from '../ui.tsx';

export const VIETNAM_B2B_INTAKE_PRESETS: readonly SignDirectIntakeField[] = [
  {
    key: 'company_name',
    label: 'Tên công ty',
    type: 'text',
    required: true,
    maxLength: 200,
    placeholder: 'Công ty TNHH ABC',
  },
  {
    key: 'tax_code',
    label: 'Mã số thuế (MST)',
    type: 'tax_code',
    required: true,
    maxLength: 20,
    placeholder: '0123456789',
  },
  {
    key: 'billing_address',
    label: 'Địa chỉ xuất hóa đơn',
    type: 'address',
    required: true,
    maxLength: 300,
    placeholder: 'Số nhà, đường, phường/xã, quận/huyện, tỉnh/thành phố',
  },
  {
    key: 'representative_name',
    label: 'Người đại diện',
    type: 'text',
    required: true,
    maxLength: 150,
    placeholder: 'Nguyễn Văn A',
  },
];

const INTAKE_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface DirectIntakeEditorProps {
  initialSchema: readonly SignDirectIntakeField[] | null | undefined;
  pending: boolean;
  onSave: (nextSchema: SignDirectIntakeField[] | null) => void;
}

export function DirectIntakeEditor({ initialSchema, pending, onSave }: DirectIntakeEditorProps) {
  const t = useTranslations('sign.templates.directIntake');
  const [fields, setFields] = useState<SignDirectIntakeField[]>(() =>
    initialSchema ? initialSchema.map((f) => ({ ...f })) : [],
  );
  const [newKey, setNewKey] = useState('');
  const [newLabel, setNewLabel] = useState('');
  const [newType, setNewType] = useState<SignDirectIntakeFieldType>('text');
  const [newRequired, setNewRequired] = useState(true);
  const [newMaxLength, setNewMaxLength] = useState(String(SIGN_DIRECT_INTAKE_DEFAULT_MAX_LENGTH));
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    setFields(initialSchema ? initialSchema.map((f) => ({ ...f })) : []);
    setFormError(null);
  }, [initialSchema]);

  const addPreset = (preset: SignDirectIntakeField) => {
    setFormError(null);
    setFields((prev) => {
      if (prev.some((item) => item.key === preset.key)) return prev;
      if (prev.length >= SIGN_DIRECT_INTAKE_MAX_FIELDS) return prev;
      return [...prev, { ...preset }];
    });
  };

  const addAllB2bPresets = () => {
    setFormError(null);
    setFields((prev) => {
      const next = [...prev];
      const existing = new Set(prev.map((item) => item.key));
      for (const preset of VIETNAM_B2B_INTAKE_PRESETS) {
        if (!existing.has(preset.key) && next.length < SIGN_DIRECT_INTAKE_MAX_FIELDS) {
          existing.add(preset.key);
          next.push({ ...preset });
        }
      }
      return next;
    });
  };

  const handleAddCustomField = () => {
    const cleanKey = newKey.trim();
    const cleanLabel = newLabel.trim();
    if (!INTAKE_KEY_RE.test(cleanKey) || RESERVED_KEYS.has(cleanKey.toLowerCase())) {
      setFormError(t('invalidKeyError'));
      return;
    }
    if (!cleanLabel || cleanLabel.length > 120) {
      setFormError(t('invalidLabelError'));
      return;
    }
    if (fields.some((item) => item.key === cleanKey)) {
      setFormError(t('duplicateKeyError'));
      return;
    }
    if (fields.length >= SIGN_DIRECT_INTAKE_MAX_FIELDS) {
      setFormError(t('maxFieldsError'));
      return;
    }
    const parsedMax = Number.parseInt(newMaxLength.trim(), 10);
    const maxLength =
      Number.isFinite(parsedMax) && parsedMax >= 1 && parsedMax <= SIGN_DIRECT_INTAKE_MAX_LENGTH
        ? parsedMax
        : SIGN_DIRECT_INTAKE_DEFAULT_MAX_LENGTH;

    setFields((prev) => [
      ...prev,
      {
        key: cleanKey,
        label: cleanLabel,
        type: newType,
        required: newRequired,
        maxLength,
      },
    ]);
    setNewKey('');
    setNewLabel('');
    setNewType('text');
    setNewRequired(true);
    setNewMaxLength(String(SIGN_DIRECT_INTAKE_DEFAULT_MAX_LENGTH));
    setFormError(null);
  };

  const handleRemoveField = (key: string) => {
    setFields((prev) => prev.filter((item) => item.key !== key));
    setFormError(null);
  };

  const handleToggleRequired = (key: string, checked: boolean) => {
    setFields((prev) => prev.map((item) => (item.key === key ? { ...item, required: checked } : item)));
  };

  const handleSave = () => {
    setFormError(null);
    onSave(fields.length > 0 ? fields : null);
  };

  return (
    <div
      className="space-y-3 rounded-md border border-border bg-card p-3"
      data-testid="sign-tpl-direct-intake-editor"
    >
      <div className="space-y-0.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs font-medium text-foreground">{t('title')}</p>
          <Badge variant="outline" data-testid="sign-tpl-direct-intake-count">
            {t('fieldCountBadge', { count: String(fields.length) })}
          </Badge>
        </div>
        <p className="text-xs text-muted-foreground">{t('hint')}</p>
      </div>

      <div className="space-y-1.5">
        <p className="text-xs font-medium text-muted-foreground">{t('presetsHeading')}</p>
        <div className="flex flex-wrap gap-1.5">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="min-h-11 sm:min-h-8"
            disabled={pending}
            onClick={addAllB2bPresets}
            data-testid="sign-tpl-intake-preset-all-btn"
          >
            {t('presetAllB2b')}
          </Button>
          {VIETNAM_B2B_INTAKE_PRESETS.map((preset) => {
            const added = fields.some((item) => item.key === preset.key);
            return (
              <Button
                key={preset.key}
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 sm:min-h-8"
                disabled={pending || added}
                onClick={() => addPreset(preset)}
                data-testid={`sign-tpl-intake-preset-${preset.key}`}
              >
                + {preset.label}
              </Button>
            );
          })}
        </div>
      </div>

      {fields.length > 0 ? (
        <ul className="space-y-2" data-testid="sign-tpl-intake-field-list">
          {fields.map((field) => (
            <li
              key={field.key}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-2.5 py-2 text-xs"
              data-testid={`sign-tpl-intake-item-${field.key}`}
            >
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="break-words font-medium text-foreground">{field.label}</span>
                  <span className="break-all font-mono text-muted-foreground">{`{{${field.key}}}`}</span>
                  <Badge variant="outline">{t(`types.${field.type}`)}</Badge>
                </div>
                <div className="flex items-center gap-3 text-muted-foreground">
                  <div className="inline-flex min-h-11 items-center gap-1.5 sm:min-h-6">
                    <Checkbox
                      id={`direct-intake-req-${field.key}`}
                      checked={field.required}
                      disabled={pending}
                      onCheckedChange={(checked) => handleToggleRequired(field.key, checked === true)}
                    />
                    <Label htmlFor={`direct-intake-req-${field.key}`} className="cursor-pointer text-xs font-normal">
                      {t('requiredLabel')}
                    </Label>
                  </div>
                  <span>{t('maxLenShort', { max: String(field.maxLength ?? SIGN_DIRECT_INTAKE_DEFAULT_MAX_LENGTH) })}</span>
                </div>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="min-h-11 text-destructive sm:min-h-8"
                disabled={pending}
                aria-label={`${t('removeButton')} ${field.label}`}
                onClick={() => handleRemoveField(field.key)}
                data-testid={`sign-tpl-intake-remove-${field.key}`}
              >
                {t('removeButton')}
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-muted-foreground">{t('emptyHint')}</p>
      )}

      <div className="space-y-2 border-t border-border pt-2.5">
        <p className="text-xs font-medium text-foreground">{t('addCustomHeading')}</p>
        {formError ? <ErrorText id="direct-intake-form-error">{formError}</ErrorText> : null}
        <div className="grid gap-2 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor="direct-intake-new-key" className="text-xs">
              {t('keyLabel')}
            </Label>
            <Input
              id="direct-intake-new-key"
              value={newKey}
              disabled={pending}
              placeholder="company_name"
              aria-invalid={formError ? true : undefined}
              aria-describedby={formError ? 'direct-intake-form-error' : undefined}
              onChange={(e) => setNewKey(e.target.value)}
              className="min-h-11 font-mono text-xs sm:min-h-9"
              data-testid="sign-tpl-intake-key-input"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="direct-intake-new-label" className="text-xs">
              {t('labelLabel')}
            </Label>
            <Input
              id="direct-intake-new-label"
              value={newLabel}
              disabled={pending}
              placeholder={t('labelPlaceholder')}
              aria-invalid={formError ? true : undefined}
              aria-describedby={formError ? 'direct-intake-form-error' : undefined}
              onChange={(e) => setNewLabel(e.target.value)}
              className="min-h-11 text-xs sm:min-h-9"
              data-testid="sign-tpl-intake-label-input"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="direct-intake-new-type" className="text-xs">
              {t('typeLabel')}
            </Label>
            <NativeSelect
              id="direct-intake-new-type"
              value={newType}
              disabled={pending}
              onChange={(e) => setNewType(e.target.value as SignDirectIntakeFieldType)}
              className="min-h-11 w-full text-xs sm:min-h-9 [&_select]:min-h-11 sm:[&_select]:min-h-9"
              data-testid="sign-tpl-intake-type-select"
            >
              {SIGN_DIRECT_INTAKE_FIELD_TYPES.map((ft) => (
                <NativeSelectOption key={ft} value={ft}>
                  {t(`types.${ft}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          <div className="space-y-1">
            <Label htmlFor="direct-intake-new-maxlen" className="text-xs">
              {t('maxLengthLabel')}
            </Label>
            <Input
              id="direct-intake-new-maxlen"
              type="number"
              min={1}
              max={SIGN_DIRECT_INTAKE_MAX_LENGTH}
              value={newMaxLength}
              disabled={pending}
              onChange={(e) => setNewMaxLength(e.target.value)}
              className="min-h-11 text-xs sm:min-h-9"
              data-testid="sign-tpl-intake-maxlen-input"
            />
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div className="inline-flex min-h-11 items-center gap-2 text-xs sm:min-h-8">
            <Checkbox
              id="direct-intake-new-required"
              checked={newRequired}
              disabled={pending}
              onCheckedChange={(checked) => setNewRequired(checked === true)}
            />
            <Label htmlFor="direct-intake-new-required" className="cursor-pointer text-xs font-normal">
              {t('requiredLabel')}
            </Label>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 sm:min-h-8"
            disabled={pending}
            onClick={handleAddCustomField}
            data-testid="sign-tpl-intake-add-btn"
          >
            {t('addFieldButton')}
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-2.5">
        {fields.length > 0 ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="min-h-11 sm:min-h-8"
            disabled={pending}
            onClick={() => {
              setFields([]);
              setFormError(null);
            }}
            data-testid="sign-tpl-intake-clear-btn"
          >
            {t('clearAllButton')}
          </Button>
        ) : null}
        <Button
          type="button"
          size="sm"
          className="min-h-11 sm:min-h-8"
          loading={pending}
          onClick={handleSave}
          data-testid="sign-tpl-intake-save-btn"
        >
          {t('saveButton')}
        </Button>
      </div>
    </div>
  );
}
