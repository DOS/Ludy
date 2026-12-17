// SPDX-License-Identifier: AGPL-3.0-only
// Wave 24 Slice 1 (#9476, Refs #9475): Org-wide Project Meta Fields, typed per-project values,
// currency-grouped decimal.js rollups over caller-visible projects, and AI schema advisor source loader.
import { sql } from 'kysely';
import { money, toMoney } from '@ludy/l10n-vn';
import {
  PROJECT_META_FIELDS_MAX,
  PROJECT_META_FIELD_CURRENCY_PATTERN,
  PROJECT_META_FIELD_DEFAULT_CURRENCY,
  PROJECT_META_FIELD_OPTIONS_MAX_BYTES,
  PROJECT_META_FIELD_TEXT_MAX,
  auditValue,
  holdsContactDetail,
  isRealCustomFieldCalendarDate,
  pgJsonbOptionsTextBytes,
  tableWrite,
  zProjectMetaFieldArchiveInput,
  zProjectMetaFieldCreateInput,
  zProjectMetaFieldReorderInput,
  zProjectMetaFieldSetValueInput,
  zProjectMetaFieldUpdateInput,
  zProjectMetaFieldsAiSchemaSourceInput,
  zProjectMetaFieldsListInput,
  type ProjectMetaField,
  type ProjectMetaFieldArchiveResult,
  type ProjectMetaFieldCurrencyRollup,
  type ProjectMetaFieldMutateResult,
  type ProjectMetaFieldReorderResult,
  type ProjectMetaFieldRollup,
  type ProjectMetaFieldSetValueResult,
  type ProjectMetaFieldType,
  type ProjectMetaFieldValue,
  type ProjectMetaFieldWriteValue,
  type ProjectMetaFieldsListResult,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext } from '@ludy/kernel-runtime';
import {
  formatDateCol,
  formatDecimalCol,
  isUniqueViolation,
  normalizeDecimalString,
  parseOptions,
  pickUniqueActiveKey,
  slugifyFieldKey,
  validateNormalizedOptions,
} from './custom-fields.ts';
import { projectsManifest } from './manifest.ts';
import { loadProjectsAiMeta } from './roadmap.ts';
import { MANAGERS, READERS, WRITERS, assertCanManage, assertNotArchived, loadProject, userOf, type Trx } from './shared.ts';

const TABLES = projectsManifest.tables;
const PROJECT_META_FIELD = TABLES.ludy_projects.project_meta_field;
const PROJECT_META_FIELD_VALUE = TABLES.ludy_projects.project_meta_field_value;

type DecimalValue = ReturnType<typeof money>;

