// SPDX-License-Identifier: AGPL-3.0-only
// Stage 23 (S23-2, #8479): 1-click salary addendum eSign bridge & auto-sync into payroll_employment.
import { sql } from 'kysely';
import {
  isGlobalPack,
  tableWrite,
  vietnamToday,
  zHrAddendumEsignLink,
  zHrAddendumEsignSync,
  type HrAddendumEsignStatus,
  type HrAddendumEsignSyncResult,
  type HrAddendumSyncItem,
  type HrAddendumView,
  type HrJobPayChangeKind,
  type HrJobPayChangePayBasis,
  type HrJobPayChangeStatus,
  type HrProbationRoleTier,
  type LocalizationPack,
} from '@ludy/kernel-contract';
import { analyzeContractRenewalHistory, money } from '@ludy/l10n-vn';
import {
  DomainError,
  defineCommand,
  type CommandContext,
  type Lookup,
  type QueryContext,
} from '@ludy/kernel-runtime';
import { addendumNotFound, mapAddendumView } from './addendum-assets.ts';
import {
  EMPLOYMENT_COLUMNS,
  MANAGERS,
  assertLegalEntityAllowed,
  legalEntityScopeSql,
  loadEmployee,
  lockEmployeeErasure,
  prepareEmploymentTerms,
  requireActive,
  userOf,
} from './employees.ts';
import {
  applyAllowanceChangesLocked,
  assertValidManagerAssignment,
  lockManagerGraph,
  readOrgLocaleAndCurrency,
  resolvePayrollEffectiveMonth,
  resolvePreservedProbationTerms,
  rowHasAllowanceChanges,
  rowHasPayChange,
} from './job-pay-changes.ts';
import { hrManifest } from './manifest.ts';
import { isoDate as iso } from './payroll-dates.ts';
import { LINE_UPDATE_COLUMNS } from './payroll-run.ts';
import { assertDraftOrNoPayrollRun, assertStage6bNotSelfApprover, requireStage6bRole } from './stage6b-shared.ts';
import { lockOpenDraftRunsForEntities, syncOpenDraftRunsForEmployeeAllowances } from './stage8c-compensation.ts';

const addendumTarget = (input: { addendumId: string }) => ({ type: 'hr.contract_addendum', id: input.addendumId });

interface SignEnvelopeLookup {
  envelope: {
    id: string;
    status: string;
    sourceKind: string | null;
    sourceId: string | null;
    sealedFileId: string | null;
  };
}

