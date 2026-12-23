// SPDX-License-Identifier: AGPL-3.0-only
// CRM custom fields for Contacts, Companies, and Deals with Dy structured auto-fill proposals (#12122, Wave D2).
import { z } from 'zod';
import { zId, zLocalDate } from './schemas.ts';

export const CRM_CUSTOM_FIELD_ENTITY_TYPES = ['contact', 'company', 'deal'] as const;
export type CrmCustomFieldEntityType = (typeof CRM_CUSTOM_FIELD_ENTITY_TYPES)[number];
export const zCrmCustomFieldEntityType = z.enum(CRM_CUSTOM_FIELD_ENTITY_TYPES);

export const CRM_CUSTOM_FIELD_TYPES = ['text', 'number', 'decimal', 'date', 'boolean', 'select'] as const;
export type CrmCustomFieldType = (typeof CRM_CUSTOM_FIELD_TYPES)[number];
export const zCrmCustomFieldType = z.enum(CRM_CUSTOM_FIELD_TYPES);

export const CRM_CUSTOM_FIELD_DATA_CLASSES = ['internal', 'pii'] as const;
export type CrmCustomFieldDataClass = (typeof CRM_CUSTOM_FIELD_DATA_CLASSES)[number];
export const zCrmCustomFieldDataClass = z.enum(CRM_CUSTOM_FIELD_DATA_CLASSES);

export const CRM_CUSTOM_FIELD_VALUE_SOURCES = ['human', 'ai_accepted'] as const;
export type CrmCustomFieldValueSource = (typeof CRM_CUSTOM_FIELD_VALUE_SOURCES)[number];
export const zCrmCustomFieldValueSource = z.enum(CRM_CUSTOM_FIELD_VALUE_SOURCES);

export const CRM_CUSTOM_FIELD_OPTION_COLORS = ['slate', 'blue', 'emerald', 'amber', 'rose', 'violet'] as const;
export type CrmCustomFieldOptionColor = (typeof CRM_CUSTOM_FIELD_OPTION_COLORS)[number];
export const zCrmCustomFieldOptionColor = z.enum(CRM_CUSTOM_FIELD_OPTION_COLORS);

export const CRM_CUSTOM_FIELD_MAX_ACTIVE = 25;
export const CRM_CUSTOM_FIELD_OPTIONS_MAX = 25;
export const CRM_CUSTOM_FIELD_NAME_MAX = 60;
export const CRM_CUSTOM_FIELD_TEXT_MAX = 500;
export const CRM_CUSTOM_FIELD_KEY_RE = /^[a-z][a-z0-9_]{1,39}$/;
export const CRM_CUSTOM_FIELD_OPTION_KEY_RE = /^[a-z0-9_]{1,40}$/;
export const CRM_CUSTOM_FIELD_NUMBER_RE = /^-?\d{1,16}$/;
export const CRM_CUSTOM_FIELD_DECIMAL_RE = /^-?\d{1,16}(\.\d{1,4})?$/;

export const zCrmCustomFieldOption = z.strictObject({
  key: z.string().regex(CRM_CUSTOM_FIELD_OPTION_KEY_RE),
  label: z.string().trim().min(1).max(60),
  colorToken: zCrmCustomFieldOptionColor.default('slate'),
});
export type CrmCustomFieldOption = z.infer<typeof zCrmCustomFieldOption>;

