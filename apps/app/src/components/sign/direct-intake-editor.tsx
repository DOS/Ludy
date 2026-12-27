// SPDX-License-Identifier: AGPL-3.0-only
// Direct Link self-service intake schema editor with Vietnam SME presets, grouped sections,
// CCCD/dropdown/checkbox field types, and deterministic showWhen conditional toggles (#11264, #12994).
import { useEffect, useMemo, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  SIGN_DIRECT_INTAKE_DEFAULT_MAX_LENGTH,
  SIGN_DIRECT_INTAKE_FIELD_TYPES,
  SIGN_DIRECT_INTAKE_MAX_FIELDS,
  SIGN_DIRECT_INTAKE_MAX_LENGTH,
  SIGN_DIRECT_INTAKE_MAX_OPTION_LENGTH,
  SIGN_DIRECT_INTAKE_MAX_OPTIONS,
  SIGN_DIRECT_INTAKE_MAX_SECTION_LENGTH,
  SIGN_DIRECT_INTAKE_MAX_SHOW_WHEN_LENGTH,
  type SignDirectIntakeField,
  type SignDirectIntakeFieldType,
  type SignDirectIntakeShowWhen,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ErrorText } from '../ui.tsx';

export const VIETNAM_PARTY_TYPE_OPTIONS = ['Công ty (MST)', 'Cá nhân (CCCD)'] as const;

export const VIETNAM_B2B_INTAKE_PRESETS: readonly SignDirectIntakeField[] = [
  {
    key: 'company_name',
    label: 'Tên công ty',
    type: 'text',
    required: true,
    maxLength: 200,
    placeholder: 'Công ty TNHH ABC',
    section: 'Thông tin công ty (B2B)',
  },
  {
    key: 'tax_code',
    label: 'Mã số thuế (MST)',
    type: 'tax_code',
    required: true,
    maxLength: 20,
    placeholder: '0123456789',
    section: 'Thông tin công ty (B2B)',
  },
  {
    key: 'billing_address',
    label: 'Địa chỉ xuất hóa đơn',
    type: 'address',
    required: true,
    maxLength: 300,
    placeholder: 'Số nhà, đường, phường/xã, quận/huyện, tỉnh/thành phố',
    section: 'Thông tin công ty (B2B)',
  },
  {
    key: 'representative_name',
    label: 'Người đại diện',
    type: 'text',
    required: true,
    maxLength: 150,
    placeholder: 'Nguyễn Văn A',
    section: 'Thông tin công ty (B2B)',
  },
];

export const VIETNAM_INDIVIDUAL_CCCD_PRESETS: readonly SignDirectIntakeField[] = [
  {
    key: 'cccd_number',
    label: 'Số CCCD / CMND',
    type: 'cccd',
    required: true,
    maxLength: 12,
    placeholder: '001090012345',
    section: 'Thông tin cá nhân / CTV',
  },
  {
    key: 'cccd_issue_date',
    label: 'Ngày cấp CCCD',
    type: 'date',
    required: false,
    maxLength: 20,
    section: 'Thông tin cá nhân / CTV',
  },
  {
    key: 'cccd_issue_place',
    label: 'Nơi cấp CCCD',
    type: 'text',
    required: false,
    maxLength: 150,
    placeholder: 'Cục CS QLHC về TTXH',
    section: 'Thông tin cá nhân / CTV',
  },
  {
    key: 'permanent_address',
    label: 'Địa chỉ thường trú',
    type: 'address',
    required: true,
    maxLength: 300,
    placeholder: 'Số nhà, đường, phường/xã, quận/huyện, tỉnh/thành phố',
    section: 'Thông tin cá nhân / CTV',
  },
];

