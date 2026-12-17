// SPDX-License-Identifier: AGPL-3.0-only
// Wave 24 Slice 1 (#9476, Refs #9475): Org-wide Project Meta Fields contracts & pure validation helpers.
import { z } from 'zod';
import {
  PROJECT_CUSTOM_FIELDS_MAX,
  PROJECT_CUSTOM_FIELD_AI_REASON_MAX,
  PROJECT_CUSTOM_FIELD_CURRENCY_PATTERN,
  PROJECT_CUSTOM_FIELD_DECIMAL_PATTERN,
  PROJECT_CUSTOM_FIELD_DEFAULT_CURRENCY,
  PROJECT_CUSTOM_FIELD_KEY_MAX,
  PROJECT_CUSTOM_FIELD_KEY_PATTERN,
  PROJECT_CUSTOM_FIELD_NAME_MAX,
  PROJECT_CUSTOM_FIELD_OPTIONS_MAX,
  PROJECT_CUSTOM_FIELD_OPTIONS_MAX_BYTES,
  PROJECT_CUSTOM_FIELD_OPTION_KEY_MAX,
  PROJECT_CUSTOM_FIELD_TEXT_MAX,
  PROJECT_CUSTOM_FIELD_REORDER_DUPLICATE_ISSUE,
  customFieldUtf8Bytes,
  isRealCustomFieldCalendarDate,
  uniqueCustomFieldReorderIds,
  zProjectCustomFieldAiMode,
  zProjectCustomFieldOption,
  zProjectCustomFieldOptionsArray,
  type ProjectCustomFieldAiMode,
  type ProjectCustomFieldOption,
} from './projects-custom-fields.ts';
import { zId, zLocalDate } from './schemas.ts';

export const PROJECT_META_FIELDS_MAX = PROJECT_CUSTOM_FIELDS_MAX;
export const PROJECT_META_FIELD_KEY_MAX = PROJECT_CUSTOM_FIELD_KEY_MAX;
export const PROJECT_META_FIELD_LABEL_MAX = PROJECT_CUSTOM_FIELD_NAME_MAX;
export const PROJECT_META_FIELD_TEXT_MAX = PROJECT_CUSTOM_FIELD_TEXT_MAX;
export const PROJECT_META_FIELD_OPTIONS_MAX = PROJECT_CUSTOM_FIELD_OPTIONS_MAX;
export const PROJECT_META_FIELD_OPTIONS_MAX_BYTES = PROJECT_CUSTOM_FIELD_OPTIONS_MAX_BYTES;
export const PROJECT_META_FIELD_DEFAULT_CURRENCY = PROJECT_CUSTOM_FIELD_DEFAULT_CURRENCY;

export function pgJsonbOptionsTextBytes(
  opts: ReadonlyArray<{ key: string; label: string; colorToken?: string | undefined }>,
): number {
  const serialized = `[${opts
    .map(
      (opt) =>
        `{"key": ${JSON.stringify(opt.key)}, "label": ${JSON.stringify(opt.label)}, "colorToken": ${JSON.stringify(opt.colorToken ?? 'neutral')}}`,
    )
    .join(', ')}]`;
  return customFieldUtf8Bytes(serialized);
}

export const PROJECT_META_FIELD_KEY_PATTERN = PROJECT_CUSTOM_FIELD_KEY_PATTERN;
export const PROJECT_META_FIELD_DECIMAL_PATTERN = PROJECT_CUSTOM_FIELD_DECIMAL_PATTERN;
export const PROJECT_META_FIELD_CURRENCY_PATTERN = PROJECT_CUSTOM_FIELD_CURRENCY_PATTERN;

export const PROJECT_META_FIELD_TYPES = ['text', 'number', 'money', 'date', 'select'] as const;
export type ProjectMetaFieldType = (typeof PROJECT_META_FIELD_TYPES)[number];
export const zProjectMetaFieldType = z.enum(PROJECT_META_FIELD_TYPES);

