// SPDX-License-Identifier: AGPL-3.0-only
// Wave 13 Slice 2 (#6620, Refs #6617; plan §2.2, ADR-0066 D-2): Project Custom Fields contracts & pure validation helpers.
import { z } from 'zod';
import { zId, zLocalDate } from './schemas.ts';

export const PROJECT_CUSTOM_FIELDS_MAX = 15;
export const PROJECT_CUSTOM_FIELD_KEY_MAX = 40;
export const PROJECT_CUSTOM_FIELD_NAME_MAX = 50;
export const PROJECT_CUSTOM_FIELD_OPTION_KEY_MAX = 40;
export const PROJECT_CUSTOM_FIELD_OPTION_LABEL_MAX = 60;
export const PROJECT_CUSTOM_FIELD_OPTIONS_MAX = 30;
export const PROJECT_CUSTOM_FIELD_OPTIONS_MAX_BYTES = 8192;
export const PROJECT_CUSTOM_FIELD_TEXT_MAX = 500;
export const PROJECT_CUSTOM_FIELD_FILTER_MAX = 15;

export const PROJECT_CUSTOM_FIELD_KEY_PATTERN = /^[a-z][a-z0-9_]{1,39}$/;
export const PROJECT_CUSTOM_FIELD_OPTION_KEY_PATTERN = /^[a-z0-9][a-z0-9_-]{0,39}$/;
export const PROJECT_CUSTOM_FIELD_DECIMAL_PATTERN = /^-?\d{1,14}(\.\d{1,4})?$/;
export const PROJECT_CUSTOM_FIELD_CURRENCY_PATTERN = /^[A-Z]{3}$/;
export const PROJECT_CUSTOM_FIELD_DEFAULT_CURRENCY = 'VND';

export const PROJECT_CUSTOM_FIELD_TYPES = [
  'text',
  'number',
  'money',
  'date',
  'select',
  'multi_select',
  'url',
  'checkbox',
] as const;
export type ProjectCustomFieldType = (typeof PROJECT_CUSTOM_FIELD_TYPES)[number];
export const zProjectCustomFieldType = z.enum(PROJECT_CUSTOM_FIELD_TYPES);

export const PROJECT_CUSTOM_FIELD_OPTION_COLORS = [
  'neutral',
  'primary',
  'warning',
  'proposal',
  'success',
  'destructive',
  'label-red',
  'label-orange',
  'label-yellow',
  'label-green',
  'label-teal',
  'label-blue',
  'label-purple',
  'label-pink',
] as const;
export type ProjectCustomFieldOptionColor = (typeof PROJECT_CUSTOM_FIELD_OPTION_COLORS)[number];
export const zProjectCustomFieldOptionColor = z.enum(PROJECT_CUSTOM_FIELD_OPTION_COLORS);

export const PROJECT_CUSTOM_FIELD_FILTER_OPS = [
  'contains',
  'eq',
  'gte',
  'lte',
  'before',
  'after',
  'in',
  'is_empty',
  'is_not_empty',
] as const;
export type ProjectCustomFieldFilterOp = (typeof PROJECT_CUSTOM_FIELD_FILTER_OPS)[number];
export const zProjectCustomFieldFilterOp = z.enum(PROJECT_CUSTOM_FIELD_FILTER_OPS);

export function customFieldUtf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

export function isRealCustomFieldCalendarDate(iso: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Strict safe HTTP(S) URL validator. Rejects javascript:, data:, vbscript:, file:,
 * control characters, empty hosts, and embedded userinfo credentials.
 */
export function normalizeSafeHttpUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > PROJECT_CUSTOM_FIELD_TEXT_MAX) return null;
  if (hasControlCharacter(trimmed)) return null;
  if (!/^https?:\/\//i.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (!parsed.hostname || parsed.username !== '' || parsed.password !== '') return null;
  return trimmed;
}

export function isValidSafeHttpUrl(raw: string): boolean {
  return normalizeSafeHttpUrl(raw) !== null;
}