export const VIETNAM_BANK_ACCOUNT_PRESETS: readonly SignDirectIntakeField[] = [
  {
    key: 'bank_name',
    label: 'Ngân hàng',
    type: 'dropdown',
    required: true,
    maxLength: 100,
    section: 'Tài khoản ngân hàng thanh toán',
    options: [
      'Vietcombank',
      'Techcombank',
      'MB Bank',
      'ACB',
      'BIDV',
      'VietinBank',
      'VPBank',
      'TPBank',
      'Sacombank',
      'Agribank',
      'Khác',
    ],
  },
  {
    key: 'bank_account_number',
    label: 'Số tài khoản ngân hàng',
    type: 'text',
    required: true,
    maxLength: 40,
    placeholder: '0123456789',
    section: 'Tài khoản ngân hàng thanh toán',
  },
  {
    key: 'bank_account_holder',
    label: 'Chủ tài khoản',
    type: 'text',
    required: true,
    maxLength: 150,
    placeholder: 'NGUYEN VAN A',
    section: 'Tài khoản ngân hàng thanh toán',
  },
];

export const VIETNAM_PARTY_TYPE_TOGGLE_PRESETS: readonly SignDirectIntakeField[] = [
  {
    key: 'party_type',
    label: 'Tư cách ký kết',
    type: 'dropdown',
    required: true,
    maxLength: 60,
    section: 'Tư cách ký kết',
    options: [...VIETNAM_PARTY_TYPE_OPTIONS],
  },
  ...VIETNAM_B2B_INTAKE_PRESETS.map((field) => ({
    ...field,
    showWhen: { key: 'party_type', equals: VIETNAM_PARTY_TYPE_OPTIONS[0] },
  })),
  ...VIETNAM_INDIVIDUAL_CCCD_PRESETS.map((field) => ({
    ...field,
    showWhen: { key: 'party_type', equals: VIETNAM_PARTY_TYPE_OPTIONS[1] },
  })),
];

const INTAKE_KEY_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function cloneIntakeField(field: SignDirectIntakeField): SignDirectIntakeField {
  return {
    ...field,
    ...(field.options ? { options: [...field.options] } : {}),
    ...(field.showWhen ? { showWhen: { ...field.showWhen } } : {}),
  };
}

function parseDropdownOptions(raw: string): string[] | null {
  const parts = raw
    .split(/[,\n]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length < 1 || parts.length > SIGN_DIRECT_INTAKE_MAX_OPTIONS) return null;
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const opt of parts) {
    if (opt.length > SIGN_DIRECT_INTAKE_MAX_OPTION_LENGTH) return null;
    if (seen.has(opt)) return null;
    seen.add(opt);
    unique.push(opt);
  }
  return unique;
}

export interface DirectIntakeEditorProps {
  initialSchema: readonly SignDirectIntakeField[] | null | undefined;
  pending: boolean;
  onSave: (nextSchema: SignDirectIntakeField[] | null) => void;
}

