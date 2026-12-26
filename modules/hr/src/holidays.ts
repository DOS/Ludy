// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 11A (#6513, S11-1, Refs #6385): Org-level holiday and compensatory workday overrides
// (`ludy_hr.org_holiday_override`) layered over Vietnamese statutory defaults (`packages/kernel-contract/src/holidays.ts`).
import {
  isVietnamPack,
  listEffectiveHolidaysForYear,
  tableWrite,
  vietnamToday,
  zHrOrgHolidayDelete,
  zHrOrgHolidayListAsk,
  zHrOrgHolidayUpsert,
  zHrSelfHolidayListAsk,
  type HrHolidayOverrideKind,
  type HrOrgHolidayDelete,
  type HrOrgHolidayDeleteResult,
  type HrOrgHolidayListAsk,
  type HrOrgHolidayListResult,
  type HrOrgHolidayOverrideView,
  type HrOrgHolidayUpsert,
  type HrSelfHolidayListAsk,
  type HrSelfHolidayListResult,
  type OrgHolidayOverrideEntry,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { MANAGERS, resolveEntity, userOf } from './employees.ts';
import { hrManifest } from './manifest.ts';
import { isoDate } from './payroll-dates.ts';
import { STAFF_ROLES, resolveSelfEmployee } from './self-helpers.ts';

type Trx = QueryContext['trx'];

const HOLIDAY_LIST_LIMIT = 500;

function toOverrideView(row: {
  id: string;
  legal_entity_id: string;
  override_date: Date | string;
  kind: string;
  label: string;
  note: string | null;
  updated_at: Date | string;
}): HrOrgHolidayOverrideView {
  return {
    id: row.id,
    legalEntityId: row.legal_entity_id,
    overrideDate: isoDate(row.override_date),
    kind: row.kind as HrHolidayOverrideKind,
    label: row.label,
    note: row.note,
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : new Date(row.updated_at).toISOString(),
  };
}

/** True when the organization uses the Vietnam localization pack and receives Vietnam statutory holiday defaults. */
export async function orgIncludeVietnamHolidays(trx: Trx, orgId: string): Promise<boolean> {
  const tenant = await trx
    .selectFrom('ludy_kernel.tenant')
    .select('localization_pack')
    .where('org_id', '=', orgId)
    .executeTakeFirst();
  return isVietnamPack(tenant);
}

/** Loads org holiday & compensatory workday overrides for one legal entity across `[startOn, endOn]` (inclusive). */
export async function loadHolidayOverrides(
  trx: Trx,
  orgId: string,
  legalEntityId: string,
  startOn: string,
  endOn: string,
): Promise<OrgHolidayOverrideEntry[]> {
  const rows = await trx
    .selectFrom('ludy_hr.org_holiday_override')
    .select(['id', 'override_date', 'kind', 'label', 'note'])
    .where('org_id', '=', orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('override_date', '>=', startOn)
    .where('override_date', '<=', endOn)
    .orderBy('override_date', 'asc')
    .limit(HOLIDAY_LIST_LIMIT)
    .execute();
  return rows.map((r) => ({
    id: r.id,
    overrideDate: isoDate(r.override_date),
    kind: r.kind as HrHolidayOverrideKind,
    label: r.label,
    note: r.note,
  }));
}

export const attendanceHolidaysList = defineQuery({
  name: 'hr.attendance.holidays.list',
  input: zHrOrgHolidayListAsk,
  access: MANAGERS,
  handler: async (ctx, input: HrOrgHolidayListAsk): Promise<HrOrgHolidayListResult> => {
    const parsed = zHrOrgHolidayListAsk.parse(input);
    const legalEntityId = await resolveEntity(ctx, parsed.legalEntityId);
    const year = parsed.year ?? Number(vietnamToday(new Date()).slice(0, 4));
    const startOn = `${year}-01-01`;
    const endOn = `${year}-12-31`;

    const [rows, includeVietnamDefaults] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_hr.org_holiday_override')
        .select(['id', 'legal_entity_id', 'override_date', 'kind', 'label', 'note', 'updated_at'])
        .where('org_id', '=', ctx.orgId)
        .where('legal_entity_id', '=', legalEntityId)
        .where('override_date', '>=', startOn)
        .where('override_date', '<=', endOn)
        .orderBy('override_date', 'asc')
        .limit(HOLIDAY_LIST_LIMIT)
        .execute(),
      orgIncludeVietnamHolidays(ctx.trx, ctx.orgId),
    ]);

    const overrides = rows.map(toOverrideView);
    const holidays = listEffectiveHolidaysForYear(
      year,
      overrides.map((o) => ({
        id: o.id,
        overrideDate: o.overrideDate,
        kind: o.kind,
        label: o.label,
        note: o.note,
      })),
      { includeVietnamDefaults },
    );
    return { year, legalEntityId, holidays, overrides };
  },
});