export const zProjectCustomFieldOption = z.strictObject({
  key: z.string().trim().regex(PROJECT_CUSTOM_FIELD_OPTION_KEY_PATTERN, 'Invalid custom field option key'),
  label: z.string().trim().min(1).max(PROJECT_CUSTOM_FIELD_OPTION_LABEL_MAX),
  colorToken: zProjectCustomFieldOptionColor.default('neutral'),
});
export type ProjectCustomFieldOption = z.infer<typeof zProjectCustomFieldOption>;

export const zProjectCustomFieldOptionsArray = z
  .array(zProjectCustomFieldOption)
  .min(1)
  .max(PROJECT_CUSTOM_FIELD_OPTIONS_MAX)
  .refine(
    (opts) => new Set(opts.map((o) => o.key.toLowerCase())).size === opts.length,
    'Option keys must be unique within a field',
  )
  .refine(
    (opts) => customFieldUtf8Bytes(JSON.stringify(opts)) <= PROJECT_CUSTOM_FIELD_OPTIONS_MAX_BYTES,
    `Options payload exceeds ${PROJECT_CUSTOM_FIELD_OPTIONS_MAX_BYTES} bytes`,
  );

export const zProjectCustomField = z.strictObject({
  id: zId,
  projectId: zId,
  key: z.string(),
  name: z.string(),
  fieldType: zProjectCustomFieldType,
  options: z.array(zProjectCustomFieldOption).nullable(),
  showOnCard: z.boolean(),
  showInPortal: z.boolean(),
  position: z.number().int().min(0),
  archivedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProjectCustomField = z.infer<typeof zProjectCustomField>;

export const zProjectTaskCustomFieldValue = z.strictObject({
  fieldId: zId,
  key: z.string(),
  name: z.string(),
  fieldType: zProjectCustomFieldType,
  showOnCard: z.boolean(),
  showInPortal: z.boolean(),
  textValue: z.string().nullable(),
  numericValue: z.string().nullable(),
  currencyCode: z.string().nullable(),
  dateValue: zLocalDate.nullable(),
  boolValue: z.boolean().nullable(),
  optionKeys: z.array(z.string()).nullable(),
});
export type ProjectTaskCustomFieldValue = z.infer<typeof zProjectTaskCustomFieldValue>;

export const zProjectCustomFieldWriteValue = z
  .strictObject({
    textValue: z.string().trim().max(PROJECT_CUSTOM_FIELD_TEXT_MAX).nullable().optional(),
    numericValue: z
      .string()
      .trim()
      .regex(PROJECT_CUSTOM_FIELD_DECIMAL_PATTERN, 'Expected decimal string up to 14 integer digits and 4 decimal places')
      .nullable()
      .optional(),
    currencyCode: z
      .string()
      .trim()
      .regex(PROJECT_CUSTOM_FIELD_CURRENCY_PATTERN, 'Expected 3-letter uppercase ISO currency code')
      .nullable()
      .optional(),
    dateValue: zLocalDate
      .refine(isRealCustomFieldCalendarDate, 'Invalid calendar date')
      .nullable()
      .optional(),
    boolValue: z.boolean().nullable().optional(),
    optionKeys: z
      .array(z.string().trim().min(1).max(PROJECT_CUSTOM_FIELD_OPTION_KEY_MAX))
      .max(PROJECT_CUSTOM_FIELD_OPTIONS_MAX)
      .nullable()
      .optional(),
  })
  .strict();
export type ProjectCustomFieldWriteValue = z.infer<typeof zProjectCustomFieldWriteValue>;

export const zProjectCustomFieldsListInput = z.strictObject({
  projectId: zId,
  includeArchived: z.boolean().optional(),
});
export type ProjectCustomFieldsListInput = z.infer<typeof zProjectCustomFieldsListInput>;

export const zProjectCustomFieldsListResult = z.strictObject({
  projectId: zId,
  activeCount: z.number().int().nonnegative(),
  maxFields: z.number().int().positive(),
  fields: z.array(zProjectCustomField),
});
export type ProjectCustomFieldsListResult = z.infer<typeof zProjectCustomFieldsListResult>;

export const zProjectCustomFieldCreateFields = z.strictObject({
  projectId: zId,
  key: z.string().trim().regex(PROJECT_CUSTOM_FIELD_KEY_PATTERN, 'Invalid field key').optional(),
  name: z.string().trim().min(1).max(PROJECT_CUSTOM_FIELD_NAME_MAX),
  fieldType: zProjectCustomFieldType,
  options: zProjectCustomFieldOptionsArray.nullable().optional(),
  showOnCard: z.boolean().optional(),
  showInPortal: z.boolean().optional(),
});

export function validCustomFieldCreateOptions(v: {
  fieldType: ProjectCustomFieldType;
  options?: readonly ProjectCustomFieldOption[] | null | undefined;
}): boolean {
  const isChoice = v.fieldType === 'select' || v.fieldType === 'multi_select';
  if (isChoice) return Array.isArray(v.options) && v.options.length > 0;
  return v.options === undefined || v.options === null;
}

export const PROJECT_CUSTOM_FIELD_OPTIONS_ISSUE = {
  message: 'Select and multi-select fields require 1..30 options; other field types must omit options',
  path: ['options'],
};

export const zProjectCustomFieldCreateInput = zProjectCustomFieldCreateFields.refine(
  validCustomFieldCreateOptions,
  PROJECT_CUSTOM_FIELD_OPTIONS_ISSUE,
);
export type ProjectCustomFieldCreateInput = z.input<typeof zProjectCustomFieldCreateInput>;

export const zProjectCustomFieldUpdateFields = z.strictObject({
  projectId: zId,
  fieldId: zId,
  name: z.string().trim().min(1).max(PROJECT_CUSTOM_FIELD_NAME_MAX).optional(),
  options: zProjectCustomFieldOptionsArray.optional(),
  showOnCard: z.boolean().optional(),
  showInPortal: z.boolean().optional(),
  position: z.number().int().min(0).max(10000).optional(),
  unarchive: z.boolean().optional(),
});

export function validCustomFieldUpdateInput(v: {
  name?: string | undefined;
  options?: readonly ProjectCustomFieldOption[] | undefined;
  showOnCard?: boolean | undefined;
  showInPortal?: boolean | undefined;
  position?: number | undefined;
  unarchive?: boolean | undefined;
}): boolean {
  return (
    v.name !== undefined ||
    v.options !== undefined ||
    v.showOnCard !== undefined ||
    v.showInPortal !== undefined ||
    v.position !== undefined ||
    v.unarchive !== undefined
  );
}

export const PROJECT_CUSTOM_FIELD_UPDATE_ISSUE = {
  message: 'Provide at least one custom field property to update',
  path: ['name'],
};

export const zProjectCustomFieldUpdateInput = zProjectCustomFieldUpdateFields.refine(
  validCustomFieldUpdateInput,
  PROJECT_CUSTOM_FIELD_UPDATE_ISSUE,
);
export type ProjectCustomFieldUpdateInput = z.infer<typeof zProjectCustomFieldUpdateInput>;

export const zProjectCustomFieldMutateResult = z.strictObject({
  field: zProjectCustomField,
});
export type ProjectCustomFieldMutateResult = z.infer<typeof zProjectCustomFieldMutateResult>;

export const zProjectCustomFieldArchiveInput = z.strictObject({
  projectId: zId,
  fieldId: zId,
});
export type ProjectCustomFieldArchiveInput = z.infer<typeof zProjectCustomFieldArchiveInput>;

export const zProjectCustomFieldArchiveResult = z.strictObject({
  projectId: zId,
  fieldId: zId,
  field: zProjectCustomField,
});
export type ProjectCustomFieldArchiveResult = z.infer<typeof zProjectCustomFieldArchiveResult>;

export const PROJECT_CUSTOM_FIELD_REORDER_DUPLICATE_ISSUE = {
  message: 'Field IDs must be unique',
  path: ['fieldIds'],
};

export function uniqueCustomFieldReorderIds(v: { fieldIds: readonly string[] }): boolean {
  return new Set(v.fieldIds).size === v.fieldIds.length;
}

export const zProjectCustomFieldReorderFields = z.strictObject({
  projectId: zId,
  fieldIds: z.array(zId).min(1).max(PROJECT_CUSTOM_FIELDS_MAX),
});

export const zProjectCustomFieldReorderInput = zProjectCustomFieldReorderFields.refine(
  uniqueCustomFieldReorderIds,
  PROJECT_CUSTOM_FIELD_REORDER_DUPLICATE_ISSUE,
);
export type ProjectCustomFieldReorderInput = z.infer<typeof zProjectCustomFieldReorderInput>;

export const zProjectCustomFieldReorderResult = z.strictObject({
  projectId: zId,
  fields: z.array(zProjectCustomField),
});
export type ProjectCustomFieldReorderResult = z.infer<typeof zProjectCustomFieldReorderResult>;

export const zProjectTaskSetCustomFieldInput = z.strictObject({
  projectId: zId,
  taskId: zId,
  fieldId: zId,
  value: zProjectCustomFieldWriteValue.nullable(),
});
export type ProjectTaskSetCustomFieldInput = z.infer<typeof zProjectTaskSetCustomFieldInput>;

export const zProjectTaskSetCustomFieldResult = z.strictObject({
  projectId: zId,
  taskId: zId,
  fieldId: zId,
  value: zProjectTaskCustomFieldValue.nullable(),
});
export type ProjectTaskSetCustomFieldResult = z.infer<typeof zProjectTaskSetCustomFieldResult>;

export const zProjectBulkCustomFieldUpdateItem = z.strictObject({
  fieldId: zId,
  value: zProjectCustomFieldWriteValue.nullable(),
});
export type ProjectBulkCustomFieldUpdateItem = z.infer<typeof zProjectBulkCustomFieldUpdateItem>;

export const zProjectCustomFieldFilter = z.strictObject({
  fieldId: zId,
  op: zProjectCustomFieldFilterOp,
  value: z
    .union([
      z.string().max(PROJECT_CUSTOM_FIELD_TEXT_MAX),
      z.boolean(),
      z
        .array(z.string().trim().min(1).max(PROJECT_CUSTOM_FIELD_OPTION_KEY_MAX))
        .min(1)
        .max(PROJECT_CUSTOM_FIELD_OPTIONS_MAX),
    ])
    .optional(),
});
export type ProjectCustomFieldFilter = z.infer<typeof zProjectCustomFieldFilter>;

export const zProjectPortalPublicCustomField = z.strictObject({
  fieldId: zId,
  key: z.string().max(PROJECT_CUSTOM_FIELD_KEY_MAX),
  name: z.string().max(PROJECT_CUSTOM_FIELD_NAME_MAX),
  fieldType: zProjectCustomFieldType,
  textValue: z.string().max(PROJECT_CUSTOM_FIELD_TEXT_MAX).nullable(),
  numericValue: z.string().max(32).nullable(),
  currencyCode: z.string().regex(PROJECT_CUSTOM_FIELD_CURRENCY_PATTERN).nullable(),
  dateValue: zLocalDate.nullable(),
  boolValue: z.boolean().nullable(),
  selectedOptions: z.array(zProjectCustomFieldOption).max(PROJECT_CUSTOM_FIELD_OPTIONS_MAX).nullable(),
});
export type ProjectPortalPublicCustomField = z.infer<typeof zProjectPortalPublicCustomField>;

export const PROJECT_CUSTOM_FIELD_SORT_DIRECTIONS = ['asc', 'desc'] as const;
export type ProjectCustomFieldSortDirection = (typeof PROJECT_CUSTOM_FIELD_SORT_DIRECTIONS)[number];
export const zProjectCustomFieldSortDirection = z.enum(PROJECT_CUSTOM_FIELD_SORT_DIRECTIONS);

export const zProjectCustomFieldRollup = z.strictObject({
  fieldId: zId,
  fieldName: z.string(),
  fieldType: z.enum(['money', 'number']),
  currencyCode: z.string().nullable(),
  count: z.number().int().nonnegative(),
  sum: z.string(),
  avg: z.string(),
});
export type ProjectCustomFieldRollup = z.infer<typeof zProjectCustomFieldRollup>;

export const PROJECT_CUSTOM_FIELD_AI_REASON_MAX = 240;

export const zProjectCustomFieldAiMode = z.enum(['ai', 'deterministic']);
export type ProjectCustomFieldAiMode = z.infer<typeof zProjectCustomFieldAiMode>;

export const zProjectCustomFieldAiSchemaSourceInput = z.strictObject({
  projectId: zId,
});
export type ProjectCustomFieldAiSchemaSourceInput = z.infer<typeof zProjectCustomFieldAiSchemaSourceInput>;

export const zProjectCustomFieldAiFillSourceInput = z.strictObject({
  projectId: zId,
  taskId: zId,
});
export type ProjectCustomFieldAiFillSourceInput = z.infer<typeof zProjectCustomFieldAiFillSourceInput>;

export const zProjectCustomFieldAiSchemaSuggestion = z
  .strictObject({
    key: z.string().trim().regex(PROJECT_CUSTOM_FIELD_KEY_PATTERN, 'Invalid field key'),
    name: z.string().trim().min(1).max(PROJECT_CUSTOM_FIELD_NAME_MAX),
    fieldType: zProjectCustomFieldType,
    options: zProjectCustomFieldOptionsArray.nullable().optional(),
    showOnCard: z.boolean(),
    showInPortal: z.boolean(),
    reason: z.string().trim().min(1).max(PROJECT_CUSTOM_FIELD_AI_REASON_MAX),
  })
  .refine(validCustomFieldCreateOptions, PROJECT_CUSTOM_FIELD_OPTIONS_ISSUE);
export type ProjectCustomFieldAiSchemaSuggestion = z.infer<typeof zProjectCustomFieldAiSchemaSuggestion>;

export const zProjectCustomFieldsSuggestSchemaInput = z.strictObject({
  projectId: zId,
  locale: z.enum(['vi', 'en']).optional(),
});
export type ProjectCustomFieldsSuggestSchemaInput = z.infer<typeof zProjectCustomFieldsSuggestSchemaInput>;

export const zProjectCustomFieldsSuggestSchemaResult = z.strictObject({
  projectId: zId,
  mode: zProjectCustomFieldAiMode,
  reason: z.string().max(PROJECT_CUSTOM_FIELD_AI_REASON_MAX).optional(),
  tainted: z.literal(true),
  remainingCapacity: z.number().int().min(0).max(PROJECT_CUSTOM_FIELDS_MAX),
  suggestions: z.array(zProjectCustomFieldAiSchemaSuggestion).max(PROJECT_CUSTOM_FIELDS_MAX),
});
export type ProjectCustomFieldsSuggestSchemaResult = z.infer<typeof zProjectCustomFieldsSuggestSchemaResult>;

export const zProjectCustomFieldAiFillSuggestion = z.strictObject({
  fieldId: zId,
  fieldName: z.string().trim().min(1).max(PROJECT_CUSTOM_FIELD_NAME_MAX),
  fieldType: zProjectCustomFieldType,
  value: zProjectCustomFieldWriteValue,
  confidence: z.enum(['high', 'medium']),
  reason: z.string().trim().min(1).max(PROJECT_CUSTOM_FIELD_AI_REASON_MAX),
});
export type ProjectCustomFieldAiFillSuggestion = z.infer<typeof zProjectCustomFieldAiFillSuggestion>;

export const zProjectCustomFieldsSuggestFillInput = z.strictObject({
  projectId: zId,
  taskId: zId,
  locale: z.enum(['vi', 'en']).optional(),
});
export type ProjectCustomFieldsSuggestFillInput = z.infer<typeof zProjectCustomFieldsSuggestFillInput>;

export const zProjectCustomFieldsSuggestFillResult = z.strictObject({
  projectId: zId,
  taskId: zId,
  mode: zProjectCustomFieldAiMode,
  reason: z.string().max(PROJECT_CUSTOM_FIELD_AI_REASON_MAX).optional(),
  tainted: z.literal(true),
  suggestions: z.array(zProjectCustomFieldAiFillSuggestion).max(PROJECT_CUSTOM_FIELDS_MAX),
});
export type ProjectCustomFieldsSuggestFillResult = z.infer<typeof zProjectCustomFieldsSuggestFillResult>;