export type ProjectMetaFieldOption = ProjectCustomFieldOption;
export const zProjectMetaFieldOption = zProjectCustomFieldOption;
export const zProjectMetaFieldOptionsArray = zProjectCustomFieldOptionsArray.refine(
  (opts) => pgJsonbOptionsTextBytes(opts) <= PROJECT_META_FIELD_OPTIONS_MAX_BYTES,
  `Options payload exceeds ${PROJECT_META_FIELD_OPTIONS_MAX_BYTES} PostgreSQL jsonb bytes`,
);
export type ProjectMetaFieldAiMode = ProjectCustomFieldAiMode;

export const zProjectMetaField = z.strictObject({
  id: zId,
  key: z.string(),
  label: z.string(),
  fieldType: zProjectMetaFieldType,
  currencyCode: z.string().regex(PROJECT_META_FIELD_CURRENCY_PATTERN).nullable(),
  optionsJson: z.array(zProjectMetaFieldOption).nullable(),
  position: z.number().int().min(0),
  archivedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProjectMetaField = z.infer<typeof zProjectMetaField>;

export const zProjectMetaFieldValue = z.strictObject({
  fieldId: zId,
  key: z.string(),
  label: z.string(),
  fieldType: zProjectMetaFieldType,
  valueText: z.string().nullable(),
  valueNumber: z.string().nullable(),
  valueMoney: z.string().nullable(),
  valueCurrency: z.string().regex(PROJECT_META_FIELD_CURRENCY_PATTERN).nullable(),
  valueDate: zLocalDate.nullable(),
  valueOption: z.string().nullable(),
});
export type ProjectMetaFieldValue = z.infer<typeof zProjectMetaFieldValue>;

export const zProjectMetaFieldWriteValue = z.strictObject({
  valueText: z.string().trim().max(PROJECT_META_FIELD_TEXT_MAX).nullable().optional(),
  valueNumber: z
    .string()
    .trim()
    .regex(PROJECT_META_FIELD_DECIMAL_PATTERN, 'Expected decimal string up to 14 integer digits and 4 decimal places')
    .nullable()
    .optional(),
  valueMoney: z
    .string()
    .trim()
    .regex(PROJECT_META_FIELD_DECIMAL_PATTERN, 'Expected decimal string up to 14 integer digits and 4 decimal places')
    .nullable()
    .optional(),
  valueCurrency: z
    .string()
    .trim()
    .regex(PROJECT_META_FIELD_CURRENCY_PATTERN, 'Expected 3-letter uppercase ISO currency code')
    .nullable()
    .optional(),
  valueDate: zLocalDate.refine(isRealCustomFieldCalendarDate, 'Invalid calendar date').nullable().optional(),
  valueOption: z.string().trim().min(1).max(PROJECT_CUSTOM_FIELD_OPTION_KEY_MAX).nullable().optional(),
});
export type ProjectMetaFieldWriteValue = z.infer<typeof zProjectMetaFieldWriteValue>;

export const zProjectMetaFieldCurrencyRollup = z.strictObject({
  currencyCode: z.string().regex(PROJECT_META_FIELD_CURRENCY_PATTERN).nullable(),
  count: z.number().int().nonnegative(),
  sum: z.string(),
  avg: z.string(),
});
export type ProjectMetaFieldCurrencyRollup = z.infer<typeof zProjectMetaFieldCurrencyRollup>;

export const zProjectMetaFieldRollup = z.strictObject({
  fieldId: zId,
  key: z.string(),
  label: z.string(),
  fieldType: z.enum(['money', 'number']),
  currencyCode: z.string().regex(PROJECT_META_FIELD_CURRENCY_PATTERN).nullable(),
  totalsByCurrency: z.array(zProjectMetaFieldCurrencyRollup),
});
export type ProjectMetaFieldRollup = z.infer<typeof zProjectMetaFieldRollup>;

export const zProjectMetaFieldsListInput = z.strictObject({
  includeArchived: z.boolean().optional(),
});
export type ProjectMetaFieldsListInput = z.infer<typeof zProjectMetaFieldsListInput>;

export const zProjectMetaFieldsListResult = z.strictObject({
  activeCount: z.number().int().nonnegative(),
  maxFields: z.number().int().positive(),
  canManage: z.boolean(),
  fields: z.array(zProjectMetaField),
});
export type ProjectMetaFieldsListResult = z.infer<typeof zProjectMetaFieldsListResult>;

export const zProjectMetaFieldCreateFields = z.strictObject({
  key: z.string().trim().regex(PROJECT_META_FIELD_KEY_PATTERN, 'Invalid meta field key').optional(),
  label: z.string().trim().min(1).max(PROJECT_META_FIELD_LABEL_MAX),
  fieldType: zProjectMetaFieldType,
  currencyCode: z
    .string()
    .trim()
    .regex(PROJECT_META_FIELD_CURRENCY_PATTERN, 'Expected 3-letter uppercase ISO currency code')
    .nullable()
    .optional(),
  optionsJson: zProjectMetaFieldOptionsArray.nullable().optional(),
});

export function validateMetaFieldCreateShape(
  v: {
    fieldType: ProjectMetaFieldType;
    currencyCode?: string | null | undefined;
    optionsJson?: readonly ProjectMetaFieldOption[] | null | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  if (v.fieldType === 'select') {
    if (!Array.isArray(v.optionsJson) || v.optionsJson.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['optionsJson'],
        message: 'Select meta fields require 1..30 options',
      });
    }
  } else if (v.optionsJson !== undefined && v.optionsJson !== null) {
    ctx.addIssue({
      code: 'custom',
      path: ['optionsJson'],
      message: 'Non-select meta fields must omit optionsJson',
    });
  }

  if (v.fieldType !== 'money' && v.currencyCode !== undefined && v.currencyCode !== null) {
    ctx.addIssue({
      code: 'custom',
      path: ['currencyCode'],
      message: 'Only money meta fields accept currencyCode',
    });
  }
}

export const zProjectMetaFieldCreateInput = zProjectMetaFieldCreateFields.superRefine(validateMetaFieldCreateShape);
export type ProjectMetaFieldCreateInput = z.input<typeof zProjectMetaFieldCreateInput>;

export const zProjectMetaFieldUpdateFields = z.strictObject({
  fieldId: zId,
  label: z.string().trim().min(1).max(PROJECT_META_FIELD_LABEL_MAX).optional(),
  optionsJson: zProjectMetaFieldOptionsArray.optional(),
  position: z.number().int().min(0).max(10000).optional(),
  unarchive: z.boolean().optional(),
});

export function validMetaFieldUpdateInput(v: {
  label?: string | undefined;
  optionsJson?: readonly ProjectMetaFieldOption[] | undefined;
  position?: number | undefined;
  unarchive?: boolean | undefined;
}): boolean {
  return (
    v.label !== undefined ||
    v.optionsJson !== undefined ||
    v.position !== undefined ||
    v.unarchive !== undefined
  );
}

export const PROJECT_META_FIELD_UPDATE_ISSUE = {
  message: 'Provide at least one meta field property to update',
  path: ['label'],
};

export const zProjectMetaFieldUpdateInput = zProjectMetaFieldUpdateFields.refine(
  validMetaFieldUpdateInput,
  PROJECT_META_FIELD_UPDATE_ISSUE,
);
export type ProjectMetaFieldUpdateInput = z.infer<typeof zProjectMetaFieldUpdateInput>;

export const zProjectMetaFieldMutateResult = z.strictObject({
  field: zProjectMetaField,
});
export type ProjectMetaFieldMutateResult = z.infer<typeof zProjectMetaFieldMutateResult>;

export const zProjectMetaFieldArchiveInput = z.strictObject({
  fieldId: zId,
});
export type ProjectMetaFieldArchiveInput = z.infer<typeof zProjectMetaFieldArchiveInput>;

export const zProjectMetaFieldArchiveResult = z.strictObject({
  fieldId: zId,
  field: zProjectMetaField,
});
export type ProjectMetaFieldArchiveResult = z.infer<typeof zProjectMetaFieldArchiveResult>;

export const PROJECT_META_FIELD_REORDER_DUPLICATE_ISSUE = PROJECT_CUSTOM_FIELD_REORDER_DUPLICATE_ISSUE;
export const uniqueMetaFieldReorderIds = uniqueCustomFieldReorderIds;

export const zProjectMetaFieldReorderFields = z.strictObject({
  fieldIds: z.array(zId).min(1).max(PROJECT_META_FIELDS_MAX),
});

export const zProjectMetaFieldReorderInput = zProjectMetaFieldReorderFields.refine(
  uniqueMetaFieldReorderIds,
  PROJECT_META_FIELD_REORDER_DUPLICATE_ISSUE,
);
export type ProjectMetaFieldReorderInput = z.infer<typeof zProjectMetaFieldReorderInput>;

export const zProjectMetaFieldReorderResult = z.strictObject({
  fields: z.array(zProjectMetaField),
});
export type ProjectMetaFieldReorderResult = z.infer<typeof zProjectMetaFieldReorderResult>;

export const zProjectMetaFieldSetValueInput = z.strictObject({
  projectId: zId,
  fieldId: zId,
  value: zProjectMetaFieldWriteValue.nullable(),
});
export type ProjectMetaFieldSetValueInput = z.infer<typeof zProjectMetaFieldSetValueInput>;

export const zProjectMetaFieldSetValueResult = z.strictObject({
  projectId: zId,
  fieldId: zId,
  value: zProjectMetaFieldValue.nullable(),
});
export type ProjectMetaFieldSetValueResult = z.infer<typeof zProjectMetaFieldSetValueResult>;

export const zProjectMetaFieldsAiSchemaSourceInput = z.strictObject({});
export type ProjectMetaFieldsAiSchemaSourceInput = z.infer<typeof zProjectMetaFieldsAiSchemaSourceInput>;

export const zProjectMetaFieldAiSchemaSuggestion = z
  .strictObject({
    key: z.string().trim().regex(PROJECT_META_FIELD_KEY_PATTERN, 'Invalid meta field key'),
    label: z.string().trim().min(1).max(PROJECT_META_FIELD_LABEL_MAX),
    fieldType: zProjectMetaFieldType,
    currencyCode: z
      .string()
      .trim()
      .regex(PROJECT_META_FIELD_CURRENCY_PATTERN, 'Expected 3-letter uppercase ISO currency code')
      .nullable()
      .optional(),
    optionsJson: zProjectMetaFieldOptionsArray.nullable().optional(),
    reason: z.string().trim().min(1).max(PROJECT_CUSTOM_FIELD_AI_REASON_MAX),
  })
  .superRefine(validateMetaFieldCreateShape);
export type ProjectMetaFieldAiSchemaSuggestion = z.infer<typeof zProjectMetaFieldAiSchemaSuggestion>;

export const zProjectMetaFieldsSuggestSchemaInput = z.strictObject({
  locale: z.enum(['vi', 'en']).optional(),
});
export type ProjectMetaFieldsSuggestSchemaInput = z.infer<typeof zProjectMetaFieldsSuggestSchemaInput>;

export const zProjectMetaFieldsSuggestSchemaResult = z.strictObject({
  mode: zProjectCustomFieldAiMode,
  reason: z.string().max(PROJECT_CUSTOM_FIELD_AI_REASON_MAX).optional(),
  tainted: z.literal(true),
  remainingCapacity: z.number().int().min(0).max(PROJECT_META_FIELDS_MAX),
  suggestions: z.array(zProjectMetaFieldAiSchemaSuggestion).max(PROJECT_META_FIELDS_MAX),
});
export type ProjectMetaFieldsSuggestSchemaResult = z.infer<typeof zProjectMetaFieldsSuggestSchemaResult>;
