// SPDX-License-Identifier: AGPL-3.0-only
// Wave 13 Slice 2 (#6620, Refs #6617; plan §2.2, ADR-0066 D-2): Scoped project custom fields & typed task values.
// Enforces max 15 active fields/project, strict Decimal money arithmetic (@ludy/l10n-vn), safe http/https URLs,
// TASK_CHECKED_OUT and le_scope checks, and caller-scoped RLS filtering.
import { sql, type RawBuilder } from 'kysely';
import { Decimal, money, toMoney } from '@ludy/l10n-vn';
import {
  PROJECT_CUSTOM_FIELDS_MAX,
  PROJECT_CUSTOM_FIELD_CURRENCY_PATTERN,
  PROJECT_CUSTOM_FIELD_DECIMAL_PATTERN,
  PROJECT_CUSTOM_FIELD_DEFAULT_CURRENCY,
  PROJECT_CUSTOM_FIELD_KEY_PATTERN,
  PROJECT_CUSTOM_FIELD_OPTIONS_MAX_BYTES,
  PROJECT_CUSTOM_FIELD_TEXT_MAX,
  auditValue,
  isRealCustomFieldCalendarDate,
  normalizeSafeHttpUrl,
  tableWrite,
  zProjectCustomFieldAiFillSourceInput,
  zProjectCustomFieldAiSchemaSourceInput,
  zProjectCustomFieldArchiveInput,
  zProjectCustomFieldCreateInput,
  zProjectCustomFieldReorderInput,
  zProjectCustomFieldUpdateInput,
  zProjectCustomFieldsListInput,
  zProjectTaskSetCustomFieldInput,
  type ProjectBulkCustomFieldUpdateItem,
  type ProjectCustomField,
  type ProjectCustomFieldArchiveResult,
  type ProjectCustomFieldFilter,
  type ProjectCustomFieldMutateResult,
  type ProjectCustomFieldOption,
  type ProjectCustomFieldReorderResult,
  type ProjectCustomFieldRollup,
  type ProjectCustomFieldSortDirection,
  type ProjectCustomFieldType,
  type ProjectCustomFieldWriteValue,
  type ProjectCustomFieldsListResult,
  type ProjectTaskCustomFieldValue,
  type ProjectTaskSetCustomFieldResult,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext } from '@ludy/kernel-runtime';
import { projectsManifest } from './manifest.ts';
import { loadProjectsAiMeta } from './roadmap.ts';
import { READERS, WRITERS, assertCanManage, assertNotArchived, assertTaskNotCheckedOut, loadProject, taskNotFound, userOf, type Trx } from './shared.ts';

const TABLES = projectsManifest.tables;
const PROJECT_CUSTOM_FIELD = TABLES.ludy_projects.project_custom_field;
const PROJECT_TASK_FIELD_VALUE = TABLES.ludy_projects.project_task_field_value;

const projectTarget = (input: { projectId: string }) => ({ type: 'projects.project', id: input.projectId });

const MAX_DECIMAL_ABS = new Decimal('100000000000000');

interface FieldRow {
  id: string;
  project_id: string;
  key: string;
  name: string;
  field_type: ProjectCustomFieldType;
  options: unknown;
  show_on_card: boolean;
  show_in_portal: boolean;
  position: number;
  archived_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface FieldValueJoinedRow {
  field_id: string;
  key: string;
  name: string;
  field_type: ProjectCustomFieldType;
  show_on_card: boolean;
  show_in_portal: boolean;
  task_id: string;
  text_value: string | null;
  numeric_value: string | null;
  currency_code: string | null;
  date_value: Date | string | null;
  bool_value: boolean | null;
  option_keys: string[] | null;
}

export interface NormalizedCustomFieldWrite {
  textValue: string | null;
  numericValue: string | null;
  currencyCode: string | null;
  dateValue: string | null;
  boolValue: boolean | null;
  optionKeys: string[] | null;
}

function fieldNotFound(): DomainError {
  return new DomainError('CUSTOM_FIELD_NOT_FOUND', 404, 'Không tìm thấy trường tùy chỉnh này trong dự án');
}

function fieldArchived(): DomainError {
  return new DomainError('CUSTOM_FIELD_ARCHIVED', 409, 'Trường tùy chỉnh này đã được lưu trữ');
}

function invalidValue(message: string): DomainError {
  return new DomainError('CUSTOM_FIELD_VALUE_INVALID', 422, message);
}

export function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === '23505';
}