export const zCrmCustomFieldDefinition = z.strictObject({
  id: zId,
  entityType: zCrmCustomFieldEntityType,
  key: z.string().regex(CRM_CUSTOM_FIELD_KEY_RE),
  name: z.string().min(1).max(CRM_CUSTOM_FIELD_NAME_MAX),
  fieldType: zCrmCustomFieldType,
  dataClass: zCrmCustomFieldDataClass,
  options: z.array(zCrmCustomFieldOption).nullable(),
  position: z.number().int().min(1),
  archivedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type CrmCustomFieldDefinition = z.infer<typeof zCrmCustomFieldDefinition>;

export const zCrmCustomFieldCreate = z
  .strictObject({
    entityType: zCrmCustomFieldEntityType,
    name: z
      .string()
      .transform((s) => s.normalize('NFC').trim())
      .pipe(z.string().min(1).max(CRM_CUSTOM_FIELD_NAME_MAX)),
    key: z.string().regex(CRM_CUSTOM_FIELD_KEY_RE).optional(),
    fieldType: zCrmCustomFieldType,
    dataClass: zCrmCustomFieldDataClass.default('internal'),
    options: z.array(zCrmCustomFieldOption).min(1).max(CRM_CUSTOM_FIELD_OPTIONS_MAX).optional(),
    position: z.number().int().min(1).max(1000).optional(),
  })
  .superRefine((val, ctx) => {
    if (val.fieldType === 'select') {
      if (!val.options || val.options.length === 0) {
        ctx.addIssue({ code: 'custom', path: ['options'], message: 'select_options_required' });
      } else {
        const seen = new Set<string>();
        for (let i = 0; i < val.options.length; i += 1) {
          const opt = val.options[i]!;
          if (seen.has(opt.key)) {
            ctx.addIssue({ code: 'custom', path: ['options', i, 'key'], message: 'duplicate_option_key' });
          }
          seen.add(opt.key);
        }
      }
    } else if (val.options !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['options'], message: 'options_only_for_select' });
    }
  });
export type CrmCustomFieldCreateInput = z.infer<typeof zCrmCustomFieldCreate>;

export const zCrmCustomFieldUpdate = z
  .strictObject({
    id: zId,
    name: z
      .string()
      .transform((s) => s.normalize('NFC').trim())
      .pipe(z.string().min(1).max(CRM_CUSTOM_FIELD_NAME_MAX))
      .optional(),
    dataClass: zCrmCustomFieldDataClass.optional(),
    options: z.array(zCrmCustomFieldOption).min(1).max(CRM_CUSTOM_FIELD_OPTIONS_MAX).optional(),
    position: z.number().int().min(1).max(1000).optional(),
  })
  .superRefine((val, ctx) => {
    if (val.options) {
      const seen = new Set<string>();
      for (let i = 0; i < val.options.length; i += 1) {
        const opt = val.options[i]!;
        if (seen.has(opt.key)) {
          ctx.addIssue({ code: 'custom', path: ['options', i, 'key'], message: 'duplicate_option_key' });
        }
        seen.add(opt.key);
      }
    }
  });
export type CrmCustomFieldUpdateInput = z.infer<typeof zCrmCustomFieldUpdate>;

export const zCrmCustomFieldArchive = z.strictObject({
  id: zId,
  archived: z.boolean(),
});
export type CrmCustomFieldArchiveInput = z.infer<typeof zCrmCustomFieldArchive>;

export const zCrmCustomFieldList = z.strictObject({
  entityType: zCrmCustomFieldEntityType.optional(),
  includeArchived: z.boolean().optional(),
});
export type CrmCustomFieldListInput = z.infer<typeof zCrmCustomFieldList>;

export type CrmCustomFieldScalarValue = string | boolean | null;

export const zCrmCustomFieldValueItem = z.strictObject({
  fieldId: zId,
  value: z.union([
    z.string().max(CRM_CUSTOM_FIELD_TEXT_MAX).refine((v) => !v.includes('\u0000'), 'NUL character'),
    z.boolean(),
    z.null(),
  ]),
});
export type CrmCustomFieldValueItem = z.infer<typeof zCrmCustomFieldValueItem>;

export const zCrmCustomFieldSetValues = z.strictObject({
  entityType: zCrmCustomFieldEntityType,
  entityId: zId,
  values: z.array(zCrmCustomFieldValueItem).min(1).max(CRM_CUSTOM_FIELD_MAX_ACTIVE),
  source: zCrmCustomFieldValueSource.optional(),
  confirmOverwriteVerified: z.boolean().optional(),
});
export type CrmCustomFieldSetValuesInput = z.infer<typeof zCrmCustomFieldSetValues>;

export const zCrmCustomFieldValuesGet = z.strictObject({
  entityType: zCrmCustomFieldEntityType,
  entityId: zId,
});
export type CrmCustomFieldValuesGetInput = z.infer<typeof zCrmCustomFieldValuesGet>;