interface MetaFieldRow {
  id: string;
  key: string;
  label: string;
  field_type: ProjectMetaFieldType;
  currency_code: string | null;
  options_json: unknown;
  position: number;
  archived_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface MetaFieldValueJoinedRow {
  project_id: string;
  field_id: string;
  key: string;
  label: string;
  field_type: ProjectMetaFieldType;
  value_text: string | null;
  value_number: string | null;
  value_money: string | null;
  value_currency: string | null;
  value_date: Date | string | null;
  value_option: string | null;
}

interface ExistingMetaFieldValueRow {
  value_text: string | null;
  value_number: string | null;
  value_money: string | null;
  value_currency: string | null;
  value_date: Date | string | null;
  value_option: string | null;
}

export interface NormalizedMetaFieldWrite {
  valueText: string | null;
  valueNumber: string | null;
  valueMoney: string | null;
  valueCurrency: string | null;
  valueDate: string | null;
  valueOption: string | null;
}

function metaFieldNotFound(): DomainError {
  return new DomainError('META_FIELD_NOT_FOUND', 404, 'Không tìm thấy trường thông tin dự án này');
}

function metaFieldArchived(): DomainError {
  return new DomainError('META_FIELD_ARCHIVED', 409, 'Trường thông tin dự án này đã được lưu trữ');
}

function invalidMetaValue(message: string): DomainError {
  return new DomainError('META_FIELD_VALUE_INVALID', 422, message);
}

async function lockOrgMetaFields(trx: Trx, orgId: string): Promise<void> {
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`projects.meta_field:${orgId}`}, 0))`.execute(trx);
}

async function lockOrgMetaFieldsShared(trx: Trx, orgId: string): Promise<void> {
  await sql`SELECT pg_catalog.pg_advisory_xact_lock_shared(pg_catalog.hashtextextended(${`projects.meta_field:${orgId}`}, 0))`.execute(trx);
}

/** Normalizes select options, rejects contact PII in option keys, and enforces the PostgreSQL jsonb byte cap. */
export function validateNormalizedMetaOptions(
  options: Parameters<typeof validateNormalizedOptions>[0],
): ReturnType<typeof validateNormalizedOptions> {
  const normalized = validateNormalizedOptions(options, invalidMetaValue);
  for (const opt of normalized) {
    if (keyHoldsContactPii(opt.key)) {
      throw invalidMetaValue('Mã lựa chọn không được chứa thông tin liên hệ cá nhân (số điện thoại, email hoặc đường dẫn)');
    }
  }
  if (pgJsonbOptionsTextBytes(normalized) > PROJECT_META_FIELD_OPTIONS_MAX_BYTES) {
    throw invalidMetaValue('Danh sách lựa chọn vượt quá giới hạn dung lượng cho phép');
  }
  return normalized;
}

/** Returns true when an immutable meta field or option key encodes a phone number, email, or link. */
export function keyHoldsContactPii(key: string): boolean {
  const normalized = key.trim().toLowerCase();
  return (
    holdsContactDetail(normalized) ||
    holdsContactDetail(normalized.replaceAll('_', ' ')) ||
    /(?:^|[_-])(?:0|\+?84)?\d{8,}(?:$|[_-])/.test(normalized)
  );
}

function toMetaFieldView(row: MetaFieldRow): ProjectMetaField {
  return {
    id: row.id,
    key: row.key,
    label: row.label,
    fieldType: row.field_type,
    currencyCode: row.currency_code,
    optionsJson: parseOptions(row.options_json),
    position: row.position,
    archivedAt: row.archived_at === null ? null : new Date(row.archived_at).toISOString(),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

function toProjectMetaValueView(row: MetaFieldValueJoinedRow): ProjectMetaFieldValue {
  return {
    fieldId: row.field_id,
    key: row.key,
    label: row.label,
    fieldType: row.field_type,
    valueText: row.value_text,
    valueNumber: formatDecimalCol(row.value_number),
    valueMoney: formatDecimalCol(row.value_money),
    valueCurrency: row.value_currency,
    valueDate: formatDateCol(row.value_date),
    valueOption: row.value_option,
  };
}

function assertNoUnexpectedTypedValues(
  fieldType: ProjectMetaFieldType,
  value: ProjectMetaFieldWriteValue,
): void {
  const unexpected: string[] = [];
  if (fieldType !== 'text' && value.valueText !== undefined && value.valueText !== null) unexpected.push('valueText');
  if (fieldType !== 'number' && value.valueNumber !== undefined && value.valueNumber !== null) unexpected.push('valueNumber');
  if (fieldType !== 'money') {
    if (value.valueMoney !== undefined && value.valueMoney !== null) unexpected.push('valueMoney');
    if (value.valueCurrency !== undefined && value.valueCurrency !== null) unexpected.push('valueCurrency');
  }
  if (fieldType !== 'date' && value.valueDate !== undefined && value.valueDate !== null) unexpected.push('valueDate');
  if (fieldType !== 'select' && value.valueOption !== undefined && value.valueOption !== null) unexpected.push('valueOption');
  if (unexpected.length > 0) {
    throw invalidMetaValue(`Trường kiểu "${fieldType}" không chấp nhận thuộc tính ${unexpected.join(', ')}`);
  }
}

export function validateAndNormalizeMetaFieldWrite(
  field: Pick<ProjectMetaField, 'fieldType' | 'currencyCode' | 'optionsJson'>,
  value: ProjectMetaFieldWriteValue | null,
): NormalizedMetaFieldWrite | null {
  if (value === null) return null;
  assertNoUnexpectedTypedValues(field.fieldType, value);

  switch (field.fieldType) {
    case 'text': {
      const trimmed = value.valueText?.trim() ?? '';
      if (!trimmed) return null;
      if (trimmed.length > PROJECT_META_FIELD_TEXT_MAX) {
        throw invalidMetaValue(`Văn bản vượt quá ${PROJECT_META_FIELD_TEXT_MAX} ký tự`);
      }
      return {
        valueText: trimmed,
        valueNumber: null,
        valueMoney: null,
        valueCurrency: null,
        valueDate: null,
        valueOption: null,
      };
    }
    case 'number': {
      const raw = value.valueNumber?.trim() ?? '';
      if (!raw) return null;
      return {
        valueText: null,
        valueNumber: normalizeDecimalString(raw, invalidMetaValue),
        valueMoney: null,
        valueCurrency: null,
        valueDate: null,
        valueOption: null,
      };
    }
    case 'money': {
      const raw = value.valueMoney?.trim() ?? '';
      if (!raw) {
        if (value.valueCurrency?.trim()) {
          throw invalidMetaValue('Cần nhập số tiền khi chỉ định mã tiền tệ');
        }
        return null;
      }
      const currency = (value.valueCurrency ?? field.currencyCode ?? PROJECT_META_FIELD_DEFAULT_CURRENCY)
        .trim()
        .toUpperCase();
      if (!PROJECT_META_FIELD_CURRENCY_PATTERN.test(currency)) {
        throw invalidMetaValue('Mã tiền tệ phải gồm 3 chữ cái in hoa (ví dụ VND, USD)');
      }
      return {
        valueText: null,
        valueNumber: null,
        valueMoney: normalizeDecimalString(raw, invalidMetaValue),
        valueCurrency: currency,
        valueDate: null,
        valueOption: null,
      };
    }
    case 'date': {
      const raw = value.valueDate?.trim() ?? '';
      if (!raw) return null;
      if (!isRealCustomFieldCalendarDate(raw)) {
        throw invalidMetaValue('Ngày không hợp lệ');
      }
      return {
        valueText: null,
        valueNumber: null,
        valueMoney: null,
        valueCurrency: null,
        valueDate: raw,
        valueOption: null,
      };
    }
    case 'select': {
      const raw = value.valueOption?.trim().toLowerCase() ?? '';
      if (!raw) return null;
      const allowed = new Set((field.optionsJson ?? []).map((o) => o.key));
      if (!allowed.has(raw)) {
        throw invalidMetaValue(`Lựa chọn "${raw}" không tồn tại trong trường này`);
      }
      return {
        valueText: null,
        valueNumber: null,
        valueMoney: null,
        valueCurrency: null,
        valueDate: null,
        valueOption: raw,
      };
    }
  }
}

function metaFieldValueMatchesNormalized(
  existing: ExistingMetaFieldValueRow | undefined,
  normalized: NormalizedMetaFieldWrite | null,
): boolean {
  if (!existing && normalized === null) return true;
  if (!existing || normalized === null) return false;
  return (
    (existing.value_text ?? null) === (normalized.valueText ?? null) &&
    formatDecimalCol(existing.value_number) === formatDecimalCol(normalized.valueNumber) &&
    formatDecimalCol(existing.value_money) === formatDecimalCol(normalized.valueMoney) &&
    (existing.value_currency ?? null) === (normalized.valueCurrency ?? null) &&
    formatDateCol(existing.value_date) === (normalized.valueDate ?? null) &&
    (existing.value_option ?? null) === (normalized.valueOption ?? null)
  );
}

export async function loadOrgMetaFields(
  trx: Trx,
  orgId: string,
  includeArchived = false,
): Promise<ProjectMetaField[]> {
  let query = trx
    .selectFrom('ludy_projects.project_meta_field')
    .select([
      'id',
      'key',
      'label',
      'field_type',
      'currency_code',
      'options_json',
      'position',
      'archived_at',
      'created_at',
      'updated_at',
    ])
    .where('org_id', '=', orgId);

  if (!includeArchived) {
    query = query.where('archived_at', 'is', null);
  }

  const rows = await query
    .orderBy(sql`archived_at IS NOT NULL`, 'asc')
    .orderBy('position', 'asc')
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .execute();

  return rows.map((r) => toMetaFieldView(r as MetaFieldRow));
}

export async function loadProjectMetaFieldValuesMap(
  trx: Trx,
  orgId: string,
  projectIds: readonly string[],
): Promise<Map<string, ProjectMetaFieldValue[]>> {
  const map = new Map<string, ProjectMetaFieldValue[]>();
  if (projectIds.length === 0) return map;

  const { rows } = await sql<MetaFieldValueJoinedRow>`
    SELECT v.project_id,
           v.field_id,
           pmf.key,
           pmf.label,
           pmf.field_type,
           v.value_text,
           v.value_number::text AS value_number,
           v.value_money::text AS value_money,
           v.value_currency,
           v.value_date,
           v.value_option
      FROM ludy_projects.project_meta_field_value v
      JOIN ludy_projects.project_meta_field pmf
        ON pmf.org_id = v.org_id
       AND pmf.id = v.field_id
     WHERE v.org_id = ${orgId}::uuid
       AND v.project_id = ANY(${[...projectIds]}::uuid[])
       AND pmf.archived_at IS NULL
     ORDER BY pmf.position ASC, pmf.created_at ASC, pmf.id ASC`.execute(trx);

  for (const row of rows) {
    const list = map.get(row.project_id) ?? [];
    list.push(toProjectMetaValueView(row));
    map.set(row.project_id, list);
  }
  return map;
}

export function computeProjectMetaFieldRollups(
  fields: readonly ProjectMetaField[],
  valuesByProjectId: ReadonlyMap<string, readonly ProjectMetaFieldValue[]>,
): ProjectMetaFieldRollup[] {
  const activeNumericFields = fields.filter(
    (f) => f.archivedAt === null && (f.fieldType === 'money' || f.fieldType === 'number'),
  );
  if (activeNumericFields.length === 0 || valuesByProjectId.size === 0) return [];

  const activeFieldById = new Map(activeNumericFields.map((f) => [f.id, f]));
  const accum = new Map<string, Map<string, { count: number; total: DecimalValue }>>();

  for (const projectValues of valuesByProjectId.values()) {
    for (const val of projectValues) {
      const field = activeFieldById.get(val.fieldId);
      if (!field) continue;
      let rawDecimal: string | null = null;
      let currencyKey = '';
      if (field.fieldType === 'money') {
        rawDecimal = val.valueMoney;
        currencyKey = val.valueCurrency ?? field.currencyCode ?? PROJECT_META_FIELD_DEFAULT_CURRENCY;
      } else {
        rawDecimal = val.valueNumber;
      }
      if (rawDecimal === null) continue;

      let byCurrency = accum.get(field.id);
      if (!byCurrency) {
        byCurrency = new Map();
        accum.set(field.id, byCurrency);
      }
      const parsed = money(rawDecimal);
      const prev = byCurrency.get(currencyKey);
      if (prev) {
        prev.count += 1;
        prev.total = prev.total.plus(parsed);
      } else {
        byCurrency.set(currencyKey, { count: 1, total: parsed });
      }
    }
  }

  const rollups: ProjectMetaFieldRollup[] = [];
  for (const field of activeNumericFields) {
    const byCurrency = accum.get(field.id);
    if (!byCurrency || byCurrency.size === 0) continue;

    const rollupType: 'money' | 'number' = field.fieldType === 'money' ? 'money' : 'number';
    const defaultCurrency = rollupType === 'money' ? (field.currencyCode ?? PROJECT_META_FIELD_DEFAULT_CURRENCY) : null;
    const keys = [...byCurrency.keys()].sort((a, b) => {
      if (defaultCurrency !== null) {
        if (a === defaultCurrency && b !== defaultCurrency) return -1;
        if (b === defaultCurrency && a !== defaultCurrency) return 1;
      }
      return a < b ? -1 : a > b ? 1 : 0;
    });

    const totalsByCurrency: ProjectMetaFieldCurrencyRollup[] = [];
    for (const key of keys) {
      const entry = byCurrency.get(key);
      if (!entry || entry.count === 0) continue;
      const avg = entry.total.div(money(String(entry.count)));
      totalsByCurrency.push({
        currencyCode: rollupType === 'money' ? key : null,
        count: entry.count,
        sum: toMoney(entry.total),
        avg: toMoney(avg),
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

export const projectMetaFieldList = defineQuery({
  name: 'projects.meta_field.list',
  input: zProjectMetaFieldsListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectMetaFieldsListResult> => {
    userOf(ctx.actor);
    const canManage = ctx.role === 'owner' || ctx.role === 'admin';
    const includeArchived = input.includeArchived ?? false;
    const fields = await loadOrgMetaFields(ctx.trx, ctx.orgId, includeArchived);
    const activeCount = includeArchived
      ? fields.filter((f) => f.archivedAt === null).length
      : fields.length;

    return {
      activeCount,
      maxFields: PROJECT_META_FIELDS_MAX,
      canManage,
      fields,
    };
  },
});

export const projectMetaFieldCreate = defineCommand({
  name: 'projects.meta_field.create',
  input: zProjectMetaFieldCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_meta_field', [
      'org_id',
      'key',
      'label',
      'field_type',
      'currency_code',
      'options_json',
      'position',
      'archived_at',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<ProjectMetaFieldMutateResult> => {
    const uid = userOf(ctx.actor);
    await lockOrgMetaFields(ctx.trx, ctx.orgId);

    const existing = await ctx.trx
      .selectFrom('ludy_projects.project_meta_field')
      .select(['id', 'key', 'label', 'position', 'archived_at'])
      .where('org_id', '=', ctx.orgId)
      .execute();

    const active = existing.filter((r) => r.archived_at === null);
    if (active.length >= PROJECT_META_FIELDS_MAX) {
      throw new DomainError(
        'PROJECT_META_FIELDS_MAX',
        409,
        `Mỗi tổ chức chỉ có tối đa ${PROJECT_META_FIELDS_MAX} trường thông tin dự án đang hoạt động`,
      );
    }

    const label = input.label.trim();
    if (active.some((r) => r.label.toLowerCase() === label.toLowerCase())) {
      throw new DomainError('META_FIELD_LABEL_TAKEN', 409, 'Tổ chức đã có trường thông tin dự án cùng tên');
    }

    const takenKeys = new Set(active.map((r) => r.key.toLowerCase()));
    let key: string;
    if (input.key !== undefined) {
      key = input.key.trim().toLowerCase();
      if (keyHoldsContactPii(key)) {
        throw invalidMetaValue('Mã trường không được chứa thông tin liên hệ cá nhân (số điện thoại, email hoặc đường dẫn)');
      }
      if (takenKeys.has(key)) {
        throw new DomainError('META_FIELD_KEY_TAKEN', 409, 'Mã trường thông tin dự án đã được sử dụng');
      }
    } else {
      const slugged = slugifyFieldKey(label);
      const baseKey = holdsContactDetail(label) || keyHoldsContactPii(slugged) ? 'meta_field' : slugged;
      key = pickUniqueActiveKey(baseKey, takenKeys, ctx.now);
    }

    const currencyCode =
      input.fieldType === 'money'
        ? (input.currencyCode ?? PROJECT_META_FIELD_DEFAULT_CURRENCY).trim().toUpperCase()
        : null;
    if (currencyCode !== null && !PROJECT_META_FIELD_CURRENCY_PATTERN.test(currencyCode)) {
      throw invalidMetaValue('Mã tiền tệ phải gồm 3 chữ cái in hoa (ví dụ VND, USD)');
    }

    const options =
      input.fieldType === 'select'
        ? validateNormalizedMetaOptions(input.optionsJson ?? [])
        : null;

    const maxPos = existing.reduce((acc, row) => Math.max(acc, row.position), -1);
    const nextPosition = Math.min(maxPos + 1, 10000);

    let inserted: MetaFieldRow;
    try {
      inserted = (await ctx.trx
        .insertInto('ludy_projects.project_meta_field')
        .values({
          org_id: ctx.orgId,
          key,
          label,
          field_type: input.fieldType,
          currency_code: currencyCode,
          options_json: options === null ? null : JSON.stringify(options),
          position: nextPosition,
          archived_at: null,
          created_by: uid,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning([
          'id',
          'key',
          'label',
          'field_type',
          'currency_code',
          'options_json',
          'position',
          'archived_at',
          'created_at',
          'updated_at',
        ])
        .executeTakeFirstOrThrow()) as MetaFieldRow;
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new DomainError('META_FIELD_LABEL_TAKEN', 409, 'Tên hoặc mã trường thông tin dự án đã tồn tại');
      }
      throw error;
    }

    const field = toMetaFieldView(inserted);
    ctx.audit({
      fieldId: field.id,
      fieldKey: field.key,
      fieldType: field.fieldType,
      currencyCode: field.currencyCode,
      label: auditValue(PROJECT_META_FIELD, 'label', field.label),
    });
    await ctx.activity('projects.project_meta_field', field.id, 'projects.meta_field.created', `Tạo trường thông tin dự án (${field.fieldType})`);

    return { field };
  },
});

export const projectMetaFieldUpdate = defineCommand({
  name: 'projects.meta_field.update',
  input: zProjectMetaFieldUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_meta_field', [
      'label',
      'options_json',
      'position',
      'archived_at',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'projects.project_meta_field', id: input.fieldId }),
  handler: async (ctx, input): Promise<ProjectMetaFieldMutateResult> => {
    userOf(ctx.actor);
    await lockOrgMetaFields(ctx.trx, ctx.orgId);

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_meta_field')
      .select([
        'id',
        'key',
        'label',
        'field_type',
        'currency_code',
        'options_json',
        'position',
        'archived_at',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.fieldId)
      .forUpdate()
      .executeTakeFirst()) as MetaFieldRow | undefined;

    if (!existing) throw metaFieldNotFound();

    const isUnarchiving = input.unarchive === true && existing.archived_at !== null;
    if (existing.archived_at !== null && !isUnarchiving) {
      throw metaFieldArchived();
    }

    const activePeers = await ctx.trx
      .selectFrom('ludy_projects.project_meta_field')
      .select(['id', 'key', 'label'])
      .where('org_id', '=', ctx.orgId)
      .where('archived_at', 'is', null)
      .where('id', '<>', existing.id)
      .execute();

    if (isUnarchiving) {
      if (activePeers.length >= PROJECT_META_FIELDS_MAX) {
        throw new DomainError(
          'PROJECT_META_FIELDS_MAX',
          409,
          `Mỗi tổ chức chỉ có tối đa ${PROJECT_META_FIELDS_MAX} trường thông tin dự án đang hoạt động`,
        );
      }
      if (activePeers.some((p) => p.key.toLowerCase() === existing.key.toLowerCase())) {
        throw new DomainError('META_FIELD_KEY_TAKEN', 409, 'Đã có trường đang hoạt động dùng cùng mã này');
      }
    }

    const nextLabel = input.label !== undefined ? input.label.trim() : existing.label;
    if (activePeers.some((p) => p.label.toLowerCase() === nextLabel.toLowerCase())) {
      throw new DomainError('META_FIELD_LABEL_TAKEN', 409, 'Tổ chức đã có trường thông tin dự án cùng tên');
    }

    let nextOptions = existing.options_json;
    if (input.optionsJson !== undefined) {
      if (existing.field_type !== 'select') {
        throw invalidMetaValue('Chỉ trường chọn một mới hỗ trợ cấu hình danh sách lựa chọn');
      }
      const normalizedOpts = validateNormalizedMetaOptions(input.optionsJson);
      const nextKeySet = new Set(normalizedOpts.map((opt) => opt.key));
      const removedKeys = (parseOptions(existing.options_json) ?? [])
        .map((opt) => opt.key)
        .filter((k) => !nextKeySet.has(k));
      if (removedKeys.length > 0) {
        const inUse = await ctx.trx
          .selectFrom('ludy_projects.project_meta_field_value')
          .select('id')
          .where('org_id', '=', ctx.orgId)
          .where('field_id', '=', existing.id)
          .where('value_option', 'in', removedKeys)
          .limit(1)
          .executeTakeFirst();
        if (inUse) {
          throw new DomainError(
            'META_FIELD_OPTION_IN_USE',
            409,
            'Không thể xóa lựa chọn đang được sử dụng trên một hoặc nhiều dự án',
          );
        }
      }
      nextOptions = JSON.stringify(normalizedOpts);
    }

    const patch: {
      label: string;
      options_json: string | null;
      position: number;
      archived_at: Date | null;
      updated_at: Date;
    } = {
      label: nextLabel,
      options_json:
        nextOptions === null || nextOptions === undefined
          ? null
          : typeof nextOptions === 'string'
            ? nextOptions
            : JSON.stringify(nextOptions),
      position: input.position ?? existing.position,
      archived_at: isUnarchiving ? null : existing.archived_at === null ? null : new Date(existing.archived_at),
      updated_at: ctx.now,
    };

    let updated: MetaFieldRow;
    try {
      updated = (await ctx.trx
        .updateTable('ludy_projects.project_meta_field')
        .set(patch)
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .returning([
          'id',
          'key',
          'label',
          'field_type',
          'currency_code',
          'options_json',
          'position',
          'archived_at',
          'created_at',
          'updated_at',
        ])
        .executeTakeFirstOrThrow()) as MetaFieldRow;
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new DomainError('META_FIELD_LABEL_TAKEN', 409, 'Tên trường thông tin dự án đã tồn tại trong tổ chức');
      }
      throw error;
    }

    const field = toMetaFieldView(updated);
    ctx.audit({
      fieldId: field.id,
      fieldKey: field.key,
      unarchived: isUnarchiving,
      label: auditValue(PROJECT_META_FIELD, 'label', field.label),
    });
    await ctx.activity('projects.project_meta_field', field.id, 'projects.meta_field.updated', `Cập nhật trường thông tin dự án (${field.key})`);

    return { field };
  },
});

export const projectMetaFieldArchive = defineCommand({
  name: 'projects.meta_field.archive',
  input: zProjectMetaFieldArchiveInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [tableWrite(TABLES, 'ludy_projects', 'project_meta_field', ['archived_at', 'updated_at'])],
  target: (input) => ({ type: 'projects.project_meta_field', id: input.fieldId }),
  handler: async (ctx, input): Promise<ProjectMetaFieldArchiveResult> => {
    userOf(ctx.actor);
    await lockOrgMetaFields(ctx.trx, ctx.orgId);

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_meta_field')
      .select([
        'id',
        'key',
        'label',
        'field_type',
        'currency_code',
        'options_json',
        'position',
        'archived_at',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.fieldId)
      .forUpdate()
      .executeTakeFirst()) as MetaFieldRow | undefined;

    if (!existing) throw metaFieldNotFound();

    if (existing.archived_at !== null) {
      return { fieldId: existing.id, field: toMetaFieldView(existing) };
    }

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_meta_field')
      .set({ archived_at: ctx.now, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returning([
        'id',
        'key',
        'label',
        'field_type',
        'currency_code',
        'options_json',
        'position',
        'archived_at',
        'created_at',
        'updated_at',
      ])
      .executeTakeFirstOrThrow()) as MetaFieldRow;

    const field = toMetaFieldView(updated);
    ctx.audit({
      fieldId: field.id,
      fieldKey: field.key,
    });
    await ctx.activity('projects.project_meta_field', field.id, 'projects.meta_field.archived', `Lưu trữ trường thông tin dự án (${field.key})`);

    return { fieldId: field.id, field };
  },
});

export const projectMetaFieldReorder = defineCommand({
  name: 'projects.meta_field.reorder',
  input: zProjectMetaFieldReorderInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  writes: [tableWrite(TABLES, 'ludy_projects', 'project_meta_field', ['position', 'updated_at'])],
  handler: async (ctx, input): Promise<ProjectMetaFieldReorderResult> => {
    userOf(ctx.actor);
    await lockOrgMetaFields(ctx.trx, ctx.orgId);

    const rows = await ctx.trx
      .selectFrom('ludy_projects.project_meta_field')
      .select(['id', 'position', 'archived_at', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where((eb) =>
        eb.or([eb('archived_at', 'is', null), eb('id', 'in', input.fieldIds)]),
      )
      .orderBy('id', 'asc')
      .forUpdate()
      .execute();

    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const fieldId of input.fieldIds) {
      const existing = byId.get(fieldId);
      if (!existing) throw metaFieldNotFound();
      if (existing.archived_at !== null) throw metaFieldArchived();
    }

    const requestedSet = new Set(input.fieldIds);
    const remainingActive = rows
      .filter((r) => r.archived_at === null && !requestedSet.has(r.id))
      .sort((a, b) => {
        if (a.position !== b.position) return a.position - b.position;
        const aTime = new Date(a.created_at).getTime();
        const bTime = new Date(b.created_at).getTime();
        if (aTime !== bTime) return aTime - bTime;
        return a.id.localeCompare(b.id);
      })
      .map((r) => r.id);

    const orderedIds = [...input.fieldIds, ...remainingActive];
    const orderedPositions = orderedIds.map((_, idx) => idx);

    await sql`
      UPDATE ludy_projects.project_meta_field AS f
         SET position = ord.pos,
             updated_at = ${ctx.now}
        FROM unnest(${orderedIds}::uuid[], ${orderedPositions}::int[]) AS ord(id, pos)
       WHERE f.org_id = ${ctx.orgId}::uuid
         AND f.id = ord.id`.execute(ctx.trx);

    const fields = await loadOrgMetaFields(ctx.trx, ctx.orgId, false);
    ctx.audit({
      count: input.fieldIds.length,
    });
    await ctx.activity('projects.project_meta_field', orderedIds[0] ?? ctx.orgId, 'projects.meta_field.reordered', 'Sắp xếp lại thứ tự trường thông tin dự án');

    return { fields };
  },
});

async function upsertOrDeleteProjectMetaFieldValue(
  ctx: CommandContext,
  projectId: string,
  fieldId: string,
  uid: string,
  normalized: NormalizedMetaFieldWrite | null,
): Promise<void> {
  if (normalized === null) {
    await ctx.trx
      .deleteFrom('ludy_projects.project_meta_field_value')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', projectId)
      .where('field_id', '=', fieldId)
      .execute();
    return;
  }

  await ctx.trx
    .insertInto('ludy_projects.project_meta_field_value')
    .values({
      org_id: ctx.orgId,
      project_id: projectId,
      field_id: fieldId,
      value_text: normalized.valueText,
      value_number: normalized.valueNumber,
      value_money: normalized.valueMoney,
      value_currency: normalized.valueCurrency,
      value_date: normalized.valueDate,
      value_option: normalized.valueOption,
      updated_by: uid,
      updated_at: ctx.now,
    })
    .onConflict((oc) =>
      oc.columns(['org_id', 'project_id', 'field_id']).doUpdateSet({
        value_text: normalized.valueText,
        value_number: normalized.valueNumber,
        value_money: normalized.valueMoney,
        value_currency: normalized.valueCurrency,
        value_date: normalized.valueDate,
        value_option: normalized.valueOption,
        updated_by: uid,
        updated_at: ctx.now,
      }),
    )
    .execute();
}

export const projectMetaFieldSetValue = defineCommand({
  name: 'projects.meta_field.set_value',
  input: zProjectMetaFieldSetValueInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_meta_field_value', [
      'org_id',
      'project_id',
      'field_id',
      'value_text',
      'value_number',
      'value_money',
      'value_currency',
      'value_date',
      'value_option',
      'updated_by',
      'updated_at',
    ]),
  ],
  target: (input) => ({ type: 'projects.project', id: input.projectId }),
  handler: async (ctx, input): Promise<ProjectMetaFieldSetValueResult> => {
    const uid = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);
    assertCanManage(ctx, project, uid);
    await lockOrgMetaFieldsShared(ctx.trx, ctx.orgId);

    const fieldRow = (await ctx.trx
      .selectFrom('ludy_projects.project_meta_field')
      .select([
        'id',
        'key',
        'label',
        'field_type',
        'currency_code',
        'options_json',
        'position',
        'archived_at',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.fieldId)
      .executeTakeFirst()) as MetaFieldRow | undefined;

    if (!fieldRow) throw metaFieldNotFound();
    if (fieldRow.archived_at !== null) throw metaFieldArchived();

    const field = toMetaFieldView(fieldRow);
    const normalized = validateAndNormalizeMetaFieldWrite(field, input.value);

    const existingRow = (await ctx.trx
      .selectFrom('ludy_projects.project_meta_field_value')
      .select([
        'value_text',
        'value_number',
        'value_money',
        'value_currency',
        'value_date',
        'value_option',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('field_id', '=', field.id)
      .executeTakeFirst()) as ExistingMetaFieldValueRow | undefined;

    const changed = !metaFieldValueMatchesNormalized(existingRow, normalized);
    if (changed) {
      await upsertOrDeleteProjectMetaFieldValue(ctx, project.id, field.id, uid, normalized);
    }

    const nextValue: ProjectMetaFieldValue | null =
      normalized === null
        ? null
        : {
            fieldId: field.id,
            key: field.key,
            label: field.label,
            fieldType: field.fieldType,
            valueText: normalized.valueText,
            valueNumber: normalized.valueNumber,
            valueMoney: normalized.valueMoney,
            valueCurrency: normalized.valueCurrency,
            valueDate: normalized.valueDate,
            valueOption: normalized.valueOption,
          };

    ctx.audit({
      projectId: project.id,
      fieldId: field.id,
      fieldKey: field.key,
      cleared: normalized === null,
      valueText: auditValue(PROJECT_META_FIELD_VALUE, 'value_text', normalized?.valueText ?? null),
    });
    if (changed) {
      await ctx.activity('projects.project', project.id, 'projects.project.meta_field_updated', `Cập nhật trường thông tin "${field.key}"`);
      await ctx.emit('projects.project.meta_field_updated', {
        projectId: project.id,
        fieldId: field.id,
      });
    }

    return {
      projectId: project.id,
      fieldId: field.id,
      value: nextValue,
    };
  },
});

export interface ProjectMetaFieldsAiSchemaSource {
  existingFields: Array<{
    key: string;
    label: string;
    fieldType: ProjectMetaFieldType;
  }>;
  remainingCapacity: number;
  sampleProjects: Array<{
    name: string;
    description: string | null;
  }>;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

const AI_META_SCHEMA_PROJECTS_LIMIT = 20;
const AI_META_SOURCE_NAME_CAP = 120;
const AI_META_SOURCE_DESC_CAP = 400;

function trimSourceText(raw: string | null | undefined, max: number): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.length <= max ? trimmed : trimmed.slice(0, max);
}

export const projectMetaFieldsAiSchemaSource = defineQuery({
  name: 'projects.meta_field.ai_schema_source',
  input: zProjectMetaFieldsAiSchemaSourceInput,
  access: MANAGERS,
  handler: async (ctx): Promise<ProjectMetaFieldsAiSchemaSource> => {
    userOf(ctx.actor);

    const [activeFields, projectRows, aiMeta] = await Promise.all([
      loadOrgMetaFields(ctx.trx, ctx.orgId, false),
      ctx.trx
        .selectFrom('ludy_projects.project')
        .select(['name', 'description'])
        .where('org_id', '=', ctx.orgId)
        .where('is_template', '=', false)
        .where('status', '<>', 'archived')
        .orderBy('updated_at', 'desc')
        .orderBy('id', 'desc')
        .limit(AI_META_SCHEMA_PROJECTS_LIMIT)
        .execute(),
      loadProjectsAiMeta(ctx.trx, ctx.orgId),
    ]);

    return {
      existingFields: activeFields.map((f) => ({
        key: f.key,
        label: f.label,
        fieldType: f.fieldType,
      })),
      remainingCapacity: Math.max(0, PROJECT_META_FIELDS_MAX - activeFields.length),
      sampleProjects: projectRows.map((p) => ({
        name: trimSourceText(p.name, AI_META_SOURCE_NAME_CAP) ?? p.name,
        description: trimSourceText(p.description, AI_META_SOURCE_DESC_CAP),
      })),
      aiStopped: aiMeta.aiStopped,
      aiBudgetSpent: aiMeta.aiBudgetSpent,
    };
  },
});

export const projectMetaFieldCommands = [
  projectMetaFieldCreate,
  projectMetaFieldUpdate,
  projectMetaFieldArchive,
  projectMetaFieldReorder,
  projectMetaFieldSetValue,
];

export const projectMetaFieldQueries = [
  projectMetaFieldList,
  projectMetaFieldsAiSchemaSource,
];
