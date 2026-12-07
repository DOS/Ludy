// SPDX-License-Identifier: AGPL-3.0-only
// Stage 13C (S13-3, #6742): Annual PIT finalization checklist, 08/UQ-QTT-TNCN PDF & Ludy Sign handoff,
// atomic sync with payroll_employee.finalization_authorized_years, 03/TNCN receipt tracking, and Ly AI source.
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import { memberProfiles } from '@ludy/kernel';
import {
  auditValue,
  tableWrite,
  vietnamToday,
  zHrPitAuthorizationAttachEnvelope,
  zHrPitAuthorizationPdfAsk,
  zHrPitFinalizationAiAudit,
  zHrPitFinalizationListAsk,
  zHrPitFinalizationSummaryAsk,
  zHrPitFinalizationSync,
  zHrPitFinalizationSyncSign,
  zHrPitFinalizationUpdate,
  zHrSelfPitAuthorizationGetAsk,
  zHrSelfPitAuthorizationSubmit,
  type HrPitAuthorizationPdfResult,
  type HrPitAuthorizationStatus,
  type HrPitEligibilityStatus,
  type HrPitFinalizationActionResult,
  type HrPitFinalizationCounts,
  type HrPitFinalizationItemView,
  type HrPitFinalizationListResult,
  type HrPitFinalizationSyncResult,
  type HrPitFinalizationSyncSignResult,
  type HrPitSummaryAiState,
  type HrSelfPitAuthorizationState,
  type HrSelfPitAuthorizationSubmitResult,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandContext,
  type Lookup,
  type QueryContext,
} from '@ludy/kernel-runtime';
import { defaultEmployeeCode } from './contract-pdf.ts';
import {
  IDENTITY_PLACE,
  MANAGERS,
  TAX_CODE_PLACE,
  lockEmployeeErasure,
  memberLabel,
  subjectOf,
  userOf,
} from './employees.ts';
import { hrManifest } from './manifest.ts';
import { isoDate as iso } from './payroll-dates.ts';
import {
  pitAuthorizationPdfFilename,
  pitAuthorizationPdfTitle,
  renderPitAuthorizationPdf,
} from './pit-finalization-pdf.ts';
import { resolveSelfEmployee, selfNotLinked, STAFF_ROLES } from './self-helpers.ts';

const PIT_ITEM = hrManifest.tables.ludy_hr.pit_finalization_item;

export { zHrPitFinalizationAiAudit };

export interface HrPitFinalizationAiItemFact {
  alias: string;
  eligibilityStatus: HrPitEligibilityStatus;
  authorizationStatus: HrPitAuthorizationStatus;
  continuous12m: boolean;
  singleIncomeAttested: boolean;
  certificate03Issued: boolean;
  hasSignEnvelope: boolean;
  erased: boolean;
}