export const zCrmCustomFieldValueRecord = z.strictObject({
  fieldId: zId,
  fieldKey: z.string(),
  fieldName: z.string(),
  fieldType: zCrmCustomFieldType,
  dataClass: zCrmCustomFieldDataClass,
  value: z.union([z.string(), z.boolean(), z.null()]),
  source: zCrmCustomFieldValueSource,
  humanVerifiedAt: z.string().nullable(),
  updatedAt: z.string(),
});
export type CrmCustomFieldValueRecord = z.infer<typeof zCrmCustomFieldValueRecord>;

export const zCrmCustomFieldValuesGetOutput = z.strictObject({
  definitions: z.array(zCrmCustomFieldDefinition),
  values: z.array(zCrmCustomFieldValueRecord),
});
export type CrmCustomFieldValuesGetOutput = z.infer<typeof zCrmCustomFieldValuesGetOutput>;

export const zCrmCustomFieldValuesBatch = z.strictObject({
  entityType: zCrmCustomFieldEntityType,
  entityIds: z.array(zId).max(500),
});
export type CrmCustomFieldValuesBatchInput = z.infer<typeof zCrmCustomFieldValuesBatch>;

export const zCrmCustomFieldValuesBatchOutput = z.strictObject({
  definitions: z.array(zCrmCustomFieldDefinition),
  byEntityId: z.record(zId, z.record(zId, z.union([z.string(), z.boolean(), z.null()]))),
});
export type CrmCustomFieldValuesBatchOutput = z.infer<typeof zCrmCustomFieldValuesBatchOutput>;

// Raw CSV cell map keyed by custom field UUID (up to 25 active fields per entity).
export const zCrmCustomFieldImportCells = z
  .record(zId, z.string().max(CRM_CUSTOM_FIELD_TEXT_MAX).refine((v) => !v.includes('\u0000'), 'NUL character'))
  .refine((obj) => Object.keys(obj).length <= CRM_CUSTOM_FIELD_MAX_ACTIVE, 'too_many_custom_fields');
export type CrmCustomFieldImportCells = z.infer<typeof zCrmCustomFieldImportCells>;

export const zCrmCustomFieldRejectedCell = z.strictObject({
  rowNo: z.number().int().min(1),
  fieldId: zId,
  code: z.string(),
});
export type CrmCustomFieldRejectedCell = z.infer<typeof zCrmCustomFieldRejectedCell>;

export const CRM_CUSTOM_FIELD_SUGGEST_SOURCE_KINDS = ['conversation', 'note', 'dossier', 'profile'] as const;
export type CrmCustomFieldSuggestSourceKind = (typeof CRM_CUSTOM_FIELD_SUGGEST_SOURCE_KINDS)[number];
export const zCrmCustomFieldSuggestSourceKind = z.enum(CRM_CUSTOM_FIELD_SUGGEST_SOURCE_KINDS);

export const zCrmCustomFieldFillProposalEntry = z.strictObject({
  fieldId: zId,
  value: z.union([
    z
      .string()
      .max(CRM_CUSTOM_FIELD_TEXT_MAX)
      .refine((v) => !v.includes('\u0000'), 'NUL character')
      .refine((v) => v.trim().length > 0, 'non_empty_value'),
    z.boolean(),
  ]),
  citation: z.string().trim().min(1).max(240),
  sourceKind: zCrmCustomFieldSuggestSourceKind.optional(),
  sourceId: zId.optional(),
});
export type CrmCustomFieldFillProposalEntry = z.infer<typeof zCrmCustomFieldFillProposalEntry>;

export const zCrmCustomFieldFillProposal = z.strictObject({
  entityType: zCrmCustomFieldEntityType,
  entityId: zId,
  values: z.array(zCrmCustomFieldFillProposalEntry).min(1).max(10),
  reason: z.string().trim().min(1).max(240).optional(),
});
export type CrmCustomFieldFillProposalInput = z.infer<typeof zCrmCustomFieldFillProposal>;

