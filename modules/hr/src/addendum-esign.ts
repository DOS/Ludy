// SPDX-License-Identifier: AGPL-3.0-only
// Stage 23 (S23-2, #8479): 1-click salary addendum eSign bridge & auto-sync into payroll_employment.
import {
  tableWrite,
  vietnamToday,
  zHrAddendumEsignLink,
  zHrAddendumEsignSync,
  type HrAddendumEsignStatus,
  type HrAddendumEsignSyncResult,
  type HrAddendumSyncItem,
  type HrAddendumView,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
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
import { hrManifest } from './manifest.ts';
import { isoDate as iso } from './payroll-dates.ts';
import { assertDraftOrNoPayrollRun, assertStage6bNotSelfApprover, requireStage6bRole } from './stage6b-shared.ts';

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

    return mapAddendumView(updated);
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
  await assertDraftOrNoPayrollRun(ctx.trx, ctx.orgId, addendum.legal_entity_id, effectiveOn.slice(0, 7));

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

  let baseWage = base.base_wage;
  let hourlyRate = base.hourly_rate;
  let pieceRate = base.piece_rate;

  if (addendum.new_pay_rate !== null) {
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
  const prepared = prepareEmploymentTerms(
    {
      effectiveFrom: effectiveOn,
      contractType: base.contract_type,
      region: base.region,
      baseWage,
      payFunction: base.pay_function,
      payBasis: base.pay_basis,
      ...(hourlyRate !== null ? { hourlyRate } : {}),
      ...(pieceRate !== null ? { pieceRate } : {}),
      ...(base.scheduled_hours_per_day !== null ? { scheduledHoursPerDay: base.scheduled_hours_per_day } : {}),
      taxResident: base.tax_resident,
      ...(base.contract_form !== null ? { contractForm: base.contract_form } : {}),
      ...(base.term_months !== null ? { termMonths: base.term_months } : {}),
      ...(contractEndOn !== null ? { contractEndOn } : {}),
      ...(base.fixed_term_sequence !== null ? { fixedTermSequence: base.fixed_term_sequence } : {}),
      probationRoleTier: null,
      probationEndOn: null,
      probationWage: null,
    },
    base.pay_function,
    contractEndOn !== null ? { contractAnchorStart: iso(base.effective_from) } : undefined,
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
    const todayVn = vietnamToday();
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
      const hasNewerEffectiveTitle = newerTitles.some(
        (row) => row.new_title !== null && row.new_title.trim().length > 0,
      );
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
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_employment', EMPLOYMENT_COLUMNS),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_employee', [
      'job_title',
      'advance_terms_snapshot',
      'updated_at',
    ]),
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
      q = q.where((eb) =>
        eb.or([
          eb('a.esign_status', 'is', null),
          eb('a.esign_status', 'in', ['pending_sign', 'completed']),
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

    for (const candidate of candidates) {
      await lockEmployeeErasure(ctx.trx, ctx.orgId, candidate.employee_id);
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

      checkedCount += 1;
      const env = envLookup.value.envelope;
      const mappedStatus = mapEnvelopeStatus(env.status);
      const effectiveOn = iso(locked.effective_on);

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
      const nextPdfFileId = env.sealedFileId ?? locked.signed_pdf_file_id;
      try {
        const syncedEmploymentId = await applyCompletedAddendum(
          ctx,
          callerUserId,
          role,
          locked,
          nextPdfFileId,
        );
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
