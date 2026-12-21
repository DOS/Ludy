// SPDX-License-Identifier: AGPL-3.0-only
// Wave 24 Slice 2 (#9477, Refs #9475): Pure helpers for Org-wide Project Meta Fields,
// VN SME pack idempotency, typed value drafts/validation, formatting, CSV cells, and decimal.js rollups.
import {
  PROJECT_CUSTOM_FIELD_OPTION_KEY_PATTERN,
  PROJECT_META_FIELDS_MAX,
  PROJECT_META_FIELD_CURRENCY_PATTERN,
  PROJECT_META_FIELD_DECIMAL_PATTERN,
  PROJECT_META_FIELD_DEFAULT_CURRENCY,
  PROJECT_META_FIELD_TEXT_MAX,
  isRealCustomFieldCalendarDate,
  type ProjectMetaField,
  type ProjectMetaFieldCurrencyRollup,
  type ProjectMetaFieldOption,
  type ProjectMetaFieldRollup,
  type ProjectMetaFieldType,
  type ProjectMetaFieldValue,
  type ProjectMetaFieldWriteValue,
  type ProjectPortfolioItem,
} from '@ludy/kernel-contract';
import { money, toMoney } from '@ludy/l10n-vn';

export const META_FIELD_CURRENCIES = ['VND', 'USD', 'EUR', 'SGD', 'JPY', 'GBP'] as const;

export interface MetaFieldPackItem {
  key: string;
  label: string;
  fieldType: ProjectMetaFieldType;
  currencyCode?: string | undefined;
}

export const VN_SME_META_FIELD_PACK: readonly MetaFieldPackItem[] = [
  {
    key: 'khach_hang',
    label: 'Khách hàng',
    fieldType: 'text',
  },
  {
    key: 'ma_hd',
    label: 'Mã HĐ',
    fieldType: 'text',
  },
  {
    key: 'gia_tri_hd',
    label: 'Giá trị HĐ',
    fieldType: 'money',
    currencyCode: PROJECT_META_FIELD_DEFAULT_CURRENCY,
  },
];

export interface MetaFieldPackInstallPlan {
  toCreate: MetaFieldPackItem[];
  missingCount: number;
  skippedCount: number;
  remainingSlots: number;
  exceedsCap: boolean;
}

export function planMetaFieldPackInstall(
  activeFields: readonly Pick<ProjectMetaField, 'key' | 'label'>[],
  pack: readonly MetaFieldPackItem[] = VN_SME_META_FIELD_PACK,
  maxFields = PROJECT_META_FIELDS_MAX,
): MetaFieldPackInstallPlan {
  const activeKeys = new Set(activeFields.map((f) => f.key.trim().toLowerCase()));
  const activeLabels = new Set(activeFields.map((f) => f.label.trim().toLowerCase()));

  const missing: MetaFieldPackItem[] = [];
  let skippedCount = 0;

  for (const item of pack) {
    if (activeKeys.has(item.key.toLowerCase()) || activeLabels.has(item.label.toLowerCase())) {
      skippedCount += 1;
    } else {
      missing.push(item);
    }
  }

  const remainingSlots = Math.max(0, maxFields - activeFields.length);
  const toCreate = missing.slice(0, remainingSlots);

  return {
    toCreate,
    missingCount: missing.length,
    skippedCount,
    remainingSlots,
    exceedsCap: missing.length > remainingSlots,
  };
}

export function reorderMetaFieldIds(
  activeFieldIds: readonly string[],
  index: number,
  direction: 'up' | 'down',
): string[] | null {
  if (index < 0 || index >= activeFieldIds.length) return null;
  const targetIndex = direction === 'up' ? index - 1 : index + 1;
  if (targetIndex < 0 || targetIndex >= activeFieldIds.length) return null;
  const next = [...activeFieldIds];
  const current = next[index];
  const target = next[targetIndex];
  if (current === undefined || target === undefined) return null;
  next[index] = target;
  next[targetIndex] = current;
  return next;
}

export function metaFieldOptionKeyFromLabel(label: string, index: number): string {
  const ascii = label
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  const candidate = ascii.slice(0, 32);
  if (candidate && PROJECT_CUSTOM_FIELD_OPTION_KEY_PATTERN.test(candidate)) {
    return candidate;
  }
  return `opt_${index + 1}`;
}

export interface MetaFieldInputDraft {
  valueText: string;
  valueNumber: string;
  valueMoney: string;
  valueCurrency: string;
  valueDate: string;
  valueOption: string;
}

export function emptyMetaFieldInputDraft(
  field?: Pick<ProjectMetaField, 'currencyCode'> | null,
): MetaFieldInputDraft {
  return {
    valueText: '',
    valueNumber: '',
    valueMoney: '',
    valueCurrency: field?.currencyCode ?? PROJECT_META_FIELD_DEFAULT_CURRENCY,
    valueDate: '',
    valueOption: '',
  };
}