export const zCrmCustomFieldSuggestInput = z.strictObject({
  entityType: zCrmCustomFieldEntityType,
  entityId: zId,
});
export type CrmCustomFieldSuggestInput = z.infer<typeof zCrmCustomFieldSuggestInput>;

export const zCrmCustomFieldSuggestItem = z.strictObject({
  fieldId: zId,
  fieldKey: z.string(),
  fieldName: z.string(),
  fieldType: zCrmCustomFieldType,
  dataClass: zCrmCustomFieldDataClass,
  proposedValue: z.union([z.string(), z.boolean()]),
  currentValue: z.union([z.string(), z.boolean(), z.null()]),
  humanVerified: z.boolean(),
  citation: z.string(),
  sourceKind: zCrmCustomFieldSuggestSourceKind,
  sourceId: zId.nullable(),
  confidence: z.enum(['high', 'medium']),
});
export type CrmCustomFieldSuggestItem = z.infer<typeof zCrmCustomFieldSuggestItem>;

export const zCrmCustomFieldSuggestOutput = z.strictObject({
  entityType: zCrmCustomFieldEntityType,
  entityId: zId,
  suggestions: z.array(zCrmCustomFieldSuggestItem),
  tainted: z.literal(true),
  aiUsed: z.boolean(),
  fallbackReason: z.enum(['ai_off', 'budget_exhausted', 'no_context', 'no_fields', 'provider_unavailable']).optional(),
});
export type CrmCustomFieldSuggestOutput = z.infer<typeof zCrmCustomFieldSuggestOutput>;

export const zCrmMcpCustomFieldsInput = z.strictObject({
  entityType: zCrmCustomFieldEntityType.optional(),
  entityId: zId.optional(),
});
export type CrmMcpCustomFieldsInput = z.infer<typeof zCrmMcpCustomFieldsInput>;

// Fold Vietnamese diacritics and generate a valid custom field key (`^[a-z][a-z0-9_]{1,39}$`).
const VI_FOLD_FROM =
  'àáạảãâầấậẩẫăằắặẳẵÀÁẠẢÃÂẦẤẬẨẪĂẰẮẶẲẴèéẹẻẽêềếệểễÈÉẸẺẼÊỀẾỆỂỄìíịỉĩÌÍỊỈĨòóọỏõôồốộổỗơờớợởỡÒÓỌỎÕÔỒỐỘỔỖƠỜỚỢỞỠùúụủũưừứựửữÙÚỤỦŨƯỪỨỰỬỮỳýỵỷỹỲÝỴỶỸđĐ';
const VI_FOLD_TO =
  'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaeeeeeeeeeeeeeeeeeeeeeeiiiiiiiiiioooooooooooooooooooooooooooooooooouuuuuuuuuuuuuuuuuuuuuuyyyyyyyyyydd';
const VI_FOLD_MAP = new Map<string, string>([...VI_FOLD_FROM].map((ch, i) => [ch, VI_FOLD_TO[i]!]));

export function slugifyCustomFieldKey(raw: string): string {
  let folded = '';
  for (const ch of raw.normalize('NFC')) folded += VI_FOLD_MAP.get(ch) ?? ch;
  let slug = folded
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/_+/g, '_');
  if (!slug || !/^[a-z]/.test(slug)) slug = `f_${slug || 'field'}`;
  if (slug.length < 2) slug = `${slug}_1`;
  return slug.slice(0, 40).replace(/_+$/g, '') || 'f_field';
}

export function slugifyCustomFieldOptionKey(raw: string): string {
  let folded = '';
  for (const ch of raw.normalize('NFC')) folded += VI_FOLD_MAP.get(ch) ?? ch;
  const slug = folded
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/_+/g, '_')
    .slice(0, 40);
  return slug || 'opt';
}

export interface ValidatedCustomFieldValue {
  textValue: string | null;
  numericValue: string | null;
  dateValue: string | null;
  boolValue: boolean | null;
  optionKey: string | null;
}

