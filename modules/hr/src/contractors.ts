// SPDX-License-Identifier: AGPL-3.0-only
// Stage 16 (S16-1, #7406): CTV/freelancer/seasonal contractor directory, SubjectVault PII sealing,
// 08/CK-TNCN annual tax exemption commitments, and 10-year VN retention PDPL erasure.
import { sql } from 'kysely';
import { kernelManifest } from '@ludy/kernel';
import {
  HR_CONTRACTOR_COMMITMENT_CODE,
  HR_CONTRACTOR_ERASED_NAME,
  HR_RETENTION_YEARS,
  auditValue,
  tableWrite,
  zHrContractorCommitmentRevoke,
  zHrContractorCommitmentSave,
  zHrContractorCreate,
  zHrContractorEnd,
  zHrContractorList,
  zHrContractorRef,
  zHrContractorUpdate,
  type HrContractorCommitmentResult,
  type HrContractorCommitmentView,
  type HrContractorDetail,
  type HrContractorEraseResult,
  type HrContractorSummary,
  type HrContractorWriteResult,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, hasFreshMfa, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  MANAGERS,
  OWNERS,
  assertLegalEntityAllowed,
  legalEntityScopeSql,
  requireKnownBankForOrg,
  requireValidTaxCodeForOrg,
  resolveEntity,
  retentionEnds,
  userOf,
  vietnamDay,
} from './employees.ts';
import { hrManifest } from './manifest.ts';
import { isoDate as iso } from './payroll-dates.ts';

const CONTRACTOR = hrManifest.tables.ludy_hr.contractor;

export const CONTRACTOR_NATIONAL_ID_PLACE = 'ludy_hr.contractor.national_id_sealed';
export const CONTRACTOR_TAX_CODE_PLACE = 'ludy_hr.contractor.tax_code_sealed';
export const CONTRACTOR_BANK_ACCOUNT_PLACE = 'ludy_hr.contractor.bank_account_sealed';

export const contractorSubjectOf = (contractorId: string): string => `contractor:${contractorId}`;

export const CONTRACTOR_CREATE_COLUMNS = [
  'org_id',
  'id',
  'legal_entity_id',
  'display_name',
  'residency_status',
  'service_category',
  'email',
  'phone',
  'bank_code',
  'national_id_sealed',
  'tax_code_sealed',
  'bank_account_sealed',
  'has_tax_code',
  'notes',
  'created_by',
  'created_at',
  'updated_at',
] as const;

export const CONTRACTOR_COMMITMENT_CREATE_COLUMNS = [
  'org_id',
  'id',
  'contractor_id',
  'tax_year',
  'commitment_code',
  'signed_on',
  'estimated_annual_income_below_threshold',
  'status',
  'revoked_at',
  'notes',
  'created_by',
  'created_at',
  'updated_at',
] as const;

const notFound = () => new DomainError('HR_CONTRACTOR_NOT_FOUND', 404, 'Không tìm thấy cộng tác viên này');
const erasedError = () =>
  new DomainError('HR_CONTRACTOR_ERASED', 409, 'Hồ sơ cộng tác viên đã được xóa theo yêu cầu, không thể thay đổi');
const targetOf = (input: { contractorId: string }) => ({ type: 'hr.contractor', id: input.contractorId });