function mapEnvelopeStatus(status: string): HrAddendumEsignStatus {
  if (status === 'completed') return 'completed';
  if (status === 'declined') return 'declined';
  if (status === 'voided') return 'voided';
  if (status === 'expired') return 'expired';
  return 'pending_sign';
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

export const addendumEsignLink = defineCommand({
  name: 'hr.addendum.esign.link',
  input: zHrAddendumEsignLink,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: addendumTarget,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'contract_addendum', [
      'sign_envelope_id',
      'signed_pdf_file_id',
      'esign_status',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrAddendumView> => {
    userOf(ctx.actor);

    const preRead = await ctx.trx
      .selectFrom('ludy_hr.contract_addendum')
      .select(['id', 'employee_id', 'legal_entity_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.addendumId)
      .executeTakeFirst();
    if (!preRead) throw addendumNotFound();
    await assertLegalEntityAllowed(ctx, preRead.legal_entity_id);
    await lockEmployeeErasure(ctx.trx, ctx.orgId, preRead.employee_id);
    await loadEmployee(ctx, preRead.employee_id);

    const addendum = await ctx.trx
      .selectFrom('ludy_hr.contract_addendum')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.addendumId)
      .forUpdate()
      .executeTakeFirst();
    if (!addendum) throw addendumNotFound();

    if (addendum.status !== 'issued') {
      throw new DomainError(
        'HR_ADDENDUM_ESIGN_NOT_ISSUED',
        409,
        'Chỉ gắn hồ sơ Ludy Ký kết cho phụ lục đang ở trạng thái đã phát hành',
      );
    }

    if (
      addendum.synced_employment_id !== null ||
      addendum.esign_status === 'completed' ||
      (addendum.sign_envelope_id !== null &&
        addendum.sign_envelope_id !== input.signEnvelopeId &&
        (addendum.esign_status === 'pending_sign' || addendum.esign_status === null))
    ) {
      throw new DomainError(
        'HR_ADDENDUM_ESIGN_ALREADY_LINKED',
        409,
        'Phụ lục này đã gắn hồ sơ ký số đang xử lý hoặc đã đồng bộ',
      );
    }

    const duplicateLink = await ctx.trx
      .selectFrom('ludy_hr.contract_addendum')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('sign_envelope_id', '=', input.signEnvelopeId)
      .where('id', '!=', addendum.id)
      .executeTakeFirst();
    if (duplicateLink) {
      throw new DomainError(
        'HR_ADDENDUM_ESIGN_ALREADY_LINKED',
        409,
        'Hồ sơ ký số này đã được gắn vào một phụ lục hợp đồng khác',
      );
    }

    if (!(await isSignEnabledForOrg(ctx))) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Tổ chức chưa bật ứng dụng Ludy Ký kết');
    }

    const envLookup = await ctx.query<SignEnvelopeLookup>('sign.envelope.get', {
      envelopeId: input.signEnvelopeId,
    });
    if (envLookup.status !== 'ok') {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Không tìm thấy hồ sơ ký số trong tổ chức');
    }

    const env = envLookup.value.envelope;
    if (env.sourceKind !== 'hr_contract') {
      throw new DomainError(
        'HR_ADDENDUM_ESIGN_SOURCE_MISMATCH',
        422,
        'Hồ sơ ký số gắn vào phụ lục phải sử dụng sourceKind = hr_contract',
      );
    }
    if (env.sourceId !== addendum.id) {
      throw new DomainError(
        'HR_ADDENDUM_ESIGN_SOURCE_MISMATCH',
        422,
        'Hồ sơ ký số này không khớp với phụ lục hợp đồng tương ứng',
      );
    }

    let nextPdfFileId = addendum.signed_pdf_file_id;
    if (env.sealedFileId !== null) {
      nextPdfFileId = env.sealedFileId;
    } else if (input.pdfFileId !== undefined) {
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

    const mappedStatus = mapEnvelopeStatus(env.status);
    const updated = await ctx.trx
      .updateTable('ludy_hr.contract_addendum')
      .set({
        sign_envelope_id: input.signEnvelopeId,
        esign_status: mappedStatus,
        signed_pdf_file_id: nextPdfFileId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', addendum.id)
      .returningAll()
      .executeTakeFirstOrThrow();

    ctx.audit({
      addendumId: addendum.id,
      employeeId: addendum.employee_id,
      signEnvelopeId: input.signEnvelopeId,
      esignStatus: mappedStatus,
      hasSignedPdf: nextPdfFileId !== null,
    });

    const linkedChangeRow = await ctx.trx
      .selectFrom('ludy_hr.employee_lifecycle_change')
      .select([
        'status',
        'previous_pay_basis',
        'new_pay_basis',
        'previous_base_wage',
        'new_base_wage',
        'previous_hourly_rate',
        'new_hourly_rate',
        'previous_piece_rate',
        'new_piece_rate',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('contract_addendum_id', '=', updated.id)
      .executeTakeFirst();

    return mapAddendumView(
      updated,
      linkedChangeRow
        ? {
            status: linkedChangeRow.status as HrJobPayChangeStatus,
            hasPay: rowHasPayChange(linkedChangeRow),
          }
        : null,
    );
  },
});

async function applyCompletedAddendum(
  ctx: CommandContext,
  callerUserId: string,
  role: ReturnType<typeof requireStage6bRole>,
  addendum: {
    id: string;
    legal_entity_id: string;
    employee_id: string;
    employment_id: string | null;
    effective_on: Date | string;
    new_pay_rate: string | null;
    new_title: string | null;
    created_by: string | null;
  },
  nextPdfFileId: string | null,
  linkedPayOverride?: {
    changeKind?: HrJobPayChangeKind | null;
    payBasis: HrJobPayChangePayBasis | null;
    baseWage: string | null;
    hourlyRate: string | null;
    pieceRate: string | null;
  } | null,
): Promise<string> {
  const employee = await loadEmployee(ctx, addendum.employee_id);
  requireActive(employee);
  await assertStage6bNotSelfApprover(
    ctx.trx,
    ctx.orgId,
    callerUserId,
    role,
    addendum.employee_id,
    addendum.created_by,
    true,
  );

  const effectiveOn = iso(addendum.effective_on);
  const payrollLockMonth =
    linkedPayOverride !== null && linkedPayOverride !== undefined
      ? resolvePayrollEffectiveMonth(effectiveOn).payrollEffectiveMonth
      : effectiveOn.slice(0, 7);
  await assertDraftOrNoPayrollRun(ctx.trx, ctx.orgId, addendum.legal_entity_id, payrollLockMonth);

  const empRows = await ctx.trx
    .selectFrom('ludy_hr.payroll_employment')
    .select([
      'id',
      'legal_entity_id',
      'effective_from',
      'contract_type',
      'contract_form',
      'term_months',
      'contract_end_on',
      'fixed_term_sequence',
      'probation_role_tier',
      'probation_end_on',
      'probation_wage',
      'region',
      'base_wage',
      'pay_function',
      'pay_basis',
      'hourly_rate',
      'piece_rate',
      'scheduled_hours_per_day',
      'tax_resident',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('employee_id', '=', addendum.employee_id)
    .orderBy('effective_from', 'desc')
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .execute();

  if (empRows.some((r) => r.legal_entity_id === addendum.legal_entity_id && iso(r.effective_from) === effectiveOn)) {
    throw new DomainError(
      'HR_ADDENDUM_SYNC_CONFLICT',
      409,
      'Nhân viên đã có dòng hợp đồng lương hiệu lực cùng ngày với phụ lục này',
    );
  }

  const base =
    empRows.find((r) => r.legal_entity_id === addendum.legal_entity_id && iso(r.effective_from) < effectiveOn) ??
    (addendum.employment_id
      ? empRows.find((r) => r.id === addendum.employment_id && r.legal_entity_id === addendum.legal_entity_id)
      : undefined) ??
    empRows.find((r) => r.legal_entity_id === addendum.legal_entity_id);
  if (!base) {
    throw new DomainError(
      'HR_EMPLOYMENT_NOT_FOUND',
      404,
      'Không tìm thấy hợp đồng lao động gốc của nhân viên để đồng bộ phụ lục',
    );
  }

  let payBasis: HrJobPayChangePayBasis = base.pay_basis;
  let baseWage = base.base_wage;
  let hourlyRate = base.hourly_rate;
  let pieceRate = base.piece_rate;

  const hasLinkedPayOverride =
    linkedPayOverride !== null &&
    linkedPayOverride !== undefined &&
    (linkedPayOverride.payBasis !== null ||
      linkedPayOverride.baseWage !== null ||
      linkedPayOverride.hourlyRate !== null ||
      linkedPayOverride.pieceRate !== null);

  if (hasLinkedPayOverride) {
    payBasis = linkedPayOverride.payBasis ?? base.pay_basis;
    baseWage = linkedPayOverride.baseWage ?? base.base_wage;
    hourlyRate = linkedPayOverride.hourlyRate ?? base.hourly_rate;
    pieceRate = linkedPayOverride.pieceRate ?? base.piece_rate;
  } else if (addendum.new_pay_rate !== null) {
    const nextRateDec = money(addendum.new_pay_rate).toDecimalPlaces(2);
    if (nextRateDec.lte(0)) {
      throw new DomainError(
        'HR_ADDENDUM_INVALID_PAY_RATE',
        422,
        'Mức lương mới trong phụ lục phải lớn hơn 0 khi đồng bộ hợp đồng lương',
      );
    }
    const nextRateStr = nextRateDec.toFixed(2);
    if (base.pay_basis === 'monthly') {
      baseWage = nextRateStr;
    } else if (base.pay_basis === 'hourly') {
      hourlyRate = nextRateStr;
    } else if (base.pay_basis === 'piece_rate') {
      pieceRate = nextRateStr;
    }
  }

  const contractEndOn = base.contract_end_on !== null ? iso(base.contract_end_on) : null;
  let contractAnchorStart: string | undefined;
  if (contractEndOn !== null) {
    const historyUpToBase = empRows
      .filter((r) => r.legal_entity_id === addendum.legal_entity_id && iso(r.effective_from) <= iso(base.effective_from))
      .map((r) => ({
        effectiveFrom: iso(r.effective_from),
        contractType: r.contract_type,
        contractForm: r.contract_form,
        termMonths: r.term_months,
        contractEndOn: r.contract_end_on !== null ? iso(r.contract_end_on) : null,
        fixedTermSequence: r.fixed_term_sequence,
        probationEndOn: r.probation_end_on !== null ? iso(r.probation_end_on) : null,
      }));
    const art20 =
      historyUpToBase.length > 0 ? analyzeContractRenewalHistory(historyUpToBase) : null;
    contractAnchorStart = art20?.activeContractStartDate ?? iso(base.effective_from);
  }
  const preservedProbation = resolvePreservedProbationTerms({
    changeKind: linkedPayOverride?.changeKind,
    effectiveOn,
    baselinePayBasis: base.pay_basis,
    nextPayBasis: payBasis,
    probationRoleTier: base.probation_role_tier as HrProbationRoleTier | null,
    probationEndOn: base.probation_end_on,
    probationWage: base.probation_wage,
  });
  const tenantLocale = await ctx.trx
    .selectFrom('ludy_kernel.tenant')
    .select(['localization_pack'])
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  const localizationPack: LocalizationPack =
    tenantLocale?.localization_pack === 'global' ? 'global' : 'vn';

  const prepared = prepareEmploymentTerms(
    {
      effectiveFrom: effectiveOn,
      contractType: base.contract_type,
      region: base.region,
      baseWage,
      payFunction: base.pay_function,
      payBasis,
      ...(hourlyRate !== null ? { hourlyRate } : {}),
      ...(pieceRate !== null ? { pieceRate } : {}),
      ...(base.scheduled_hours_per_day !== null ? { scheduledHoursPerDay: base.scheduled_hours_per_day } : {}),
      taxResident: base.tax_resident,
      ...(base.contract_form !== null ? { contractForm: base.contract_form } : {}),
      ...(base.term_months !== null ? { termMonths: base.term_months } : {}),
      ...(contractEndOn !== null ? { contractEndOn } : {}),
      ...(base.fixed_term_sequence !== null ? { fixedTermSequence: base.fixed_term_sequence } : {}),
      ...preservedProbation,
    },
    base.pay_function,
    {
      ...(contractAnchorStart !== undefined ? { contractAnchorStart } : {}),
      isGlobalPack: isGlobalPack(localizationPack),
    },
  );

  const inserted = await ctx.trx
    .insertInto('ludy_hr.payroll_employment')
    .values({
      org_id: ctx.orgId,
      legal_entity_id: addendum.legal_entity_id,
      employee_id: addendum.employee_id,
      ...prepared,
      created_by: callerUserId,
      created_at: ctx.now,
    })
    .returning('id')
    .executeTakeFirstOrThrow();

  if (addendum.new_title !== null) {
    const trimmedTitle = addendum.new_title.trim().slice(0, 160).trim();
    const todayVn = vietnamToday(ctx.now);
    if (trimmedTitle.length > 0 && effectiveOn <= todayVn) {
      const newerTitles = await ctx.trx
        .selectFrom('ludy_hr.contract_addendum')
        .select(['id', 'new_title'])
        .where('org_id', '=', ctx.orgId)
        .where('employee_id', '=', addendum.employee_id)
        .where('id', '!=', addendum.id)
        .where('synced_employment_id', 'is not', null)
        .where('new_title', 'is not', null)
        .where('effective_on', '>', effectiveOn)
        .where('effective_on', '<=', todayVn)
        .execute();
      const hasNewerEffectiveTitle =
        newerTitles.some((row) => row.new_title !== null && row.new_title.trim().length > 0) ||
        (
          await ctx.trx
            .selectFrom('ludy_hr.employee_lifecycle_change')
            .select(['new_job_title'])
            .where('org_id', '=', ctx.orgId)
            .where('employee_id', '=', addendum.employee_id)
            .where('status', '=', 'applied')
            .where('new_job_title', 'is not', null)
            .where('effective_on', '>', effectiveOn)
            .where('effective_on', '<=', todayVn)
            .execute()
        ).some((row) => row.new_job_title !== null && row.new_job_title.trim().length > 0);
      if (!hasNewerEffectiveTitle) {
        const currentEmp = await ctx.trx
          .selectFrom('ludy_hr.payroll_employee')
          .select('job_title')
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', addendum.employee_id)
          .executeTakeFirst();
        if (currentEmp && trimmedTitle !== currentEmp.job_title) {
          await ctx.trx
            .updateTable('ludy_hr.payroll_employee')
            .set({ job_title: trimmedTitle, updated_at: ctx.now })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', addendum.employee_id)
            .execute();
        }
      }
    }
  }

  await ctx.trx
    .updateTable('ludy_hr.contract_addendum')
    .set({
      esign_status: 'completed',
      signed_pdf_file_id: nextPdfFileId,
      synced_employment_id: inserted.id,
      synced_at: ctx.now,
      updated_at: ctx.now,
    })
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', addendum.id)
    .execute();

  return inserted.id;
}

export const addendumEsignSync = defineCommand({
  name: 'hr.addendum.esign.sync',
  input: zHrAddendumEsignSync,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'contract_addendum', [
      'esign_status',
      'signed_pdf_file_id',
      'synced_employment_id',
      'synced_at',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'employee_lifecycle_change', [
      'status',
      'applied_employment_id',
      'applied_by',
      'applied_at',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_employment', EMPLOYMENT_COLUMNS),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_employee', [
      'job_title',
      'department_id',
      'home_location_id',
      'manager_employee_id',
      'advance_terms_snapshot',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'recurring_allowance', [
      'org_id',
      'legal_entity_id',
      'employee_id',
      'code',
      'label',
      'amount',
      'tax_exempt_amount',
      'named_in_contract',
      'calc_basis',
      'prorate_cap_days',
      'active',
      'effective_from',
      'effective_to',
      'created_by',
      'created_at',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'kpi_commission_entry', ['payroll_run_id', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_line', [...LINE_UPDATE_COLUMNS]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_run', ['updated_at']),
  ],
  handler: async (ctx, input): Promise<HrAddendumEsignSyncResult> => {
    const callerUserId = userOf(ctx.actor);
    const role = requireStage6bRole(ctx.role);

    if (input.legalEntityId !== undefined) {
      await assertLegalEntityAllowed(ctx, input.legalEntityId);
    }

    if (input.addendumId !== undefined) {
      const target = await ctx.trx
        .selectFrom('ludy_hr.contract_addendum')
        .select(['id', 'legal_entity_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.addendumId)
        .executeTakeFirst();
      if (!target) throw addendumNotFound();
      await assertLegalEntityAllowed(ctx, target.legal_entity_id);
    }

    if (input.employeeId !== undefined) {
      const emp = await ctx.trx
        .selectFrom('ludy_hr.payroll_employee')
        .select(['id', 'legal_entity_id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.employeeId)
        .executeTakeFirst();
      if (!emp) throw new DomainError('HR_EMPLOYEE_NOT_FOUND', 404, 'Không tìm thấy nhân viên này');
      await assertLegalEntityAllowed(ctx, emp.legal_entity_id);
    }

    if (!(await isSignEnabledForOrg(ctx))) {
      return {
        checkedCount: 0,
        completedCount: 0,
        declinedCount: 0,
        syncedCount: 0,
        skippedConflictCount: 0,
        items: [],
      };
    }

    let q = ctx.trx
      .selectFrom('ludy_hr.contract_addendum as a')
      .innerJoin('ludy_hr.payroll_employee as e', (j) =>
        j.onRef('e.org_id', '=', 'a.org_id').onRef('e.id', '=', 'a.employee_id'),
      )
      .select([
        'a.id',
        'a.employee_id',
        'a.legal_entity_id',
      ])
      .where('a.org_id', '=', ctx.orgId)
      .where('a.status', '=', 'issued')
      .where('a.sign_envelope_id', 'is not', null)
      .where('a.synced_employment_id', 'is', null)
      .where('e.erased_at', 'is', null)
      .where(legalEntityScopeSql('a.legal_entity_id'));

    if (input.addendumId !== undefined) {
      q = q.where('a.id', '=', input.addendumId);
    } else {
      const todayVnBatch = vietnamToday(ctx.now);
      q = q.where((eb) =>
        eb.or([
          eb('a.esign_status', 'is', null),
          eb('a.esign_status', '=', 'pending_sign'),
          eb.and([
            eb('a.esign_status', '=', 'completed'),
            // Exclude linked non-pay addenda whose sealed PDF is recorded and whose lifecycle change
            // is already applied or still future-dated so batch sync never re-scans or starves limit(50).
            eb.not(
              eb.and([
                eb('a.new_pay_rate', 'is', null),
                eb('a.signed_pdf_file_id', 'is not', null),
                eb.exists(
                  eb
                    .selectFrom('ludy_hr.employee_lifecycle_change as lc')
                    .select('lc.id')
                    .whereRef('lc.org_id', '=', 'a.org_id')
                    .whereRef('lc.contract_addendum_id', '=', 'a.id')
                    .where(
                      sql<boolean>`(lc.new_pay_basis IS NULL OR lc.new_pay_basis = lc.previous_pay_basis)
                        AND (lc.new_base_wage IS NULL OR lc.new_base_wage = lc.previous_base_wage)
                        AND (lc.new_hourly_rate IS NULL OR lc.new_hourly_rate = lc.previous_hourly_rate)
                        AND (lc.new_piece_rate IS NULL OR lc.new_piece_rate = lc.previous_piece_rate)`,
                    )
                    .where((lcEb) =>
                      lcEb.or([
                        lcEb('lc.status', '=', 'applied'),
                        lcEb.and([
                          lcEb('lc.status', '=', 'scheduled'),
                          lcEb('lc.effective_on', '>', todayVnBatch),
                        ]),
                      ]),
                    ),
                ),
              ]),
            ),
          ]),
        ]),
      );
    }
    if (input.employeeId !== undefined) {
      q = q.where('a.employee_id', '=', input.employeeId);
    }
    if (input.legalEntityId !== undefined) {
      q = q.where('a.legal_entity_id', '=', input.legalEntityId);
    }

    const candidates = await q
      .orderBy('a.effective_on', 'asc')
      .orderBy('a.created_at', 'asc')
      .limit(50)
      .execute();

    let checkedCount = 0;
    let completedCount = 0;
    let declinedCount = 0;
    let syncedCount = 0;
    let skippedConflictCount = 0;
    const items: HrAddendumSyncItem[] = [];
    const singleTargeted = input.addendumId !== undefined;

    // Pre-acquire ALL coarse manager-graph locks across the batch in canonical sorted
    // legal_entity_id order BEFORE acquiring any per-employee lockEmployeeErasure lock
    // (matches modules/hr/src/job-pay-changes.ts to prevent lock-order deadlocks).
    const linkedByAddendumId = new Map<string, { id: string; new_manager_employee_id: string | null }>();
    if (candidates.length > 0) {
      const linkedRowsPre = await ctx.trx
        .selectFrom('ludy_hr.employee_lifecycle_change')
        .select(['id', 'contract_addendum_id', 'legal_entity_id', 'new_manager_employee_id', 'effective_on', 'allowance_changes'])
        .where('org_id', '=', ctx.orgId)
        .where('contract_addendum_id', 'in', candidates.map((c) => c.id))
        .execute();
      // Canonical lock order matching kpiCommissionApprove: all open draft + effective payroll runs -> manager graph locks -> erasure locks.
      const allowanceLinked = linkedRowsPre.filter((r) => rowHasAllowanceChanges(r));
      if (allowanceLinked.length > 0) {
        await lockOpenDraftRunsForEntities(
          ctx.trx,
          ctx.orgId,
          allowanceLinked.map((r) => r.legal_entity_id),
          allowanceLinked.map((r) => ({
            legalEntityId: r.legal_entity_id,
            month: resolvePayrollEffectiveMonth(iso(r.effective_on)).payrollEffectiveMonth,
          })),
        );
      }
      const managerLockEntities = Array.from(
        new Set(
          linkedRowsPre
            .filter((r) => r.new_manager_employee_id !== null)
            .map((r) => r.legal_entity_id),
        ),
      ).sort();
      for (const row of linkedRowsPre) {
        if (row.contract_addendum_id !== null) {
          linkedByAddendumId.set(row.contract_addendum_id, {
            id: row.id,
            new_manager_employee_id: row.new_manager_employee_id,
          });
        }
      }
      for (const entityId of managerLockEntities) {
        await lockManagerGraph(ctx.trx, ctx.orgId, entityId);
      }
    }

    for (const candidate of candidates) {
      // Canonical lock order matching modules/hr/src/job-pay-changes.ts:
      //   1. lockManagerGraph (already acquired for all relevant legal entities above)
      //   2. lockEmployeeErasure (fine, per employee)
      //   3. employee_lifecycle_change FOR UPDATE
      //   4. contract_addendum FOR UPDATE
      await lockEmployeeErasure(ctx.trx, ctx.orgId, candidate.employee_id);
      const linkedChangePre = linkedByAddendumId.get(candidate.id);
      const linkedChange = linkedChangePre
        ? await ctx.trx
            .selectFrom('ludy_hr.employee_lifecycle_change')
            .select([
              'id',
              'change_kind',
              'effective_on',
              'status',
              'currency',
              'allowance_changes',
              'applied_employment_id',
              'new_job_title',
              'new_department_id',
              'new_home_location_id',
              'new_manager_employee_id',
              'previous_pay_basis',
              'new_pay_basis',
              'previous_base_wage',
              'new_base_wage',
              'previous_hourly_rate',
              'new_hourly_rate',
              'previous_piece_rate',
              'new_piece_rate',
            ])
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', linkedChangePre.id)
            .forUpdate()
            .executeTakeFirst()
        : undefined;

      const locked = await ctx.trx
        .selectFrom('ludy_hr.contract_addendum')
        .select([
          'id',
          'legal_entity_id',
          'employee_id',
          'employment_id',
          'addendum_number',
          'effective_on',
          'new_pay_rate',
          'new_title',
          'status',
          'sign_envelope_id',
          'signed_pdf_file_id',
          'esign_status',
          'synced_employment_id',
          'created_by',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', candidate.id)
        .forUpdate()
        .executeTakeFirst();

      if (
        !locked ||
        locked.status !== 'issued' ||
        locked.sign_envelope_id === null ||
        locked.synced_employment_id !== null
      ) {
        continue;
      }

      let envLookup: Lookup<SignEnvelopeLookup>;
      try {
        envLookup = await ctx.query<SignEnvelopeLookup>('sign.envelope.get', {
          envelopeId: locked.sign_envelope_id,
        });
      } catch (err) {
        if (err instanceof DomainError && err.code === 'SIGN_ENVELOPE_NOT_FOUND') continue;
        throw err;
      }
      if (envLookup.status !== 'ok') continue;

      const env = envLookup.value.envelope;
      const mappedStatus = mapEnvelopeStatus(env.status);
      const effectiveOn = iso(locked.effective_on);
      const linkedHasPay = linkedChange
        ? rowHasPayChange(linkedChange) || locked.new_pay_rate !== null
        : true;
      const todayVn = vietnamToday(ctx.now);
      const isDueNow = effectiveOn <= todayVn;
      const nextPdfFileId = env.sealedFileId ?? locked.signed_pdf_file_id;

      // Idempotency guard: a linked non-pay addendum leaves synced_employment_id NULL on purpose,
      // so skip re-processing once eSign completion is recorded and no due profile update remains.
      if (
        mappedStatus === 'completed' &&
        linkedChange &&
        !linkedHasPay &&
        locked.esign_status === 'completed' &&
        locked.signed_pdf_file_id === nextPdfFileId &&
        (linkedChange.status === 'applied' || (linkedChange.status === 'scheduled' && !isDueNow))
      ) {
        continue;
      }

      checkedCount += 1;

      if (mappedStatus === 'pending_sign') {
        if (locked.esign_status !== 'pending_sign') {
          await ctx.trx
            .updateTable('ludy_hr.contract_addendum')
            .set({ esign_status: 'pending_sign', updated_at: ctx.now })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', locked.id)
            .execute();
        }
        items.push({
          addendumId: locked.id,
          employeeId: locked.employee_id,
          addendumNumber: locked.addendum_number,
          effectiveOn,
          signEnvelopeId: locked.sign_envelope_id,
          esignStatus: 'pending_sign',
          outcome: 'pending',
          syncedEmploymentId: null,
          errorCode: null,
          errorMessage: null,
        });
        continue;
      }

      if (mappedStatus === 'declined' || mappedStatus === 'voided' || mappedStatus === 'expired') {
        declinedCount += 1;
        if (locked.esign_status !== 'completed' && locked.esign_status !== mappedStatus) {
          await ctx.trx
            .updateTable('ludy_hr.contract_addendum')
            .set({ esign_status: mappedStatus, updated_at: ctx.now })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', locked.id)
            .execute();
        }
        items.push({
          addendumId: locked.id,
          employeeId: locked.employee_id,
          addendumNumber: locked.addendum_number,
          effectiveOn,
          signEnvelopeId: locked.sign_envelope_id,
          esignStatus: mappedStatus,
          outcome: 'declined',
          syncedEmploymentId: null,
          errorCode: null,
          errorMessage: null,
        });
        continue;
      }

      completedCount += 1;
      await sql`SAVEPOINT s43_addendum_sync_item`.execute(ctx.trx);
      try {
        if (linkedChange && iso(linkedChange.effective_on) !== effectiveOn) {
          throw new DomainError(
            'HR_ADDENDUM_SYNC_CONFLICT',
            409,
            'Ngày hiệu lực của phụ lục không khớp với yêu cầu thay đổi công việc hoặc lương liên kết',
          );
        }
        let syncedEmploymentId: string | null = null;
        if (linkedChange && !linkedHasPay) {
          // Non-pay linked lifecycle change (title, department, location, manager only):
          // NEVER insert a synthetic payroll_employment row here, because cloning today's pay onto a
          // future effective_on date would silently revert any intervening scheduled pay raise.
          if (linkedChange.status === 'cancelled' || linkedChange.status === 'rejected') {
            throw new DomainError(
              'HR_ADDENDUM_LINKED_CHANGE_CLOSED',
              409,
              'Yêu cầu thay đổi công việc hoặc lương liên kết với phụ lục này đã bị hủy hoặc từ chối',
            );
          }
          if (linkedChange.status === 'pending_approval') {
            throw new DomainError(
              'HR_ADDENDUM_LINKED_CHANGE_NOT_APPROVED',
              409,
              'Yêu cầu thay đổi công việc hoặc lương liên kết với phụ lục này chưa được phê duyệt',
            );
          }
          const employee = await loadEmployee(ctx, locked.employee_id);
          if (linkedChange.status !== 'applied') {
            requireActive(employee);
            await assertStage6bNotSelfApprover(
              ctx.trx,
              ctx.orgId,
              callerUserId,
              role,
              locked.employee_id,
              locked.created_by,
              true,
            );
          }
          if (linkedChange.status === 'scheduled' && isDueNow && linkedChange.new_manager_employee_id !== null) {
            await assertValidManagerAssignment(
              ctx.trx,
              ctx.orgId,
              locked.legal_entity_id,
              locked.employee_id,
              linkedChange.new_manager_employee_id,
            );
          }

          await ctx.trx
            .updateTable('ludy_hr.contract_addendum')
            .set({
              esign_status: 'completed',
              signed_pdf_file_id: nextPdfFileId,
              updated_at: ctx.now,
            })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', locked.id)
            .execute();

          if (linkedChange.status === 'scheduled' && isDueNow) {
            const wantsTitle = linkedChange.new_job_title !== null && linkedChange.new_job_title.trim().length > 0;
            const wantsDept = linkedChange.new_department_id !== null;
            const wantsLoc = linkedChange.new_home_location_id !== null;
            const wantsMgr = linkedChange.new_manager_employee_id !== null;
            if (wantsTitle || wantsDept || wantsLoc || wantsMgr) {
              const newerApplied = await ctx.trx
                .selectFrom('ludy_hr.employee_lifecycle_change')
                .select([
                  'new_job_title',
                  'new_department_id',
                  'new_home_location_id',
                  'new_manager_employee_id',
                ])
                .where('org_id', '=', ctx.orgId)
                .where('employee_id', '=', locked.employee_id)
                .where('id', '!=', linkedChange.id)
                .where('status', '=', 'applied')
                .where('effective_on', '>', effectiveOn)
                .where('effective_on', '<=', todayVn)
                .execute();
              let hasNewerTitle = newerApplied.some(
                (r) => r.new_job_title !== null && r.new_job_title.trim().length > 0,
              );
              if (wantsTitle && !hasNewerTitle) {
                const newerAddendumTitles = await ctx.trx
                  .selectFrom('ludy_hr.contract_addendum')
                  .select(['new_title'])
                  .where('org_id', '=', ctx.orgId)
                  .where('employee_id', '=', locked.employee_id)
                  .where('id', '!=', locked.id)
                  .where('synced_employment_id', 'is not', null)
                  .where('new_title', 'is not', null)
                  .where('effective_on', '>', effectiveOn)
                  .where('effective_on', '<=', todayVn)
                  .execute();
                hasNewerTitle = newerAddendumTitles.some(
                  (r) => r.new_title !== null && r.new_title.trim().length > 0,
                );
              }
              const hasNewerDept = newerApplied.some((r) => r.new_department_id !== null);
              const hasNewerLoc = newerApplied.some((r) => r.new_home_location_id !== null);
              const hasNewerMgr = newerApplied.some((r) => r.new_manager_employee_id !== null);

              const jobPatch: {
                job_title?: string;
                department_id?: string;
                home_location_id?: string;
                manager_employee_id?: string;
                updated_at: Date;
              } = { updated_at: ctx.now };
              let hasJobPatch = false;
              if (wantsTitle && !hasNewerTitle) {
                jobPatch.job_title = linkedChange.new_job_title!.trim().slice(0, 160);
                hasJobPatch = true;
              }
              if (wantsDept && !hasNewerDept) {
                jobPatch.department_id = linkedChange.new_department_id!;
                hasJobPatch = true;
              }
              if (wantsLoc && !hasNewerLoc) {
                jobPatch.home_location_id = linkedChange.new_home_location_id!;
                hasJobPatch = true;
              }
              if (wantsMgr && !hasNewerMgr) {
                jobPatch.manager_employee_id = linkedChange.new_manager_employee_id!;
                hasJobPatch = true;
              }
              if (hasJobPatch) {
                await ctx.trx
                  .updateTable('ludy_hr.payroll_employee')
                  .set(jobPatch)
                  .where('org_id', '=', ctx.orgId)
                  .where('id', '=', locked.employee_id)
                  .execute();
              }
            }
            if (rowHasAllowanceChanges(linkedChange)) {
              const locale = await readOrgLocaleAndCurrency(ctx.trx, ctx.orgId);
              await applyAllowanceChangesLocked(ctx, callerUserId, {
                legalEntityId: locked.legal_entity_id,
                employeeId: locked.employee_id,
                effectiveOn,
                currency: linkedChange.currency,
                localizationPack: locale.localizationPack,
                rawAllowanceChanges: linkedChange.allowance_changes,
                excludeChangeId: linkedChange.id,
              });
              await syncOpenDraftRunsForEmployeeAllowances(ctx, locked.legal_entity_id, locked.employee_id);
            }
            await ctx.trx
              .updateTable('ludy_hr.employee_lifecycle_change')
              .set({
                status: 'applied',
                applied_employment_id: null,
                applied_by: callerUserId,
                applied_at: ctx.now,
                updated_at: ctx.now,
              })
              .where('org_id', '=', ctx.orgId)
              .where('id', '=', linkedChange.id)
              .execute();
          }
        } else if (linkedChange && linkedChange.applied_employment_id !== null) {
          // Anti-double-sync guard: linked employee_lifecycle_change already inserted the
          // payroll_employment row. Reuse its ID and stamp contract_addendum as completed/synced.
          syncedEmploymentId = linkedChange.applied_employment_id;
          await ctx.trx
            .updateTable('ludy_hr.contract_addendum')
            .set({
              esign_status: 'completed',
              signed_pdf_file_id: nextPdfFileId,
              synced_employment_id: syncedEmploymentId,
              synced_at: ctx.now,
              updated_at: ctx.now,
            })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', locked.id)
            .execute();
        } else {
          if (linkedChange && (linkedChange.status === 'cancelled' || linkedChange.status === 'rejected')) {
            throw new DomainError(
              'HR_ADDENDUM_LINKED_CHANGE_CLOSED',
              409,
              'Yêu cầu thay đổi công việc hoặc lương liên kết với phụ lục này đã bị hủy hoặc từ chối',
            );
          }
          if (linkedChange && linkedChange.status === 'pending_approval') {
            throw new DomainError(
              'HR_ADDENDUM_LINKED_CHANGE_NOT_APPROVED',
              409,
              'Yêu cầu thay đổi công việc hoặc lương liên kết với phụ lục này chưa được phê duyệt',
            );
          }
          // Validate manager assignment BEFORE any writes when a due linked change updates manager.
          if (
            linkedChange &&
            linkedChange.status === 'scheduled' &&
            isDueNow &&
            linkedChange.new_manager_employee_id !== null
          ) {
            await assertValidManagerAssignment(
              ctx.trx,
              ctx.orgId,
              locked.legal_entity_id,
              locked.employee_id,
              linkedChange.new_manager_employee_id,
            );
          }
          syncedEmploymentId = await applyCompletedAddendum(
            ctx,
            callerUserId,
            role,
            locked,
            nextPdfFileId,
            linkedChange
              ? {
                  changeKind: linkedChange.change_kind as HrJobPayChangeKind,
                  payBasis: linkedChange.new_pay_basis as HrJobPayChangePayBasis | null,
                  baseWage: linkedChange.new_base_wage,
                  hourlyRate: linkedChange.new_hourly_rate,
                  pieceRate: linkedChange.new_piece_rate,
                }
              : null,
          );
          if (linkedChange && linkedChange.status === 'scheduled') {
            const hasDeferredProfileFields =
              linkedChange.new_job_title !== null ||
              linkedChange.new_department_id !== null ||
              linkedChange.new_home_location_id !== null ||
              linkedChange.new_manager_employee_id !== null ||
              rowHasAllowanceChanges(linkedChange);
            if (isDueNow) {
              if (rowHasAllowanceChanges(linkedChange)) {
                const locale = await readOrgLocaleAndCurrency(ctx.trx, ctx.orgId);
                await applyAllowanceChangesLocked(ctx, callerUserId, {
                  legalEntityId: locked.legal_entity_id,
                  employeeId: locked.employee_id,
                  effectiveOn,
                  currency: linkedChange.currency,
                  localizationPack: locale.localizationPack,
                  rawAllowanceChanges: linkedChange.allowance_changes,
                  excludeChangeId: linkedChange.id,
                });
                await syncOpenDraftRunsForEmployeeAllowances(ctx, locked.legal_entity_id, locked.employee_id);
              }
              const wantsDept = linkedChange.new_department_id !== null;
              const wantsLoc = linkedChange.new_home_location_id !== null;
              const wantsMgr = linkedChange.new_manager_employee_id !== null;
              if (wantsDept || wantsLoc || wantsMgr) {
                const newerApplied = await ctx.trx
                  .selectFrom('ludy_hr.employee_lifecycle_change')
                  .select([
                    'new_department_id',
                    'new_home_location_id',
                    'new_manager_employee_id',
                  ])
                  .where('org_id', '=', ctx.orgId)
                  .where('employee_id', '=', locked.employee_id)
                  .where('id', '!=', linkedChange.id)
                  .where('status', '=', 'applied')
                  .where('effective_on', '>', effectiveOn)
                  .where('effective_on', '<=', todayVn)
                  .execute();
                const hasNewerDept = newerApplied.some((r) => r.new_department_id !== null);
                const hasNewerLoc = newerApplied.some((r) => r.new_home_location_id !== null);
                const hasNewerMgr = newerApplied.some((r) => r.new_manager_employee_id !== null);

                const jobPatch: {
                  department_id?: string;
                  home_location_id?: string;
                  manager_employee_id?: string;
                  updated_at: Date;
                } = { updated_at: ctx.now };
                let hasJobPatch = false;
                if (wantsDept && !hasNewerDept) {
                  jobPatch.department_id = linkedChange.new_department_id!;
                  hasJobPatch = true;
                }
                if (wantsLoc && !hasNewerLoc) {
                  jobPatch.home_location_id = linkedChange.new_home_location_id!;
                  hasJobPatch = true;
                }
                if (wantsMgr && !hasNewerMgr) {
                  jobPatch.manager_employee_id = linkedChange.new_manager_employee_id!;
                  hasJobPatch = true;
                }
                if (hasJobPatch) {
                  await ctx.trx
                    .updateTable('ludy_hr.payroll_employee')
                    .set(jobPatch)
                    .where('org_id', '=', ctx.orgId)
                    .where('id', '=', locked.employee_id)
                    .execute();
                }
              }
            }
            // If future-dated and profile mutations remain pending for effectiveOn, keep status = 'scheduled'
            // so hr.job_pay_change.apply_due applies job_title/department/location/manager on effectiveOn
            // while reusing contract_addendum.synced_employment_id without double-inserting payroll_employment.
            if (isDueNow || !hasDeferredProfileFields) {
              await ctx.trx
                .updateTable('ludy_hr.employee_lifecycle_change')
                .set({
                  status: 'applied',
                  applied_employment_id: syncedEmploymentId,
                  applied_by: callerUserId,
                  applied_at: ctx.now,
                  updated_at: ctx.now,
                })
                .where('org_id', '=', ctx.orgId)
                .where('id', '=', linkedChange.id)
                .execute();
            }
          }
        }
        await sql`RELEASE SAVEPOINT s43_addendum_sync_item`.execute(ctx.trx);
        syncedCount += 1;
        items.push({
          addendumId: locked.id,
          employeeId: locked.employee_id,
          addendumNumber: locked.addendum_number,
          effectiveOn,
          signEnvelopeId: locked.sign_envelope_id,
          esignStatus: 'completed',
          outcome: 'synced',
          syncedEmploymentId,
          errorCode: null,
          errorMessage: null,
        });
      } catch (err) {
        await sql`ROLLBACK TO SAVEPOINT s43_addendum_sync_item`.execute(ctx.trx);
        await sql`RELEASE SAVEPOINT s43_addendum_sync_item`.execute(ctx.trx);
        if (!(err instanceof DomainError)) throw err;
        if (singleTargeted) throw err;
        skippedConflictCount += 1;
        items.push({
          addendumId: locked.id,
          employeeId: locked.employee_id,
          addendumNumber: locked.addendum_number,
          effectiveOn,
          signEnvelopeId: locked.sign_envelope_id,
          esignStatus: locked.esign_status ?? 'pending_sign',
          outcome: 'skipped_conflict',
          syncedEmploymentId: null,
          errorCode: err.code,
          errorMessage: err.message,
        });
      }
    }

    ctx.audit({
      checkedCount,
      completedCount,
      declinedCount,
      syncedCount,
      skippedConflictCount,
      ...(input.addendumId !== undefined ? { addendumId: input.addendumId } : {}),
      ...(input.employeeId !== undefined ? { employeeId: input.employeeId } : {}),
      ...(input.legalEntityId !== undefined ? { legalEntityId: input.legalEntityId } : {}),
    });

    return {
      checkedCount,
      completedCount,
      declinedCount,
      syncedCount,
      skippedConflictCount,
      items,
    };
  },
});

export const hrAddendumEsignCommands = [addendumEsignLink, addendumEsignSync];