// Strict typed validation for a custom field value against its definition.
// Returns either normalized DB slot columns or a machine-readable error code.
export function validateCustomFieldValue(
  def: Pick<CrmCustomFieldDefinition, 'fieldType' | 'options'>,
  raw: CrmCustomFieldScalarValue,
): { ok: true; value: ValidatedCustomFieldValue; normalized: CrmCustomFieldScalarValue } | { ok: false; code: string } {
  const empty: ValidatedCustomFieldValue = {
    textValue: null,
    numericValue: null,
    dateValue: null,
    boolValue: null,
    optionKey: null,
  };
  if (raw === null) return { ok: true, value: empty, normalized: null };

  switch (def.fieldType) {
    case 'text': {
      if (typeof raw !== 'string') return { ok: false, code: 'expected_text' };
      if (raw.includes('\u0000')) return { ok: false, code: 'invalid_nul_character' };
      const trimmed = raw.normalize('NFC').trim();
      if (trimmed.length === 0) return { ok: true, value: empty, normalized: null };
      if (trimmed.length > CRM_CUSTOM_FIELD_TEXT_MAX) return { ok: false, code: 'text_too_long' };
      return { ok: true, value: { ...empty, textValue: trimmed }, normalized: trimmed };
    }
    case 'number': {
      if (typeof raw !== 'string') return { ok: false, code: 'expected_number_string' };
      const trimmed = raw.trim();
      if (trimmed.length === 0) return { ok: true, value: empty, normalized: null };
      if (!CRM_CUSTOM_FIELD_NUMBER_RE.test(trimmed)) return { ok: false, code: 'invalid_number' };
      const neg = trimmed.startsWith('-');
      const digits = (neg ? trimmed.slice(1) : trimmed).replace(/^0+(?=\d)/, '');
      const canonical = digits === '0' ? '0' : `${neg ? '-' : ''}${digits}`;
      return { ok: true, value: { ...empty, numericValue: canonical }, normalized: canonical };
    }
    case 'decimal': {
      if (typeof raw !== 'string') return { ok: false, code: 'expected_decimal_string' };
      const trimmed = raw.trim();
      if (trimmed.length === 0) return { ok: true, value: empty, normalized: null };
      if (!CRM_CUSTOM_FIELD_DECIMAL_RE.test(trimmed)) return { ok: false, code: 'invalid_decimal' };
      const neg = trimmed.startsWith('-');
      const unsigned = neg ? trimmed.slice(1) : trimmed;
      const [rawInt, rawFrac] = unsigned.split('.');
      const intPart = (rawInt ?? '0').replace(/^0+(?=\d)/, '');
      const fracPart = rawFrac ? rawFrac.replace(/0+$/, '') : '';
      const body = fracPart.length > 0 ? `${intPart}.${fracPart}` : intPart;
      const canonical = body === '0' ? '0' : `${neg ? '-' : ''}${body}`;
      return { ok: true, value: { ...empty, numericValue: canonical }, normalized: canonical };
    }
    case 'date': {
      if (typeof raw !== 'string') return { ok: false, code: 'expected_date' };
      const trimmed = raw.trim();
      if (trimmed.length === 0) return { ok: true, value: empty, normalized: null };
      if (!zLocalDate.safeParse(trimmed).success) return { ok: false, code: 'invalid_date' };
      return { ok: true, value: { ...empty, dateValue: trimmed }, normalized: trimmed };
    }
    case 'boolean': {
      if (typeof raw !== 'boolean') return { ok: false, code: 'expected_boolean' };
      return { ok: true, value: { ...empty, boolValue: raw }, normalized: raw };
    }
    case 'select': {
      if (typeof raw !== 'string') return { ok: false, code: 'expected_option_key' };
      const trimmed = raw.trim();
      if (trimmed.length === 0) return { ok: true, value: empty, normalized: null };
      const validKeys = new Set((def.options ?? []).map((o) => o.key));
      if (!validKeys.has(trimmed)) return { ok: false, code: 'invalid_option' };
      return { ok: true, value: { ...empty, optionKey: trimmed }, normalized: trimmed };
    }
  }
}