export function DirectIntakeEditor({ initialSchema, pending, onSave }: DirectIntakeEditorProps) {
  const t = useTranslations('sign.templates.directIntake');
  const [fields, setFields] = useState<SignDirectIntakeField[]>(() =>
    initialSchema ? initialSchema.map(cloneIntakeField) : [],
  );
  const [newKey, setNewKey] = useState('');
  const [newLabel, setNewLabel] = useState('');
  const [newType, setNewType] = useState<SignDirectIntakeFieldType>('text');
  const [newSection, setNewSection] = useState('');
  const [newOptionsRaw, setNewOptionsRaw] = useState('');
  const [newShowWhenKey, setNewShowWhenKey] = useState('');
  const [newShowWhenEquals, setNewShowWhenEquals] = useState('');
  const [newRequired, setNewRequired] = useState(true);
  const [newMaxLength, setNewMaxLength] = useState(String(SIGN_DIRECT_INTAKE_DEFAULT_MAX_LENGTH));
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    setFields(initialSchema ? initialSchema.map(cloneIntakeField) : []);
    setFormError(null);
  }, [initialSchema]);

  const unconditionalControllers = useMemo(
    () => fields.filter((item) => !item.showWhen),
    [fields],
  );

  const selectedController = useMemo(
    () => unconditionalControllers.find((item) => item.key === newShowWhenKey) ?? null,
    [unconditionalControllers, newShowWhenKey],
  );

  const addPreset = (preset: SignDirectIntakeField) => {
    setFormError(null);
    setFields((prev) => {
      if (prev.some((item) => item.key === preset.key)) return prev;
      if (prev.length >= SIGN_DIRECT_INTAKE_MAX_FIELDS) return prev;
      return [...prev, cloneIntakeField(preset)];
    });
  };

  const addPresetGroup = (group: readonly SignDirectIntakeField[], mergeShowWhen = false) => {
    setFormError(null);
    if (mergeShowWhen) {
      const existingByKey = new Map(fields.map((item) => [item.key, item]));
      const missingCount = group.filter((preset) => !existingByKey.has(preset.key)).length;
      if (fields.length + missingCount > SIGN_DIRECT_INTAKE_MAX_FIELDS) {
        setFormError(t('maxFieldsError'));
        return;
      }
      const existingParty = existingByKey.get('party_type');
      if (existingParty) {
        const hasAllPartyOpts =
          existingParty.type === 'dropdown' &&
          !existingParty.showWhen &&
          VIETNAM_PARTY_TYPE_OPTIONS.every((opt) => existingParty.options?.includes(opt));
        if (!hasAllPartyOpts) {
          setFormError(t('duplicateKeyError'));
          return;
        }
      }
    }

    setFields((prev) => {
      const next = prev.map(cloneIntakeField);
      const indexByKey = new Map<string, number>();
      const referencedKeys = new Set<string>();
      next.forEach((item, idx) => {
        indexByKey.set(item.key, idx);
        if (item.showWhen?.key) {
          referencedKeys.add(item.showWhen.key);
        }
      });

      for (const preset of group) {
        const existingIdx = indexByKey.get(preset.key);
        if (existingIdx !== undefined) {
          if (mergeShowWhen) {
            const current = next[existingIdx]!;
            const canAttachShowWhen =
              preset.showWhen &&
              indexByKey.has(preset.showWhen.key) &&
              !referencedKeys.has(current.key);
            next[existingIdx] = cloneIntakeField({
              ...current,
              ...(preset.section ? { section: preset.section } : {}),
              ...(canAttachShowWhen ? { showWhen: preset.showWhen } : {}),
            });
          }
          continue;
        }
        if (next.length < SIGN_DIRECT_INTAKE_MAX_FIELDS) {
          indexByKey.set(preset.key, next.length);
          next.push(cloneIntakeField(preset));
        }
      }
      return next;
    });
  };

  const handleAddCustomField = () => {
    const cleanKey = newKey.trim();
    const cleanLabel = newLabel.trim();
    const cleanSection = newSection.trim();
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
    if (cleanSection.length > SIGN_DIRECT_INTAKE_MAX_SECTION_LENGTH) {
      setFormError(t('invalidLabelError'));
      return;
    }

    let parsedOptions: string[] | undefined;
    if (newType === 'dropdown') {
      const opts = parseDropdownOptions(newOptionsRaw);
      if (!opts) {
        setFormError(t('invalidOptionsError'));
        return;
      }
      parsedOptions = opts;
    }

    let parsedShowWhen: SignDirectIntakeShowWhen | undefined;
    if (newShowWhenKey) {
      const cleanEquals = newShowWhenEquals.trim();
      if (!cleanEquals || cleanEquals.length > SIGN_DIRECT_INTAKE_MAX_SHOW_WHEN_LENGTH) {
        setFormError(t('invalidShowWhenError'));
        return;
      }
      parsedShowWhen = { key: newShowWhenKey, equals: cleanEquals };
    }

    const parsedMax = Number.parseInt(newMaxLength.trim(), 10);
    const maxLength =
      newType === 'dropdown' || newType === 'checkbox'
        ? undefined
        : Number.isFinite(parsedMax) && parsedMax >= 1 && parsedMax <= SIGN_DIRECT_INTAKE_MAX_LENGTH
          ? parsedMax
          : SIGN_DIRECT_INTAKE_DEFAULT_MAX_LENGTH;

    setFields((prev) => [
      ...prev,
      {
        key: cleanKey,
        label: cleanLabel,
        type: newType,
        required: newRequired,
        ...(maxLength !== undefined ? { maxLength } : {}),
        ...(cleanSection ? { section: cleanSection } : {}),
        ...(parsedOptions ? { options: parsedOptions } : {}),
        ...(parsedShowWhen ? { showWhen: parsedShowWhen } : {}),
      },
    ]);
    setNewKey('');
    setNewLabel('');
    setNewType('text');
    setNewOptionsRaw('');
    setNewShowWhenKey('');
    setNewShowWhenEquals('');
    setNewRequired(true);
    setNewMaxLength(String(SIGN_DIRECT_INTAKE_DEFAULT_MAX_LENGTH));
    setFormError(null);
  };

  const handleRemoveField = (key: string) => {
    setFields((prev) =>
      prev
        .filter((item) => item.key !== key)
        .map((item) => {
          if (item.showWhen?.key === key) {
            const next = cloneIntakeField(item);
            delete next.showWhen;
            return next;
          }
          return item;
        }),
    );
    if (newShowWhenKey === key) {
      setNewShowWhenKey('');
      setNewShowWhenEquals('');
    }
    setFormError(null);
  };

  const handleToggleRequired = (key: string, checked: boolean) => {
    setFields((prev) => prev.map((item) => (item.key === key ? { ...item, required: checked } : item)));
  };

  const handleSectionChange = (key: string, rawSection: string) => {
    const trimmed = rawSection.slice(0, SIGN_DIRECT_INTAKE_MAX_SECTION_LENGTH);
    setFields((prev) =>
      prev.map((item) => {
        if (item.key !== key) return item;
        const next = cloneIntakeField(item);
        if (trimmed.trim()) {
          next.section = trimmed;
        } else {
          delete next.section;
        }
        return next;
      }),
    );
  };

  const handleShowWhenChange = (key: string, controllerKey: string, equalsVal?: string) => {
    setFields((prev) => {
      const controller = prev.find((f) => f.key === controllerKey && !f.showWhen);
      return prev.map((item) => {
        if (item.key !== key) return item;
        const next = cloneIntakeField(item);
        if (!controllerKey || !controller || controllerKey === key) {
          delete next.showWhen;
          return next;
        }
        const defaultEquals =
          equalsVal !== undefined
            ? equalsVal
            : controller.type === 'dropdown'
              ? (controller.options?.[0] ?? '')
              : controller.type === 'checkbox'
                ? 'true'
                : (item.showWhen?.equals ?? '');
        next.showWhen = {
          key: controllerKey,
          equals: defaultEquals.slice(0, SIGN_DIRECT_INTAKE_MAX_SHOW_WHEN_LENGTH),
        };
        return next;
      });
    });
  };

  const handleSave = () => {
    const cleaned: SignDirectIntakeField[] = [];
    for (const field of fields) {
      const copy = cloneIntakeField(field);
      if (copy.section !== undefined && copy.section !== null) {
        const s = copy.section.trim();
        if (s) {
          copy.section = s;
        } else {
          delete copy.section;
        }
      }
      if (copy.showWhen) {
        const eq = copy.showWhen.equals.trim();
        if (!eq) {
          setFormError(t('invalidShowWhenError'));
          return;
        }
        copy.showWhen = { key: copy.showWhen.key, equals: eq };
      }
      cleaned.push(copy);
    }
    setFormError(null);
    onSave(cleaned.length > 0 ? cleaned : null);
  };

  return (
    <div
      className="min-w-0 space-y-3 rounded-md border border-border bg-card p-3"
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

      <div className="space-y-2">
        <p className="text-xs font-medium text-muted-foreground">{t('presetsHeading')}</p>
        <div className="flex flex-wrap gap-1.5">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="h-auto min-h-11 max-w-full shrink whitespace-normal text-left [overflow-wrap:anywhere] sm:min-h-8"
            disabled={pending}
            onClick={() => addPresetGroup(VIETNAM_B2B_INTAKE_PRESETS)}
            data-testid="sign-tpl-intake-preset-all-btn"
          >
            {t('presetAllB2b')}
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="h-auto min-h-11 max-w-full shrink whitespace-normal text-left [overflow-wrap:anywhere] sm:min-h-8"
            disabled={pending}
            onClick={() => addPresetGroup(VIETNAM_INDIVIDUAL_CCCD_PRESETS)}
            data-testid="sign-tpl-intake-preset-individual-btn"
          >
            {t('presetIndividualCccd')}
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="h-auto min-h-11 max-w-full shrink whitespace-normal text-left [overflow-wrap:anywhere] sm:min-h-8"
            disabled={pending}
            onClick={() => addPresetGroup(VIETNAM_BANK_ACCOUNT_PRESETS)}
            data-testid="sign-tpl-intake-preset-bank-btn"
          >
            {t('presetBankAccount')}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-auto min-h-11 max-w-full shrink whitespace-normal text-left [overflow-wrap:anywhere] sm:min-h-8"
            disabled={pending}
            onClick={() => addPresetGroup(VIETNAM_PARTY_TYPE_TOGGLE_PRESETS, true)}
            data-testid="sign-tpl-intake-preset-party-toggle-btn"
          >
            {t('presetPartyToggle')}
          </Button>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {VIETNAM_B2B_INTAKE_PRESETS.map((preset) => {
            const added = fields.some((item) => item.key === preset.key);
            return (
              <Button
                key={preset.key}
                type="button"
                variant="outline"
                size="sm"
                className="h-auto min-h-11 max-w-full shrink whitespace-normal text-left [overflow-wrap:anywhere] sm:min-h-8"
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
          {fields.map((field) => {
            const isReferencedByOther = fields.some((other) => other.showWhen?.key === field.key);
            const eligibleControllers = unconditionalControllers.filter((c) => c.key !== field.key);
            const currentController = field.showWhen
              ? fields.find((c) => c.key === field.showWhen?.key) ?? null
              : null;

            return (
              <li
                key={field.key}
                className="space-y-2 rounded-md border border-border bg-muted/30 px-2.5 py-2 text-xs"
                data-testid={`sign-tpl-intake-item-${field.key}`}
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="break-words font-medium text-foreground">{field.label}</span>
                      <span className="break-all font-mono text-muted-foreground">{`{{${field.key}}}`}</span>
                      <Badge variant="outline">{t(`types.${field.type}`)}</Badge>
                      {field.section ? (
                        <Badge
                          variant="secondary"
                          className="h-auto min-h-5 max-w-full whitespace-normal text-left [overflow-wrap:anywhere]"
                          data-testid={`sign-tpl-intake-section-badge-${field.key}`}
                        >
                          {field.section}
                        </Badge>
                      ) : null}
                      {field.type === 'dropdown' && field.options ? (
                        <Badge variant="outline">
                          {t('optionsCountBadge', { count: String(field.options.length) })}
                        </Badge>
                      ) : null}
                      {field.showWhen ? (
                        <Badge
                          variant="outline"
                          className="h-auto min-h-5 max-w-full whitespace-normal text-left [overflow-wrap:anywhere]"
                          data-testid={`sign-tpl-intake-showwhen-badge-${field.key}`}
                        >
                          {t('showWhenBadge', {
                            key: field.showWhen.key,
                            equals: field.showWhen.equals,
                          })}
                        </Badge>
                      ) : null}
                    </div>
                    <div className="flex flex-wrap items-center gap-3 text-muted-foreground">
                      <div className="inline-flex min-h-11 items-center gap-1.5 sm:min-h-6">
                        <Checkbox
                          id={`direct-intake-req-${field.key}`}
                          checked={field.required}
                          disabled={pending}
                          onCheckedChange={(checked) => handleToggleRequired(field.key, checked === true)}
                        />
                        <Label
                          htmlFor={`direct-intake-req-${field.key}`}
                          className="cursor-pointer text-xs font-normal"
                        >
                          {t('requiredLabel')}
                        </Label>
                      </div>
                      <span>
                        {t('maxLenShort', {
                          max: String(field.maxLength ?? SIGN_DIRECT_INTAKE_DEFAULT_MAX_LENGTH),
                        })}
                      </span>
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
                </div>

                <div className="grid gap-2 border-t border-border/60 pt-2 sm:grid-cols-3">
                  <div className="space-y-1">
                    <Label htmlFor={`direct-intake-sec-${field.key}`} className="text-xs text-muted-foreground">
                      {t('sectionLabel')}
                    </Label>
                    <Input
                      id={`direct-intake-sec-${field.key}`}
                      value={field.section ?? ''}
                      maxLength={SIGN_DIRECT_INTAKE_MAX_SECTION_LENGTH}
                      disabled={pending}
                      placeholder={t('sectionPlaceholder')}
                      onChange={(e) => handleSectionChange(field.key, e.target.value)}
                      className="min-h-11 text-xs sm:min-h-8"
                      data-testid={`sign-tpl-intake-section-input-${field.key}`}
                    />
                  </div>
                  {!isReferencedByOther && eligibleControllers.length > 0 ? (
                    <>
                      <div className="space-y-1">
                        <Label htmlFor={`direct-intake-sw-key-${field.key}`} className="text-xs text-muted-foreground">
                          {t('showWhenFieldLabel')}
                        </Label>
                        <NativeSelect
                          id={`direct-intake-sw-key-${field.key}`}
                          value={field.showWhen?.key ?? ''}
                          disabled={pending}
                          onChange={(e) => handleShowWhenChange(field.key, e.target.value)}
                          className="min-h-11 w-full text-xs sm:min-h-8 [&_select]:min-h-11 sm:[&_select]:min-h-8"
                          data-testid={`sign-tpl-intake-sw-key-${field.key}`}
                        >
                          <NativeSelectOption value="">{t('showWhenNoneOption')}</NativeSelectOption>
                          {eligibleControllers.map((ctrl) => (
                            <NativeSelectOption key={ctrl.key} value={ctrl.key}>
                              {ctrl.label} ({ctrl.key})
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                      </div>
                      {field.showWhen ? (
                        <div className="space-y-1">
                          <Label
                            htmlFor={`direct-intake-sw-eq-${field.key}`}
                            className="text-xs text-muted-foreground"
                          >
                            {t('showWhenEqualsLabel')}
                          </Label>
                          {currentController?.type === 'dropdown' && currentController.options ? (
                            <NativeSelect
                              id={`direct-intake-sw-eq-${field.key}`}
                              value={field.showWhen.equals}
                              disabled={pending}
                              onChange={(e) =>
                                handleShowWhenChange(field.key, field.showWhen!.key, e.target.value)
                              }
                              className="min-h-11 w-full text-xs sm:min-h-8 [&_select]:min-h-11 sm:[&_select]:min-h-8"
                              data-testid={`sign-tpl-intake-sw-eq-${field.key}`}
                            >
                              {currentController.options.map((opt) => (
                                <NativeSelectOption key={opt} value={opt}>
                                  {opt}
                                </NativeSelectOption>
                              ))}
                            </NativeSelect>
                          ) : currentController?.type === 'checkbox' ? (
                            <NativeSelect
                              id={`direct-intake-sw-eq-${field.key}`}
                              value={field.showWhen.equals}
                              disabled={pending}
                              onChange={(e) =>
                                handleShowWhenChange(field.key, field.showWhen!.key, e.target.value)
                              }
                              className="min-h-11 w-full text-xs sm:min-h-8 [&_select]:min-h-11 sm:[&_select]:min-h-8"
                              data-testid={`sign-tpl-intake-sw-eq-${field.key}`}
                            >
                              <NativeSelectOption value="true">true</NativeSelectOption>
                              <NativeSelectOption value="false">false</NativeSelectOption>
                            </NativeSelect>
                          ) : (
                            <Input
                              id={`direct-intake-sw-eq-${field.key}`}
                              value={field.showWhen.equals}
                              maxLength={SIGN_DIRECT_INTAKE_MAX_SHOW_WHEN_LENGTH}
                              disabled={pending}
                              placeholder={t('showWhenEqualsPlaceholder')}
                              onChange={(e) =>
                                handleShowWhenChange(field.key, field.showWhen!.key, e.target.value)
                              }
                              className="min-h-11 text-xs sm:min-h-8"
                              data-testid={`sign-tpl-intake-sw-eq-${field.key}`}
                            />
                          )}
                        </div>
                      ) : null}
                    </>
                  ) : null}
                </div>
              </li>
            );
          })}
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
            <Label htmlFor="direct-intake-new-section" className="text-xs">
              {t('sectionLabel')}
            </Label>
            <Input
              id="direct-intake-new-section"
              value={newSection}
              maxLength={SIGN_DIRECT_INTAKE_MAX_SECTION_LENGTH}
              disabled={pending}
              placeholder={t('sectionPlaceholder')}
              onChange={(e) => setNewSection(e.target.value)}
              className="min-h-11 text-xs sm:min-h-9"
              data-testid="sign-tpl-intake-section-input"
            />
          </div>
          {newType === 'dropdown' ? (
            <div className="space-y-1 sm:col-span-2">
              <Label htmlFor="direct-intake-new-options" className="text-xs">
                {t('optionsLabel')}
              </Label>
              <Input
                id="direct-intake-new-options"
                value={newOptionsRaw}
                disabled={pending}
                placeholder={t('optionsPlaceholder')}
                onChange={(e) => setNewOptionsRaw(e.target.value)}
                className="min-h-11 text-xs sm:min-h-9"
                data-testid="sign-tpl-intake-options-input"
              />
            </div>
          ) : null}
          {newType !== 'dropdown' && newType !== 'checkbox' ? (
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
          ) : null}
          {unconditionalControllers.length > 0 ? (
            <div className="space-y-1">
              <Label htmlFor="direct-intake-new-sw-key" className="text-xs">
                {t('showWhenFieldLabel')}
              </Label>
              <NativeSelect
                id="direct-intake-new-sw-key"
                value={newShowWhenKey}
                disabled={pending}
                onChange={(e) => {
                  const nextKey = e.target.value;
                  setNewShowWhenKey(nextKey);
                  const ctrl = unconditionalControllers.find((c) => c.key === nextKey);
                  if (ctrl?.type === 'dropdown' && ctrl.options?.[0]) {
                    setNewShowWhenEquals(ctrl.options[0]);
                  } else if (ctrl?.type === 'checkbox') {
                    setNewShowWhenEquals('true');
                  } else {
                    setNewShowWhenEquals('');
                  }
                }}
                className="min-h-11 w-full text-xs sm:min-h-9 [&_select]:min-h-11 sm:[&_select]:min-h-9"
                data-testid="sign-tpl-intake-new-sw-key"
              >
                <NativeSelectOption value="">{t('showWhenNoneOption')}</NativeSelectOption>
                {unconditionalControllers.map((ctrl) => (
                  <NativeSelectOption key={ctrl.key} value={ctrl.key}>
                    {ctrl.label} ({ctrl.key})
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          ) : null}
          {newShowWhenKey ? (
            <div className="space-y-1 sm:col-span-2">
              <Label htmlFor="direct-intake-new-sw-eq" className="text-xs">
                {t('showWhenEqualsLabel')}
              </Label>
              {selectedController?.type === 'dropdown' && selectedController.options ? (
                <NativeSelect
                  id="direct-intake-new-sw-eq"
                  value={newShowWhenEquals}
                  disabled={pending}
                  onChange={(e) => setNewShowWhenEquals(e.target.value)}
                  className="min-h-11 w-full text-xs sm:min-h-9 [&_select]:min-h-11 sm:[&_select]:min-h-9"
                  data-testid="sign-tpl-intake-new-sw-eq"
                >
                  {selectedController.options.map((opt) => (
                    <NativeSelectOption key={opt} value={opt}>
                      {opt}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              ) : selectedController?.type === 'checkbox' ? (
                <NativeSelect
                  id="direct-intake-new-sw-eq"
                  value={newShowWhenEquals || 'true'}
                  disabled={pending}
                  onChange={(e) => setNewShowWhenEquals(e.target.value)}
                  className="min-h-11 w-full text-xs sm:min-h-9 [&_select]:min-h-11 sm:[&_select]:min-h-9"
                  data-testid="sign-tpl-intake-new-sw-eq"
                >
                  <NativeSelectOption value="true">true</NativeSelectOption>
                  <NativeSelectOption value="false">false</NativeSelectOption>
                </NativeSelect>
              ) : (
                <Input
                  id="direct-intake-new-sw-eq"
                  value={newShowWhenEquals}
                  maxLength={SIGN_DIRECT_INTAKE_MAX_SHOW_WHEN_LENGTH}
                  disabled={pending}
                  placeholder={t('showWhenEqualsPlaceholder')}
                  onChange={(e) => setNewShowWhenEquals(e.target.value)}
                  className="min-h-11 text-xs sm:min-h-9"
                  data-testid="sign-tpl-intake-new-sw-eq"
                />
              )}
            </div>
          ) : null}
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
              setNewShowWhenKey('');
              setNewShowWhenEquals('');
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