export async function lockContractorErasure(
  trx: QueryContext['trx'],
  orgId: string,
  contractorId: string,
): Promise<void> {
  const key = `hr_contractor_erase:${orgId.toLowerCase()}:${contractorId.toLowerCase()}`;
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${key}, 0))`.execute(trx);
}

export async function loadContractorForWrite(ctx: CommandContext, contractorId: string) {
  const row = await ctx.trx
    .selectFrom('ludy_hr.contractor')
    .select([
      'id',
      'legal_entity_id',
      'residency_status',
      'has_tax_code',
      'tax_code_sealed',
      'status',
      'ended_on',
      'erased_at',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', contractorId)
    .forUpdate()
    .executeTakeFirst();
  if (!row) throw notFound();
  await assertLegalEntityAllowed(ctx, row.legal_entity_id);
  if (row.erased_at !== null) throw erasedError();
  return row;
}

function computeRetentionUntil(endedOn: string | null, latestPayoutDate: string | null): string | null {
  if (endedOn === null) return null;
  const anchor = latestPayoutDate !== null && latestPayoutDate > endedOn ? latestPayoutDate : endedOn;
  return retentionEnds(anchor);
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

export const contractorCreate = defineCommand({
  name: 'hr.contractor.create',
  input: zHrContractorCreate,
  sealedInput: ['nationalId', 'taxCode', 'bankAccount'],
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'contractor', CONTRACTOR_CREATE_COLUMNS)],
  handler: async (ctx, input): Promise<HrContractorWriteResult> => {
    const userId = userOf(ctx.actor);
    if (input.bankCode !== undefined) {
      await requireKnownBankForOrg(ctx, input.bankCode);
    }
    await requireValidTaxCodeForOrg(ctx, input.taxCode);
    const legalEntityId = await resolveEntity(ctx, input.legalEntityId);
    await assertLegalEntityAllowed(ctx, legalEntityId);

    const { rows } = await sql<{ id: string }>`SELECT ludy_kernel.uuid_v7() AS id`.execute(ctx.trx);
    const contractorId = rows[0]?.id;
    if (!contractorId) throw new DomainError('INTERNAL', 500, 'Lỗi hệ thống');

    const subject = contractorSubjectOf(contractorId);
    const nationalIdSealed =
      input.nationalId === undefined ? null : await ctx.seal(subject, CONTRACTOR_NATIONAL_ID_PLACE, input.nationalId);
    const taxCodeSealed =
      input.taxCode === undefined ? null : await ctx.seal(subject, CONTRACTOR_TAX_CODE_PLACE, input.taxCode);
    const bankAccountSealed =
      input.bankAccount === undefined ? null : await ctx.seal(subject, CONTRACTOR_BANK_ACCOUNT_PLACE, input.bankAccount);

    await ctx.trx
      .insertInto('ludy_hr.contractor')
      .values({
        org_id: ctx.orgId,
        id: contractorId,
        legal_entity_id: legalEntityId,
        display_name: input.displayName,
        residency_status: input.residencyStatus,
        service_category: input.serviceCategory ?? null,
        email: input.email ?? null,
        phone: input.phone ?? null,
        bank_code: input.bankCode ?? null,
        national_id_sealed: nationalIdSealed,
        tax_code_sealed: taxCodeSealed,
        bank_account_sealed: bankAccountSealed,
        has_tax_code: taxCodeSealed !== null,
        notes: input.notes ?? null,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .execute();

    const hasServiceCategory = input.serviceCategory !== undefined;
    const hasNationalId = nationalIdSealed !== null;
    const hasTaxCode = taxCodeSealed !== null;
    const hasBankAccount = bankAccountSealed !== null;

    ctx.audit({
      contractorId,
      legalEntityId,
      residencyStatus: input.residencyStatus,
      hasServiceCategory,
      displayName: auditValue(CONTRACTOR, 'display_name', input.displayName),
      email: auditValue(CONTRACTOR, 'email', input.email ?? null),
      phone: auditValue(CONTRACTOR, 'phone', input.phone ?? null),
      bankCode: auditValue(CONTRACTOR, 'bank_code', input.bankCode ?? null),
      hasNationalId,
      hasTaxCode,
      hasBankAccount,
      notes: auditValue(CONTRACTOR, 'notes', input.notes ?? null),
    });

    return { contractorId };
  },
});

export const contractorUpdate = defineCommand({
  name: 'hr.contractor.update',
  input: zHrContractorUpdate,
  sealedInput: ['nationalId', 'taxCode', 'bankAccount'],
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: targetOf,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'contractor', [
      'display_name',
      'residency_status',
      'service_category',
      'email',
      'phone',
      'bank_code',
      'national_id_sealed',
      'tax_code_sealed',
      'bank_account_sealed',
      'has_tax_code',
      'notes',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrContractorWriteResult> => {
    if (input.bankCode !== undefined) {
      await requireKnownBankForOrg(ctx, input.bankCode);
    }
    await requireValidTaxCodeForOrg(ctx, input.taxCode);
    const contractor = await loadContractorForWrite(ctx, input.contractorId);
    if (
      contractor.status !== 'active' &&
      (input.displayName !== undefined ||
        input.residencyStatus !== undefined ||
        input.nationalId !== undefined ||
        input.serviceCategory !== undefined ||
        input.email !== undefined ||
        input.phone !== undefined ||
        input.notes !== undefined ||
        input.taxCode === null ||
        input.bankAccount === null ||
        input.bankCode === null)
    ) {
      throw new DomainError('HR_CONTRACTOR_ENDED', 409, 'Cộng tác viên này đã ngừng hợp tác');
    }

    const clearingTaxCode = input.taxCode === null;
    const switchingNonResident = input.residencyStatus === 'non_resident';
    if (clearingTaxCode || switchingNonResident) {
      const activeCommitment = await ctx.trx
        .selectFrom('ludy_hr.contractor_commitment')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('contractor_id', '=', input.contractorId)
        .where('status', '=', 'active')
        .limit(1)
        .executeTakeFirst();
      if (activeCommitment) {
        throw new DomainError(
          'HR_CONTRACTOR_HAS_ACTIVE_COMMITMENT',
          409,
          'Cần thu hồi cam kết 08/CK-TNCN đang hiệu lực trước khi xóa mã số thuế hoặc đổi sang không cư trú',
        );
      }
    }

    const subject = contractorSubjectOf(input.contractorId);
    const changed: string[] = [];
    const set: {
      display_name?: string;
      residency_status?: 'resident' | 'non_resident';
      service_category?: string | null;
      email?: string | null;
      phone?: string | null;
      bank_code?: string | null;
      national_id_sealed?: string | null;
      tax_code_sealed?: string | null;
      bank_account_sealed?: string | null;
      has_tax_code?: boolean;
      notes?: string | null;
      updated_at: Date;
    } = { updated_at: ctx.now };

    if (input.displayName !== undefined) {
      set.display_name = input.displayName;
      changed.push('displayName');
    }
    if (input.residencyStatus !== undefined) {
      set.residency_status = input.residencyStatus;
      changed.push('residencyStatus');
    }
    if (input.serviceCategory !== undefined) {
      set.service_category = input.serviceCategory;
      changed.push('serviceCategory');
    }
    if (input.email !== undefined) {
      set.email = input.email;
      changed.push('email');
    }
    if (input.phone !== undefined) {
      set.phone = input.phone;
      changed.push('phone');
    }
    if (input.bankCode !== undefined) {
      set.bank_code = input.bankCode;
      changed.push('bankCode');
    }
    if (input.nationalId !== undefined) {
      set.national_id_sealed =
        input.nationalId === null ? null : await ctx.seal(subject, CONTRACTOR_NATIONAL_ID_PLACE, input.nationalId);
      changed.push('nationalId');
    }
    if (input.taxCode !== undefined) {
      set.tax_code_sealed =
        input.taxCode === null ? null : await ctx.seal(subject, CONTRACTOR_TAX_CODE_PLACE, input.taxCode);
      set.has_tax_code = input.taxCode !== null;
      changed.push('taxCode');
    }
    if (input.bankAccount !== undefined) {
      set.bank_account_sealed =
        input.bankAccount === null ? null : await ctx.seal(subject, CONTRACTOR_BANK_ACCOUNT_PLACE, input.bankAccount);
      changed.push('bankAccount');
    }
    if (input.notes !== undefined) {
      set.notes = input.notes;
      changed.push('notes');
    }

    await ctx.trx
      .updateTable('ludy_hr.contractor')
      .set(set)
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.contractorId)
      .execute();

    ctx.audit({ contractorId: input.contractorId, changed });
    return { contractorId: input.contractorId };
  },
});

export const contractorEnd = defineCommand({
  name: 'hr.contractor.end',
  input: zHrContractorEnd,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: targetOf,
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'contractor', ['status', 'ended_on', 'updated_at'])],
  handler: async (ctx, input): Promise<HrContractorWriteResult> => {
    await lockContractorErasure(ctx.trx, ctx.orgId, input.contractorId);
    const contractor = await loadContractorForWrite(ctx, input.contractorId);
    if (contractor.status !== 'active') {
      throw new DomainError('HR_CONTRACTOR_ENDED', 409, 'Cộng tác viên này đã ngừng hợp tác');
    }

    await ctx.trx
      .updateTable('ludy_hr.contractor')
      .set({ status: 'ended', ended_on: input.endedOn, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.contractorId)
      .execute();

    ctx.audit({ contractorId: input.contractorId, endedOn: input.endedOn });
    return { contractorId: input.contractorId };
  },
});

export const contractorErase = defineCommand({
  name: 'hr.contractor.erase',
  input: zHrContractorRef,
  risk: 'R3',
  sideEffect: 'irreversible',
  access: OWNERS,
  target: targetOf,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'contractor', [
      'display_name',
      'service_category',
      'email',
      'phone',
      'bank_code',
      'has_tax_code',
      'notes',
      'erased_at',
      'updated_at',
    ]),
    tableWrite(hrManifest.tables, 'ludy_hr', 'contractor_commitment', ['status', 'revoked_at', 'notes', 'updated_at']),
    tableWrite(hrManifest.tables, 'ludy_hr', 'contractor_payout', ['notes', 'updated_at']),
    tableWrite(kernelManifest.tables, 'ludy_kernel', 'subject_key', ['ref']),
  ],
  handler: async (ctx, input): Promise<HrContractorEraseResult> => {
    await lockContractorErasure(ctx.trx, ctx.orgId, input.contractorId);
    const contractor = await loadContractorForWrite(ctx, input.contractorId);
    if (contractor.status !== 'ended' || contractor.ended_on === null) {
      throw new DomainError('HR_CONTRACTOR_NOT_ENDED', 409, 'Chỉ xóa được hồ sơ cộng tác viên đã ngừng hợp tác');
    }

    const latestPayout = await ctx.trx
      .selectFrom('ludy_hr.contractor_payout')
      .select(sql<Date | string | null>`pg_catalog.max(payout_date)`.as('latest_payout_date'))
      .where('org_id', '=', ctx.orgId)
      .where('contractor_id', '=', input.contractorId)
      .executeTakeFirst();

    const endedIso = iso(contractor.ended_on);
    const latestPayoutIso =
      latestPayout?.latest_payout_date !== null && latestPayout?.latest_payout_date !== undefined
        ? iso(latestPayout.latest_payout_date)
        : null;
    const until = computeRetentionUntil(endedIso, latestPayoutIso) ?? retentionEnds(endedIso);

    if (vietnamDay(ctx.now) <= until) {
      throw new DomainError(
        'HR_RETENTION_NOT_PASSED',
        409,
        `Hồ sơ phải được giữ đến hết ngày ${until} (thời hạn lưu trữ ${HR_RETENTION_YEARS} năm sau ngày kết thúc/chi trả gần nhất)`,
      );
    }

    const scrubbedCommitments = await ctx.trx
      .updateTable('ludy_hr.contractor_commitment')
      .set({
        status: 'revoked',
        revoked_at: sql`COALESCE(revoked_at, ${ctx.now})`,
        notes: null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('contractor_id', '=', input.contractorId)
      .where((eb) => eb.or([eb('status', '=', 'active'), eb('notes', 'is not', null)]))
      .returning('id')
      .execute();

    const scrubbedPayouts = await ctx.trx
      .updateTable('ludy_hr.contractor_payout')
      .set({ notes: null, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('contractor_id', '=', input.contractorId)
      .where('notes', 'is not', null)
      .returning('id')
      .execute();

    await ctx.trx
      .updateTable('ludy_hr.contractor')
      .set({
        display_name: HR_CONTRACTOR_ERASED_NAME,
        service_category: null,
        email: null,
        phone: null,
        bank_code: null,
        has_tax_code: false,
        notes: null,
        erased_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.contractorId)
      .execute();

    const { rows } = await sql<{ n: number }>`SELECT ludy_kernel.subject_key_shred(ARRAY[${contractorSubjectOf(input.contractorId)}]::text[]) AS n`.execute(
      ctx.trx,
    );
    const shreddedKeys = Number(rows[0]?.n ?? 0);

    ctx.audit({
      contractorId: input.contractorId,
      shreddedKeys,
      commitmentsScrubbed: scrubbedCommitments.length,
      payoutsScrubbed: scrubbedPayouts.length,
      retentionEnded: until,
    });

    return {
      contractorId: input.contractorId,
      shreddedKeys,
      commitmentsScrubbed: scrubbedCommitments.length,
      payoutsScrubbed: scrubbedPayouts.length,
      retentionEnded: until,
    };
  },
});

export const contractorCommitmentSave = defineCommand({
  name: 'hr.contractor.commitment.save',
  input: zHrContractorCommitmentSave,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: targetOf,
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'contractor_commitment', CONTRACTOR_COMMITMENT_CREATE_COLUMNS)],
  handler: async (ctx, input): Promise<HrContractorCommitmentResult> => {
    const userId = userOf(ctx.actor);
    const contractor = await loadContractorForWrite(ctx, input.contractorId);
    if (contractor.status !== 'active') {
      throw new DomainError('HR_CONTRACTOR_ENDED', 409, 'Cộng tác viên này đã ngừng hợp tác');
    }
    if (contractor.residency_status !== 'resident') {
      throw new DomainError(
        'HR_CONTRACTOR_COMMITMENT_RESIDENT_ONLY',
        422,
        'Chỉ cá nhân cư trú mới được lập bản cam kết 08/CK-TNCN',
      );
    }
    if (!contractor.has_tax_code || contractor.tax_code_sealed === null) {
      throw new DomainError(
        'HR_CONTRACTOR_COMMITMENT_TAX_CODE_REQUIRED',
        422,
        'Cộng tác viên phải có mã số thuế cá nhân trước khi lưu cam kết 08/CK-TNCN',
      );
    }
    const currentYear = Number(vietnamDay(ctx.now).slice(0, 4));
    if (input.taxYear > currentYear + 1) {
      throw new DomainError('HR_YEAR_NOT_BEGUN', 422, 'Chưa thể ghi nhận cam kết cho năm tính thuế này');
    }

    await ctx.trx
      .updateTable('ludy_hr.contractor_commitment')
      .set({ status: 'revoked', revoked_at: ctx.now, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('contractor_id', '=', input.contractorId)
      .where('tax_year', '=', input.taxYear)
      .where('status', '=', 'active')
      .execute();

    const row = await ctx.trx
      .insertInto('ludy_hr.contractor_commitment')
      .values({
        org_id: ctx.orgId,
        contractor_id: input.contractorId,
        tax_year: input.taxYear,
        commitment_code: HR_CONTRACTOR_COMMITMENT_CODE,
        signed_on: input.signedOn,
        estimated_annual_income_below_threshold: input.estimatedAnnualIncomeBelowThreshold,
        status: 'active',
        revoked_at: null,
        notes: input.notes ?? null,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    ctx.audit({
      contractorId: input.contractorId,
      commitmentId: row.id,
      taxYear: input.taxYear,
      signedOn: input.signedOn,
      estimatedAnnualIncomeBelowThreshold: input.estimatedAnnualIncomeBelowThreshold,
    });

    return { contractorId: input.contractorId, commitmentId: row.id };
  },
});

export const contractorCommitmentRevoke = defineCommand({
  name: 'hr.contractor.commitment.revoke',
  input: zHrContractorCommitmentRevoke,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: (input) => ({ type: 'hr.contractor_commitment', id: input.commitmentId }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'contractor_commitment', ['status', 'revoked_at', 'notes', 'updated_at']),
  ],
  handler: async (ctx, input): Promise<HrContractorCommitmentResult> => {
    const lookup = await ctx.trx
      .selectFrom('ludy_hr.contractor_commitment')
      .select(['contractor_id'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.commitmentId)
      .executeTakeFirst();
    if (!lookup) {
      throw new DomainError('HR_CONTRACTOR_COMMITMENT_NOT_FOUND', 404, 'Không tìm thấy bản cam kết 08/CK-TNCN này');
    }

    // Lock parent contractor before child commitment to match contractorErase lock ordering and avoid deadlocks.
    await loadContractorForWrite(ctx, lookup.contractor_id);

    const commitment = await ctx.trx
      .selectFrom('ludy_hr.contractor_commitment')
      .select(['id', 'contractor_id', 'tax_year', 'status', 'notes'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.commitmentId)
      .forUpdate()
      .executeTakeFirst();
    if (!commitment) {
      throw new DomainError('HR_CONTRACTOR_COMMITMENT_NOT_FOUND', 404, 'Không tìm thấy bản cam kết 08/CK-TNCN này');
    }
    if (commitment.status !== 'active') {
      throw new DomainError('HR_CONTRACTOR_COMMITMENT_REVOKED', 409, 'Bản cam kết 08/CK-TNCN này đã bị thu hồi trước đó');
    }

    await ctx.trx
      .updateTable('ludy_hr.contractor_commitment')
      .set({
        status: 'revoked',
        revoked_at: ctx.now,
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.commitmentId)
      .execute();

    ctx.audit({
      contractorId: commitment.contractor_id,
      commitmentId: commitment.id,
      taxYear: commitment.tax_year,
    });

    return { contractorId: commitment.contractor_id, commitmentId: commitment.id };
  },
});

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export const contractorList = defineQuery({
  name: 'hr.contractor.list',
  input: zHrContractorList,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrContractorSummary[]> => {
    let q = ctx.trx
      .selectFrom('ludy_hr.contractor as c')
      .select([
        'c.id',
        'c.legal_entity_id',
        'c.display_name',
        'c.residency_status',
        'c.service_category',
        'c.email',
        'c.phone',
        'c.bank_code',
        'c.national_id_sealed',
        'c.tax_code_sealed',
        'c.bank_account_sealed',
        'c.has_tax_code',
        'c.status',
        'c.ended_on',
        'c.erased_at',
        'c.notes',
        'c.created_at',
      ])
      .where('c.org_id', '=', ctx.orgId)
      .where(legalEntityScopeSql('c.legal_entity_id'));

    if (input.legalEntityId !== undefined) {
      q = q.where('c.legal_entity_id', '=', input.legalEntityId);
    }
    if (input.status !== 'all') {
      q = q.where('c.status', '=', input.status);
    }
    if (input.taxYear !== undefined) {
      const targetYear = input.taxYear;
      q = q.where((eb) =>
        eb.exists(
          eb
            .selectFrom('ludy_hr.contractor_commitment as cc')
            .select('cc.id')
            .whereRef('cc.org_id', '=', 'c.org_id')
            .whereRef('cc.contractor_id', '=', 'c.id')
            .where('cc.status', '=', 'active')
            .where('cc.tax_year', '=', targetYear),
        ),
      );
    }

    const rows = await q.orderBy('c.display_name', 'asc').orderBy('c.id', 'asc').limit(input.limit).execute();
    if (rows.length === 0) return [];

    const ids = rows.map((r) => r.id);
    let cq = ctx.trx
      .selectFrom('ludy_hr.contractor_commitment')
      .select(['contractor_id', 'tax_year'])
      .where('org_id', '=', ctx.orgId)
      .where('contractor_id', 'in', ids)
      .where('status', '=', 'active');
    if (input.taxYear !== undefined) {
      cq = cq.where('tax_year', '=', input.taxYear);
    }
    const commitmentRows = await cq.orderBy('tax_year', 'desc').execute();
    const yearsByContractor = new Map<string, number[]>();
    for (const c of commitmentRows) {
      const prev = yearsByContractor.get(c.contractor_id) ?? [];
      if (!prev.includes(c.tax_year)) prev.push(c.tax_year);
      yearsByContractor.set(c.contractor_id, prev);
    }

    const payoutRows = await ctx.trx
      .selectFrom('ludy_hr.contractor_payout')
      .select(['contractor_id', sql<Date | string | null>`pg_catalog.max(payout_date)`.as('latest_payout_date')])
      .where('org_id', '=', ctx.orgId)
      .where('contractor_id', 'in', ids)
      .groupBy('contractor_id')
      .execute();
    const latestPayoutByContractor = new Map<string, string | null>();
    for (const p of payoutRows) {
      latestPayoutByContractor.set(p.contractor_id, p.latest_payout_date ? iso(p.latest_payout_date) : null);
    }

    return rows.map((r) => {
      const erased = r.erased_at !== null;
      const endedOn = r.ended_on === null ? null : iso(r.ended_on);
      const latestPayoutDate = latestPayoutByContractor.get(r.id) ?? null;
      return {
        id: r.id,
        legalEntityId: r.legal_entity_id,
        displayName: r.display_name,
        residencyStatus: r.residency_status,
        serviceCategory: erased ? null : r.service_category,
        email: erased ? null : r.email,
        phone: erased ? null : r.phone,
        bankCode: erased ? null : r.bank_code,
        bankAccountMasked: !erased && r.bank_account_sealed !== null ? '****' : null,
        hasNationalId: !erased && r.national_id_sealed !== null,
        hasTaxCode: !erased && r.has_tax_code && r.tax_code_sealed !== null,
        hasBankAccount: !erased && r.bank_account_sealed !== null,
        status: r.status,
        endedOn,
        erased,
        erasedAt: r.erased_at ? new Date(r.erased_at).toISOString() : null,
        notes: erased ? null : r.notes,
        activeCommitmentYears: erased ? [] : (yearsByContractor.get(r.id) ?? []),
        latestPayoutDate,
        retentionUntil: computeRetentionUntil(endedOn, latestPayoutDate),
        createdAt: new Date(r.created_at).toISOString(),
      };
    });
  },
});

export const contractorDetail = defineQuery({
  name: 'hr.contractor.detail',
  input: zHrContractorRef,
  access: MANAGERS,
  sensitive: true,
  target: targetOf,
  handler: async (ctx, input): Promise<HrContractorDetail> => {
    if (ctx.actor.type !== 'user' || !hasFreshMfa(ctx.actor)) {
      throw new DomainError(
        'STEP_UP_REQUIRED',
        403,
        'Cần xác thực hai lớp (MFA) trong 5 phút gần nhất để xem thông tin định danh và tài khoản ngân hàng của CTV',
      );
    }

    const r = await ctx.trx
      .selectFrom('ludy_hr.contractor as c')
      .select([
        'c.id',
        'c.legal_entity_id',
        'c.display_name',
        'c.residency_status',
        'c.service_category',
        'c.email',
        'c.phone',
        'c.bank_code',
        'c.national_id_sealed',
        'c.tax_code_sealed',
        'c.bank_account_sealed',
        'c.has_tax_code',
        'c.status',
        'c.ended_on',
        'c.erased_at',
        'c.notes',
        'c.created_at',
      ])
      .where('c.org_id', '=', ctx.orgId)
      .where('c.id', '=', input.contractorId)
      .where(legalEntityScopeSql('c.legal_entity_id'))
      .executeTakeFirst();

    if (!r) throw notFound();

    const commitmentRows = await ctx.trx
      .selectFrom('ludy_hr.contractor_commitment')
      .select([
        'id',
        'contractor_id',
        'tax_year',
        'commitment_code',
        'signed_on',
        'estimated_annual_income_below_threshold',
        'status',
        'revoked_at',
        'notes',
        'created_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('contractor_id', '=', input.contractorId)
      .orderBy('tax_year', 'desc')
      .orderBy('created_at', 'desc')
      .execute();

    const latestPayout = await ctx.trx
      .selectFrom('ludy_hr.contractor_payout')
      .select(sql<Date | string | null>`pg_catalog.max(payout_date)`.as('latest_payout_date'))
      .where('org_id', '=', ctx.orgId)
      .where('contractor_id', '=', input.contractorId)
      .executeTakeFirst();

    let erased = r.erased_at !== null;
    let nationalId: string | null = null;
    let taxCode: string | null = null;
    let bankAccount: string | null = null;

    if (!erased) {
      const subject = contractorSubjectOf(r.id);
      const items: { sealed: string; place: string; ref: string }[] = [];
      if (r.national_id_sealed !== null) items.push({ sealed: r.national_id_sealed, place: CONTRACTOR_NATIONAL_ID_PLACE, ref: subject });
      if (r.tax_code_sealed !== null) items.push({ sealed: r.tax_code_sealed, place: CONTRACTOR_TAX_CODE_PLACE, ref: subject });
      if (r.bank_account_sealed !== null) items.push({ sealed: r.bank_account_sealed, place: CONTRACTOR_BANK_ACCOUNT_PLACE, ref: subject });

      const opened = items.length === 0 ? [] : await ctx.openMany(items);
      let next = 0;
      const take = (present: boolean): string | null => {
        if (!present) return null;
        const val = opened[next++];
        if (typeof val === 'string') return val;
        erased = true;
        return null;
      };
      nationalId = take(r.national_id_sealed !== null);
      taxCode = take(r.tax_code_sealed !== null);
      bankAccount = take(r.bank_account_sealed !== null);
    }

    const commitments: HrContractorCommitmentView[] = commitmentRows.map((c) => ({
      id: c.id,
      contractorId: c.contractor_id,
      taxYear: c.tax_year,
      commitmentCode: HR_CONTRACTOR_COMMITMENT_CODE,
      signedOn: iso(c.signed_on),
      estimatedAnnualIncomeBelowThreshold: c.estimated_annual_income_below_threshold,
      status: c.status,
      revokedAt: c.revoked_at ? new Date(c.revoked_at).toISOString() : null,
      notes: erased ? null : c.notes,
      createdAt: new Date(c.created_at).toISOString(),
    }));

    const activeCommitmentYears = erased
      ? []
      : [...new Set(commitments.filter((c) => c.status === 'active').map((c) => c.taxYear))].sort((a, b) => b - a);
    const endedOn = r.ended_on === null ? null : iso(r.ended_on);
    const latestPayoutDate =
      latestPayout?.latest_payout_date !== null && latestPayout?.latest_payout_date !== undefined
        ? iso(latestPayout.latest_payout_date)
        : null;

    return {
      id: r.id,
      legalEntityId: r.legal_entity_id,
      displayName: r.display_name,
      residencyStatus: r.residency_status,
      serviceCategory: erased ? null : r.service_category,
      email: erased ? null : r.email,
      phone: erased ? null : r.phone,
      bankCode: erased ? null : r.bank_code,
      bankAccountMasked: !erased && r.bank_account_sealed !== null ? '****' : null,
      hasNationalId: !erased && r.national_id_sealed !== null,
      hasTaxCode: !erased && r.has_tax_code && r.tax_code_sealed !== null,
      hasBankAccount: !erased && r.bank_account_sealed !== null,
      status: r.status,
      endedOn,
      erased,
      erasedAt: r.erased_at ? new Date(r.erased_at).toISOString() : null,
      notes: erased ? null : r.notes,
      activeCommitmentYears,
      latestPayoutDate,
      retentionUntil: computeRetentionUntil(endedOn, latestPayoutDate),
      createdAt: new Date(r.created_at).toISOString(),
      nationalId,
      taxCode,
      bankAccount,
      commitments,
    };
  },
});

export const hrContractorCommands = [
  contractorCreate,
  contractorUpdate,
  contractorEnd,
  contractorErase,
  contractorCommitmentSave,
  contractorCommitmentRevoke,
];

export const hrContractorQueries = [contractorList, contractorDetail];