// Parse a raw CSV/XLSX cell string into a typed custom field scalar value (matches select by key or case-insensitive label).
// Pass `{ numericCell: true }` when the cell originated from a native XLSX numeric cell so dot decimals like `1.125`
// are validated directly without applying thousands-grouping heuristics.
export function parseCustomFieldCsvCell(
  def: Pick<CrmCustomFieldDefinition, 'fieldType' | 'options'>,
  rawCell: string,
  opts?: { numericCell?: boolean },
): { ok: true; value: CrmCustomFieldScalarValue } | { ok: false; code: string } {
  const trimmed = rawCell.normalize('NFC').trim();
  if (!trimmed) return { ok: true, value: null };
  switch (def.fieldType) {
    case 'text': {
      const checked = validateCustomFieldValue(def, trimmed);
      return checked.ok ? { ok: true, value: checked.normalized } : checked;
    }
    case 'number': {
      const noSpaces = trimmed.replace(/\s+/g, '');
      if (opts?.numericCell) {
        const checked = validateCustomFieldValue(def, noSpaces);
        return checked.ok ? { ok: true, value: checked.normalized } : checked;
      }
      // Accept plain integers or unambiguous thousands-grouped integers with a non-zero leading group
      // (e.g. 1,500 or 1.500), never decimals like 0.125, 0,125, or 1,5.
      const cleaned = /^-?[1-9]\d{0,2}(?:,\d{3})+$/.test(noSpaces)
        ? noSpaces.replace(/,/g, '')
        : /^-?[1-9]\d{0,2}(?:\.\d{3})+$/.test(noSpaces)
          ? noSpaces.replace(/\./g, '')
          : noSpaces;
      const checked = validateCustomFieldValue(def, cleaned);
      return checked.ok ? { ok: true, value: checked.normalized } : checked;
    }
    case 'decimal': {
      const noSpaces = trimmed.replace(/\s+/g, '');
      if (opts?.numericCell) {
        const checked = validateCustomFieldValue(def, noSpaces);
        return checked.ok ? { ok: true, value: checked.normalized } : checked;
      }
      // Reject ambiguous single-group 3-digit separator with non-zero leading group (`1.500`, `2.125`, `1,500`, `2,125`):
      // depending on locale, a single separator followed by 3 digits may mean thousands or 3 decimal places.
      // Leading-zero decimals (`0.125`, `0,125`, `-0,125`) and 4-decimal forms (`2.1250`) stay unambiguous.
      if (/^-?[1-9]\d{0,2}[.,]\d{3}$/.test(noSpaces)) {
        return { ok: false, code: 'ambiguous_decimal' };
      }
      // Accept canonical decimal strings (12500.50, 0.125, 2.1250), multi-group comma thousands or comma thousands with
      // dot decimal (1,234,567 or 1,500.50), dot thousands with comma decimal (12.500,50), or unambiguous Vietnamese
      // comma decimal (0,125, -0,125, 12500,5).
      let cleaned = noSpaces;
      if (/^-?[1-9]\d{0,2}(?:,\d{3})+(?:\.\d{1,4})?$/.test(noSpaces)) {
        cleaned = noSpaces.replace(/,/g, '');
      } else if (/^-?[1-9]\d{0,2}(?:\.\d{3})+,\d{1,4}$/.test(noSpaces)) {
        cleaned = noSpaces.replace(/\./g, '').replace(',', '.');
      } else if (/^-?[1-9]\d{0,2}(?:\.\d{3}){2,}$/.test(noSpaces)) {
        cleaned = noSpaces.replace(/\./g, '');
      } else if (/^-?\d+,\d{1,4}$/.test(noSpaces)) {
        cleaned = noSpaces.replace(',', '.');
      }
      const checked = validateCustomFieldValue(def, cleaned);
      return checked.ok ? { ok: true, value: checked.normalized } : checked;
    }
    case 'date': {
      // Accept YYYY-MM-DD or DD/MM/YYYY
      let iso = trimmed;
      const dmy = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(trimmed);
      if (dmy) {
        iso = `${dmy[3]}-${dmy[2]!.padStart(2, '0')}-${dmy[1]!.padStart(2, '0')}`;
      }
      const checked = validateCustomFieldValue(def, iso);
      return checked.ok ? { ok: true, value: checked.normalized } : checked;
    }
    case 'boolean': {
      const lower = trimmed.toLowerCase();
      if (['true', '1', 'yes', 'y', 'có', 'co'].includes(lower)) return { ok: true, value: true };
      if (['false', '0', 'no', 'n', 'không', 'khong'].includes(lower)) return { ok: true, value: false };
      return { ok: false, code: 'invalid_boolean' };
    }
    case 'select': {
      const optsList = def.options ?? [];
      const lower = trimmed.toLowerCase();
      const exactKey = optsList.find((o) => o.key === trimmed);
      if (exactKey) return { ok: true, value: exactKey.key };
      const ciKeyMatches = optsList.filter((o) => o.key.toLowerCase() === lower);
      if (ciKeyMatches.length === 1) return { ok: true, value: ciKeyMatches[0]!.key };
      if (ciKeyMatches.length > 1) return { ok: false, code: 'ambiguous_option' };
      const labelMatches = optsList.filter((o) => o.label.toLowerCase() === lower);
      if (labelMatches.length === 1) return { ok: true, value: labelMatches[0]!.key };
      if (labelMatches.length > 1) return { ok: false, code: 'ambiguous_option' };
      return { ok: false, code: 'invalid_option' };
    }
  }
}

