// SPDX-License-Identifier: AGPL-3.0-only
// CRM custom fields for Contacts, Companies, and Deals (issue #12122, Wave D2):
//   - Owner/admin definition management (up to 25 active fields per org + entity_type, explicit PDPL data_class).
//   - Typed per-entity values with provenance tracking (source: 'human' | 'ai_accepted', human_verified_at)
//     protecting human-verified values from silent AI overwrites.
//   - Dynamic Saved View filter resolver (`cf:<uuid>`), batch loader for CSV export, CSV import helper,
//     short read-only suggest source for Dy, and PDPL-gated MCP read query (`crm.mcp.custom_fields`).
import { sql, type Expression, type SqlBool } from 'kysely';
import { z } from 'zod';
import {
  CRM_CUSTOM_FIELD_DECIMAL_RE,
  CRM_CUSTOM_FIELD_MAX_ACTIVE,
  customFieldFilterId,
  isCalendarDate,
  parseCustomFieldCsvCell,
  plainLine,
  slugifyCustomFieldKey,
  validateCustomFieldValue,
  zCrmCustomFieldArchive,
  zCrmCustomFieldCreate,
  zCrmCustomFieldList,
  zCrmCustomFieldOption,
  zCrmCustomFieldSetValues,
  zCrmCustomFieldSuggestInput,
  zCrmCustomFieldUpdate,
  zCrmCustomFieldValuesBatch,
  zCrmCustomFieldValuesGet,
  zCrmMcpCustomFieldsInput,
  type CrmCustomFieldDataClass,
  type CrmCustomFieldDefinition,
  type CrmCustomFieldEntityType,
  type CrmCustomFieldOption,
  type CrmCustomFieldRejectedCell,
  type CrmCustomFieldScalarValue,
  type CrmCustomFieldSuggestSourceKind,
  type CrmCustomFieldType,
  type CrmCustomFieldValueRecord,
  type CrmCustomFieldValueSource,
  type CrmCustomFieldValuesBatchOutput,
  type CrmCustomFieldValuesGetOutput,
} from '@ludy/kernel-contract';
import type { FieldCondition } from '@ludy/kernel';
import type { MemberRole } from '@ludy/db';
import { DomainError, defineCommand, defineQuery, requireMcpGrant, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const ADMINS: readonly MemberRole[] = ['owner', 'admin'];

const LIKE_ESCAPE = (s: string) => `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

interface DefRow {
  id: string;
  entity_type: CrmCustomFieldEntityType;
  key: string;
  name: string;
  field_type: CrmCustomFieldType;
  data_class: CrmCustomFieldDataClass;
  options: unknown;
  position: number;
  archived_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

interface ValueRow {
  field_id: string;
  entity_type: CrmCustomFieldEntityType;
  entity_id: string;
  text_value: string | null;
  numeric_value: string | null;
  date_value: Date | string | null;
  bool_value: boolean | null;
  option_key: string | null;
  source: CrmCustomFieldValueSource;
  human_verified_at: Date | null;
  updated_at: Date;
}

function userOf(actor: QueryContext['actor']): string {
  if (actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
  return actor.userId;
}

function parseOptions(raw: unknown): CrmCustomFieldOption[] | null {
  if (raw === null || raw === undefined) return null;
  const parsed = z.array(zCrmCustomFieldOption).safeParse(raw);
  return parsed.success ? parsed.data : null;
}

function toDefinition(row: DefRow): CrmCustomFieldDefinition {
  return {
    id: row.id,
    entityType: row.entity_type,
    key: row.key,
    name: row.name,
    fieldType: row.field_type,
    dataClass: row.data_class,
    options: row.field_type === 'select' ? parseOptions(row.options) : null,
    position: row.position,
    archivedAt: row.archived_at ? row.archived_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

// Formats a Postgres numeric(20,4) text string cleanly without JS float conversion.
export function formatNumericColumn(raw: string, fieldType: 'number' | 'decimal'): string {
  const trimmed = raw.trim();
  if (!trimmed.includes('.')) return trimmed;
  if (fieldType === 'number') return trimmed.split('.')[0] ?? trimmed;
  const stripped = trimmed.replace(/0+$/, '').replace(/\.$/, '');
  return stripped === '-0' || stripped === '' ? '0' : stripped;
}

function formatDateColumn(raw: Date | string): string {
  if (typeof raw === 'string') return raw.slice(0, 10);
  return raw.toISOString().slice(0, 10);
}

function extractScalarValue(fieldType: CrmCustomFieldType, row: ValueRow): CrmCustomFieldScalarValue {
  switch (fieldType) {
    case 'text':
      return row.text_value;
    case 'number':
      return row.numeric_value === null ? null : formatNumericColumn(row.numeric_value, 'number');
    case 'decimal':
      return row.numeric_value === null ? null : formatNumericColumn(row.numeric_value, 'decimal');
    case 'date':
      return row.date_value === null ? null : formatDateColumn(row.date_value);
    case 'boolean':
      return row.bool_value;
    case 'select':
      return row.option_key;
  }
}

async function lockEntityTypeSlot(ctx: CommandContext, entityType: CrmCustomFieldEntityType): Promise<void> {
  await sql`
    SELECT pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtextextended(${`ludy_crm.custom_field_definition:${ctx.orgId}:${entityType}`}, 0)
    )`.execute(ctx.trx);
}

async function assertEntityExists(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  entityType: CrmCustomFieldEntityType,
  entityId: string,
  lockForShare = false,
): Promise<{ id: string; label: string; partyId: string | null }> {
  if (entityType === 'deal') {
    let dealQ = ctx.trx
      .selectFrom('ludy_crm.deal')
      .select(['id', 'title', 'party_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', entityId);
    if (lockForShare) dealQ = dealQ.forShare();
    const deal = await dealQ.executeTakeFirst();
    if (!deal) throw new DomainError('DEAL_NOT_FOUND', 404, 'Không tìm thấy cơ hội này');
    if (deal.party_id !== null && lockForShare) {
      const linkedParty = await ctx.trx
        .selectFrom('ludy_kernel.party')
        .select(['id', 'erased_at'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', deal.party_id)
        .forShare()
        .executeTakeFirst();
      if (linkedParty && linkedParty.erased_at !== null) {
        throw new DomainError(
          'PARTY_ERASED',
          409,
          'Khách hàng gắn với cơ hội này đã bị xóa dữ liệu cá nhân',
        );
      }
    }
    return { id: deal.id, label: deal.title, partyId: deal.party_id };
  }
  const expectedKind = entityType === 'company' ? 'organization' : 'person';
  let partyQ = ctx.trx
    .selectFrom('ludy_kernel.party')
    .select(['id', 'kind', 'name', 'duplicate_of', 'erased_at'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', entityId);
  if (lockForShare) partyQ = partyQ.forShare();
  const party = await partyQ.executeTakeFirst();
  if (!party || party.duplicate_of !== null || party.erased_at !== null || party.kind !== expectedKind) {
    throw new DomainError(
      'PARTY_NOT_FOUND',
      404,
      entityType === 'company' ? 'Không tìm thấy công ty này' : 'Không tìm thấy liên hệ này',
    );
  }
  return { id: party.id, label: party.name, partyId: party.id };
}

async function loadDefinitions(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  entityType?: CrmCustomFieldEntityType,
  includeArchived = false,
): Promise<CrmCustomFieldDefinition[]> {
  let q = ctx.trx
    .selectFrom('ludy_crm.custom_field_definition')
    .select([
      'id',
      'entity_type',
      'key',
      'name',
      'field_type',
      'data_class',
      'options',
      'position',
      'archived_at',
      'created_at',
      'updated_at',
    ])
    .where('org_id', '=', ctx.orgId);
  if (entityType) q = q.where('entity_type', '=', entityType);
  if (!includeArchived) q = q.where('archived_at', 'is', null);
  const rows = await q.orderBy('entity_type', 'asc').orderBy('position', 'asc').orderBy('id', 'asc').execute();
  return rows.map((r) => toDefinition(r as DefRow));
}

async function loadEntityValues(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  entityType: CrmCustomFieldEntityType,
  entityId: string,
): Promise<CrmCustomFieldValuesGetOutput> {
  const definitions = await loadDefinitions(ctx, entityType, false);
  if (definitions.length === 0) return { definitions: [], values: [] };
  const defById = new Map(definitions.map((d) => [d.id, d]));
  const rows = await ctx.trx
    .selectFrom('ludy_crm.custom_field_value')
    .select([
      'field_id',
      'entity_type',
      'entity_id',
      'text_value',
      'numeric_value',
      'date_value',
      'bool_value',
      'option_key',
      'source',
      'human_verified_at',
      'updated_at',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('entity_type', '=', entityType)
    .where('entity_id', '=', entityId)
    .where('field_id', 'in', definitions.map((d) => d.id))
    .execute();

  const values: CrmCustomFieldValueRecord[] = [];
  for (const r of rows) {
    const def = defById.get(r.field_id);
    if (!def) continue;
    values.push({
      fieldId: def.id,
      fieldKey: def.key,
      fieldName: def.name,
      fieldType: def.fieldType,
      dataClass: def.dataClass,
      value: extractScalarValue(def.fieldType, r as ValueRow),
      source: r.source,
      humanVerifiedAt: r.human_verified_at ? r.human_verified_at.toISOString() : null,
      updatedAt: r.updated_at.toISOString(),
    });
  }
  return { definitions, values };
}

// ============================================================================
// Commands
// ============================================================================

export const crmCustomFieldCreate = defineCommand({
  name: 'crm.custom_field.create',
  input: zCrmCustomFieldCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  handler: async (ctx, input): Promise<CrmCustomFieldDefinition> => {
    const userId = userOf(ctx.actor);
    await lockEntityTypeSlot(ctx, input.entityType);

    const existing = await ctx.trx
      .selectFrom('ludy_crm.custom_field_definition')
      .select(['key', 'position'])
      .where('org_id', '=', ctx.orgId)
      .where('entity_type', '=', input.entityType)
      .where('archived_at', 'is', null)
      .execute();

    if (existing.length >= CRM_CUSTOM_FIELD_MAX_ACTIVE) {
      throw new DomainError(
        'CUSTOM_FIELD_LIMIT_REACHED',
        409,
        `Mỗi loại bản ghi CRM chỉ hỗ trợ tối đa ${CRM_CUSTOM_FIELD_MAX_ACTIVE} trường tùy chỉnh đang hoạt động`,
      );
    }

    const activeKeys = new Set(existing.map((r) => r.key));
    let key = input.key ?? slugifyCustomFieldKey(input.name);
    if (input.key) {
      if (activeKeys.has(key)) {
        throw new DomainError('CUSTOM_FIELD_KEY_EXISTS', 409, 'Mã trường tùy chỉnh này đã tồn tại');
      }
    } else if (activeKeys.has(key)) {
      const base = key.slice(0, 35);
      let suffix = 2;
      while (activeKeys.has(`${base}_${suffix}`)) suffix += 1;
      key = `${base}_${suffix}`;
    }

    const maxPos = existing.reduce((acc, r) => (r.position > acc ? r.position : acc), 0);
    const position = input.position ?? Math.min(maxPos + 1, 1000);
    const optionsJson = input.fieldType === 'select' && input.options ? JSON.stringify(input.options) : null;

    const inserted = await ctx.trx
      .insertInto('ludy_crm.custom_field_definition')
      .values({
        org_id: ctx.orgId,
        entity_type: input.entityType,
        key,
        name: input.name,
        field_type: input.fieldType,
        data_class: input.dataClass,
        options: optionsJson,
        position,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning([
        'id',
        'entity_type',
        'key',
        'name',
        'field_type',
        'data_class',
        'options',
        'position',
        'archived_at',
        'created_at',
        'updated_at',
      ])
      .executeTakeFirstOrThrow();

    // Zero PII in audit: store structural metadata only (never free-text name or option labels).
    ctx.audit({
      fieldId: inserted.id,
      entityType: input.entityType,
      key,
      fieldType: input.fieldType,
      dataClass: input.dataClass,
    });
    return toDefinition(inserted as DefRow);
  },
});

export const crmCustomFieldUpdate = defineCommand({
  name: 'crm.custom_field.update',
  input: zCrmCustomFieldUpdate,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  target: (input) => ({ type: 'crm.custom_field', id: input.id }),
  handler: async (ctx, input): Promise<CrmCustomFieldDefinition> => {
    userOf(ctx.actor);
    const current = await ctx.trx
      .selectFrom('ludy_crm.custom_field_definition')
      .select([
        'id',
        'entity_type',
        'key',
        'name',
        'field_type',
        'data_class',
        'options',
        'position',
        'archived_at',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();

    if (!current) throw new DomainError('CUSTOM_FIELD_NOT_FOUND', 404, 'Không tìm thấy trường tùy chỉnh này');
    if (input.options !== undefined && current.field_type !== 'select') {
      throw new DomainError('VALIDATION', 422, 'Chỉ trường dạng chọn một mới có danh sách lựa chọn', {
        issues: [{ path: 'options', code: 'options_only_for_select' }],
      });
    }

    const updatedFields: string[] = [];
    const patch: {
      name?: string;
      data_class?: CrmCustomFieldDataClass;
      options?: string | null;
      position?: number;
      updated_at: Date;
    } = { updated_at: ctx.now };

    if (input.name !== undefined) {
      patch.name = input.name;
      updatedFields.push('name');
    }
    if (input.dataClass !== undefined) {
      patch.data_class = input.dataClass;
      updatedFields.push('data_class');
    }
    if (input.options !== undefined) {
      const nextKeys = new Set(input.options.map((o) => o.key));
      const prevOptions = parseOptions(current.options) ?? [];
      const removedKeys = prevOptions.map((o) => o.key).filter((k) => !nextKeys.has(k));
      if (removedKeys.length > 0) {
        const inUse = await ctx.trx
          .selectFrom('ludy_crm.custom_field_value')
          .select('option_key')
          .where('org_id', '=', ctx.orgId)
          .where('field_id', '=', input.id)
          .where('option_key', 'in', removedKeys)
          .limit(1)
          .executeTakeFirst();
        if (inUse) {
          throw new DomainError(
            'OPTION_IN_USE',
            409,
            'Không thể xóa lựa chọn đang được dùng trên các bản ghi hiện có',
            { optionKey: inUse.option_key },
          );
        }
      }
      patch.options = JSON.stringify(input.options);
      updatedFields.push('options');
    }
    if (input.position !== undefined) {
      patch.position = input.position;
      updatedFields.push('position');
    }

    const updated = await ctx.trx
      .updateTable('ludy_crm.custom_field_definition')
      .set(patch)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .returning([
        'id',
        'entity_type',
        'key',
        'name',
        'field_type',
        'data_class',
        'options',
        'position',
        'archived_at',
        'created_at',
        'updated_at',
      ])
      .executeTakeFirstOrThrow();

    ctx.audit({
      fieldId: updated.id,
      entityType: updated.entity_type,
      key: updated.key,
      dataClass: updated.data_class,
      updatedFields,
    });
    return toDefinition(updated as DefRow);
  },
});

export const crmCustomFieldArchive = defineCommand({
  name: 'crm.custom_field.archive',
  input: zCrmCustomFieldArchive,
  risk: 'R1',
  sideEffect: 'internal',
  access: ADMINS,
  target: (input) => ({ type: 'crm.custom_field', id: input.id }),
  handler: async (ctx, input): Promise<CrmCustomFieldDefinition> => {
    userOf(ctx.actor);
    const current = await ctx.trx
      .selectFrom('ludy_crm.custom_field_definition')
      .select(['id', 'entity_type', 'key', 'archived_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .forUpdate()
      .executeTakeFirst();

    if (!current) throw new DomainError('CUSTOM_FIELD_NOT_FOUND', 404, 'Không tìm thấy trường tùy chỉnh này');

    if (!input.archived && current.archived_at !== null) {
      await lockEntityTypeSlot(ctx, current.entity_type);
      const active = await ctx.trx
        .selectFrom('ludy_crm.custom_field_definition')
        .select(['id', 'key'])
        .where('org_id', '=', ctx.orgId)
        .where('entity_type', '=', current.entity_type)
        .where('archived_at', 'is', null)
        .execute();
      if (active.length >= CRM_CUSTOM_FIELD_MAX_ACTIVE) {
        throw new DomainError(
          'CUSTOM_FIELD_LIMIT_REACHED',
          409,
          `Mỗi loại bản ghi CRM chỉ hỗ trợ tối đa ${CRM_CUSTOM_FIELD_MAX_ACTIVE} trường tùy chỉnh đang hoạt động`,
        );
      }
      if (active.some((r) => r.key === current.key)) {
        throw new DomainError('CUSTOM_FIELD_KEY_EXISTS', 409, 'Đã có một trường đang hoạt động trùng mã này');
      }
    }

    const updated = await ctx.trx
      .updateTable('ludy_crm.custom_field_definition')
      .set({ archived_at: input.archived ? ctx.now : null, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.id)
      .returning([
        'id',
        'entity_type',
        'key',
        'name',
        'field_type',
        'data_class',
        'options',
        'position',
        'archived_at',
        'created_at',
        'updated_at',
      ])
      .executeTakeFirstOrThrow();

    ctx.audit({
      fieldId: updated.id,
      entityType: updated.entity_type,
      key: updated.key,
      archived: input.archived,
    });
    return toDefinition(updated as DefRow);
  },
});

export const crmCustomFieldSetValues = defineCommand({
  name: 'crm.custom_field.set_values',
  input: zCrmCustomFieldSetValues,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: input.entityType === 'deal' ? 'crm.deal' : 'kernel.party', id: input.entityId }),
  handler: async (ctx, input): Promise<CrmCustomFieldValuesGetOutput> => {
    const userId = userOf(ctx.actor);
    await assertEntityExists(ctx, input.entityType, input.entityId, true);

    const seenIds = new Set<string>();
    for (const item of input.values) {
      if (seenIds.has(item.fieldId)) {
        throw new DomainError('VALIDATION', 422, 'Danh sách giá trị trường tùy chỉnh có trường bị lặp', {
          issues: [{ path: 'values', code: 'duplicate_field_id', fieldId: item.fieldId }],
        });
      }
      seenIds.add(item.fieldId);
    }

    const fieldIds = [...seenIds];
    const defs = await ctx.trx
      .selectFrom('ludy_crm.custom_field_definition')
      .select([
        'id',
        'entity_type',
        'key',
        'name',
        'field_type',
        'data_class',
        'options',
        'position',
        'archived_at',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('entity_type', '=', input.entityType)
      .where('archived_at', 'is', null)
      .where('id', 'in', fieldIds)
      .orderBy('id', 'asc')
      .forShare()
      .execute();

    const defById = new Map(defs.map((d) => [d.id, toDefinition(d as DefRow)]));
    for (const fieldId of fieldIds) {
      if (!defById.has(fieldId)) {
        throw new DomainError('VALIDATION', 422, 'Trường tùy chỉnh không tồn tại hoặc đã lưu trữ', {
          issues: [{ path: 'values', code: 'unknown_or_archived_field', fieldId }],
        });
      }
    }

    // Serialize concurrent human and AI writes for the same entity (including when no value row exists yet).
    await sql`
      SELECT pg_catalog.pg_advisory_xact_lock(
        pg_catalog.hashtextextended(${`ludy_crm.custom_field_value:${ctx.orgId}:${input.entityType}:${input.entityId}`}, 0)
      )`.execute(ctx.trx);

    const existingRows = await ctx.trx
      .selectFrom('ludy_crm.custom_field_value')
      .select([
        'field_id',
        'entity_type',
        'entity_id',
        'text_value',
        'numeric_value',
        'date_value',
        'bool_value',
        'option_key',
        'source',
        'human_verified_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('entity_type', '=', input.entityType)
      .where('entity_id', '=', input.entityId)
      .where('field_id', 'in', fieldIds)
      .forUpdate()
      .execute();
    const existingByFieldId = new Map(existingRows.map((r) => [r.field_id, r as ValueRow]));

    const source: CrmCustomFieldValueSource = input.source ?? 'human';
    const toDelete: string[] = [];
    const toUpsert: Array<{
      org_id: string;
      field_id: string;
      entity_type: CrmCustomFieldEntityType;
      entity_id: string;
      party_id: string | null;
      deal_id: string | null;
      text_value: string | null;
      numeric_value: string | null;
      date_value: string | null;
      bool_value: boolean | null;
      option_key: string | null;
      source: CrmCustomFieldValueSource;
      human_verified_at: Date | null;
      updated_by: string;
      created_at: Date;
      updated_at: Date;
    }> = [];

    for (const item of input.values) {
      const def = defById.get(item.fieldId)!;
      const checked = validateCustomFieldValue(def, item.value);
      if (!checked.ok) {
        throw new DomainError('VALIDATION', 422, 'Giá trị trường tùy chỉnh không hợp lệ', {
          issues: [{ path: 'values', code: checked.code, fieldId: item.fieldId }],
        });
      }

      const prev = existingByFieldId.get(item.fieldId);
      const prevScalar = prev ? extractScalarValue(def.fieldType, prev) : null;
      const prevHumanVerified = prev?.human_verified_at !== null && prev?.human_verified_at !== undefined;

      // Provenance guard: AI-originated writes cannot silently overwrite a human-verified value,
      // and a same-value AI write must not strip existing human verification.
      if (source === 'ai_accepted' && prevHumanVerified && input.confirmOverwriteVerified !== true) {
        if (prevScalar !== checked.normalized) {
          throw new DomainError(
            'VERIFIED_VALUE_PROTECTED',
            409,
            'Không thể ghi đè giá trị đã được người xác nhận bằng đề xuất AI khi chưa có xác nhận ghi đè',
            { fieldId: item.fieldId },
          );
        }
        continue;
      }

      if (checked.normalized === null) {
        if (prev) toDelete.push(item.fieldId);
        continue;
      }

      const nextHumanVerifiedAt =
        source === 'human'
          ? ctx.now
          : input.confirmOverwriteVerified === true
            ? ctx.now
            : null;

      toUpsert.push({
        org_id: ctx.orgId,
        field_id: item.fieldId,
        entity_type: input.entityType,
        entity_id: input.entityId,
        party_id: input.entityType === 'deal' ? null : input.entityId,
        deal_id: input.entityType === 'deal' ? input.entityId : null,
        text_value: checked.value.textValue,
        numeric_value: checked.value.numericValue,
        date_value: checked.value.dateValue,
        bool_value: checked.value.boolValue,
        option_key: checked.value.optionKey,
        source,
        human_verified_at: nextHumanVerifiedAt,
        updated_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      });
    }

    if (toDelete.length > 0) {
      await ctx.trx
        .deleteFrom('ludy_crm.custom_field_value')
        .where('org_id', '=', ctx.orgId)
        .where('entity_type', '=', input.entityType)
        .where('entity_id', '=', input.entityId)
        .where('field_id', 'in', toDelete)
        .execute();
    }

    if (toUpsert.length > 0) {
      await ctx.trx
        .insertInto('ludy_crm.custom_field_value')
        .values(toUpsert)
        .onConflict((oc) =>
          oc.columns(['org_id', 'field_id', 'entity_type', 'entity_id']).doUpdateSet((eb) => ({
            text_value: eb.ref('excluded.text_value'),
            numeric_value: eb.ref('excluded.numeric_value'),
            date_value: eb.ref('excluded.date_value'),
            bool_value: eb.ref('excluded.bool_value'),
            option_key: eb.ref('excluded.option_key'),
            source: eb.ref('excluded.source'),
            human_verified_at: eb.ref('excluded.human_verified_at'),
            updated_by: eb.ref('excluded.updated_by'),
            updated_at: eb.ref('excluded.updated_at'),
          })),
        )
        .execute();
    }

    // Zero PII in audit: log entity reference, provenance, and field IDs only (never values).
    ctx.audit({
      entityType: input.entityType,
      entityId: input.entityId,
      source,
      updatedCount: toUpsert.length,
      clearedCount: toDelete.length,
      fieldIds,
    });

    return loadEntityValues(ctx, input.entityType, input.entityId);
  },
});

// ============================================================================
// Queries
// ============================================================================

export const crmCustomFieldList = defineQuery({
  name: 'crm.custom_field.list',
  input: zCrmCustomFieldList,
  access: ALL,
  handler: async (ctx, input): Promise<CrmCustomFieldDefinition[]> =>
    loadDefinitions(ctx, input.entityType, input.includeArchived === true),
});

export const crmCustomFieldValuesGet = defineQuery({
  name: 'crm.custom_field.values_get',
  input: zCrmCustomFieldValuesGet,
  access: ALL,
  handler: async (ctx, input): Promise<CrmCustomFieldValuesGetOutput> => {
    await assertEntityExists(ctx, input.entityType, input.entityId);
    return loadEntityValues(ctx, input.entityType, input.entityId);
  },
});

export const crmCustomFieldValuesBatch = defineQuery({
  name: 'crm.custom_field.values_batch',
  input: zCrmCustomFieldValuesBatch,
  access: ALL,
  handler: async (ctx, input): Promise<CrmCustomFieldValuesBatchOutput> => {
    const definitions = await loadDefinitions(ctx, input.entityType, false);
    if (definitions.length === 0 || input.entityIds.length === 0) {
      return { definitions, byEntityId: {} };
    }
    const uniqueIds = [...new Set(input.entityIds)];
    const defById = new Map(definitions.map((d) => [d.id, d]));
    const rows = await ctx.trx
      .selectFrom('ludy_crm.custom_field_value')
      .select([
        'field_id',
        'entity_type',
        'entity_id',
        'text_value',
        'numeric_value',
        'date_value',
        'bool_value',
        'option_key',
        'source',
        'human_verified_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('entity_type', '=', input.entityType)
      .where('entity_id', 'in', uniqueIds)
      .where('field_id', 'in', definitions.map((d) => d.id))
      .execute();

    const byEntityId: Record<string, Record<string, CrmCustomFieldScalarValue>> = {};
    for (const r of rows) {
      const def = defById.get(r.field_id);
      if (!def) continue;
      let map = byEntityId[r.entity_id];
      if (!map) {
        map = {};
        byEntityId[r.entity_id] = map;
      }
      map[r.field_id] = extractScalarValue(def.fieldType, r as ValueRow);
    }
    return { definitions, byEntityId };
  },
});

// ============================================================================
// Short read-only source query for Dy structured auto-fill suggestions
// ============================================================================

export interface CrmCustomFieldSuggestSnippet {
  sourceKind: CrmCustomFieldSuggestSourceKind;
  sourceId: string | null;
  occurredAt: string | null;
  text: string;
}

export interface CrmCustomFieldSuggestSource {
  entityType: CrmCustomFieldEntityType;
  entityId: string;
  entityLabel: string;
  aiBlocked: boolean;
  definitions: CrmCustomFieldDefinition[];
  values: CrmCustomFieldValueRecord[];
  snippets: CrmCustomFieldSuggestSnippet[];
}

export const crmCustomFieldSuggestSource = defineQuery({
  name: 'crm.custom_field.suggest_source',
  input: zCrmCustomFieldSuggestInput,
  access: EDITORS,
  handler: async (ctx, input): Promise<CrmCustomFieldSuggestSource> => {
    userOf(ctx.actor);
    const entity = await assertEntityExists(ctx, input.entityType, input.entityId);
    const { rows: gateRows } = await sql<{ blocked: boolean }>`
      SELECT (
        ludy_kernel.global_kill_switch_on('ai')
        OR EXISTS (
          SELECT 1 FROM ludy_kernel.kill_switch k
          WHERE k.org_id = ${ctx.orgId}::uuid
            AND k.released_at IS NULL
            AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'crm'))
        )
        OR NOT coalesce((SELECT cs.auto_draft FROM ludy_kernel.conversation_setting cs WHERE cs.org_id = ${ctx.orgId}::uuid), true)
      ) AS blocked`.execute(ctx.trx);
    const aiBlocked = gateRows[0]?.blocked === true;

    const { definitions, values } = await loadEntityValues(ctx, input.entityType, input.entityId);
    if (definitions.length === 0) {
      return {
        entityType: input.entityType,
        entityId: input.entityId,
        entityLabel: plainLine(entity.label, 120),
        aiBlocked,
        definitions: [],
        values: [],
        snippets: [],
      };
    }

    const snippets: CrmCustomFieldSuggestSnippet[] = [];

    // 1. Entity profile & notes summary
    if (entity.partyId) {
      const profile = await ctx.trx
        .selectFrom('ludy_crm.party_profile')
        .select(['id', 'lifecycle_stage', 'target_tier', 'target_notes', 'tags', 'updated_at'])
        .where('org_id', '=', ctx.orgId)
        .where('party_id', '=', entity.partyId)
        .executeTakeFirst();
      if (profile) {
        const parts: string[] = [];
        if (profile.target_notes) parts.push(plainLine(profile.target_notes, 400));
        if (profile.tags && profile.tags.length > 0) parts.push(`Tags: ${profile.tags.slice(0, 10).map((t) => plainLine(t, 40)).join(', ')}`);
        if (parts.length > 0) {
          snippets.push({
            sourceKind: 'profile',
            sourceId: profile.id,
            occurredAt: profile.updated_at.toISOString(),
            text: parts.join(' | '),
          });
        }
      }
    }

    // 2. Recent manual activity notes (calls, meetings, notes)
    const activityRows = await ctx.trx
      .selectFrom('ludy_crm.activity_log')
      .select(['id', 'title', 'summary', 'next_step_text', 'occurred_at'])
      .where('org_id', '=', ctx.orgId)
      .where('deleted_at', 'is', null)
      .where((eb) =>
        input.entityType === 'deal'
          ? eb.or([
              eb('deal_id', '=', input.entityId),
              ...(entity.partyId ? [eb('party_id', '=', entity.partyId)] : []),
            ])
          : eb('party_id', '=', input.entityId),
      )
      .orderBy('occurred_at', 'desc')
      .limit(10)
      .execute();
    for (const a of activityRows) {
      const text = [a.title, a.summary, a.next_step_text]
        .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        .map((s) => plainLine(s, 300))
        .join(' - ');
      if (text) {
        snippets.push({
          sourceKind: 'note',
          sourceId: a.id,
          occurredAt: a.occurred_at.toISOString(),
          text: text.slice(0, 500),
        });
      }
    }

    // 3. Verified company dossier facts (match dossiers attached directly to a deal as well as the linked party)
    if (input.entityType === 'deal' || entity.partyId) {
      let dossierQuery = ctx.trx
        .selectFrom('ludy_crm.company_dossier')
        .select(['id', 'public_verified', 'deck_claims', 'updated_at'])
        .where('org_id', '=', ctx.orgId);
      if (input.entityType === 'deal') {
        const partyId = entity.partyId;
        dossierQuery = dossierQuery.where((eb) =>
          partyId ? eb.or([eb('deal_id', '=', input.entityId), eb('party_id', '=', partyId)]) : eb('deal_id', '=', input.entityId),
        );
      } else {
        dossierQuery = dossierQuery.where('party_id', '=', entity.partyId!);
      }
      const dossiers = await dossierQuery.orderBy('updated_at', 'desc').limit(2).execute();
      for (const d of dossiers) {
        const claims: string[] = [];
        if (d.public_verified && typeof d.public_verified === 'object' && !Array.isArray(d.public_verified)) {
          const pv = d.public_verified as Record<string, unknown>;
          const mst = pv.mst && typeof pv.mst === 'object' ? (pv.mst as Record<string, unknown>) : null;
          if (mst) {
            const parts = [mst.legalName, mst.taxCode ? `MST ${String(mst.taxCode)}` : null, mst.address, mst.operatingStatus]
              .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
              .map((x) => plainLine(x, 120));
            if (parts.length > 0) claims.push(parts.join(', '));
          }
          const site = pv.website && typeof pv.website === 'object' ? (pv.website as Record<string, unknown>) : null;
          if (site) {
            const parts = [site.siteName, site.title, site.description]
              .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
              .map((x) => plainLine(x, 140));
            if (parts.length > 0) claims.push(parts.join(' - '));
          }
          if (Array.isArray(pv.mcpResearch)) {
            for (const item of pv.mcpResearch.slice(0, 4)) {
              if (item && typeof item === 'object') {
                const rec = item as Record<string, unknown>;
                const summary = typeof rec.summary === 'string' ? plainLine(rec.summary, 160) : '';
                if (summary) claims.push(summary);
              }
            }
          }
        }
        if (d.deck_claims && typeof d.deck_claims === 'object' && !Array.isArray(d.deck_claims)) {
          const dc = d.deck_claims as Record<string, unknown>;
          if (Array.isArray(dc.claims)) {
            for (const entry of dc.claims.slice(0, 6)) {
              if (entry && typeof entry === 'object') {
                const rec = entry as Record<string, unknown>;
                const txt = typeof rec.quote === 'string' ? rec.quote : typeof rec.text === 'string' ? rec.text : null;
                if (txt) claims.push(plainLine(txt, 180));
              }
            }
          }
        }
        if (claims.length > 0) {
          snippets.push({
            sourceKind: 'dossier',
            sourceId: d.id,
            occurredAt: d.updated_at.toISOString(),
            text: claims.join('; ').slice(0, 500),
          });
        }
      }
    }

    // 4. Recent conversation messages (read under RLS: verified party link only, skip hidden/removed messages)
    if (entity.partyId) {
      const { rows: msgs } = await sql<{ id: string; body: string; sent_at: Date | null; received_at: Date }>`
        SELECT m.id, m.body, m.sent_at, m.received_at
          FROM ludy_kernel.conversation_message m
          JOIN ludy_kernel.conversation c ON c.org_id = m.org_id AND c.id = m.conversation_id
         WHERE m.org_id = ${ctx.orgId}::uuid
           AND c.party_id = ${entity.partyId}::uuid
           AND c.party_linked_by = 'person'
           AND m.hidden_at IS NULL
           AND m.platform_removed_at IS NULL
           AND m.body IS NOT NULL
           AND pg_catalog.btrim(m.body) <> ''
         ORDER BY COALESCE(m.sent_at, m.received_at) DESC, m.id DESC
         LIMIT 12`.execute(ctx.trx);
      for (const m of msgs) {
        const text = plainLine(m.body, 360);
        if (text) {
          snippets.push({
            sourceKind: 'conversation',
            sourceId: m.id,
            occurredAt: (m.sent_at ?? m.received_at).toISOString(),
            text,
          });
        }
      }
    }

    return {
      entityType: input.entityType,
      entityId: input.entityId,
      entityLabel: plainLine(entity.label, 120),
      aiBlocked,
      definitions,
      values,
      snippets: snippets.slice(0, 20),
    };
  },
});

// ============================================================================
// MCP Read Query (PDPL-gated: data_class = 'pii' values are redacted!)
// ============================================================================

export interface McpCustomFieldDefinitionView {
  id: string;
  entityType: CrmCustomFieldEntityType;
  key: string;
  name: string;
  fieldType: CrmCustomFieldType;
  dataClass: CrmCustomFieldDataClass;
  options: Array<{ key: string; label: string }> | null;
}

export interface McpCustomFieldValueView {
  fieldId: string;
  fieldKey: string;
  fieldName: string;
  fieldType: CrmCustomFieldType;
  dataClass: CrmCustomFieldDataClass;
  value: CrmCustomFieldScalarValue;
  hasValue: boolean;
  redactedPii: boolean;
  source: CrmCustomFieldValueSource;
  humanVerified: boolean;
  tainted: true;
}

export interface McpCustomFieldsResult {
  definitions: McpCustomFieldDefinitionView[];
  values?: McpCustomFieldValueView[];
  tainted: true;
}

export const crmMcpCustomFields = defineQuery({
  name: 'crm.mcp.custom_fields',
  input: zCrmMcpCustomFieldsInput,
  access: ADMINS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpCustomFieldsResult> => {
    requireMcpGrant(ctx, { companyOnly: true, scope: 'ludy.read' });
    if (input.entityId && !input.entityType) {
      throw new DomainError('VALIDATION', 422, 'Cần chọn entityType khi truyền entityId', {
        issues: [{ path: 'entityType', code: 'entity_type_required' }],
      });
    }
    const defs = await loadDefinitions(ctx, input.entityType, false);
    const definitions: McpCustomFieldDefinitionView[] = defs.map((d) => ({
      id: d.id,
      entityType: d.entityType,
      key: d.key,
      name: plainLine(d.name, 60),
      fieldType: d.fieldType,
      dataClass: d.dataClass,
      options: d.options ? d.options.map((o) => ({ key: o.key, label: plainLine(o.label, 60) })) : null,
    }));

    if (!input.entityId || !input.entityType) {
      return { definitions, tainted: true };
    }

    await assertEntityExists(ctx, input.entityType, input.entityId);
    const { values: rawValues } = await loadEntityValues(ctx, input.entityType, input.entityId);
    const values: McpCustomFieldValueView[] = rawValues.map((v) => {
      const isPii = v.dataClass === 'pii';
      const hasValue = v.value !== null;
      return {
        fieldId: v.fieldId,
        fieldKey: v.fieldKey,
        fieldName: plainLine(v.fieldName, 60),
        fieldType: v.fieldType,
        dataClass: v.dataClass,
        // PDPL gate: never expose raw data_class = 'pii' custom field values over MCP reads.
        value: isPii ? null : typeof v.value === 'string' ? plainLine(v.value, 500) : v.value,
        hasValue,
        redactedPii: isPii && hasValue,
        source: v.source,
        humanVerified: v.humanVerifiedAt !== null,
        tainted: true,
      };
    });

    return { definitions, values, tainted: true };
  },
});

// ============================================================================
// Dynamic Saved View Filter Resolver (`cf:<uuid>`)
// ============================================================================

export function crmCustomFieldFilterResolver(
  scope: 'deal' | 'party',
  entityIdExpr: Expression<unknown>,
  orgIdExpr: Expression<unknown>,
  partyKindExpr?: Expression<unknown>,
): (field: string) => FieldCondition | undefined {
  return (field: string): FieldCondition | undefined => {
    const fieldId = customFieldFilterId(field);
    if (!fieldId) return undefined;

    const entityTypeMatch =
      scope === 'deal'
        ? sql<boolean>`cfv.entity_type = 'deal'`
        : sql<boolean>`cfv.entity_type = (CASE WHEN ${partyKindExpr ?? sql`'person'`} = 'organization' THEN 'company' ELSE 'contact' END)`;
    const defEntityTypeMatch =
      scope === 'deal'
        ? sql<boolean>`cfd.entity_type = 'deal'`
        : sql<boolean>`cfd.entity_type = (CASE WHEN ${partyKindExpr ?? sql`'person'`} = 'organization' THEN 'company' ELSE 'contact' END)`;

    return (op, value) => {
      const baseJoin = sql`
        SELECT 1
          FROM ludy_crm.custom_field_value cfv
          JOIN ludy_crm.custom_field_definition cfd
            ON cfd.org_id = cfv.org_id
           AND cfd.id = cfv.field_id
         WHERE cfv.org_id = ${orgIdExpr}
           AND cfv.field_id = ${fieldId}::uuid
           AND cfv.entity_id = ${entityIdExpr}
           AND ${entityTypeMatch}
           AND cfd.archived_at IS NULL`;

      if (op === 'is_empty') {
        return sql<boolean>`(EXISTS (
          SELECT 1
            FROM ludy_crm.custom_field_definition cfd
           WHERE cfd.org_id = ${orgIdExpr}
             AND cfd.id = ${fieldId}::uuid
             AND ${defEntityTypeMatch}
             AND cfd.archived_at IS NULL
        ) AND NOT EXISTS (${baseJoin}))`;
      }
      if (op === 'is_not_empty') {
        return sql<boolean>`EXISTS (${baseJoin})`;
      }
      if (op === 'contains') {
        const search = String(value);
        const folded = sql<boolean>`ludy_kernel.search_fold(cfv.text_value) LIKE '%' || ludy_kernel.search_fold(${search}) || '%'`;
        const raw = sql<boolean>`cfv.text_value ILIKE ${LIKE_ESCAPE(search)}`;
        return sql<boolean>`EXISTS (${baseJoin} AND cfv.text_value IS NOT NULL AND (CASE WHEN ludy_kernel.search_fold(${search}) = '' THEN (${raw}) ELSE (${folded}) END))`;
      }
      if (op === 'is') {
        if (typeof value === 'boolean') {
          return sql<boolean>`EXISTS (${baseJoin} AND cfv.bool_value = ${value})`;
        }
        const str = String(value);
        const numericLit = CRM_CUSTOM_FIELD_DECIMAL_RE.test(str) ? str : null;
        const dateLit = isCalendarDate(str) ? str : null;
        const checks: Expression<SqlBool>[] = [
          sql<boolean>`cfv.option_key = ${str}`,
          sql<boolean>`cfv.text_value = ${str}`,
        ];
        if (numericLit !== null) checks.push(sql<boolean>`cfv.numeric_value = ${numericLit}::numeric`);
        if (dateLit !== null) checks.push(sql<boolean>`cfv.date_value = ${dateLit}::date`);
        return sql<boolean>`EXISTS (${baseJoin} AND (${sql.join(checks, sql` OR `)}))`;
      }
      if (op === 'gte') {
        const str = String(value);
        if (!CRM_CUSTOM_FIELD_DECIMAL_RE.test(str)) return sql<boolean>`false`;
        return sql<boolean>`EXISTS (${baseJoin} AND cfv.numeric_value >= ${str}::numeric)`;
      }
      if (op === 'lte') {
        const str = String(value);
        if (!CRM_CUSTOM_FIELD_DECIMAL_RE.test(str)) return sql<boolean>`false`;
        return sql<boolean>`EXISTS (${baseJoin} AND cfv.numeric_value <= ${str}::numeric)`;
      }
      if (op === 'before') {
        const str = String(value);
        if (!isCalendarDate(str)) return sql<boolean>`false`;
        return sql<boolean>`EXISTS (${baseJoin} AND cfv.date_value < ${str}::date)`;
      }
      if (op === 'after') {
        const str = String(value);
        if (!isCalendarDate(str)) return sql<boolean>`false`;
        return sql<boolean>`EXISTS (${baseJoin} AND cfv.date_value > ${str}::date)`;
      }
      return sql<boolean>`false`;
    };
  };
}

// ============================================================================
// Bulk CSV Import Helper (zero N+1: 1 definition load + 1 batched insert)
// ============================================================================

export interface CsvCustomFieldRowAssignment {
  rowNo: number;
  entityType: CrmCustomFieldEntityType;
  entityId: string;
  cells: Record<string, string>;
  fillEmptyOnly: boolean;
}

export interface CsvCustomFieldApplyResult {
  written: number;
  updatedEntityIds: Set<string>;
  updatedRowNos: Set<number>;
  rejected: CrmCustomFieldRejectedCell[];
}

export async function applyCsvCustomFieldValues(
  ctx: CommandContext,
  userId: string,
  assignments: readonly CsvCustomFieldRowAssignment[],
): Promise<CsvCustomFieldApplyResult> {
  const updatedEntityIds = new Set<string>();
  const updatedRowNos = new Set<number>();
  const rejected: CrmCustomFieldRejectedCell[] = [];
  if (assignments.length === 0) return { written: 0, updatedEntityIds, updatedRowNos, rejected };
  const entityTypes = [...new Set(assignments.map((a) => a.entityType))];
  const defs = await ctx.trx
    .selectFrom('ludy_crm.custom_field_definition')
    .select([
      'id',
      'entity_type',
      'key',
      'name',
      'field_type',
      'data_class',
      'options',
      'position',
      'archived_at',
      'created_at',
      'updated_at',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('entity_type', 'in', entityTypes)
    .where('archived_at', 'is', null)
    .orderBy('id', 'asc')
    .forShare()
    .execute();

  const defByTypeAndId = new Map<string, CrmCustomFieldDefinition>();
  for (const r of defs) {
    const def = toDefinition(r as DefRow);
    defByTypeAndId.set(`${def.entityType}:${def.id}`, def);
  }

  type InsertRow = {
    org_id: string;
    field_id: string;
    entity_type: CrmCustomFieldEntityType;
    entity_id: string;
    party_id: string | null;
    deal_id: string | null;
    text_value: string | null;
    numeric_value: string | null;
    date_value: string | null;
    bool_value: boolean | null;
    option_key: string | null;
    source: CrmCustomFieldValueSource;
    human_verified_at: Date;
    updated_by: string;
    created_at: Date;
    updated_at: Date;
  };
  const fillEmptyByKey = new Map<string, InsertRow>();
  const fillEmptyRowNoByKey = new Map<string, number>();
  const upsertByKey = new Map<string, InsertRow>();
  const upsertRowNoByKey = new Map<string, number>();

  for (const item of assignments) {
    for (const [fieldId, rawCell] of Object.entries(item.cells)) {
      if (rawCell.trim().length === 0) continue;
      const def = defByTypeAndId.get(`${item.entityType}:${fieldId}`);
      if (!def) {
        rejected.push({ rowNo: item.rowNo, fieldId, code: 'unknown_or_mismatched_field' });
        continue;
      }
      const parsed = parseCustomFieldCsvCell(def, rawCell);
      if (!parsed.ok) {
        rejected.push({ rowNo: item.rowNo, fieldId, code: parsed.code });
        continue;
      }
      if (parsed.value === null) continue;
      const checked = validateCustomFieldValue(def, parsed.value);
      if (!checked.ok) {
        rejected.push({ rowNo: item.rowNo, fieldId, code: checked.code });
        continue;
      }
      if (checked.normalized === null) continue;
      const row: InsertRow = {
        org_id: ctx.orgId,
        field_id: def.id,
        entity_type: item.entityType,
        entity_id: item.entityId,
        party_id: item.entityType === 'deal' ? null : item.entityId,
        deal_id: item.entityType === 'deal' ? item.entityId : null,
        text_value: checked.value.textValue,
        numeric_value: checked.value.numericValue,
        date_value: checked.value.dateValue,
        bool_value: checked.value.boolValue,
        option_key: checked.value.optionKey,
        source: 'human' as const,
        human_verified_at: ctx.now,
        updated_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      };
      const rowKey = `${row.entity_type}:${row.entity_id}:${row.field_id}`;
      if (item.fillEmptyOnly) {
        if (!fillEmptyByKey.has(rowKey)) {
          fillEmptyByKey.set(rowKey, row);
          fillEmptyRowNoByKey.set(rowKey, item.rowNo);
        }
      } else {
        upsertByKey.set(rowKey, row);
        upsertRowNoByKey.set(rowKey, item.rowNo);
      }
    }
  }

  const upsertRows = [...upsertByKey.values()];
  const fillEmptyRows = [...fillEmptyByKey.values()];
  const CHUNK = 200;
  let written = 0;
  for (let i = 0; i < upsertRows.length; i += CHUNK) {
    const chunk = upsertRows.slice(i, i + CHUNK);
    await ctx.trx
      .insertInto('ludy_crm.custom_field_value')
      .values(chunk)
      .onConflict((oc) =>
        oc.columns(['org_id', 'field_id', 'entity_type', 'entity_id']).doUpdateSet((eb) => ({
          text_value: eb.ref('excluded.text_value'),
          numeric_value: eb.ref('excluded.numeric_value'),
          date_value: eb.ref('excluded.date_value'),
          bool_value: eb.ref('excluded.bool_value'),
          option_key: eb.ref('excluded.option_key'),
          source: eb.ref('excluded.source'),
          human_verified_at: eb.ref('excluded.human_verified_at'),
          updated_by: eb.ref('excluded.updated_by'),
          updated_at: eb.ref('excluded.updated_at'),
        })),
      )
      .execute();
    for (const r of chunk) {
      updatedEntityIds.add(r.entity_id);
      const rn = upsertRowNoByKey.get(`${r.entity_type}:${r.entity_id}:${r.field_id}`);
      if (rn !== undefined) updatedRowNos.add(rn);
    }
    written += chunk.length;
  }
  for (let i = 0; i < fillEmptyRows.length; i += CHUNK) {
    const chunk = fillEmptyRows.slice(i, i + CHUNK);
    const inserted = await ctx.trx
      .insertInto('ludy_crm.custom_field_value')
      .values(chunk)
      .onConflict((oc) => oc.columns(['org_id', 'field_id', 'entity_type', 'entity_id']).doNothing())
      .returning(['entity_type', 'entity_id', 'field_id'])
      .execute();
    for (const r of inserted) {
      updatedEntityIds.add(r.entity_id);
      const rn = fillEmptyRowNoByKey.get(`${r.entity_type}:${r.entity_id}:${r.field_id}`);
      if (rn !== undefined) updatedRowNos.add(rn);
    }
    written += inserted.length;
  }
  return { written, updatedEntityIds, updatedRowNos, rejected };
}

export const crmCustomFieldCommands = [
  crmCustomFieldCreate,
  crmCustomFieldUpdate,
  crmCustomFieldArchive,
  crmCustomFieldSetValues,
] as const;

export const crmCustomFieldQueries = [
  crmCustomFieldList,
  crmCustomFieldValuesGet,
  crmCustomFieldValuesBatch,
  crmCustomFieldSuggestSource,
  crmMcpCustomFields,
] as const;