export function draftFromProjectMetaFieldValue(
  value?: ProjectMetaFieldValue | null,
  field?: Pick<ProjectMetaField, 'currencyCode'> | null,
): MetaFieldInputDraft {
  if (!value) return emptyMetaFieldInputDraft(field);
  return {
    valueText: value.valueText ?? '',
    valueNumber: value.valueNumber ?? '',
    valueMoney: value.valueMoney ?? '',
    valueCurrency: value.valueCurrency ?? field?.currencyCode ?? PROJECT_META_FIELD_DEFAULT_CURRENCY,
    valueDate: value.valueDate ?? '',
    valueOption: value.valueOption ?? '',
  };
}

export function metaFieldDraftsEqual(
  fieldType: ProjectMetaFieldType,
  a: MetaFieldInputDraft,
  b: MetaFieldInputDraft,
): boolean {
  switch (fieldType) {
    case 'text':
      return a.valueText.trim() === b.valueText.trim();
    case 'number':
      return a.valueNumber.trim() === b.valueNumber.trim();
    case 'money':
      return (
        a.valueMoney.trim() === b.valueMoney.trim() &&
        a.valueCurrency.trim().toUpperCase() === b.valueCurrency.trim().toUpperCase()
      );
    case 'date':
      return a.valueDate.trim() === b.valueDate.trim();
    case 'select':
      return a.valueOption.trim() === b.valueOption.trim();
  }
}

export type MetaFieldDraftErrorKind = 'text' | 'decimal' | 'date' | null;

export function validateMetaFieldDraft(
  fieldType: ProjectMetaFieldType,
  draft: MetaFieldInputDraft,
): MetaFieldDraftErrorKind {
  switch (fieldType) {
    case 'text': {
      if (draft.valueText.trim().length > PROJECT_META_FIELD_TEXT_MAX) return 'text';
      return null;
    }
    case 'number': {
      const trimmed = draft.valueNumber.trim();
      if (trimmed && !PROJECT_META_FIELD_DECIMAL_PATTERN.test(trimmed)) return 'decimal';
      return null;
    }
    case 'money': {
      const trimmed = draft.valueMoney.trim();
      if (trimmed && !PROJECT_META_FIELD_DECIMAL_PATTERN.test(trimmed)) return 'decimal';
      return null;
    }
    case 'date': {
      const trimmed = draft.valueDate.trim();
      if (trimmed && !isRealCustomFieldCalendarDate(trimmed)) return 'date';
      return null;
    }
    case 'select':
      return null;
  }
}

export function draftToMetaFieldWriteValue(
  field: Pick<ProjectMetaField, 'fieldType' | 'currencyCode'>,
  draft: MetaFieldInputDraft,
): ProjectMetaFieldWriteValue | null {
  switch (field.fieldType) {
    case 'text': {
      const trimmed = draft.valueText.trim();
      return trimmed ? { valueText: trimmed } : null;
    }
    case 'number': {
      const trimmed = draft.valueNumber.trim();
      return trimmed ? { valueNumber: toMoney(money(trimmed)) } : null;
    }
    case 'money': {
      const trimmed = draft.valueMoney.trim();
      if (!trimmed) return null;
      const candidateCurrency = draft.valueCurrency.trim().toUpperCase();
      const currency = PROJECT_META_FIELD_CURRENCY_PATTERN.test(candidateCurrency)
        ? candidateCurrency
        : (field.currencyCode ?? PROJECT_META_FIELD_DEFAULT_CURRENCY);
      return { valueMoney: toMoney(money(trimmed)), valueCurrency: currency };
    }
    case 'date': {
      const trimmed = draft.valueDate.trim();
      return trimmed ? { valueDate: trimmed } : null;
    }
    case 'select': {
      const trimmed = draft.valueOption.trim();
      return trimmed ? { valueOption: trimmed } : null;
    }
  }
}

export interface MetaFieldDisplayFormatters {
  money: (value: string, currency?: string) => string;
  number: (value: string) => string;
  date: (iso: string) => string;
}