export interface HrPitFinalizationAiSource {
  taxYear: number;
  todayVn: string;
  counts: HrPitFinalizationCounts;
  items: HrPitFinalizationAiItemFact[];
  forbiddenNames: string[];
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

const pitItemNotFound = () =>
  new DomainError('HR_PIT_FINALIZATION_NOT_FOUND', 404, 'Không tìm thấy hồ sơ quyết toán thuế TNCN này');

const invalidPitItemState = (message: string) =>
  new DomainError('HR_PIT_FINALIZATION_INVALID_STATE', 409, message);

function isoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

async function assertLegalEntityInScope(trx: QueryContext['trx'], entityId: string): Promise<void> {
  const { rows } = await sql<{ scope: string[] }>`SELECT ludy_kernel.ctx_le_scope()::text[] AS scope`.execute(trx);
  const scope = rows[0]?.scope ?? [];
  if (!scope.includes('*') && !scope.includes(entityId)) {
    throw new DomainError('FORBIDDEN', 403, 'Pháp nhân nằm ngoài phạm vi quản lý của bạn');
  }
}

async function isSignEnabledForOrg(
  ctx: Pick<QueryContext, 'trx' | 'orgId' | 'installed' | 'appEnabled'>,
): Promise<boolean> {
  if (!ctx.installed('sign')) return false;
  if (ctx.appEnabled) return ctx.appEnabled('sign');
  const tenant = await ctx.trx
    .selectFrom('ludy_kernel.tenant')
    .select('apps_off')
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  return !(tenant?.apps_off ?? []).includes('sign');
}

async function syncEmployeeFinalizationYear(
  trx: CommandContext['trx'],
  orgId: string,
  employeeId: string,
  taxYear: number,
  authorized: boolean,
  now: Date,
): Promise<void> {
  const emp = await trx
    .selectFrom('ludy_hr.payroll_employee')
    .select(['id', 'finalization_authorized_years'])
    .where('org_id', '=', orgId)
    .where('id', '=', employeeId)
    .forUpdate()
    .executeTakeFirst();
  if (!emp) return;

  const years = new Set<number>(emp.finalization_authorized_years);
  const had = years.has(taxYear);
  if (authorized) years.add(taxYear);
  else years.delete(taxYear);
  if (had === authorized) return;

  await trx
    .updateTable('ludy_hr.payroll_employee')
    .set({
      finalization_authorized_years: [...years].sort((a, b) => a - b),
      updated_at: now,
    })
    .where('org_id', '=', orgId)
    .where('id', '=', employeeId)
    .execute();
}

interface RawPitFinalizationRow {
  id: string;
  legal_entity_id: string;
  tax_year: number;
  employee_id: string;
  employee_name: string;
  department_name: string | null;
  employee_status: 'active' | 'ended';
  ended_on: Date | string | null;
  erased_at: Date | string | null;
  item_erased_at: Date | string | null;
  eligibility_status: HrPitEligibilityStatus;
  continuous_12m: boolean;
  single_income_attested: boolean;
  authorization_status: HrPitAuthorizationStatus;
  sign_envelope_id: string | null;
  signed_pdf_file_id: string | null;
  certificate_03_issued: boolean;
  certificate_03_ref: string | null;
  employee_note: string | null;
  hr_note: string | null;
  attested_at: Date | string | null;
  decided_by: string | null;
  decided_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function summarizePitCounts(
  items: readonly Pick<
    HrPitFinalizationItemView,
    'eligibilityStatus' | 'authorizationStatus' | 'certificate03Issued'
  >[],
): HrPitFinalizationCounts {
  let eligible = 0;
  let ineligible = 0;
  let unverified = 0;
  let authorized = 0;
  let pendingEmployee = 0;
  let pendingSign = 0;
  let notRequested = 0;
  let declinedOrNotApplicable = 0;
  let certificate03Issued = 0;

  for (const item of items) {
    if (item.eligibilityStatus === 'eligible') eligible += 1;
    else if (item.eligibilityStatus === 'unverified') unverified += 1;
    else ineligible += 1;

    if (item.authorizationStatus === 'authorized') authorized += 1;
    else if (item.authorizationStatus === 'pending_employee') pendingEmployee += 1;
    else if (item.authorizationStatus === 'pending_sign') pendingSign += 1;
    else if (item.authorizationStatus === 'not_requested') notRequested += 1;
    else declinedOrNotApplicable += 1;

    if (item.certificate03Issued) certificate03Issued += 1;
  }

  return {
    total: items.length,
    eligible,
    ineligible,
    unverified,
    authorized,
    pendingEmployee,
    pendingSign,
    notRequested,
    declinedOrNotApplicable,
    certificate03Issued,
  };
}

async function hydratePitFinalizationViews(
  trx: QueryContext['trx'],
  orgId: string,
  rows: readonly RawPitFinalizationRow[],
): Promise<HrPitFinalizationItemView[]> {
  if (rows.length === 0) return [];

  const empIds = [...new Set(rows.map((r) => r.employee_id))];
  const deciderIds = rows.map((r) => r.decided_by).filter((id): id is string => id !== null);

  const [profiles, employmentRows] = await Promise.all([
    deciderIds.length > 0 ? memberProfiles(trx, deciderIds) : Promise.resolve(new Map()),
    trx
      .selectFrom('ludy_hr.payroll_employment')
      .select(['employee_id', 'effective_from'])
      .where('org_id', '=', orgId)
      .where('employee_id', 'in', empIds)
      .orderBy('effective_from', 'asc')
      .orderBy('created_at', 'asc')
      .execute(),
  ]);

  const startedByEmp = new Map<string, string>();
  for (const er of employmentRows) {
    if (!startedByEmp.has(er.employee_id)) {
      startedByEmp.set(er.employee_id, iso(er.effective_from));
    }
  }

  return rows.map((r) => {
    const erased = r.erased_at !== null || r.item_erased_at !== null;
    return {
      id: r.id,
      legalEntityId: r.legal_entity_id,
      taxYear: r.tax_year,
      employeeId: r.employee_id,
      employeeName: r.employee_name,
      departmentName: erased ? null : r.department_name,
      employeeStatus: r.employee_status,
      startedOn: startedByEmp.get(r.employee_id) ?? null,
      endedOn: r.ended_on === null ? null : iso(r.ended_on),
      eligibilityStatus: r.eligibility_status,
      continuous12m: r.continuous_12m,
      singleIncomeAttested: r.single_income_attested,
      authorizationStatus: r.authorization_status,
      signEnvelopeId: r.sign_envelope_id,
      signedPdfFileId: r.signed_pdf_file_id,
      certificate03Issued: r.certificate_03_issued,
      certificate03Ref: erased ? null : r.certificate_03_ref,
      employeeNote: erased ? null : r.employee_note,
      hrNote: erased ? null : r.hr_note,
      attestedAt: r.attested_at === null ? null : isoString(r.attested_at),
      decidedBy: r.decided_by,
      decidedByName: r.decided_by ? memberLabel(profiles.get(r.decided_by)) : null,
      decidedAt: r.decided_at === null ? null : isoString(r.decided_at),
      erased,
      createdAt: isoString(r.created_at),
      updatedAt: isoString(r.updated_at),
    };
  });
}

async function queryPitFinalizationViews(
  trx: QueryContext['trx'],
  orgId: string,
  filters: {
    taxYear: number;
    legalEntityId?: string;
    authorizationStatus?: HrPitAuthorizationStatus;
    employeeId?: string;
    limit: number;
  },
): Promise<HrPitFinalizationItemView[]> {
  let q = trx
    .selectFrom('ludy_hr.pit_finalization_item as p')
    .innerJoin('ludy_hr.payroll_employee as e', (j) =>
      j.onRef('e.org_id', '=', 'p.org_id').onRef('e.id', '=', 'p.employee_id'),
    )
    .leftJoin('ludy_hr.department as d', (j) =>
      j.onRef('d.org_id', '=', 'e.org_id').onRef('d.id', '=', 'e.department_id'),
    )
    .select([
      'p.id',
      'p.legal_entity_id',
      'p.tax_year',
      'p.employee_id',
      'e.display_name as employee_name',
      'd.name as department_name',
      'e.status as employee_status',
      'e.ended_on',
      'e.erased_at',
      'p.erased_at as item_erased_at',
      'p.eligibility_status',
      'p.continuous_12m',
      'p.single_income_attested',
      'p.authorization_status',
      'p.sign_envelope_id',
      'p.signed_pdf_file_id',
      'p.certificate_03_issued',
      'p.certificate_03_ref',
      'p.employee_note',
      'p.hr_note',
      'p.attested_at',
      'p.decided_by',
      'p.decided_at',
      'p.created_at',
      'p.updated_at',
    ])
    .where('p.org_id', '=', orgId)
    .where('p.tax_year', '=', filters.taxYear)
    .orderBy('e.display_name', 'asc')
    .orderBy('p.id', 'asc')
    .limit(filters.limit);

  if (filters.legalEntityId !== undefined) {
    q = q.where('p.legal_entity_id', '=', filters.legalEntityId);
  }
  if (filters.authorizationStatus !== undefined) {
    q = q.where('p.authorization_status', '=', filters.authorizationStatus);
  }
  if (filters.employeeId !== undefined) {
    q = q.where('p.employee_id', '=', filters.employeeId);
  }

  const rows = (await q.execute()) as RawPitFinalizationRow[];
  return hydratePitFinalizationViews(trx, orgId, rows);
}

function actionResultOf(row: {
  id: string;
  employee_id: string;
  tax_year: number;
  eligibility_status: HrPitEligibilityStatus;
  authorization_status: HrPitAuthorizationStatus;
  sign_envelope_id: string | null;
  signed_pdf_file_id: string | null;
  certificate_03_issued: boolean;
  certificate_03_ref: string | null;
}): HrPitFinalizationActionResult {
  return {
    itemId: row.id,
    employeeId: row.employee_id,
    taxYear: row.tax_year,
    eligibilityStatus: row.eligibility_status,
    authorizationStatus: row.authorization_status,
    signEnvelopeId: row.sign_envelope_id,
    signedPdfFileId: row.signed_pdf_file_id,
    certificate03Issued: row.certificate_03_issued,
    certificate03Ref: row.certificate_03_ref,
  };
}

function evaluateDeterministicEligibility(params: {
  taxYear: number;
  employeeStatus: 'active' | 'ended';
  endedOn: string | null;
  startedOn: string | null;
  latestContractType: string | null;
  hasOnlyFlatTaxLines: boolean;
  singleIncomeAttested: boolean;
  hasAttested: boolean;
  alreadyAuthorized: boolean;
}): { eligibilityStatus: HrPitEligibilityStatus; continuous12m: boolean } {
  const yearStart = `${params.taxYear}-01-01`;
  const yearEnd = `${params.taxYear}-12-31`;

  if (params.employeeStatus === 'ended' || (params.endedOn !== null && params.endedOn <= yearEnd)) {
    return { eligibilityStatus: 'ineligible_ended', continuous12m: false };
  }
  if (params.hasOnlyFlatTaxLines || params.latestContractType === 'under_one_month' || params.latestContractType === 'none') {
    return { eligibilityStatus: 'ineligible_flat_tax', continuous12m: false };
  }
  const continuous12m = params.startedOn !== null && params.startedOn <= yearStart;
  if (!continuous12m) {
    return { eligibilityStatus: 'ineligible_mid_year', continuous12m: false };
  }
  if (params.hasAttested && !params.singleIncomeAttested) {
    return { eligibilityStatus: 'ineligible_multi_income', continuous12m: true };
  }
  if (params.alreadyAuthorized || (params.hasAttested && params.singleIncomeAttested)) {
    return { eligibilityStatus: 'eligible', continuous12m: true };
  }
  return { eligibilityStatus: 'unverified', continuous12m: true };
}

function taxModeOfBreakdown(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object') return null;
  const tax = (raw as { tax?: unknown }).tax;
  if (!tax || typeof tax !== 'object') return null;
  const mode = (tax as { mode?: unknown }).mode;
  return typeof mode === 'string' ? mode : null;
}

// ============================================================================
// 1. Owner / Admin Checklist Queries & Commands
// ============================================================================
export const pitFinalizationList = defineQuery({
  name: 'hr.declarations.pit_finalization.list',
  input: zHrPitFinalizationListAsk,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrPitFinalizationListResult> => {
    userOf(ctx.actor);
    if (input.legalEntityId !== undefined) {
      await assertLegalEntityInScope(ctx.trx, input.legalEntityId);
    }
    const items = await queryPitFinalizationViews(ctx.trx, ctx.orgId, {
      taxYear: input.taxYear,
      ...(input.legalEntityId !== undefined ? { legalEntityId: input.legalEntityId } : {}),
      ...(input.authorizationStatus !== undefined ? { authorizationStatus: input.authorizationStatus } : {}),
      limit: input.limit,
    });
    let counts: HrPitFinalizationCounts;
    if (input.authorizationStatus === undefined) {
      counts = summarizePitCounts(items);
    } else {
      let cq = ctx.trx
        .selectFrom('ludy_hr.pit_finalization_item')
        .select(['eligibility_status', 'authorization_status', 'certificate_03_issued'])
        .where('org_id', '=', ctx.orgId)
        .where('tax_year', '=', input.taxYear);
      if (input.legalEntityId !== undefined) {
        cq = cq.where('legal_entity_id', '=', input.legalEntityId);
      }
      const rawCountRows = await cq.execute();
      counts = summarizePitCounts(
        rawCountRows.map((r) => ({
          eligibilityStatus: r.eligibility_status as HrPitEligibilityStatus,
          authorizationStatus: r.authorization_status as HrPitAuthorizationStatus,
          certificate03Issued: r.certificate_03_issued,
        })),
      );
    }

    return {
      taxYear: input.taxYear,
      signEnabled: await isSignEnabledForOrg(ctx),
      items,
      counts,
    };
  },
});

export const pitFinalizationSync = defineCommand({
  name: 'hr.declarations.pit_finalization.sync',
  input: zHrPitFinalizationSync,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'pit_finalization_item', [
      'legal_entity_id',
      'tax_year',
      'employee_id',
      'eligibility_status',
      'continuous_12m',
      'single_income_attested',
      'authorization_status',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrPitFinalizationSyncResult> => {
    userOf(ctx.actor);
    if (input.legalEntityId !== undefined) {
      await assertLegalEntityInScope(ctx.trx, input.legalEntityId);
    }

    let empQuery = ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select([
        'id',
        'legal_entity_id',
        'status',
        'ended_on',
        'erased_at',
        'finalization_authorized_years',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('erased_at', 'is', null);
    if (input.legalEntityId !== undefined) {
      empQuery = empQuery.where('legal_entity_id', '=', input.legalEntityId);
    }

    const [employees, existingRows, employments, yearLines] = await Promise.all([
      empQuery.execute(),
      ctx.trx
        .selectFrom('ludy_hr.pit_finalization_item')
        .select([
          'id',
          'employee_id',
          'eligibility_status',
          'continuous_12m',
          'single_income_attested',
          'authorization_status',
          'attested_at',
          'erased_at',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('tax_year', '=', input.taxYear)
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.payroll_employment')
        .select(['employee_id', 'effective_from', 'contract_type'])
        .where('org_id', '=', ctx.orgId)
        .orderBy('effective_from', 'asc')
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .execute(),
      ctx.trx
        .selectFrom('ludy_hr.payroll_line as l')
        .innerJoin('ludy_hr.payroll_run as r', (j) =>
          j.onRef('r.org_id', '=', 'l.org_id').onRef('r.id', '=', 'l.run_id'),
        )
        .select(['l.employee_id', 'l.breakdown'])
        .where('l.org_id', '=', ctx.orgId)
        .where('l.kind', '=', 'pay')
        .where('l.status', '=', 'calculated')
        .where('r.status', 'in', ['approved', 'paid', 'closed'])
        .where('r.month', '>=', `${input.taxYear}-01`)
        .where('r.month', '<=', `${input.taxYear}-12`)
        .execute(),
    ]);

    const firstStartByEmp = new Map<string, string>();
    const latestContractByEmp = new Map<string, string>();
    for (const er of employments) {
      if (!firstStartByEmp.has(er.employee_id)) {
        firstStartByEmp.set(er.employee_id, iso(er.effective_from));
      }
      latestContractByEmp.set(er.employee_id, er.contract_type);
    }

    const taxModesByEmp = new Map<string, { flat: number; progressive: number }>();
    for (const line of yearLines) {
      const mode = taxModeOfBreakdown(line.breakdown);
      if (!mode) continue;
      const bucket = taxModesByEmp.get(line.employee_id) ?? { flat: 0, progressive: 0 };
      if (mode === 'flat' || mode === 'non_resident_flat') bucket.flat += 1;
      else if (mode === 'progressive') bucket.progressive += 1;
      taxModesByEmp.set(line.employee_id, bucket);
    }

    const existingByEmp = new Map(existingRows.map((row) => [row.employee_id, row]));
    let createdCount = 0;
    let updatedCount = 0;

    for (const emp of employees) {
      const modes = taxModesByEmp.get(emp.id);
      const hasOnlyFlatTaxLines = modes !== undefined && modes.flat > 0 && modes.progressive === 0;
      const alreadyInEmployeeYears = emp.finalization_authorized_years.includes(input.taxYear);
      const existing = existingByEmp.get(emp.id);

      if (!existing) {
        const evalResult = evaluateDeterministicEligibility({
          taxYear: input.taxYear,
          employeeStatus: emp.status as 'active' | 'ended',
          endedOn: emp.ended_on ? iso(emp.ended_on) : null,
          startedOn: firstStartByEmp.get(emp.id) ?? null,
          latestContractType: latestContractByEmp.get(emp.id) ?? null,
          hasOnlyFlatTaxLines,
          singleIncomeAttested: alreadyInEmployeeYears,
          hasAttested: alreadyInEmployeeYears,
          alreadyAuthorized: alreadyInEmployeeYears,
        });
        const initialAuthStatus: HrPitAuthorizationStatus = alreadyInEmployeeYears
          ? 'authorized'
          : evalResult.eligibilityStatus.startsWith('ineligible_')
            ? 'not_applicable'
            : 'not_requested';

        await ctx.trx
          .insertInto('ludy_hr.pit_finalization_item')
          .values({
            org_id: ctx.orgId,
            legal_entity_id: emp.legal_entity_id,
            tax_year: input.taxYear,
            employee_id: emp.id,
            eligibility_status: evalResult.eligibilityStatus,
            continuous_12m: evalResult.continuous12m,
            single_income_attested: alreadyInEmployeeYears,
            authorization_status: initialAuthStatus,
            created_at: ctx.now,
            updated_at: ctx.now,
          })
          .execute();
        createdCount += 1;
        continue;
      }

      if (existing.erased_at !== null) continue;
      const evalResult = evaluateDeterministicEligibility({
        taxYear: input.taxYear,
        employeeStatus: emp.status as 'active' | 'ended',
        endedOn: emp.ended_on ? iso(emp.ended_on) : null,
        startedOn: firstStartByEmp.get(emp.id) ?? null,
        latestContractType: latestContractByEmp.get(emp.id) ?? null,
        hasOnlyFlatTaxLines,
        singleIncomeAttested: existing.single_income_attested,
        hasAttested: existing.attested_at !== null,
        alreadyAuthorized: existing.authorization_status === 'authorized' || alreadyInEmployeeYears,
      });

      let nextAuthStatus = existing.authorization_status as HrPitAuthorizationStatus;
      if (existing.authorization_status === 'not_requested' && evalResult.eligibilityStatus.startsWith('ineligible_')) {
        nextAuthStatus = 'not_applicable';
      } else if (alreadyInEmployeeYears && existing.authorization_status === 'not_requested') {
        nextAuthStatus = 'authorized';
      }

      if (
        existing.eligibility_status !== evalResult.eligibilityStatus ||
        existing.continuous_12m !== evalResult.continuous12m ||
        existing.authorization_status !== nextAuthStatus
      ) {
        await ctx.trx
          .updateTable('ludy_hr.pit_finalization_item')
          .set({
            eligibility_status: evalResult.eligibilityStatus,
            continuous_12m: evalResult.continuous12m,
            authorization_status: nextAuthStatus,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', existing.id)
          .execute();
        updatedCount += 1;
      }
    }

    ctx.audit({
      taxYear: input.taxYear,
      legalEntityId: input.legalEntityId ?? null,
      createdCount,
      updatedCount,
      totalCount: employees.length,
    });

    return {
      taxYear: input.taxYear,
      createdCount,
      updatedCount,
      totalCount: employees.length,
    };
  },
});

export const pitFinalizationUpdate = defineCommand({
  name: 'hr.declarations.pit_finalization.update',
  input: zHrPitFinalizationUpdate,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input: { itemId: string }) => ({ type: 'hr.pit_finalization_item', id: input.itemId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'pit_finalization_item', [
      'eligibility_status',
      'continuous_12m',
      'authorization_status',
      'certificate_03_issued',
      'certificate_03_ref',
      'hr_note',
      'decided_by',
      'decided_at',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_employee', [
      'finalization_authorized_years',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrPitFinalizationActionResult> => {
    const callerUserId = userOf(ctx.actor);
    const preRead = await ctx.trx
      .selectFrom('ludy_hr.pit_finalization_item')
      .select(['id', 'employee_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.itemId)
      .executeTakeFirst();
    if (!preRead) throw pitItemNotFound();

    await lockEmployeeErasure(ctx.trx, ctx.orgId, preRead.employee_id);
    const emp = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['id', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', preRead.employee_id)
      .executeTakeFirst();
    if (!emp || emp.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên đã xóa theo yêu cầu PDPL');
    }

    const existing = await ctx.trx
      .selectFrom('ludy_hr.pit_finalization_item')
      .select([
        'id',
        'legal_entity_id',
        'tax_year',
        'employee_id',
        'eligibility_status',
        'continuous_12m',
        'authorization_status',
        'sign_envelope_id',
        'signed_pdf_file_id',
        'certificate_03_issued',
        'certificate_03_ref',
        'hr_note',
        'decided_by',
        'decided_at',
        'erased_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.itemId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw pitItemNotFound();
    if (existing.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ quyết toán thuế đã xóa theo yêu cầu PDPL');
    }
    await assertLegalEntityInScope(ctx.trx, existing.legal_entity_id);

    const nextEligibility = input.eligibilityStatus ?? (existing.eligibility_status as HrPitEligibilityStatus);
    const nextContinuous = input.continuous12m ?? existing.continuous_12m;
    const nextAuthStatus = input.authorizationStatus ?? (existing.authorization_status as HrPitAuthorizationStatus);
    const nextCertIssued = input.certificate03Issued ?? existing.certificate_03_issued;
    const nextCertRef =
      input.certificate03Ref !== undefined
        ? input.certificate03Ref
        : nextCertIssued
          ? existing.certificate_03_ref
          : null;
    const nextHrNote = input.hrNote !== undefined ? input.hrNote : existing.hr_note;

    const decisionChanged =
      nextAuthStatus !== existing.authorization_status &&
      (nextAuthStatus === 'authorized' || nextAuthStatus === 'declined' || nextAuthStatus === 'not_applicable');

    const updated = await ctx.trx
      .updateTable('ludy_hr.pit_finalization_item')
      .set({
        eligibility_status: nextEligibility,
        continuous_12m: nextContinuous,
        authorization_status: nextAuthStatus,
        certificate_03_issued: nextCertIssued,
        certificate_03_ref: nextCertRef,
        hr_note: nextHrNote,
        decided_by: decisionChanged ? callerUserId : existing.decided_by,
        decided_at: decisionChanged ? ctx.now : existing.decided_at,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returning([
        'id',
        'employee_id',
        'tax_year',
        'eligibility_status',
        'authorization_status',
        'sign_envelope_id',
        'signed_pdf_file_id',
        'certificate_03_issued',
        'certificate_03_ref',
      ])
      .executeTakeFirstOrThrow();

    if (nextAuthStatus === 'authorized') {
      await syncEmployeeFinalizationYear(ctx.trx, ctx.orgId, existing.employee_id, existing.tax_year, true, ctx.now);
    } else if (existing.authorization_status === 'authorized') {
      await syncEmployeeFinalizationYear(ctx.trx, ctx.orgId, existing.employee_id, existing.tax_year, false, ctx.now);
    }

    ctx.audit({
      itemId: existing.id,
      employeeId: existing.employee_id,
      taxYear: existing.tax_year,
      eligibilityStatus: nextEligibility,
      authorizationStatus: nextAuthStatus,
      certificate03Issued: nextCertIssued,
      hrNote: auditValue(PIT_ITEM, 'hr_note', nextHrNote),
    });

    return actionResultOf({
      ...updated,
      eligibility_status: updated.eligibility_status as HrPitEligibilityStatus,
      authorization_status: updated.authorization_status as HrPitAuthorizationStatus,
    });
  },
});

export const pitAuthorizationAttachEnvelope = defineCommand({
  name: 'hr.declarations.pit_authorization.attach_envelope',
  input: zHrPitAuthorizationAttachEnvelope,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input: { itemId: string }) => ({ type: 'hr.pit_finalization_item', id: input.itemId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'pit_finalization_item', [
      'authorization_status',
      'sign_envelope_id',
      'signed_pdf_file_id',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrPitFinalizationActionResult> => {
    userOf(ctx.actor);
    if (!(await isSignEnabledForOrg(ctx))) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Tổ chức chưa bật ứng dụng Ludy Ký kết');
    }

    const preRead = await ctx.trx
      .selectFrom('ludy_hr.pit_finalization_item')
      .select(['id', 'employee_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.itemId)
      .executeTakeFirst();
    if (!preRead) throw pitItemNotFound();

    await lockEmployeeErasure(ctx.trx, ctx.orgId, preRead.employee_id);
    const emp = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select(['id', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', preRead.employee_id)
      .executeTakeFirst();
    if (!emp || emp.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên đã xóa theo yêu cầu PDPL');
    }

    const existing = await ctx.trx
      .selectFrom('ludy_hr.pit_finalization_item')
      .select([
        'id',
        'legal_entity_id',
        'tax_year',
        'employee_id',
        'eligibility_status',
        'authorization_status',
        'sign_envelope_id',
        'signed_pdf_file_id',
        'certificate_03_issued',
        'certificate_03_ref',
        'erased_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.itemId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) throw pitItemNotFound();
    if (existing.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ quyết toán thuế đã xóa theo yêu cầu PDPL');
    }
    await assertLegalEntityInScope(ctx.trx, existing.legal_entity_id);

    if (existing.sign_envelope_id !== null) {
      throw invalidPitItemState('Hồ sơ 08/UQ-QTT-TNCN này đã gắn hồ sơ Ludy Ký kết rồi');
    }
    if (existing.authorization_status === 'authorized' || existing.authorization_status === 'not_applicable') {
      throw invalidPitItemState('Trạng thái ủy quyền hiện tại không thể gửi ký lại');
    }

    const envLookup = await ctx.query<{ envelope: { id: string; sourceKind: string | null } }>(
      'sign.envelope.get',
      { envelopeId: input.signEnvelopeId },
    );
    if (envLookup.status !== 'ok') {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Tổ chức chưa bật ứng dụng Ludy Ký kết');
    }
    if (envLookup.value.envelope.sourceKind !== 'hr_contract') {
      throw invalidPitItemState('Hồ sơ ký số ủy quyền phải sử dụng sourceKind = hr_contract');
    }

    let nextPdfFileId = existing.signed_pdf_file_id;
    if (input.pdfFileId !== undefined) {
      const file = await ctx.trx
        .selectFrom('ludy_kernel.file')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.pdfFileId)
        .executeTakeFirst();
      if (!file) {
        throw new DomainError('SIGN_FILE_NOT_FOUND', 404, 'Không tìm thấy tệp PDF đã lưu trong tổ chức');
      }
      nextPdfFileId = input.pdfFileId;
    }

    const updated = await ctx.trx
      .updateTable('ludy_hr.pit_finalization_item')
      .set({
        authorization_status: 'pending_sign',
        sign_envelope_id: input.signEnvelopeId,
        signed_pdf_file_id: nextPdfFileId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .returning([
        'id',
        'employee_id',
        'tax_year',
        'eligibility_status',
        'authorization_status',
        'sign_envelope_id',
        'signed_pdf_file_id',
        'certificate_03_issued',
        'certificate_03_ref',
      ])
      .executeTakeFirstOrThrow();

    ctx.audit({
      itemId: existing.id,
      employeeId: existing.employee_id,
      taxYear: existing.tax_year,
      signEnvelopeId: input.signEnvelopeId,
    });

    return actionResultOf({
      ...updated,
      eligibility_status: updated.eligibility_status as HrPitEligibilityStatus,
      authorization_status: updated.authorization_status as HrPitAuthorizationStatus,
    });
  },
});

export const pitFinalizationSyncSign = defineCommand({
  name: 'hr.declarations.pit_finalization.sync_sign',
  input: zHrPitFinalizationSyncSign,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'pit_finalization_item', [
      'authorization_status',
      'signed_pdf_file_id',
      'decided_by',
      'decided_at',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_employee', [
      'finalization_authorized_years',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrPitFinalizationSyncSignResult> => {
    const callerUserId = userOf(ctx.actor);
    if (!(await isSignEnabledForOrg(ctx))) {
      return { checkedCount: 0, authorizedCount: 0, declinedCount: 0 };
    }
    if (input.legalEntityId !== undefined) {
      await assertLegalEntityInScope(ctx.trx, input.legalEntityId);
    }

    let q = ctx.trx
      .selectFrom('ludy_hr.pit_finalization_item as p')
      .innerJoin('ludy_hr.payroll_employee as e', (j) =>
        j.onRef('e.org_id', '=', 'p.org_id').onRef('e.id', '=', 'p.employee_id'),
      )
      .select([
        'p.id',
        'p.employee_id',
        'p.tax_year',
        'p.sign_envelope_id',
        'p.signed_pdf_file_id',
      ])
      .where('p.org_id', '=', ctx.orgId)
      .where('p.tax_year', '=', input.taxYear)
      .where('p.authorization_status', '=', 'pending_sign')
      .where('p.sign_envelope_id', 'is not', null)
      .where('p.erased_at', 'is', null)
      .where('e.erased_at', 'is', null);

    if (input.legalEntityId !== undefined) {
      q = q.where('p.legal_entity_id', '=', input.legalEntityId);
    }
    if (input.itemId !== undefined) {
      q = q.where('p.id', '=', input.itemId);
    }

    const pendingItems = await q.execute();
    let authorizedCount = 0;
    let declinedCount = 0;

    for (const item of pendingItems) {
      if (!item.sign_envelope_id) continue;
      let envLookup: Lookup<{ envelope: { status: string; sealedFileId: string | null } }>;
      try {
        envLookup = await ctx.query<{ envelope: { status: string; sealedFileId: string | null } }>(
          'sign.envelope.get',
          { envelopeId: item.sign_envelope_id },
        );
      } catch (err) {
        if (err instanceof DomainError && err.code === 'SIGN_ENVELOPE_NOT_FOUND') continue;
        throw err;
      }
      if (envLookup.status !== 'ok') continue;
      const env = envLookup.value.envelope;

      if (env.status === 'completed') {
        await ctx.trx
          .updateTable('ludy_hr.pit_finalization_item')
          .set({
            authorization_status: 'authorized',
            signed_pdf_file_id: env.sealedFileId ?? item.signed_pdf_file_id,
            decided_by: callerUserId,
            decided_at: ctx.now,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', item.id)
          .execute();
        await syncEmployeeFinalizationYear(ctx.trx, ctx.orgId, item.employee_id, item.tax_year, true, ctx.now);
        authorizedCount += 1;
      } else if (env.status === 'declined' || env.status === 'voided' || env.status === 'expired') {
        await ctx.trx
          .updateTable('ludy_hr.pit_finalization_item')
          .set({
            authorization_status: 'declined',
            decided_by: callerUserId,
            decided_at: ctx.now,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', item.id)
          .execute();
        await syncEmployeeFinalizationYear(ctx.trx, ctx.orgId, item.employee_id, item.tax_year, false, ctx.now);
        declinedCount += 1;
      }
    }

    ctx.audit({
      taxYear: input.taxYear,
      checkedCount: pendingItems.length,
      authorizedCount,
      declinedCount,
    });

    return {
      checkedCount: pendingItems.length,
      authorizedCount,
      declinedCount,
    };
  },
});

// ============================================================================
// 2. 08/UQ-QTT-TNCN PDF Generation (owner/admin or self-employee)
// ============================================================================
export const pitAuthorizationPdf = defineQuery({
  name: 'hr.declarations.pit_authorization.pdf',
  input: zHrPitAuthorizationPdfAsk,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input): Promise<HrPitAuthorizationPdfResult> => {
    const callerUserId = userOf(ctx.actor);
    const item = await ctx.trx
      .selectFrom('ludy_hr.pit_finalization_item')
      .select([
        'id',
        'legal_entity_id',
        'tax_year',
        'employee_id',
        'continuous_12m',
        'single_income_attested',
        'employee_note',
        'attested_at',
        'erased_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.itemId)
      .executeTakeFirst();
    if (!item) throw pitItemNotFound();
    await assertLegalEntityInScope(ctx.trx, item.legal_entity_id);

    if (ctx.role !== 'owner' && ctx.role !== 'admin') {
      const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
      if (!emp || emp.id !== item.employee_id) {
        throw new DomainError('FORBIDDEN', 403, 'Bạn không có quyền tải giấy ủy quyền quyết toán thuế của người khác');
      }
    }

    const employee = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee as e')
      .leftJoin('ludy_hr.department as d', (j) =>
        j.onRef('d.org_id', '=', 'e.org_id').onRef('d.id', '=', 'e.department_id'),
      )
      .select([
        'e.id',
        'e.display_name',
        'e.job_title',
        'e.user_id',
        'e.erased_at',
        'e.tax_code_sealed',
        'e.national_id_sealed',
        'e.advance_terms_snapshot',
        'd.name as department_name',
      ])
      .where('e.org_id', '=', ctx.orgId)
      .where('e.id', '=', item.employee_id)
      .executeTakeFirst();
    if (!employee) throw pitItemNotFound();
    if (employee.erased_at !== null || item.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên đã xóa theo yêu cầu PDPL, không xuất lại PDF được');
    }

    const [entity, tenant, firstEmployment, candidate, memberMap] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['name', 'tax_code'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', item.legal_entity_id)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select(['name', 'tax_code', 'address'])
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_hr.payroll_employment')
        .select(['effective_from'])
        .where('org_id', '=', ctx.orgId)
        .where('employee_id', '=', employee.id)
        .orderBy('effective_from', 'asc')
        .orderBy('created_at', 'asc')
        .limit(1)
        .executeTakeFirst(),
      ctx.trx
        .selectFrom('ludy_hr.candidate')
        .select(['email'])
        .where('org_id', '=', ctx.orgId)
        .where('hired_employee_id', '=', employee.id)
        .where('erased_at', 'is', null)
        .orderBy('updated_at', 'desc')
        .limit(1)
        .executeTakeFirst(),
      employee.user_id !== null ? memberProfiles(ctx.trx, [employee.user_id]) : Promise.resolve(new Map()),
    ]);

    const sealItems: { sealed: string; place: string; ref: string }[] = [];
    const subject = subjectOf(employee.id);
    if (employee.tax_code_sealed !== null) {
      sealItems.push({ sealed: employee.tax_code_sealed, place: TAX_CODE_PLACE, ref: subject });
    }
    if (employee.national_id_sealed !== null) {
      sealItems.push({ sealed: employee.national_id_sealed, place: IDENTITY_PLACE, ref: subject });
    }
    const opened = sealItems.length > 0 ? await ctx.openMany(sealItems) : [];
    let nextSealIdx = 0;
    const takeSeal = (present: boolean): string | null => {
      if (!present) return null;
      const val = opened[nextSealIdx++];
      return typeof val === 'string' ? val : null;
    };
    const employeeTaxCode = takeSeal(employee.tax_code_sealed !== null);
    const employeeIdentityNumber = takeSeal(employee.national_id_sealed !== null);

    let hireDate: string | null = firstEmployment ? iso(firstEmployment.effective_from) : null;
    if (!hireDate && Array.isArray(employee.advance_terms_snapshot)) {
      const dates = (employee.advance_terms_snapshot as { effective_from?: unknown }[])
        .map((x) => (typeof x?.effective_from === 'string' ? x.effective_from.slice(0, 10) : null))
        .filter((d): d is string => d !== null)
        .sort();
      hireDate = dates[0] ?? null;
    }

    const issuedOn = item.attested_at ? iso(item.attested_at) : vietnamToday();
    const bytes = renderPitAuthorizationPdf({
      itemId: item.id,
      taxYear: item.tax_year,
      issuedOn,
      legalEntityName: entity?.name ?? tenant?.name ?? 'Doanh nghiệp',
      legalEntityTaxCode: entity?.tax_code ?? tenant?.tax_code ?? null,
      legalEntityAddress: tenant?.address ?? null,
      employeeName: employee.display_name,
      employeeCode: defaultEmployeeCode(employee.id) ?? employee.id.slice(0, 8).toUpperCase(),
      employeeTaxCode,
      employeeIdentityNumber,
      departmentName: employee.department_name ?? null,
      jobTitle: employee.job_title ?? null,
      hireDate,
      continuous12m: item.continuous_12m,
      singleIncomeAttested: item.single_income_attested,
      employeeNote: item.employee_note,
      includeSignTags: input.includeSignTags ?? false,
    });

    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const memberEmail = employee.user_id !== null ? memberMap.get(employee.user_id)?.email ?? null : null;
    const employeeEmail = memberEmail ?? candidate?.email ?? null;

    return {
      itemId: item.id,
      filename: pitAuthorizationPdfFilename(employee.display_name, item.tax_year, item.id),
      title: pitAuthorizationPdfTitle(employee.display_name, item.tax_year),
      contentType: 'application/pdf',
      sha256,
      pdfBase64: Buffer.from(bytes).toString('base64'),
      employeeEmail,
    };
  },
});

// ============================================================================
// 3. Employee Self-Service PIT Authorization (/hr/my)
// ============================================================================
export const selfPitAuthorizationGet = defineQuery({
  name: 'hr.self.pit_authorization.get',
  input: zHrSelfPitAuthorizationGetAsk,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input): Promise<HrSelfPitAuthorizationState> => {
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) throw selfNotLinked();

    const currentYear = Number(vietnamToday().slice(0, 4));
    const taxYear = input.taxYear ?? currentYear;

    const [itemsForYear, yearRows] = await Promise.all([
      queryPitFinalizationViews(ctx.trx, ctx.orgId, {
        taxYear,
        employeeId: emp.id,
        limit: 1,
      }),
      ctx.trx
        .selectFrom('ludy_hr.pit_finalization_item')
        .select('tax_year')
        .where('org_id', '=', ctx.orgId)
        .where('employee_id', '=', emp.id)
        .orderBy('tax_year', 'desc')
        .execute(),
    ]);

    const years = new Set<number>([currentYear, currentYear - 1, taxYear]);
    for (const row of yearRows) years.add(row.tax_year);

    return {
      employeeId: emp.id,
      employeeName: emp.display_name,
      taxYear,
      signEnabled: await isSignEnabledForOrg(ctx),
      item: itemsForYear[0] ?? null,
      availableYears: [...years].sort((a, b) => b - a),
    };
  },
});

export const selfPitAuthorizationSubmit = defineCommand({
  name: 'hr.self.pit_authorization.submit',
  input: zHrSelfPitAuthorizationSubmit,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'pit_finalization_item', [
      'legal_entity_id',
      'tax_year',
      'employee_id',
      'eligibility_status',
      'continuous_12m',
      'single_income_attested',
      'authorization_status',
      'employee_note',
      'attested_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrSelfPitAuthorizationSubmitResult> => {
    const callerUserId = userOf(ctx.actor);
    const emp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!emp) throw selfNotLinked();
    if (emp.status !== 'active' || emp.erased_at !== null) {
      throw new DomainError('HR_EMPLOYEE_INACTIVE', 409, 'Chỉ nhân viên đang làm việc mới gửi được cam kết quyết toán thuế');
    }

    const existing = await ctx.trx
      .selectFrom('ludy_hr.pit_finalization_item')
      .select(['id', 'authorization_status', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('tax_year', '=', input.taxYear)
      .where('employee_id', '=', emp.id)
      .forUpdate()
      .executeTakeFirst();

    let itemId: string;
    if (!existing) {
      const inserted = await ctx.trx
        .insertInto('ludy_hr.pit_finalization_item')
        .values({
          org_id: ctx.orgId,
          legal_entity_id: emp.legal_entity_id,
          tax_year: input.taxYear,
          employee_id: emp.id,
          eligibility_status: 'unverified',
          continuous_12m: false,
          single_income_attested: input.singleIncomeAttested,
          authorization_status: 'pending_employee',
          employee_note: input.employeeNote ?? null,
          attested_at: ctx.now,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      itemId = inserted.id;
    } else {
      if (existing.erased_at !== null) {
        throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ quyết toán thuế đã xóa theo yêu cầu PDPL');
      }
      if (existing.authorization_status !== 'not_requested' && existing.authorization_status !== 'pending_employee') {
        throw invalidPitItemState('Hồ sơ 08/UQ-QTT-TNCN đã chuyển sang bước ký số hoặc đã chốt quyết toán');
      }
      await ctx.trx
        .updateTable('ludy_hr.pit_finalization_item')
        .set({
          single_income_attested: input.singleIncomeAttested,
          employee_note: input.employeeNote ?? null,
          attested_at: ctx.now,
          authorization_status: 'pending_employee',
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .execute();
      itemId = existing.id;
    }

    ctx.audit({
      itemId,
      employeeId: emp.id,
      taxYear: input.taxYear,
      singleIncomeAttested: input.singleIncomeAttested,
      employeeNote: auditValue(PIT_ITEM, 'employee_note', input.employeeNote ?? null),
    });

    return {
      itemId,
      employeeId: emp.id,
      taxYear: input.taxYear,
      singleIncomeAttested: input.singleIncomeAttested,
      authorizationStatus: 'pending_employee',
    };
  },
});

// ============================================================================
// 4. Ly AI Coworker Read Source & Audit (0 VND amounts, 0 MST/CCCD PII)
// ============================================================================
export const pitFinalizationAiSource = defineQuery({
  name: 'hr.declarations.pit_finalization.ai_source',
  input: zHrPitFinalizationSummaryAsk,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrPitFinalizationAiSource> => {
    userOf(ctx.actor);
    if (input.legalEntityId !== undefined) {
      await assertLegalEntityInScope(ctx.trx, input.legalEntityId);
    }

    const todayVn = vietnamToday(new Date());
    const [items, { rows: aiRows }] = await Promise.all([
      queryPitFinalizationViews(ctx.trx, ctx.orgId, {
        taxYear: input.taxYear,
        ...(input.legalEntityId !== undefined ? { legalEntityId: input.legalEntityId } : {}),
        limit: 200,
      }),
      sql<{ ai_stopped: boolean; budget_spent: boolean }>`
        SELECT
          (
            ludy_kernel.global_kill_switch_on('ai')
            OR EXISTS (
              SELECT 1 FROM ludy_kernel.kill_switch k
               WHERE k.org_id = ${ctx.orgId}::uuid
                 AND k.released_at IS NULL
                 AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'hr'))
            )
          ) AS ai_stopped,
          ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'hr', NULL::uuid) AS budget_spent
      `.execute(ctx.trx),
    ]);

    const counts = summarizePitCounts(items);
    const forbiddenSet = new Set<string>();
    const anonymizedItems: HrPitFinalizationAiItemFact[] = items.slice(0, 60).map((item, idx) => {
      if (item.employeeName.trim().length > 1) forbiddenSet.add(item.employeeName.trim());
      if (item.departmentName && item.departmentName.trim().length > 1) forbiddenSet.add(item.departmentName.trim());
      if (item.certificate03Ref && item.certificate03Ref.trim().length > 1) forbiddenSet.add(item.certificate03Ref.trim());
      return {
        alias: `E${idx + 1}`,
        eligibilityStatus: item.eligibilityStatus,
        authorizationStatus: item.authorizationStatus,
        continuous12m: item.continuous12m,
        singleIncomeAttested: item.singleIncomeAttested,
        certificate03Issued: item.certificate03Issued,
        hasSignEnvelope: item.signEnvelopeId !== null,
        erased: item.erased,
      };
    });

    return {
      taxYear: input.taxYear,
      todayVn,
      counts,
      items: anonymizedItems,
      forbiddenNames: [...forbiddenSet],
      aiStopped: aiRows[0]?.ai_stopped === true,
      aiBudgetSpent: aiRows[0]?.budget_spent === true,
    };
  },
});

export const pitFinalizationAiAudit = defineCommand({
  name: 'hr.declarations.pit_finalization.ai_audit',
  input: zHrPitFinalizationAiAudit,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  handler: async (ctx, input): Promise<{ ok: true }> => {
    ctx.audit({
      taxYear: input.taxYear,
      aiStatus: input.aiStatus as HrPitSummaryAiState,
      totalCount: input.totalCount,
      eligibleCount: input.eligibleCount,
      authorizedCount: input.authorizedCount,
    });
    return { ok: true };
  },
});

export const hrPitFinalizationCommands = [
  pitFinalizationSync,
  pitFinalizationUpdate,
  pitAuthorizationAttachEnvelope,
  pitFinalizationSyncSign,
  selfPitAuthorizationSubmit,
  pitFinalizationAiAudit,
];

export const hrPitFinalizationQueries = [
  pitFinalizationList,
  pitAuthorizationPdf,
  selfPitAuthorizationGet,
  pitFinalizationAiSource,
];