// Parse manual UI input (detail editor and Saved View filters): accepts canonical dot decimals including 3-decimal
// values like `2.125`, Vietnamese comma decimals like `0,125` or `1,5`, and multi-group thousands like `1.500.000`,
// while still rejecting ambiguous single-group `1,500` on decimal fields and rejecting fractional values on integer fields.
export function parseCustomFieldManualInput(
  def: Pick<CrmCustomFieldDefinition, 'fieldType' | 'options'>,
  rawInput: string,
): { ok: true; value: CrmCustomFieldScalarValue } | { ok: false; code: string } {
  const trimmed = rawInput.normalize('NFC').trim();
  if (!trimmed) return { ok: true, value: null };
  if (def.fieldType === 'decimal') {
    const noSpaces = trimmed.replace(/\s+/g, '');
    if (/^-?\d+(?:\.\d{1,4})?$/.test(noSpaces)) {
      const checked = validateCustomFieldValue(def, noSpaces);
      return checked.ok ? { ok: true, value: checked.normalized } : checked;
    }
    return parseCustomFieldCsvCell(def, trimmed);
  }
  return parseCustomFieldCsvCell(def, trimmed);
}

export function formatCustomFieldExportValue(
  def: Pick<CrmCustomFieldDefinition, 'fieldType' | 'options'>,
  value: CrmCustomFieldScalarValue,
  localeOrLabels: 'vi' | 'en' | { trueLabel?: string; falseLabel?: string } = 'vi',
): string {
  if (value === null || value === undefined) return '';
  if (def.fieldType === 'boolean') {
    if (typeof value !== 'boolean') return '';
    if (typeof localeOrLabels === 'object') {
      return value ? (localeOrLabels.trueLabel ?? 'Có') : (localeOrLabels.falseLabel ?? 'Không');
    }
    return localeOrLabels === 'vi' ? (value ? 'Có' : 'Không') : value ? 'Yes' : 'No';
  }
  if (def.fieldType === 'select' && typeof value === 'string') {
    const optsList = def.options ?? [];
    const opt = optsList.find((o) => o.key === value);
    if (!opt) return value;
    const labelLower = opt.label.toLowerCase();
    const labelCount = optsList.filter((o) => o.label.toLowerCase() === labelLower).length;
    const collidesWithOtherKey = optsList.some((o) => o.key !== opt.key && o.key.toLowerCase() === labelLower);
    const needsFormulaGuard = /^[\t\r\n ]*[=+\-@]/.test(opt.label);
    return labelCount > 1 || collidesWithOtherKey || needsFormulaGuard ? opt.key : opt.label;
  }
  if (def.fieldType === 'decimal' && typeof value === 'string' && /^-?[1-9]\d{0,2}\.\d{3}$/.test(value)) {
    // Emit 4 decimal digits (e.g. `2.1250`) so re-importing the CSV never triggers single-group dot ambiguity.
    return `${value}0`;
  }
  return String(value);
}
