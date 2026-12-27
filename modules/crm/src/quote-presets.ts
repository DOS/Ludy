// SPDX-License-Identifier: AGPL-3.0-only
// Reusable CRM-local quote item presets (#9084, plan docs/plan/crm-quotes.md sections 2 and 10):
// - Stored in `ludy_crm.quote_preset` so OPC/SME teams can insert standard packages & services into quotes immediately
//   without configuring Finance inventory items.
// - Owners, admins, and members create, update, archive, and restore presets through Runtime.execute() (R1 internal).
// - Presets are never deleted by tenant roles (`REVOKE DELETE`); archiving sets `active = false` to preserve history.
import { sql } from 'kysely';
import {
  QUOTE_DEFAULT_VAT,
  QUOTE_VAT_RATE_MAX,
  zQuotePresetArchive,
  zQuotePresetCreate,
  zQuotePresetListQuery,
  zQuotePresetUpdate,
  type QuotePreset,
} from '@ludy/kernel-contract';
import type { MemberRole } from '@ludy/db';
import { money, normalizeVatRate } from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';

const ALL: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const EDITORS: readonly MemberRole[] = ['owner', 'admin', 'member'];
const LIST_LIMIT = 200;

interface PresetRow {
  id: string;
  name: string;
  description: string;
  unit: string | null;
  unit_price: string;
  vat_rate: string;
  reorder_cycle_days: number | null;
  active: boolean;
  created_at: Date | string;
  updated_at: Date | string;
}

function userOf(actor: QueryContext['actor']): string {
  if (actor.type !== 'user') throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng mới thực hiện được việc này');
  return actor.userId;
}

const iso = (value: Date | string): string => new Date(value).toISOString();

function trimDecimal(value: string): string {
  return money(value).toFixed();
}