export const selfHolidaysList = defineQuery({
  name: 'hr.self.holidays.list',
  input: zHrSelfHolidayListAsk,
  access: STAFF_ROLES,
  handler: async (ctx, input: HrSelfHolidayListAsk): Promise<HrSelfHolidayListResult> => {
    const parsed = zHrSelfHolidayListAsk.parse(input);
    const uid = userOf(ctx.actor);
    const year = parsed.year ?? Number(vietnamToday(new Date()).slice(0, 4));
    const [emp, includeVietnamDefaults] = await Promise.all([
      resolveSelfEmployee(ctx.trx, ctx.orgId, uid),
      orgIncludeVietnamHolidays(ctx.trx, ctx.orgId),
    ]);
    if (!emp) {
      return {
        year,
        legalEntityId: null,
        holidays: listEffectiveHolidaysForYear(year, [], { includeVietnamDefaults }),
        overrides: [],
      };
    }

    const startOn = `${year}-01-01`;
    const endOn = `${year}-12-31`;
    const rows = await ctx.trx
      .selectFrom('ludy_hr.org_holiday_override')
      .select(['id', 'legal_entity_id', 'override_date', 'kind', 'label', 'note', 'updated_at'])
      .where('org_id', '=', ctx.orgId)
      .where('legal_entity_id', '=', emp.legal_entity_id)
      .where('override_date', '>=', startOn)
      .where('override_date', '<=', endOn)
      .orderBy('override_date', 'asc')
      .limit(HOLIDAY_LIST_LIMIT)
      .execute();

    const overrides = rows.map(toOverrideView);
    const holidays = listEffectiveHolidaysForYear(
      year,
      overrides.map((o) => ({
        id: o.id,
        overrideDate: o.overrideDate,
        kind: o.kind,
        label: o.label,
        note: o.note,
      })),
      { includeVietnamDefaults },
    );
    return { year, legalEntityId: emp.legal_entity_id, holidays, overrides };
  },
});

export const attendanceHolidaysUpsert = defineCommand({
  name: 'hr.attendance.holidays.upsert',
  input: zHrOrgHolidayUpsert,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input: HrOrgHolidayUpsert) =>
    input.legalEntityId ? { type: 'kernel.legal_entity', id: input.legalEntityId } : null,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'org_holiday_override', [
      'org_id',
      'legal_entity_id',
      'override_date',
      'kind',
      'label',
      'note',
      'created_by',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input: HrOrgHolidayUpsert): Promise<HrOrgHolidayOverrideView> => {
    const parsed = zHrOrgHolidayUpsert.parse(input);
    const uid = userOf(ctx.actor);
    const legalEntityId = await resolveEntity(ctx, parsed.legalEntityId);

    const saved = await ctx.trx
      .insertInto('ludy_hr.org_holiday_override')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: legalEntityId,
        override_date: parsed.overrideDate,
        kind: parsed.kind,
        label: parsed.label.trim(),
        note: parsed.note ? parsed.note.trim() : null,
        created_by: uid,
        updated_at: ctx.now,
      })
      .onConflict((oc) =>
        oc.columns(['org_id', 'legal_entity_id', 'override_date']).doUpdateSet({
          kind: parsed.kind,
          label: parsed.label.trim(),
          note: parsed.note ? parsed.note.trim() : null,
          updated_at: ctx.now,
        }),
      )
      .returning(['id', 'legal_entity_id', 'override_date', 'kind', 'label', 'note', 'updated_at'])
      .executeTakeFirstOrThrow();

    ctx.audit({
      overrideId: saved.id,
      legalEntityId: saved.legal_entity_id,
      overrideDate: isoDate(saved.override_date),
      kind: saved.kind,
    });
    return toOverrideView(saved);
  },
});

export const attendanceHolidaysDelete = defineCommand({
  name: 'hr.attendance.holidays.delete',
  input: zHrOrgHolidayDelete,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input: HrOrgHolidayDelete) => ({ type: 'hr.org_holiday_override', id: input.overrideId }),
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'org_holiday_override', ['id'])],
  handler: async (ctx, input: HrOrgHolidayDelete): Promise<HrOrgHolidayDeleteResult> => {
    const parsed = zHrOrgHolidayDelete.parse(input);
    userOf(ctx.actor);

    const deleted = await ctx.trx
      .deleteFrom('ludy_hr.org_holiday_override')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', parsed.overrideId)
      .returning(['id', 'legal_entity_id', 'override_date', 'kind'])
      .executeTakeFirst();
    if (!deleted) {
      throw new DomainError('HR_HOLIDAY_OVERRIDE_NOT_FOUND', 404, 'Không tìm thấy ngày nghỉ / làm bù này');
    }

    ctx.audit({
      overrideId: deleted.id,
      legalEntityId: deleted.legal_entity_id,
      overrideDate: isoDate(deleted.override_date),
      kind: deleted.kind,
    });
    return { overrideId: deleted.id, deleted: true };
  },
});

export const hrHolidayCommands = [attendanceHolidaysUpsert, attendanceHolidaysDelete];
export const hrHolidayQueries = [attendanceHolidaysList, selfHolidaysList];