function escapeSqlLike(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

export function parseOptions(raw: unknown): ProjectCustomFieldOption[] | null {
  if (raw === null || raw === undefined) return null;
  const arr = typeof raw === 'string' ? (JSON.parse(raw) as unknown) : raw;
  if (!Array.isArray(arr)) return null;
  return arr.map((item) => {
    const obj = (item ?? {}) as Record<string, unknown>;
    return {
      key: typeof obj.key === 'string' ? obj.key : '',
      label: typeof obj.label === 'string' ? obj.label : '',
      colorToken: (typeof obj.colorToken === 'string' ? obj.colorToken : 'neutral') as ProjectCustomFieldOption['colorToken'],
    };
  });
}

export function formatDateCol(val: Date | string | null): string | null {
  if (val === null || val === undefined) return null;
  if (typeof val === 'string') return val.slice(0, 10);
  return val.toISOString().slice(0, 10);
}

export function formatDecimalCol(val: string | null): string | null {
  if (val === null || val === undefined) return null;
  return toMoney(money(val));
}

function toFieldView(row: FieldRow): ProjectCustomField {
  return {
    id: row.id,
    projectId: row.project_id,
    key: row.key,
    name: row.name,
    fieldType: row.field_type,
    options: parseOptions(row.options),
    showOnCard: row.show_on_card,
    showInPortal: row.show_in_portal,
    position: row.position,
    archivedAt: row.archived_at === null ? null : new Date(row.archived_at).toISOString(),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

function toTaskValueView(row: FieldValueJoinedRow): ProjectTaskCustomFieldValue {
  return {
    fieldId: row.field_id,
    key: row.key,
    name: row.name,
    fieldType: row.field_type,
    showOnCard: row.show_on_card,
    showInPortal: row.show_in_portal,
    textValue: row.text_value,
    numericValue: formatDecimalCol(row.numeric_value),
    currencyCode: row.currency_code,
    dateValue: formatDateCol(row.date_value),
    boolValue: row.bool_value,
    optionKeys: row.option_keys,
  };
}

export function slugifyFieldKey(name: string): string {
  const ascii = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  let base = ascii.replace(/^[^a-z]+/, '');
  if (base.length === 0) base = 'field';
  if (base.length === 1) base = `${base}_field`;
  return base.slice(0, 32);
}

export function pickUniqueActiveKey(baseKey: string, takenKeys: ReadonlySet<string>, now: Date): string {
  if (!takenKeys.has(baseKey.toLowerCase()) && PROJECT_CUSTOM_FIELD_KEY_PATTERN.test(baseKey)) {
    return baseKey;
  }
  for (let i = 2; i <= 100; i += 1) {
    const suffix = `_${i}`;
    const candidate = `${baseKey.slice(0, 40 - suffix.length)}${suffix}`;
    if (!takenKeys.has(candidate.toLowerCase()) && PROJECT_CUSTOM_FIELD_KEY_PATTERN.test(candidate)) {
      return candidate;
    }
  }
  return `cf_${now.getTime().toString(36).slice(-8)}`;
}

export function validateNormalizedOptions(
  options: readonly ProjectCustomFieldOption[],
  onInvalid: (message: string) => DomainError = invalidValue,
): ProjectCustomFieldOption[] {
  const normalized = options.map((opt) => ({
    key: opt.key.trim().toLowerCase(),
    label: opt.label.trim(),
    colorToken: opt.colorToken ?? 'neutral',
  }));
  const seenKeys = new Set<string>();
  for (const opt of normalized) {
    if (!opt.label) throw onInvalid('Nhãn lựa chọn không được để trống');
    if (seenKeys.has(opt.key)) throw onInvalid('Mã lựa chọn bị trùng trong cùng một trường');
    seenKeys.add(opt.key);
  }
  const bytes = new TextEncoder().encode(JSON.stringify(normalized)).length;
  if (bytes > PROJECT_CUSTOM_FIELD_OPTIONS_MAX_BYTES) {
    throw onInvalid('Danh sách lựa chọn vượt quá giới hạn dung lượng cho phép');
  }
  return normalized;
}

export function normalizeDecimalString(
  raw: string,
  onInvalid: (message: string) => DomainError = invalidValue,
): string {
  const trimmed = raw.trim();
  if (!PROJECT_CUSTOM_FIELD_DECIMAL_PATTERN.test(trimmed)) {
    throw onInvalid('Giá trị số hoặc tiền phải là chuỗi thập phân hợp lệ');
  }
  const parsed = money(trimmed);
  if (!parsed.isFinite() || parsed.abs().gte(MAX_DECIMAL_ABS)) {
    throw onInvalid('Giá trị vượt quá giới hạn cho phép');
  }
  return toMoney(parsed);
}

export function validateAndNormalizeCustomFieldWrite(
  field: Pick<ProjectCustomField, 'fieldType' | 'options'>,
  value: ProjectCustomFieldWriteValue | null,
): NormalizedCustomFieldWrite | null {
  if (value === null) return null;

  switch (field.fieldType) {
    case 'text': {
      const text = value.textValue?.trim() ?? '';
      if (!text) return null;
      if (text.length > PROJECT_CUSTOM_FIELD_TEXT_MAX) {
        throw invalidValue(`Văn bản vượt quá ${PROJECT_CUSTOM_FIELD_TEXT_MAX} ký tự`);
      }
      return { textValue: text, numericValue: null, currencyCode: null, dateValue: null, boolValue: null, optionKeys: null };
    }
    case 'url': {
      const raw = value.textValue?.trim() ?? '';
      if (!raw) return null;
      const safe = normalizeSafeHttpUrl(raw);
      if (safe === null) {
        throw invalidValue('URL không hợp lệ: chỉ chấp nhận địa chỉ http:// hoặc https:// an toàn');
      }
      return { textValue: safe, numericValue: null, currencyCode: null, dateValue: null, boolValue: null, optionKeys: null };
    }
    case 'number': {
      const raw = value.numericValue?.trim() ?? '';
      if (!raw) return null;
      return {
        textValue: null,
        numericValue: normalizeDecimalString(raw),
        currencyCode: null,
        dateValue: null,
        boolValue: null,
        optionKeys: null,
      };
    }
    case 'money': {
      const raw = value.numericValue?.trim() ?? '';
      if (!raw) return null;
      const currency = (value.currencyCode ?? PROJECT_CUSTOM_FIELD_DEFAULT_CURRENCY).trim().toUpperCase();
      if (!PROJECT_CUSTOM_FIELD_CURRENCY_PATTERN.test(currency)) {
        throw invalidValue('Mã tiền tệ phải gồm 3 chữ cái in hoa (ví dụ VND, USD)');
      }
      return {
        textValue: null,
        numericValue: normalizeDecimalString(raw),
        currencyCode: currency,
        dateValue: null,
        boolValue: null,
        optionKeys: null,
      };
    }
    case 'date': {
      const raw = value.dateValue?.trim() ?? '';
      if (!raw) return null;
      if (!isRealCustomFieldCalendarDate(raw)) {
        throw invalidValue('Ngày không hợp lệ');
      }
      return { textValue: null, numericValue: null, currencyCode: null, dateValue: raw, boolValue: null, optionKeys: null };
    }
    case 'checkbox': {
      if (value.boolValue === null || value.boolValue === undefined) return null;
      return {
        textValue: null,
        numericValue: null,
        currencyCode: null,
        dateValue: null,
        boolValue: value.boolValue,
        optionKeys: null,
      };
    }
    case 'select':
    case 'multi_select': {
      const rawKeys = value.optionKeys ?? null;
      if (!rawKeys || rawKeys.length === 0) return null;
      const deduped = [...new Set(rawKeys.map((k) => k.trim()))].filter((k) => k.length > 0);
      if (deduped.length === 0) return null;
      if (field.fieldType === 'select' && deduped.length > 1) {
        throw invalidValue('Trường chọn một chỉ được chọn tối đa 1 giá trị');
      }
      const allowedKeys = new Set((field.options ?? []).map((o) => o.key));
      for (const key of deduped) {
        if (!allowedKeys.has(key)) {
          throw invalidValue(`Lựa chọn "${key}" không tồn tại trong trường này`);
        }
      }
      return {
        textValue: null,
        numericValue: null,
        currencyCode: null,
        dateValue: null,
        boolValue: null,
        optionKeys: deduped,
      };
    }
  }
}

export async function loadProjectCustomFields(
  trx: Trx,
  orgId: string,
  projectId: string,
  includeArchived = false,
): Promise<ProjectCustomField[]> {
  let query = trx
    .selectFrom('ludy_projects.project_custom_field')
    .select([
      'id',
      'project_id',
      'key',
      'name',
      'field_type',
      'options',
      'show_on_card',
      'show_in_portal',
      'position',
      'archived_at',
      'created_at',
      'updated_at',
    ])
    .where('org_id', '=', orgId)
    .where('project_id', '=', projectId);

  if (!includeArchived) {
    query = query.where('archived_at', 'is', null);
  }

  const rows = await query
    .orderBy(sql`archived_at IS NOT NULL`, 'asc')
    .orderBy('position', 'asc')
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .execute();

  return rows.map((r) => toFieldView(r as FieldRow));
}

export async function loadTaskCustomFieldValuesMap(
  trx: Trx,
  orgId: string,
  projectId: string,
  taskIds: readonly string[],
): Promise<Map<string, ProjectTaskCustomFieldValue[]>> {
  const map = new Map<string, ProjectTaskCustomFieldValue[]>();
  if (taskIds.length === 0) return map;

  const { rows } = await sql<FieldValueJoinedRow>`
    SELECT v.field_id,
           pcf.key,
           pcf.name,
           pcf.field_type,
           pcf.show_on_card,
           pcf.show_in_portal,
           v.task_id,
           v.text_value,
           v.numeric_value::text AS numeric_value,
           v.currency_code,
           v.date_value,
           v.bool_value,
           v.option_keys
      FROM ludy_projects.project_task_field_value v
      JOIN ludy_projects.project_custom_field pcf
        ON pcf.org_id = v.org_id
       AND pcf.project_id = v.project_id
       AND pcf.id = v.field_id
     WHERE v.org_id = ${orgId}::uuid
       AND v.project_id = ${projectId}::uuid
       AND v.task_id = ANY(${[...taskIds]}::uuid[])
       AND pcf.archived_at IS NULL
     ORDER BY pcf.position ASC, pcf.created_at ASC, pcf.id ASC`.execute(trx);

  for (const row of rows) {
    const list = map.get(row.task_id) ?? [];
    list.push(toTaskValueView(row));
    map.set(row.task_id, list);
  }
  return map;
}

function validateFilterAgainstField(field: ProjectCustomField, filter: ProjectCustomFieldFilter): void {
  const { op, value } = filter;
  if (op === 'is_empty' || op === 'is_not_empty') {
    if (value !== undefined) {
      throw new DomainError('SAVED_VIEW_INVALID', 422, 'Điều kiện trống/có giá trị không nhận giá trị so sánh');
    }
    return;
  }

  switch (field.fieldType) {
    case 'text':
    case 'url': {
      if ((op !== 'contains' && op !== 'eq') || typeof value !== 'string' || value.trim().length === 0) {
        throw new DomainError('SAVED_VIEW_INVALID', 422, 'Bộ lọc trường văn bản/URL cần toán tử contains hoặc eq');
      }
      return;
    }
    case 'number':
    case 'money': {
      if ((op !== 'eq' && op !== 'gte' && op !== 'lte') || typeof value !== 'string') {
        throw new DomainError('SAVED_VIEW_INVALID', 422, 'Bộ lọc trường số/tiền cần chuỗi thập phân và toán tử eq/gte/lte');
      }
      normalizeDecimalString(value);
      return;
    }
    case 'date': {
      if ((op !== 'eq' && op !== 'before' && op !== 'after') || typeof value !== 'string' || !isRealCustomFieldCalendarDate(value)) {
        throw new DomainError('SAVED_VIEW_INVALID', 422, 'Bộ lọc trường ngày cần ngày YYYY-MM-DD và toán tử eq/before/after');
      }
      return;
    }
    case 'select':
    case 'multi_select': {
      if (op !== 'in' || !Array.isArray(value) || value.length === 0) {
        throw new DomainError('SAVED_VIEW_INVALID', 422, 'Bộ lọc trường chọn cần danh sách mã lựa chọn và toán tử in');
      }
      return;
    }
    case 'checkbox': {
      if (op !== 'eq' || typeof value !== 'boolean') {
        throw new DomainError('SAVED_VIEW_INVALID', 422, 'Bộ lọc hộp kiểm cần giá trị true/false và toán tử eq');
      }
      return;
    }
  }
}

export async function validateProjectCustomFieldFilters(
  trx: Trx,
  orgId: string,
  projectId: string,
  filters: readonly ProjectCustomFieldFilter[],
): Promise<void> {
  if (filters.length === 0) return;
  const activeFields = await loadProjectCustomFields(trx, orgId, projectId, false);
  const byId = new Map(activeFields.map((f) => [f.id, f]));
  for (const filter of filters) {
    const field = byId.get(filter.fieldId);
    if (!field) {
      throw new DomainError('SAVED_VIEW_INVALID', 422, 'Bộ lọc chứa trường tùy chỉnh không tồn tại hoặc đã lưu trữ trong dự án');
    }
    validateFilterAgainstField(field, filter);
  }
}

export function buildCustomFieldBoardPredicates(
  fields: readonly ProjectCustomField[],
  filters: readonly ProjectCustomFieldFilter[],
): RawBuilder<boolean>[] {
  if (filters.length === 0) return [];
  const byId = new Map(fields.map((f) => [f.id, f]));
  const predicates: RawBuilder<boolean>[] = [];

  for (const filter of filters) {
    const field = byId.get(filter.fieldId);
    if (!field) {
      // Fail-closed for stale/archived field IDs saved in an older view.
      predicates.push(filter.op === 'is_empty' ? sql<boolean>`true` : sql<boolean>`false`);
      continue;
    }
    validateFilterAgainstField(field, filter);

    if (filter.op === 'is_empty') {
      predicates.push(sql<boolean>`NOT EXISTS (
        SELECT 1
          FROM ludy_projects.project_task_field_value ptfv
          JOIN ludy_projects.project_custom_field pcf
            ON pcf.org_id = ptfv.org_id
           AND pcf.project_id = ptfv.project_id
           AND pcf.id = ptfv.field_id
         WHERE ptfv.org_id = pt.org_id
           AND ptfv.project_id = pt.project_id
           AND ptfv.task_id = pt.task_id
           AND ptfv.field_id = ${filter.fieldId}::uuid
           AND pcf.archived_at IS NULL
      )`);
      continue;
    }

    if (filter.op === 'is_not_empty') {
      predicates.push(sql<boolean>`EXISTS (
        SELECT 1
          FROM ludy_projects.project_task_field_value ptfv
          JOIN ludy_projects.project_custom_field pcf
            ON pcf.org_id = ptfv.org_id
           AND pcf.project_id = ptfv.project_id
           AND pcf.id = ptfv.field_id
         WHERE ptfv.org_id = pt.org_id
           AND ptfv.project_id = pt.project_id
           AND ptfv.task_id = pt.task_id
           AND ptfv.field_id = ${filter.fieldId}::uuid
           AND pcf.archived_at IS NULL
      )`);
      continue;
    }

    let matchExpr: RawBuilder<boolean>;
    switch (field.fieldType) {
      case 'text':
      case 'url': {
        const text = (filter.value as string).trim();
        matchExpr =
          filter.op === 'contains'
            ? sql<boolean>`ptfv.text_value ILIKE ${`%${escapeSqlLike(text)}%`} ESCAPE '\\'`
            : sql<boolean>`ptfv.text_value = ${text}`;
        break;
      }
      case 'number':
      case 'money': {
        const dec = normalizeDecimalString(filter.value as string);
        if (filter.op === 'gte') {
          matchExpr = sql<boolean>`ptfv.numeric_value >= ${dec}::numeric(18,4)`;
        } else if (filter.op === 'lte') {
          matchExpr = sql<boolean>`ptfv.numeric_value <= ${dec}::numeric(18,4)`;
        } else {
          matchExpr = sql<boolean>`ptfv.numeric_value = ${dec}::numeric(18,4)`;
        }
        break;
      }
      case 'date': {
        const date = filter.value as string;
        if (filter.op === 'before') {
          matchExpr = sql<boolean>`ptfv.date_value < ${date}::date`;
        } else if (filter.op === 'after') {
          matchExpr = sql<boolean>`ptfv.date_value > ${date}::date`;
        } else {
          matchExpr = sql<boolean>`ptfv.date_value = ${date}::date`;
        }
        break;
      }
      case 'select':
      case 'multi_select': {
        const keys = [...new Set((filter.value as readonly string[]).map((k) => k.trim()))];
        matchExpr = sql<boolean>`ptfv.option_keys && ${keys}::text[]`;
        break;
      }
      case 'checkbox': {
        matchExpr = sql<boolean>`ptfv.bool_value = ${filter.value as boolean}`;
        break;
      }
    }

    predicates.push(sql<boolean>`EXISTS (
      SELECT 1
        FROM ludy_projects.project_task_field_value ptfv
        JOIN ludy_projects.project_custom_field pcf
          ON pcf.org_id = ptfv.org_id
         AND pcf.project_id = ptfv.project_id
         AND pcf.id = ptfv.field_id
       WHERE ptfv.org_id = pt.org_id
         AND ptfv.project_id = pt.project_id
         AND ptfv.task_id = pt.task_id
         AND ptfv.field_id = ${filter.fieldId}::uuid
         AND pcf.archived_at IS NULL
         AND ${matchExpr}
    )`);
  }

  return predicates;
}

type DecimalValue = ReturnType<typeof money>;

export function buildCustomFieldOrderByExpr(
  field: Pick<ProjectCustomField, 'fieldType'>,
  direction: ProjectCustomFieldSortDirection,
): RawBuilder<unknown> {
  const dir = direction === 'desc' ? 'DESC' : 'ASC';
  switch (field.fieldType) {
    case 'money':
    case 'number':
      return sql`sort_cfv.numeric_value ${sql.raw(dir)} NULLS LAST`;
    case 'date':
      return sql`sort_cfv.date_value ${sql.raw(dir)} NULLS LAST`;
    case 'checkbox':
      return sql`sort_cfv.bool_value ${sql.raw(dir)} NULLS LAST`;
    case 'text':
    case 'url':
      return sql`lower(sort_cfv.text_value) ${sql.raw(dir)} NULLS LAST`;
    case 'select':
    case 'multi_select':
      return sql`sort_cfv.option_keys[1] ${sql.raw(dir)} NULLS LAST`;
  }
}

export function computeCustomFieldRollups(
  fields: readonly ProjectCustomField[],
  valuesByTaskId: ReadonlyMap<string, readonly ProjectTaskCustomFieldValue[]>,
): ProjectCustomFieldRollup[] {
  const activeNumericFields = fields.filter(
    (f) => f.archivedAt === null && (f.fieldType === 'money' || f.fieldType === 'number'),
  );
  if (activeNumericFields.length === 0 || valuesByTaskId.size === 0) return [];

  const accum = new Map<string, Map<string, { count: number; total: DecimalValue }>>();
  const activeFieldById = new Map(activeNumericFields.map((f) => [f.id, f]));

  for (const taskValues of valuesByTaskId.values()) {
    for (const val of taskValues) {
      if (val.numericValue === null) continue;
      const field = activeFieldById.get(val.fieldId);
      if (!field) continue;
      const currencyKey =
        field.fieldType === 'money' ? (val.currencyCode ?? PROJECT_CUSTOM_FIELD_DEFAULT_CURRENCY) : '';
      let byCurrency = accum.get(field.id);
      if (!byCurrency) {
        byCurrency = new Map();
        accum.set(field.id, byCurrency);
      }
      const prev = byCurrency.get(currencyKey);
      const parsed = money(val.numericValue);
      if (prev) {
        prev.count += 1;
        prev.total = prev.total.plus(parsed);
      } else {
        byCurrency.set(currencyKey, { count: 1, total: parsed });
      }
    }
  }

  const rollups: ProjectCustomFieldRollup[] = [];
  for (const field of activeNumericFields) {
    const byCurrency = accum.get(field.id);
    if (!byCurrency || byCurrency.size === 0) continue;
    const keys = [...byCurrency.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const rollupType: 'money' | 'number' = field.fieldType === 'money' ? 'money' : 'number';
    for (const key of keys) {
      const entry = byCurrency.get(key);
      if (!entry || entry.count === 0) continue;
      const avg = entry.total.div(money(String(entry.count)));
      rollups.push({
        fieldId: field.id,
        fieldName: field.name,
        fieldType: rollupType,
        currencyCode: rollupType === 'money' ? key : null,
        count: entry.count,
        sum: toMoney(entry.total),
        avg: toMoney(avg),
      });
    }
  }

  return rollups;
}

interface ExistingTaskFieldValueRow {
  task_id: string;
  field_id: string;
  text_value: string | null;
  numeric_value: string | null;
  currency_code: string | null;
  date_value: Date | string | null;
  bool_value: boolean | null;
  option_keys: string[] | null;
}

function optionKeysEqual(a: readonly string[] | null | undefined, b: readonly string[] | null | undefined): boolean {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function customFieldRowMatchesNormalized(
  existing: ExistingTaskFieldValueRow | undefined,
  normalized: NormalizedCustomFieldWrite | null,
): boolean {
  if (!existing && normalized === null) return true;
  if (!existing || normalized === null) return false;
  return (
    (existing.text_value ?? null) === (normalized.textValue ?? null) &&
    formatDecimalCol(existing.numeric_value) === formatDecimalCol(normalized.numericValue) &&
    (existing.currency_code ?? null) === (normalized.currencyCode ?? null) &&
    formatDateCol(existing.date_value) === (normalized.dateValue ?? null) &&
    (existing.bool_value ?? null) === (normalized.boolValue ?? null) &&
    optionKeysEqual(existing.option_keys, normalized.optionKeys)
  );
}

async function upsertOrDeleteTaskFieldValue(
  ctx: CommandContext,
  projectId: string,
  taskIds: readonly string[],
  fieldId: string,
  normalized: NormalizedCustomFieldWrite | null,
): Promise<void> {
  if (taskIds.length === 0) return;

  if (normalized === null) {
    await ctx.trx
      .deleteFrom('ludy_projects.project_task_field_value')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', projectId)
      .where('field_id', '=', fieldId)
      .where('task_id', 'in', [...taskIds])
      .execute();
    return;
  }

  const rows = taskIds.map((taskId) => ({
    org_id: ctx.orgId,
    project_id: projectId,
    task_id: taskId,
    field_id: fieldId,
    text_value: normalized.textValue,
    numeric_value: normalized.numericValue,
    currency_code: normalized.currencyCode,
    date_value: normalized.dateValue,
    bool_value: normalized.boolValue,
    option_keys: normalized.optionKeys,
    created_at: ctx.now,
    updated_at: ctx.now,
  }));

  await ctx.trx
    .insertInto('ludy_projects.project_task_field_value')
    .values(rows)
    .onConflict((oc) =>
      oc.columns(['org_id', 'task_id', 'field_id']).doUpdateSet({
        text_value: normalized.textValue,
        numeric_value: normalized.numericValue,
        currency_code: normalized.currencyCode,
        date_value: normalized.dateValue,
        bool_value: normalized.boolValue,
        option_keys: normalized.optionKeys,
        updated_at: ctx.now,
      }),
    )
    .execute();
}

export interface BulkCustomFieldChangedPair {
  fieldId: string;
  taskIds: string[];
}

export interface BulkCustomFieldUpdateResult {
  changedFieldIds: string[];
  changedTaskIds: string[];
  changedPairs: BulkCustomFieldChangedPair[];
}

export async function applyBulkCustomFieldUpdates(
  ctx: CommandContext,
  projectId: string,
  taskIds: readonly string[],
  updates: readonly ProjectBulkCustomFieldUpdateItem[],
): Promise<BulkCustomFieldUpdateResult> {
  if (updates.length === 0 || taskIds.length === 0) {
    return { changedFieldIds: [], changedTaskIds: [], changedPairs: [] };
  }
  const fieldIds = updates.map((u) => u.fieldId);
  const [{ rows: lockedFields }, existingRows] = await Promise.all([
    sql<FieldRow>`
      SELECT id,
             project_id,
             key,
             name,
             field_type,
             options,
             show_on_card,
             show_in_portal,
             position,
             archived_at,
             created_at,
             updated_at
        FROM ludy_projects.project_custom_field
       WHERE org_id = ${ctx.orgId}::uuid
         AND project_id = ${projectId}::uuid
         AND id = ANY(${fieldIds}::uuid[])
       ORDER BY id ASC
       FOR SHARE`.execute(ctx.trx),
    ctx.trx
      .selectFrom('ludy_projects.project_task_field_value')
      .select([
        'task_id',
        'field_id',
        'text_value',
        'numeric_value',
        'currency_code',
        'date_value',
        'bool_value',
        'option_keys',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', projectId)
      .where('task_id', 'in', [...taskIds])
      .where('field_id', 'in', fieldIds)
      .execute() as Promise<ExistingTaskFieldValueRow[]>,
  ]);

  const existingByPair = new Map<string, ExistingTaskFieldValueRow>();
  for (const row of existingRows) {
    existingByPair.set(`${row.task_id}:${row.field_id}`, row);
  }

  const byId = new Map(lockedFields.map((r) => [r.id, toFieldView(r)]));
  const changedFieldIds = new Set<string>();
  const changedTaskIds = new Set<string>();
  const changedTasksByField = new Map<string, Set<string>>();

  for (const item of updates) {
    const field = byId.get(item.fieldId);
    if (!field) throw fieldNotFound();
    if (field.archivedAt !== null) throw fieldArchived();
    const normalized = validateAndNormalizeCustomFieldWrite(field, item.value);
    const affectedTaskIds: string[] = [];
    for (const taskId of taskIds) {
      const pairKey = `${taskId}:${field.id}`;
      const existing = existingByPair.get(pairKey);
      if (!customFieldRowMatchesNormalized(existing, normalized)) {
        affectedTaskIds.push(taskId);
        changedFieldIds.add(field.id);
        changedTaskIds.add(taskId);
        let fieldTasks = changedTasksByField.get(field.id);
        if (!fieldTasks) {
          fieldTasks = new Set<string>();
          changedTasksByField.set(field.id, fieldTasks);
        }
        fieldTasks.add(taskId);
        if (normalized === null) {
          existingByPair.delete(pairKey);
        } else {
          existingByPair.set(pairKey, {
            task_id: taskId,
            field_id: field.id,
            text_value: normalized.textValue,
            numeric_value: normalized.numericValue,
            currency_code: normalized.currencyCode,
            date_value: normalized.dateValue,
            bool_value: normalized.boolValue,
            option_keys: normalized.optionKeys,
          });
        }
      }
    }
    if (affectedTaskIds.length > 0) {
      await upsertOrDeleteTaskFieldValue(ctx, projectId, affectedTaskIds, field.id, normalized);
    }
  }

  return {
    changedFieldIds: [...changedFieldIds],
    changedTaskIds: [...changedTaskIds],
    changedPairs: [...changedTasksByField.entries()].map(([fieldId, ids]) => ({
      fieldId,
      taskIds: [...ids].sort(),
    })),
  };
}

export const projectCustomFieldList = defineQuery({
  name: 'projects.custom_field.list',
  input: zProjectCustomFieldsListInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectCustomFieldsListResult> => {
    userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId);
    const fields = await loadProjectCustomFields(ctx.trx, ctx.orgId, project.id, input.includeArchived ?? false);
    const activeCount = fields.filter((f) => f.archivedAt === null).length;
    return {
      projectId: project.id,
      activeCount,
      maxFields: PROJECT_CUSTOM_FIELDS_MAX,
      fields,
    };
  },
});

export const projectCustomFieldCreate = defineCommand({
  name: 'projects.custom_field.create',
  input: zProjectCustomFieldCreateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_custom_field', [
      'org_id',
      'project_id',
      'key',
      'name',
      'field_type',
      'options',
      'show_on_card',
      'show_in_portal',
      'position',
      'archived_at',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectCustomFieldMutateResult> => {
    const uid = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);
    assertCanManage(ctx, project, uid);

    const existing = await ctx.trx
      .selectFrom('ludy_projects.project_custom_field')
      .select(['id', 'key', 'name', 'position', 'archived_at'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .execute();

    const active = existing.filter((f) => f.archived_at === null);
    if (active.length >= PROJECT_CUSTOM_FIELDS_MAX) {
      throw new DomainError(
        'PROJECT_CUSTOM_FIELDS_MAX',
        409,
        `Mỗi dự án chỉ có tối đa ${PROJECT_CUSTOM_FIELDS_MAX} trường tùy chỉnh đang hoạt động`,
      );
    }

    const name = input.name.trim();
    if (active.some((f) => f.name.toLowerCase() === name.toLowerCase())) {
      throw new DomainError('CUSTOM_FIELD_NAME_TAKEN', 409, 'Dự án đã có trường tùy chỉnh cùng tên');
    }

    const takenKeys = new Set(active.map((f) => f.key.toLowerCase()));
    let key: string;
    if (input.key !== undefined) {
      key = input.key.trim().toLowerCase();
      if (takenKeys.has(key)) {
        throw new DomainError('CUSTOM_FIELD_KEY_TAKEN', 409, 'Mã trường tùy chỉnh đã được sử dụng trong dự án');
      }
    } else {
      key = pickUniqueActiveKey(slugifyFieldKey(name), takenKeys, ctx.now);
    }

    const options =
      input.fieldType === 'select' || input.fieldType === 'multi_select'
        ? validateNormalizedOptions(input.options ?? [])
        : null;

    const maxPos = existing.reduce((acc, row) => Math.max(acc, row.position), -1);
    const nextPosition = Math.min(maxPos + 1, 10000);

    let inserted: FieldRow;
    try {
      inserted = (await ctx.trx
        .insertInto('ludy_projects.project_custom_field')
        .values({
          org_id: ctx.orgId,
          project_id: project.id,
          key,
          name,
          field_type: input.fieldType,
          options: options === null ? null : JSON.stringify(options),
          show_on_card: input.showOnCard ?? false,
          show_in_portal: input.showInPortal ?? false,
          position: nextPosition,
          archived_at: null,
          created_by: uid,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning([
          'id',
          'project_id',
          'key',
          'name',
          'field_type',
          'options',
          'show_on_card',
          'show_in_portal',
          'position',
          'archived_at',
          'created_at',
          'updated_at',
        ])
        .executeTakeFirstOrThrow()) as FieldRow;
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new DomainError('CUSTOM_FIELD_NAME_TAKEN', 409, 'Tên hoặc mã trường tùy chỉnh đã tồn tại trong dự án');
      }
      throw error;
    }

    const field = toFieldView(inserted);
    ctx.audit({
      projectId: project.id,
      fieldId: field.id,
      key: field.key,
      fieldType: field.fieldType,
      name: auditValue(PROJECT_CUSTOM_FIELD, 'name', field.name),
    });
    await ctx.activity('projects.project', project.id, 'projects.custom_field.created', `Tạo trường tùy chỉnh (${field.fieldType})`);

    return { field };
  },
});

export const projectCustomFieldUpdate = defineCommand({
  name: 'projects.custom_field.update',
  input: zProjectCustomFieldUpdateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_custom_field', [
      'name',
      'options',
      'show_on_card',
      'show_in_portal',
      'position',
      'archived_at',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectCustomFieldMutateResult> => {
    const uid = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);
    assertCanManage(ctx, project, uid);

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_custom_field')
      .select([
        'id',
        'project_id',
        'key',
        'name',
        'field_type',
        'options',
        'show_on_card',
        'show_in_portal',
        'position',
        'archived_at',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.fieldId)
      .forUpdate()
      .executeTakeFirst()) as FieldRow | undefined;

    if (!existing) throw fieldNotFound();

    const isUnarchiving = input.unarchive === true && existing.archived_at !== null;
    if (existing.archived_at !== null && !isUnarchiving) {
      throw fieldArchived();
    }

    const activePeers = await ctx.trx
      .selectFrom('ludy_projects.project_custom_field')
      .select(['id', 'key', 'name'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('archived_at', 'is', null)
      .where('id', '<>', existing.id)
      .execute();

    if (isUnarchiving) {
      if (activePeers.length >= PROJECT_CUSTOM_FIELDS_MAX) {
        throw new DomainError(
          'PROJECT_CUSTOM_FIELDS_MAX',
          409,
          `Mỗi dự án chỉ có tối đa ${PROJECT_CUSTOM_FIELDS_MAX} trường tùy chỉnh đang hoạt động`,
        );
      }
      if (activePeers.some((p) => p.key.toLowerCase() === existing.key.toLowerCase())) {
        throw new DomainError('CUSTOM_FIELD_KEY_TAKEN', 409, 'Đã có trường đang hoạt động dùng cùng mã này');
      }
    }

    const nextName = input.name !== undefined ? input.name.trim() : existing.name;
    if (activePeers.some((p) => p.name.toLowerCase() === nextName.toLowerCase())) {
      throw new DomainError('CUSTOM_FIELD_NAME_TAKEN', 409, 'Dự án đã có trường tùy chỉnh cùng tên');
    }

    let nextOptions = existing.options;
    if (input.options !== undefined) {
      if (existing.field_type !== 'select' && existing.field_type !== 'multi_select') {
        throw invalidValue('Chỉ trường chọn mới hỗ trợ cấu hình danh sách lựa chọn');
      }
      nextOptions = JSON.stringify(validateNormalizedOptions(input.options));
    }

    const patch: {
      name: string;
      options: string | null;
      show_on_card: boolean;
      show_in_portal: boolean;
      position: number;
      archived_at: Date | null;
      updated_at: Date;
    } = {
      name: nextName,
      options:
        nextOptions === null || nextOptions === undefined
          ? null
          : typeof nextOptions === 'string'
            ? nextOptions
            : JSON.stringify(nextOptions),
      show_on_card: input.showOnCard ?? existing.show_on_card,
      show_in_portal: input.showInPortal ?? existing.show_in_portal,
      position: input.position ?? existing.position,
      archived_at: isUnarchiving ? null : existing.archived_at === null ? null : new Date(existing.archived_at),
      updated_at: ctx.now,
    };

    let updated: FieldRow;
    try {
      updated = (await ctx.trx
        .updateTable('ludy_projects.project_custom_field')
        .set(patch)
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('id', '=', existing.id)
        .returning([
          'id',
          'project_id',
          'key',
          'name',
          'field_type',
          'options',
          'show_on_card',
          'show_in_portal',
          'position',
          'archived_at',
          'created_at',
          'updated_at',
        ])
        .executeTakeFirstOrThrow()) as FieldRow;
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new DomainError('CUSTOM_FIELD_NAME_TAKEN', 409, 'Tên trường tùy chỉnh đã tồn tại trong dự án');
      }
      throw error;
    }

    const field = toFieldView(updated);
    ctx.audit({
      projectId: project.id,
      fieldId: field.id,
      key: field.key,
      name: auditValue(PROJECT_CUSTOM_FIELD, 'name', field.name),
    });
    await ctx.activity('projects.project', project.id, 'projects.custom_field.updated', `Cập nhật trường tùy chỉnh (${field.key})`);

    return { field };
  },
});

export const projectCustomFieldArchive = defineCommand({
  name: 'projects.custom_field.archive',
  input: zProjectCustomFieldArchiveInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [tableWrite(TABLES, 'ludy_projects', 'project_custom_field', ['archived_at', 'updated_at'])],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectCustomFieldArchiveResult> => {
    const uid = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);
    assertCanManage(ctx, project, uid);

    const existing = (await ctx.trx
      .selectFrom('ludy_projects.project_custom_field')
      .select([
        'id',
        'project_id',
        'key',
        'name',
        'field_type',
        'options',
        'show_on_card',
        'show_in_portal',
        'position',
        'archived_at',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.fieldId)
      .forUpdate()
      .executeTakeFirst()) as FieldRow | undefined;

    if (!existing) throw fieldNotFound();

    if (existing.archived_at !== null) {
      return { projectId: project.id, fieldId: existing.id, field: toFieldView(existing) };
    }

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_custom_field')
      .set({ archived_at: ctx.now, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', existing.id)
      .returning([
        'id',
        'project_id',
        'key',
        'name',
        'field_type',
        'options',
        'show_on_card',
        'show_in_portal',
        'position',
        'archived_at',
        'created_at',
        'updated_at',
      ])
      .executeTakeFirstOrThrow()) as FieldRow;

    const field = toFieldView(updated);
    ctx.audit({
      projectId: project.id,
      fieldId: field.id,
      key: field.key,
    });
    await ctx.activity('projects.project', project.id, 'projects.custom_field.archived', `Lưu trữ trường tùy chỉnh (${field.key})`);

    return { projectId: project.id, fieldId: field.id, field };
  },
});

export const projectTaskSetCustomField = defineCommand({
  name: 'projects.task.set_custom_field',
  input: zProjectTaskSetCustomFieldInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_task_field_value', [
      'org_id',
      'project_id',
      'task_id',
      'field_id',
      'text_value',
      'numeric_value',
      'currency_code',
      'date_value',
      'bool_value',
      'option_keys',
      'created_at',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectTaskSetCustomFieldResult> => {
    userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertNotArchived(project);

    const { rows: lockedTasks } = await sql<{
      id: string;
      checkout_run_id: string | null;
      lock_expires_at: Date | string | null;
    }>`
      SELECT t.id,
             t.checkout_run_id,
             t.lock_expires_at
        FROM ludy_kernel.task t
        JOIN ludy_projects.project_task pt
          ON pt.org_id = t.org_id
         AND pt.task_id = t.id
       WHERE t.org_id = ${ctx.orgId}::uuid
         AND pt.project_id = ${project.id}::uuid
         AND t.id = ${input.taskId}::uuid
       FOR UPDATE OF t, pt`.execute(ctx.trx);

    const task = lockedTasks[0];
    if (!task) throw taskNotFound();
    assertTaskNotCheckedOut(task, ctx.now);

    const fieldRow = (await ctx.trx
      .selectFrom('ludy_projects.project_custom_field')
      .select([
        'id',
        'project_id',
        'key',
        'name',
        'field_type',
        'options',
        'show_on_card',
        'show_in_portal',
        'position',
        'archived_at',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.fieldId)
      .forShare()
      .executeTakeFirst()) as FieldRow | undefined;

    if (!fieldRow) throw fieldNotFound();
    if (fieldRow.archived_at !== null) throw fieldArchived();

    const field = toFieldView(fieldRow);
    const normalized = validateAndNormalizeCustomFieldWrite(field, input.value);
    const existingRow = (await ctx.trx
      .selectFrom('ludy_projects.project_task_field_value')
      .select([
        'task_id',
        'field_id',
        'text_value',
        'numeric_value',
        'currency_code',
        'date_value',
        'bool_value',
        'option_keys',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('task_id', '=', task.id)
      .where('field_id', '=', field.id)
      .executeTakeFirst()) as ExistingTaskFieldValueRow | undefined;

    const changed = !customFieldRowMatchesNormalized(existingRow, normalized);
    if (changed) {
      await upsertOrDeleteTaskFieldValue(ctx, project.id, [task.id], field.id, normalized);
    }

    const nextValue: ProjectTaskCustomFieldValue | null =
      normalized === null
        ? null
        : {
            fieldId: field.id,
            key: field.key,
            name: field.name,
            fieldType: field.fieldType,
            showOnCard: field.showOnCard,
            showInPortal: field.showInPortal,
            textValue: normalized.textValue,
            numericValue: normalized.numericValue,
            currencyCode: normalized.currencyCode,
            dateValue: normalized.dateValue,
            boolValue: normalized.boolValue,
            optionKeys: normalized.optionKeys,
          };

    const cleared = normalized === null;
    const textValue = normalized?.textValue ?? null;
    ctx.audit({
      projectId: project.id,
      taskId: task.id,
      fieldId: field.id,
      key: field.key,
      cleared,
      text: auditValue(PROJECT_TASK_FIELD_VALUE, 'text_value', textValue),
    });
    await ctx.activity('projects.project', project.id, 'projects.task.custom_field_updated', `Cập nhật trường "${field.key}"`);
    if (changed) {
      await ctx.emit('projects.task.custom_field_updated', {
        projectId: project.id,
        taskId: task.id,
        fieldId: field.id,
      });
    }

    return {
      projectId: project.id,
      taskId: task.id,
      fieldId: field.id,
      value: nextValue,
    };
  },
});

export const projectCustomFieldReorder = defineCommand({
  name: 'projects.custom_field.reorder',
  input: zProjectCustomFieldReorderInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [tableWrite(TABLES, 'ludy_projects', 'project_custom_field', ['position', 'updated_at'])],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectCustomFieldReorderResult> => {
    const uid = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, true);
    assertNotArchived(project);
    assertCanManage(ctx, project, uid);

    const rows = await ctx.trx
      .selectFrom('ludy_projects.project_custom_field')
      .select(['id', 'position', 'archived_at', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .orderBy('id', 'asc')
      .forUpdate()
      .execute();

    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const fieldId of input.fieldIds) {
      const existing = byId.get(fieldId);
      if (!existing) throw fieldNotFound();
      if (existing.archived_at !== null) throw fieldArchived();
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
      UPDATE ludy_projects.project_custom_field AS f
         SET position = ord.pos,
             updated_at = ${ctx.now}
        FROM unnest(${orderedIds}::uuid[], ${orderedPositions}::int[]) AS ord(id, pos)
       WHERE f.org_id = ${ctx.orgId}::uuid
         AND f.project_id = ${project.id}::uuid
         AND f.id = ord.id`.execute(ctx.trx);

    const fields = await loadProjectCustomFields(ctx.trx, ctx.orgId, project.id, false);
    ctx.audit({
      projectId: project.id,
      count: input.fieldIds.length,
    });
    await ctx.activity('projects.project', project.id, 'projects.custom_field.reordered', 'Sắp xếp lại thứ tự trường tùy chỉnh');

    return { projectId: project.id, fields };
  },
});

export interface ProjectCustomFieldAiSchemaSource {
  projectId: string;
  projectName: string;
  projectDescription: string | null;
  existingFields: Array<{
    key: string;
    name: string;
    fieldType: ProjectCustomFieldType;
  }>;
  remainingCapacity: number;
  recentTaskTitles: string[];
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

export interface ProjectCustomFieldAiFillSource {
  projectId: string;
  projectName: string;
  taskId: string;
  taskTitle: string;
  taskDescription: string | null;
  recentComments: Array<{
    body: string;
    tainted: boolean;
  }>;
  emptyFields: Array<{
    id: string;
    key: string;
    name: string;
    fieldType: ProjectCustomFieldType;
    options: ProjectCustomFieldOption[] | null;
  }>;
  todayVn: string;
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

const AI_SCHEMA_RECENT_TASKS_LIMIT = 12;
const AI_FILL_RECENT_COMMENTS_LIMIT = 5;
const AI_SOURCE_TEXT_CAP = 1200;

function trimSourceText(raw: string | null | undefined, max = AI_SOURCE_TEXT_CAP): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.length <= max ? trimmed : trimmed.slice(0, max);
}

export const projectCustomFieldAiSchemaSource = defineQuery({
  name: 'projects.custom_field.ai_schema_source',
  input: zProjectCustomFieldAiSchemaSourceInput,
  access: WRITERS,
  handler: async (ctx, input): Promise<ProjectCustomFieldAiSchemaSource> => {
    const uid = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId);
    assertNotArchived(project);
    assertCanManage(ctx, project, uid);

    const [activeFields, taskRowsRes, aiMeta] = await Promise.all([
      loadProjectCustomFields(ctx.trx, ctx.orgId, project.id, false),
      sql<{ title: string }>`
        SELECT t.title
          FROM ludy_kernel.task t
          JOIN ludy_projects.project_task pt
            ON pt.org_id = t.org_id
           AND pt.task_id = t.id
         WHERE t.org_id = ${ctx.orgId}::uuid
           AND pt.project_id = ${project.id}::uuid
         ORDER BY t.created_at DESC, t.id DESC
         LIMIT ${AI_SCHEMA_RECENT_TASKS_LIMIT}`.execute(ctx.trx),
      loadProjectsAiMeta(ctx.trx, ctx.orgId),
    ]);

    return {
      projectId: project.id,
      projectName: project.name,
      projectDescription: trimSourceText(project.description),
      existingFields: activeFields.map((f) => ({
        key: f.key,
        name: f.name,
        fieldType: f.fieldType,
      })),
      remainingCapacity: Math.max(0, PROJECT_CUSTOM_FIELDS_MAX - activeFields.length),
      recentTaskTitles: taskRowsRes.rows
        .map((r) => trimSourceText(r.title, 200))
        .filter((t): t is string => t !== null),
      aiStopped: aiMeta.aiStopped,
      aiBudgetSpent: aiMeta.aiBudgetSpent,
    };
  },
});

export const projectCustomFieldAiFillSource = defineQuery({
  name: 'projects.custom_field.ai_fill_source',
  input: zProjectCustomFieldAiFillSourceInput,
  access: WRITERS,
  handler: async (ctx, input): Promise<ProjectCustomFieldAiFillSource> => {
    userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId);
    assertNotArchived(project);

    const { rows: taskRows } = await sql<{
      id: string;
      title: string;
      description: string | null;
    }>`
      SELECT t.id,
             t.title,
             t.description
        FROM ludy_kernel.task t
        JOIN ludy_projects.project_task pt
          ON pt.org_id = t.org_id
         AND pt.task_id = t.id
       WHERE t.org_id = ${ctx.orgId}::uuid
         AND pt.project_id = ${project.id}::uuid
         AND t.id = ${input.taskId}::uuid
       LIMIT 1`.execute(ctx.trx);

    const task = taskRows[0];
    if (!task) throw taskNotFound();

    const [commentRowsRes, activeFields, valuesMap, aiMeta] = await Promise.all([
      sql<{ body: string; tainted: boolean }>`
        SELECT body, tainted
          FROM ludy_kernel.task_comment
         WHERE org_id = ${ctx.orgId}::uuid
           AND task_id = ${task.id}::uuid
         ORDER BY created_at DESC, id DESC
         LIMIT ${AI_FILL_RECENT_COMMENTS_LIMIT}`.execute(ctx.trx),
      loadProjectCustomFields(ctx.trx, ctx.orgId, project.id, false),
      loadTaskCustomFieldValuesMap(ctx.trx, ctx.orgId, project.id, [task.id]),
      loadProjectsAiMeta(ctx.trx, ctx.orgId),
    ]);

    const filledIds = new Set((valuesMap.get(task.id) ?? []).map((v) => v.fieldId));
    const emptyFields = activeFields
      .filter((f) => !filledIds.has(f.id))
      .map((f) => ({
        id: f.id,
        key: f.key,
        name: f.name,
        fieldType: f.fieldType,
        options: f.options,
      }));

    return {
      projectId: project.id,
      projectName: project.name,
      taskId: task.id,
      taskTitle: trimSourceText(task.title, 240) ?? '',
      taskDescription: trimSourceText(task.description),
      recentComments: commentRowsRes.rows
        .map((r) => ({ body: trimSourceText(r.body, 400) ?? '', tainted: r.tainted }))
        .filter((c) => c.body.length > 0),
      emptyFields,
      todayVn: aiMeta.todayVn,
      aiStopped: aiMeta.aiStopped,
      aiBudgetSpent: aiMeta.aiBudgetSpent,
    };
  },
});

export const projectCustomFieldCommands = [
  projectCustomFieldCreate,
  projectCustomFieldUpdate,
  projectCustomFieldArchive,
  projectCustomFieldReorder,
  projectTaskSetCustomField,
];

export const projectCustomFieldQueries = [
  projectCustomFieldList,
  projectCustomFieldAiSchemaSource,
  projectCustomFieldAiFillSource,
];