function presetView(row: PresetRow): QuotePreset {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    unit: row.unit,
    unitPrice: trimDecimal(row.unit_price),
    vatRate: row.vat_rate,
    reorderCycleDays: row.reorder_cycle_days ?? null,
    active: row.active,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function validateUnitPrice(raw: string): string {
  const parsed = money(raw.trim());
  if (!parsed.isFinite() || parsed.lessThanOrEqualTo(0)) {
    throw new DomainError('QUOTE_PRESET_PRICE_INVALID', 422, 'Đơn giá mẫu báo giá phải lớn hơn 0');
  }
  return parsed.toFixed();
}

function validateVatRate(raw: string): string {
  const vat = normalizeVatRate(raw);
  if (vat === null || vat.length > QUOTE_VAT_RATE_MAX) {
    throw new DomainError('QUOTE_VAT_RATE_INVALID', 422, 'Thuế suất không hợp lệ');
  }
  return vat;
}

async function lockPresets(ctx: CommandContext): Promise<void> {
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${'crm.quote_preset:' + ctx.orgId}, 0))`.execute(ctx.trx);
}

async function assertActiveNameFree(ctx: CommandContext, name: string, excludeId?: string): Promise<void> {
  const existing = await sql<{ id: string }>`
    SELECT p.id
    FROM ludy_crm.quote_preset p
    WHERE p.org_id = ${ctx.orgId}::uuid
      AND p.active
      AND pg_catalog.lower(p.name) = pg_catalog.lower(${name})
      AND (${excludeId ?? null}::uuid IS NULL OR p.id <> ${excludeId ?? null}::uuid)
    LIMIT 1
  `.execute(ctx.trx);
  if (existing.rows[0]) {
    throw new DomainError('QUOTE_PRESET_NAME_TAKEN', 409, 'Đã có mẫu báo giá đang dùng tên này');
  }
}

export const quotePresetList = defineQuery({
  name: 'crm.quote_preset.list',
  input: zQuotePresetListQuery,
  access: ALL,
  handler: async (ctx, input): Promise<QuotePreset[]> => {
    const includeArchived = input.includeArchived ?? false;
    const ids = input.ids && input.ids.length > 0 ? [...new Set(input.ids.map((id) => id.toLowerCase()))] : null;
    const rawSearch = input.q?.trim() ?? '';
    const pattern = rawSearch === '' ? null : `%${rawSearch.replace(/[\\%_]/g, '\\$&').toLowerCase()}%`;
    const limit = input.limit ?? LIST_LIMIT;
    const offset = input.offset ?? 0;
    const rows = await sql<PresetRow>`
      SELECT p.id, p.name, p.description, p.unit, p.unit_price::text AS unit_price, p.vat_rate, p.reorder_cycle_days, p.active, p.created_at, p.updated_at
      FROM ludy_crm.quote_preset p
      WHERE p.org_id = ${ctx.orgId}::uuid
        AND (${includeArchived}::boolean OR p.active)
        AND (${ids}::uuid[] IS NULL OR p.id = ANY(${ids}::uuid[]))
        AND (${pattern}::text IS NULL OR pg_catalog.lower(p.name) LIKE ${pattern} ESCAPE '\\' OR pg_catalog.lower(p.description) LIKE ${pattern} ESCAPE '\\')
      ORDER BY p.active DESC, pg_catalog.lower(p.name) ASC, p.created_at DESC, p.id ASC
      LIMIT ${limit} OFFSET ${offset}
    `.execute(ctx.trx);
    return rows.rows.map(presetView);
  },
});

export const quotePresetCreate = defineCommand({
  name: 'crm.quote_preset.create',
  input: zQuotePresetCreate,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  handler: async (ctx, input): Promise<QuotePreset> => {
    const userId = userOf(ctx.actor);
    const name = input.name.trim();
    const description = input.description.trim();
    const unit = input.unit === undefined || input.unit === null || input.unit.trim() === '' ? null : input.unit.trim();
    const unitPrice = validateUnitPrice(input.unitPrice);
    const vatRate = validateVatRate(input.vatRate ?? QUOTE_DEFAULT_VAT);

    await lockPresets(ctx);
    await assertActiveNameFree(ctx, name);

    const inserted = await ctx.trx
      .insertInto('ludy_crm.quote_preset')
      .values({
        org_id: ctx.orgId,
        name,
        description,
        unit,
        unit_price: unitPrice,
        vat_rate: vatRate,
        reorder_cycle_days: input.reorderCycleDays ?? null,
        active: true,
        created_by: userId,
        created_at: ctx.now,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .returning(['id', 'name', 'description', 'unit', 'unit_price', 'vat_rate', 'reorder_cycle_days', 'active', 'created_at', 'updated_at'])
      .executeTakeFirstOrThrow();

    ctx.audit({ presetId: inserted.id });
    return presetView(inserted);
  },
});

export const quotePresetUpdate = defineCommand({
  name: 'crm.quote_preset.update',
  input: zQuotePresetUpdate,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'crm.quote_preset', id: input.presetId }),
  handler: async (ctx, input): Promise<QuotePreset> => {
    const userId = userOf(ctx.actor);
    const name = input.name.trim();
    const description = input.description.trim();
    const unit = input.unit === null || input.unit.trim() === '' ? null : input.unit.trim();
    const unitPrice = validateUnitPrice(input.unitPrice);
    const vatRate = validateVatRate(input.vatRate);

    await lockPresets(ctx);
    const existing = await ctx.trx
      .selectFrom('ludy_crm.quote_preset')
      .select(['id', 'active'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.presetId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw new DomainError('QUOTE_PRESET_NOT_FOUND', 404, 'Không tìm thấy mẫu báo giá này');

    if (existing.active) await assertActiveNameFree(ctx, name, existing.id);

    const updated = await ctx.trx
      .updateTable('ludy_crm.quote_preset')
      .set({
        name,
        description,
        unit,
        unit_price: unitPrice,
        vat_rate: vatRate,
        ...(input.reorderCycleDays !== undefined ? { reorder_cycle_days: input.reorderCycleDays } : {}),
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returning(['id', 'name', 'description', 'unit', 'unit_price', 'vat_rate', 'reorder_cycle_days', 'active', 'created_at', 'updated_at'])
      .executeTakeFirstOrThrow();

    ctx.audit({ presetId: updated.id });
    return presetView(updated);
  },
});

export const quotePresetArchive = defineCommand({
  name: 'crm.quote_preset.archive',
  input: zQuotePresetArchive,
  risk: 'R1',
  sideEffect: 'internal',
  access: EDITORS,
  target: (input) => ({ type: 'crm.quote_preset', id: input.presetId }),
  handler: async (ctx, input): Promise<QuotePreset> => {
    const userId = userOf(ctx.actor);
    const nextActive = input.active ?? false;

    await lockPresets(ctx);
    const existing = await ctx.trx
      .selectFrom('ludy_crm.quote_preset')
      .select(['id', 'name', 'active'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.presetId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw new DomainError('QUOTE_PRESET_NOT_FOUND', 404, 'Không tìm thấy mẫu báo giá này');

    if (!existing.active && nextActive) {
      await assertActiveNameFree(ctx, existing.name, existing.id);
    }

    const updated = await ctx.trx
      .updateTable('ludy_crm.quote_preset')
      .set({
        active: nextActive,
        updated_by: userId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returning(['id', 'name', 'description', 'unit', 'unit_price', 'vat_rate', 'reorder_cycle_days', 'active', 'created_at', 'updated_at'])
      .executeTakeFirstOrThrow();

    ctx.audit({ presetId: updated.id, active: nextActive });
    return presetView(updated);
  },
});

export const quotePresetCommands = [quotePresetCreate, quotePresetUpdate, quotePresetArchive];
export const quotePresetQueries = [quotePresetList];