export function formatMetaFieldDisplayValue(
  field: Pick<ProjectMetaField, 'fieldType' | 'currencyCode' | 'optionsJson'> | undefined,
  value: ProjectMetaFieldValue | undefined,
  formatters: MetaFieldDisplayFormatters,
): { text: string; option?: ProjectMetaFieldOption | undefined } | null {
  if (!value) return null;
  const fieldType = field?.fieldType ?? value.fieldType;
  switch (fieldType) {
    case 'text': {
      const trimmed = value.valueText?.trim();
      return trimmed ? { text: trimmed } : null;
    }
    case 'number':
      return value.valueNumber !== null ? { text: formatters.number(value.valueNumber) } : null;
    case 'money': {
      if (value.valueMoney === null) return null;
      const currency = value.valueCurrency ?? field?.currencyCode ?? PROJECT_META_FIELD_DEFAULT_CURRENCY;
      return { text: formatters.money(value.valueMoney, currency) };
    }
    case 'date':
      return value.valueDate !== null ? { text: formatters.date(value.valueDate) } : null;
    case 'select': {
      if (!value.valueOption) return null;
      const matched = (field?.optionsJson ?? []).find((o) => o.key === value.valueOption);
      const option: ProjectMetaFieldOption = matched ?? {
        key: value.valueOption,
        label: value.valueOption,
        colorToken: 'neutral',
      };
      return { text: option.label, option };
    }
  }
}

export function formatMetaFieldCsvValue(
  field: Pick<ProjectMetaField, 'fieldType' | 'currencyCode' | 'optionsJson'>,
  value: ProjectMetaFieldValue | undefined,
): string {
  if (!value) return '';
  switch (field.fieldType) {
    case 'text':
      return value.valueText ?? '';
    case 'number':
      return value.valueNumber !== null ? toMoney(money(value.valueNumber)) : '';
    case 'money':
      return value.valueMoney !== null
        ? `${toMoney(money(value.valueMoney))} ${value.valueCurrency ?? field.currencyCode ?? PROJECT_META_FIELD_DEFAULT_CURRENCY}`
        : '';
    case 'date':
      return value.valueDate ?? '';
    case 'select': {
      if (!value.valueOption) return '';
      const matched = (field.optionsJson ?? []).find((o) => o.key === value.valueOption);
      return matched?.label ?? value.valueOption;
    }
  }
}

/**
 * Resolves portfolio rollups for numeric/money meta fields.
 * Strictly prefers backend `decimal.js` rollups whenever provided; only computes a local
 * `decimal.js` fallback when `backendRollups` is omitted (e.g. partial fixtures), never using JS numbers.
 */
export function resolvePortfolioFieldRollups(
  metaFields: readonly ProjectMetaField[],
  projects: readonly Pick<ProjectPortfolioItem, 'metaFieldValues'>[],
  backendRollups?: readonly ProjectMetaFieldRollup[],
): ProjectMetaFieldRollup[] {
  if (backendRollups !== undefined) {
    return [...backendRollups];
  }

  const numericFields = metaFields.filter(
    (f) => f.archivedAt === null && (f.fieldType === 'money' || f.fieldType === 'number'),
  );
  if (numericFields.length === 0 || projects.length === 0) return [];

  const rollups: ProjectMetaFieldRollup[] = [];
  for (const field of numericFields) {
    const accum = new Map<string, { count: number; total: ReturnType<typeof money> }>();
    for (const project of projects) {
      const val = (project.metaFieldValues ?? []).find((v) => v.fieldId === field.id);
      if (!val) continue;
      const raw = field.fieldType === 'money' ? val.valueMoney : val.valueNumber;
      if (raw === null || !PROJECT_META_FIELD_DECIMAL_PATTERN.test(raw.trim())) continue;
      const curKey =
        field.fieldType === 'money'
          ? (val.valueCurrency ?? field.currencyCode ?? PROJECT_META_FIELD_DEFAULT_CURRENCY)
          : '';
      const parsed = money(raw);
      const prev = accum.get(curKey);
      if (prev) {
        prev.count += 1;
        prev.total = prev.total.plus(parsed);
      } else {
        accum.set(curKey, { count: 1, total: parsed });
      }
    }
    if (accum.size === 0) continue;

    const rollupType: 'money' | 'number' = field.fieldType === 'money' ? 'money' : 'number';
    const defaultCurrency =
      rollupType === 'money' ? (field.currencyCode ?? PROJECT_META_FIELD_DEFAULT_CURRENCY) : null;
    const keys = [...accum.keys()].sort((a, b) => {
      if (defaultCurrency !== null) {
        if (a === defaultCurrency && b !== defaultCurrency) return -1;
        if (b === defaultCurrency && a !== defaultCurrency) return 1;
      }
      return a.localeCompare(b);
    });

    const totalsByCurrency: ProjectMetaFieldCurrencyRollup[] = [];
    for (const k of keys) {
      const entry = accum.get(k);
      if (!entry || entry.count === 0) continue;
      totalsByCurrency.push({
        currencyCode: rollupType === 'money' ? k : null,
        count: entry.count,
        sum: toMoney(entry.total),
        avg: toMoney(entry.total.div(money(String(entry.count)))),
      });
    }
    if (totalsByCurrency.length > 0) {
      rollups.push({
        fieldId: field.id,
        key: field.key,
        label: field.label,
        fieldType: rollupType,
        currencyCode: defaultCurrency,
        totalsByCurrency,
      });
    }
  }
  return rollups;
}
