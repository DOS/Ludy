// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 17B (#7795, S17-2): Authenticated pre-boarding invite commands & queries.
// 1) `hr.preboarding.invite.create` (R2, noIdempotency: true): returns plaintext `#token` once, stores SHA-256 `token_hash` only.
// 2) `hr.preboarding.invite.list`: masked presence indicators only, never unseals or leaks PII numbers.
// 3) `hr.preboarding.invite.get` (sensitive + stepUp + 5-min MFA): opens SubjectVault fields for HR review.
// 4) `hr.preboarding.invite.revoke` & `hr.preboarding.invite.reject`: status transitions with audit trail.
// 5) `hr.preboarding.invite.approve` (R2): atomically creates or updates `ludy_hr.payroll_employee` carrying over
//    SubjectVault sealed columns verbatim without exposing plaintext.
import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import {
  HR_PREBOARDING_PAGE_PATH,
  HR_RELATIONS,
  zHrPreboardingInviteApprove,
  zHrPreboardingInviteCreate,
  zHrPreboardingInviteList,
  zHrPreboardingInviteRef,
  type HrPreboardingDependentView,
  type HrPreboardingInviteActionResult,
  type HrPreboardingInviteApproveResult,
  type HrPreboardingInviteCreated,
  type HrPreboardingInviteDetail,
  type HrPreboardingInviteSummary,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  hasFreshMfa,
  tableWrite,
  type CommandContext,
  type QueryContext,
} from '@ludy/kernel-runtime';
import {
  ACCOUNT_PLACE,
  EMPLOYEE_COLUMNS,
  IDENTITY_PLACE,
  INSURANCE_PLACE,
  MANAGERS,
  TAX_CODE_PLACE,
  assertLegalEntityAllowed,
  legalEntityScopeSql,
  requireKnownBank,
  resolveDepartment,
  resolveEntity,
  subjectOf,
  userOf,
} from './employees.ts';
import { hrManifest } from './manifest.ts';

const MAX_ACTIVE_INVITES_PER_CANDIDATE = 5;

const PREBOARDING_CREATE_COLUMNS = [
  'org_id',
  'legal_entity_id',
  'candidate_id',
  'job_offer_id',
  'employee_id',
  'token_hash',
  'status',
  'expires_at',
  'welcome_note',
  'expected_start_date',
  'display_name',
  'email',
  'phone',
  'created_by',
  'created_at',
  'updated_at',
] as const;

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

function toIsoDate(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  if (typeof value === 'string') return value.slice(0, 10);
  return value.toISOString().slice(0, 10);
}

function toIsoTimestamp(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  if (typeof value === 'string') return value;
  return value.toISOString();
}

function parseDependentsJson(raw: unknown): HrPreboardingDependentView[] {
  if (!Array.isArray(raw)) return [];
  const items: HrPreboardingDependentView[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const fullName = typeof rec.fullName === 'string' ? rec.fullName.trim() : '';
    const relationship =
      typeof rec.relationship === 'string' &&
      (HR_RELATIONS as readonly string[]).includes(rec.relationship)
        ? (rec.relationship as HrPreboardingDependentView['relationship'])
        : null;
    const birthDate = typeof rec.birthDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(rec.birthDate)
      ? rec.birthDate
      : null;
    if (fullName && relationship) {
      items.push({ fullName, relationship, birthDate });
    }
  }
  return items;
}

const targetOf = (input: { inviteId: string }) => ({
  type: 'hr.preboarding_invite',
  id: input.inviteId,
});

async function lockInviteForUpdate(ctx: CommandContext, inviteId: string) {
  const { rows } = await sql<{
    id: string;
    legal_entity_id: string;
    candidate_id: string | null;
    job_offer_id: string | null;
    employee_id: string | null;
    status: 'pending' | 'submitted' | 'approved' | 'rejected' | 'revoked';
    expires_at: Date;
    welcome_note: string | null;
    expected_start_date: string | Date | null;
    display_name: string | null;
    email: string | null;
    phone: string | null;
    address: string | null;
    birth_date: string | Date | null;
    bank_code: string | null;
    national_id_sealed: string | null;
    tax_code_sealed: string | null;
    insurance_number_sealed: string | null;
    bank_account_sealed: string | null;
    dependents_json: unknown;
    pdpl_consent_at: Date | null;
    pdpl_notice_version: string | null;
    submitted_at: Date | null;
  }>`
    SELECT *
      FROM ludy_hr.preboarding_invite
     WHERE org_id = ${ctx.orgId}::uuid
       AND id = ${inviteId}::uuid
       AND ${legalEntityScopeSql()}
     FOR UPDATE`.execute(ctx.trx);
  const row = rows[0];
  if (!row) {
    throw new DomainError('HR_PREBOARDING_NOT_FOUND', 404, 'Không tìm thấy liên kết tiếp nhận nhân viên này');
  }
  return row;
}

async function resolveOfferJobTitle(ctx: Pick<QueryContext, 'trx' | 'orgId'>, jobOfferId: string | null, candidateId: string | null): Promise<string | null> {
  if (jobOfferId) {
    const offer = await ctx.trx
      .selectFrom('ludy_hr.job_offer')
      .select('job_title')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', jobOfferId)
      .executeTakeFirst();
    if (offer?.job_title) return offer.job_title;
  }
  if (candidateId) {
    const opening = await ctx.trx
      .selectFrom('ludy_hr.candidate as c')
      .innerJoin('ludy_hr.job_opening as o', (join) =>
        join.onRef('o.org_id', '=', 'c.org_id').onRef('o.id', '=', 'c.opening_id'),
      )
      .select('o.title')
      .where('c.org_id', '=', ctx.orgId)
      .where('c.id', '=', candidateId)
      .executeTakeFirst();
    if (opening?.title) return opening.title;
  }
  return null;
}

export const preboardingInviteCreate = defineCommand({
  name: 'hr.preboarding.invite.create',
  input: zHrPreboardingInviteCreate,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  noIdempotency: true,
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'preboarding_invite', PREBOARDING_CREATE_COLUMNS)],
  handler: async (ctx, input): Promise<HrPreboardingInviteCreated> => {
    const actorUserId = userOf(ctx.actor);
    let legalEntityId: string | undefined;
    let candidateId: string | null = input.candidateId ?? null;
    let jobOfferId: string | null = input.jobOfferId ?? null;
    let employeeId: string | null = input.employeeId ?? null;
    let displayName: string | null = input.displayName ?? null;
    let email: string | null = input.email ?? null;
    let phone: string | null = input.phone ?? null;
    let expectedStartDate: string | null = input.expectedStartDate ?? null;

    if (jobOfferId) {
      const offer = await ctx.trx
        .selectFrom('ludy_hr.job_offer')
        .select(['id', 'legal_entity_id', 'candidate_id', 'start_on', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', jobOfferId)
        .executeTakeFirst();
      if (!offer) {
        throw new DomainError('HR_JOB_OFFER_NOT_FOUND', 404, 'Không tìm thấy thư mời nhận việc');
      }
      await assertLegalEntityAllowed(ctx, offer.legal_entity_id);
      if (offer.status === 'declined' || offer.status === 'voided') {
        throw new DomainError('HR_JOB_OFFER_FINAL', 409, 'Không thể tạo liên kết tiếp nhận cho thư mời đã hủy hoặc bị từ chối');
      }
      if (candidateId && candidateId !== offer.candidate_id) {
        throw new DomainError('VALIDATION', 422, 'Thư mời nhận việc không khớp với ứng viên đã chọn');
      }
      legalEntityId = offer.legal_entity_id;
      candidateId = offer.candidate_id;
      expectedStartDate = expectedStartDate ?? toIsoDate(offer.start_on);
    }

    if (candidateId) {
      const candidate = await ctx.trx
        .selectFrom('ludy_hr.candidate')
        .select(['id', 'legal_entity_id', 'display_name', 'email', 'phone', 'erased_at', 'stage'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', candidateId)
        .executeTakeFirst();
      if (!candidate || candidate.erased_at !== null) {
        throw new DomainError('HR_CANDIDATE_NOT_FOUND', 404, 'Không tìm thấy hồ sơ ứng viên');
      }
      await assertLegalEntityAllowed(ctx, candidate.legal_entity_id);
      if (legalEntityId && legalEntityId !== candidate.legal_entity_id) {
        throw new DomainError('VALIDATION', 422, 'Ứng viên thuộc pháp nhân khác với thư mời');
      }
      legalEntityId = candidate.legal_entity_id;
      displayName = displayName ?? candidate.display_name;
      email = email ?? candidate.email;
      phone = phone ?? candidate.phone;
    }

    if (employeeId) {
      const emp = await ctx.trx
        .selectFrom('ludy_hr.payroll_employee')
        .select([
          'id',
          'legal_entity_id',
          'display_name',
          'phone',
          'status',
          'erased_at',
          'national_id_sealed',
          'tax_code_sealed',
          'insurance_number_sealed',
          'bank_account_sealed',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', employeeId)
        .executeTakeFirst();
      if (!emp || emp.erased_at !== null) {
        throw new DomainError('HR_EMPLOYEE_NOT_FOUND', 404, 'Không tìm thấy hồ sơ nhân viên');
      }
      if (emp.status !== 'active') {
        throw new DomainError('HR_EMPLOYEE_ENDED', 409, 'Không thể tạo liên kết tiếp nhận cho nhân viên đã nghỉ việc');
      }
      await assertLegalEntityAllowed(ctx, emp.legal_entity_id);
      if (legalEntityId && legalEntityId !== emp.legal_entity_id) {
        throw new DomainError('VALIDATION', 422, 'Nhân viên thuộc pháp nhân khác với lời mời');
      }
      if (
        emp.national_id_sealed !== null ||
        emp.tax_code_sealed !== null ||
        emp.insurance_number_sealed !== null ||
        emp.bank_account_sealed !== null
      ) {
        throw new DomainError(
          'HR_PREBOARDING_SUBJECT_KEY_CONFLICT',
          409,
          'Nhân viên này đã có dữ liệu định danh được niêm phong; vui lòng cập nhật qua cổng nhân viên',
        );
      }
      const existingSubjectKey = await ctx.trx
        .selectFrom('ludy_kernel.subject_key')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('ref', '=', subjectOf(emp.id))
        .limit(1)
        .executeTakeFirst();
      if (existingSubjectKey) {
        throw new DomainError(
          'HR_PREBOARDING_SUBJECT_KEY_CONFLICT',
          409,
          'Hồ sơ nhân viên đã có khóa bảo mật dữ liệu; vui lòng cập nhật qua cổng nhân viên',
        );
      }
      legalEntityId = emp.legal_entity_id;
      displayName = displayName ?? emp.display_name;
      phone = phone ?? emp.phone;
    }

    const resolvedEntityId = await resolveEntity(ctx, legalEntityId);

    if (candidateId) {
      const activeCount = await ctx.trx
        .selectFrom('ludy_hr.preboarding_invite')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('org_id', '=', ctx.orgId)
        .where('candidate_id', '=', candidateId)
        .where('status', '=', 'pending')
        .where('expires_at', '>', ctx.now)
        .executeTakeFirstOrThrow();
      if (Number(activeCount.n) >= MAX_ACTIVE_INVITES_PER_CANDIDATE) {
        throw new DomainError(
          'HR_PREBOARDING_LIMIT',
          409,
          `Ứng viên này đã có ${MAX_ACTIVE_INVITES_PER_CANDIDATE} liên kết tiếp nhận đang hiệu lực; hãy thu hồi bớt trước khi tạo mới`,
        );
      }
    }

    const token = randomBytes(32).toString('base64url');
    const tokenHash = sha256Hex(token);
    const expiresAt = new Date(ctx.now.getTime() + input.expiresInHours * 3_600_000);

    const inserted = await ctx.trx
      .insertInto('ludy_hr.preboarding_invite')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: resolvedEntityId,
        candidate_id: candidateId,
        job_offer_id: jobOfferId,
        employee_id: employeeId,
        token_hash: tokenHash,
        status: 'pending',
        expires_at: expiresAt,
        welcome_note: input.welcomeNote ?? null,
        expected_start_date: expectedStartDate,
        display_name: displayName,
        email,
        phone,
        created_by: actorUserId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    ctx.audit({
      inviteId: inserted.id,
      legalEntityId: resolvedEntityId,
      candidateId,
      jobOfferId,
      employeeId,
      expiresAt: expiresAt.toISOString(),
      hasWelcomeNote: input.welcomeNote !== undefined,
    });

    return {
      inviteId: inserted.id,
      token,
      path: `${HR_PREBOARDING_PAGE_PATH}#${token}`,
      expiresAt: expiresAt.toISOString(),
      status: 'pending',
    };
  },
});

export const preboardingInviteList = defineQuery({
  name: 'hr.preboarding.invite.list',
  input: zHrPreboardingInviteList,
  access: MANAGERS,
  sensitive: true,
  auditDetail: (input) => ({
    ...(input.status ? { status: input.status } : {}),
    ...(input.candidateId ? { candidateId: input.candidateId } : {}),
  }),
  handler: async (ctx, input): Promise<HrPreboardingInviteSummary[]> => {
    let query = ctx.trx
      .selectFrom('ludy_hr.preboarding_invite as pi')
      .leftJoin('ludy_hr.job_offer as jo', (join) =>
        join.onRef('jo.org_id', '=', 'pi.org_id').onRef('jo.id', '=', 'pi.job_offer_id'),
      )
      .leftJoin('ludy_hr.candidate as c', (join) =>
        join.onRef('c.org_id', '=', 'pi.org_id').onRef('c.id', '=', 'pi.candidate_id'),
      )
      .leftJoin('ludy_hr.job_opening as op', (join) =>
        join
          .onRef('op.org_id', '=', 'pi.org_id')
          .onRef('op.id', '=', sql<string>`COALESCE(jo.opening_id, c.opening_id)`),
      )
      .select([
        'pi.id',
        'pi.legal_entity_id',
        'pi.candidate_id',
        'pi.job_offer_id',
        'pi.employee_id',
        'pi.status',
        'pi.display_name',
        'pi.email',
        'pi.phone',
        sql<string | null>`COALESCE(jo.job_title, op.title)`.as('job_title'),
        'pi.expected_start_date',
        'pi.welcome_note',
        'pi.bank_code',
        sql<boolean>`pi.national_id_sealed IS NOT NULL`.as('has_national_id'),
        sql<boolean>`pi.tax_code_sealed IS NOT NULL`.as('has_tax_code'),
        sql<boolean>`pi.insurance_number_sealed IS NOT NULL`.as('has_insurance_number'),
        sql<boolean>`pi.bank_account_sealed IS NOT NULL`.as('has_bank_account'),
        'pi.dependents_json',
        'pi.pdpl_consent_at',
        'pi.pdpl_notice_version',
        'pi.expires_at',
        'pi.submitted_at',
        'pi.reviewed_at',
        'pi.created_at',
      ])
      .where('pi.org_id', '=', ctx.orgId)
      .where(legalEntityScopeSql('pi.legal_entity_id'))
      .orderBy('pi.created_at', 'desc')
      .limit(200);

    if (input.status !== undefined) {
      query = query.where('pi.status', '=', input.status);
    }
    if (input.candidateId !== undefined) {
      query = query.where('pi.candidate_id', '=', input.candidateId);
    }
    if (input.jobOfferId !== undefined) {
      query = query.where('pi.job_offer_id', '=', input.jobOfferId);
    }

    const rows = await query.execute();
    return rows.map((row) => ({
      id: row.id,
      legalEntityId: row.legal_entity_id,
      candidateId: row.candidate_id,
      jobOfferId: row.job_offer_id,
      employeeId: row.employee_id,
      status: row.status,
      displayName: row.display_name,
      email: row.email,
      phone: row.phone,
      jobTitle: row.job_title,
      expectedStartDate: toIsoDate(row.expected_start_date),
      welcomeNote: row.welcome_note,
      bankCode: row.bank_code,
      hasNationalId: Boolean(row.has_national_id),
      hasTaxCode: Boolean(row.has_tax_code),
      hasInsuranceNumber: Boolean(row.has_insurance_number),
      hasBankAccount: Boolean(row.has_bank_account),
      dependentsCount: parseDependentsJson(row.dependents_json).length,
      pdplConsentAt: toIsoTimestamp(row.pdpl_consent_at),
      pdplNoticeVersion: row.pdpl_notice_version,
      expiresAt: toIsoTimestamp(row.expires_at) ?? '',
      submittedAt: toIsoTimestamp(row.submitted_at),
      reviewedAt: toIsoTimestamp(row.reviewed_at),
      createdAt: toIsoTimestamp(row.created_at) ?? '',
    }));
  },
});

export const preboardingInviteGet = defineQuery({
  name: 'hr.preboarding.invite.get',
  input: zHrPreboardingInviteRef,
  access: MANAGERS,
  sensitive: true,
  stepUp: true,
  target: targetOf,
  auditDetail: (input) => ({ inviteId: input.inviteId }),
  handler: async (ctx, input): Promise<HrPreboardingInviteDetail> => {
    if (ctx.actor.type !== 'user' || !hasFreshMfa(ctx.actor)) {
      throw new DomainError(
        'STEP_UP_REQUIRED',
        403,
        'Cần xác thực hai lớp (MFA) trong 5 phút gần nhất để xem thông tin định danh và tài khoản ngân hàng',
      );
    }

    const row = await ctx.trx
      .selectFrom('ludy_hr.preboarding_invite')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.inviteId)
      .where(legalEntityScopeSql())
      .executeTakeFirst();
    if (!row) {
      throw new DomainError('HR_PREBOARDING_NOT_FOUND', 404, 'Không tìm thấy liên kết tiếp nhận nhân viên này');
    }

    const jobTitle = await resolveOfferJobTitle(ctx, row.job_offer_id, row.candidate_id);
    const subjectRef = subjectOf(row.employee_id ?? row.id);
    const opened = await ctx.openMany(subjectRef, [
      { place: IDENTITY_PLACE, sealed: row.national_id_sealed },
      { place: TAX_CODE_PLACE, sealed: row.tax_code_sealed },
      { place: INSURANCE_PLACE, sealed: row.insurance_number_sealed },
      { place: ACCOUNT_PLACE, sealed: row.bank_account_sealed },
    ]);
    const dependents = parseDependentsJson(row.dependents_json);

    return {
      id: row.id,
      legalEntityId: row.legal_entity_id,
      candidateId: row.candidate_id,
      jobOfferId: row.job_offer_id,
      employeeId: row.employee_id,
      status: row.status,
      displayName: row.display_name,
      email: row.email,
      phone: row.phone,
      jobTitle,
      expectedStartDate: toIsoDate(row.expected_start_date),
      welcomeNote: row.welcome_note,
      bankCode: row.bank_code,
      hasNationalId: row.national_id_sealed !== null,
      hasTaxCode: row.tax_code_sealed !== null,
      hasInsuranceNumber: row.insurance_number_sealed !== null,
      hasBankAccount: row.bank_account_sealed !== null,
      dependentsCount: dependents.length,
      pdplConsentAt: toIsoTimestamp(row.pdpl_consent_at),
      pdplNoticeVersion: row.pdpl_notice_version,
      expiresAt: toIsoTimestamp(row.expires_at) ?? '',
      submittedAt: toIsoTimestamp(row.submitted_at),
      reviewedAt: toIsoTimestamp(row.reviewed_at),
      createdAt: toIsoTimestamp(row.created_at) ?? '',
      address: row.address,
      birthDate: toIsoDate(row.birth_date),
      nationalId: opened[0] ?? null,
      taxCode: opened[1] ?? null,
      insuranceNumber: opened[2] ?? null,
      bankAccount: opened[3] ?? null,
      dependents,
    };
  },
});

export const preboardingInviteRevoke = defineCommand({
  name: 'hr.preboarding.invite.revoke',
  input: zHrPreboardingInviteRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: targetOf,
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'preboarding_invite', ['status', 'reviewed_at', 'reviewed_by', 'updated_at'])],
  handler: async (ctx, input): Promise<HrPreboardingInviteActionResult> => {
    const actorUserId = userOf(ctx.actor);
    const existing = await lockInviteForUpdate(ctx, input.inviteId);
    if (existing.status !== 'pending') {
      throw new DomainError('HR_PREBOARDING_STATE_CONFLICT', 409, 'Chỉ có thể thu hồi liên kết đang ở trạng thái chờ gửi');
    }

    await ctx.trx
      .updateTable('ludy_hr.preboarding_invite')
      .set({
        status: 'revoked',
        reviewed_at: ctx.now,
        reviewed_by: actorUserId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({
      inviteId: existing.id,
      legalEntityId: existing.legal_entity_id,
      previousStatus: existing.status,
      newStatus: 'revoked',
    });

    return { inviteId: existing.id, status: 'revoked' };
  },
});

export const preboardingInviteReject = defineCommand({
  name: 'hr.preboarding.invite.reject',
  input: zHrPreboardingInviteRef,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  target: targetOf,
  writes: [tableWrite(hrManifest.tables, 'ludy_hr', 'preboarding_invite', ['status', 'reviewed_at', 'reviewed_by', 'updated_at'])],
  handler: async (ctx, input): Promise<HrPreboardingInviteActionResult> => {
    const actorUserId = userOf(ctx.actor);
    const existing = await lockInviteForUpdate(ctx, input.inviteId);
    if (existing.status !== 'submitted') {
      throw new DomainError('HR_PREBOARDING_STATE_CONFLICT', 409, 'Chỉ có thể từ chối hồ sơ đã được ứng viên gửi lên');
    }

    await ctx.trx
      .updateTable('ludy_hr.preboarding_invite')
      .set({
        status: 'rejected',
        reviewed_at: ctx.now,
        reviewed_by: actorUserId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({
      inviteId: existing.id,
      legalEntityId: existing.legal_entity_id,
      previousStatus: existing.status,
      newStatus: 'rejected',
    });

    return { inviteId: existing.id, status: 'rejected' };
  },
});

export const preboardingInviteApprove = defineCommand({
  name: 'hr.preboarding.invite.approve',
  input: zHrPreboardingInviteApprove,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  target: targetOf,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_employee', EMPLOYEE_COLUMNS),
    tableWrite(hrManifest.tables, 'ludy_hr', 'preboarding_invite', ['status', 'employee_id', 'reviewed_at', 'reviewed_by', 'updated_at']),
  ],
  handler: async (ctx, input): Promise<HrPreboardingInviteApproveResult> => {
    const actorUserId = userOf(ctx.actor);
    const existing = await lockInviteForUpdate(ctx, input.inviteId);

    if (existing.status !== 'submitted') {
      throw new DomainError('HR_PREBOARDING_STATE_CONFLICT', 409, 'Chỉ có thể duyệt hồ sơ đang chờ xét duyệt');
    }
    if (existing.pdpl_consent_at === null || !existing.display_name) {
      throw new DomainError('HR_PDPL_CONSENT_REQUIRED', 422, 'Hồ sơ tiếp nhận thiếu xác nhận đồng ý xử lý dữ liệu PDPL hoặc họ tên');
    }

    requireKnownBank(existing.bank_code);

    const dept =
      input.departmentId !== undefined
        ? await resolveDepartment(ctx, input.departmentId, existing.legal_entity_id)
        : null;
    const offerJobTitle =
      input.jobTitle ?? (await resolveOfferJobTitle(ctx, existing.job_offer_id, existing.candidate_id));

    let employeeId = existing.employee_id;
    let createdEmployee = false;

    if (employeeId) {
      const emp = await ctx.trx
        .selectFrom('ludy_hr.payroll_employee')
        .select(['id', 'erased_at', 'status'])
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', employeeId)
        .executeTakeFirst();
      if (!emp || emp.erased_at !== null) {
        throw new DomainError('HR_EMPLOYEE_NOT_FOUND', 404, 'Không tìm thấy hồ sơ nhân viên liên kết');
      }
      if (emp.status !== 'active') {
        throw new DomainError('HR_EMPLOYEE_ENDED', 409, 'Không thể duyệt tiếp nhận cho nhân viên đã nghỉ việc');
      }

      const patch: {
        display_name: string;
        address?: string | null;
        phone?: string | null;
        birth_date?: string | null;
        bank_code?: string | null;
        national_id_sealed?: string | null;
        tax_code_sealed?: string | null;
        insurance_number_sealed?: string | null;
        bank_account_sealed?: string | null;
        department_id?: string | null;
        job_title?: string | null;
        updated_at: Date;
      } = {
        display_name: existing.display_name,
        updated_at: ctx.now,
      };
      if (existing.address !== null) patch.address = existing.address;
      if (existing.phone !== null) patch.phone = existing.phone;
      if (existing.birth_date !== null) patch.birth_date = toIsoDate(existing.birth_date);
      if (existing.bank_code !== null) patch.bank_code = existing.bank_code;
      if (existing.national_id_sealed !== null) patch.national_id_sealed = existing.national_id_sealed;
      if (existing.tax_code_sealed !== null) patch.tax_code_sealed = existing.tax_code_sealed;
      if (existing.insurance_number_sealed !== null) patch.insurance_number_sealed = existing.insurance_number_sealed;
      if (existing.bank_account_sealed !== null) patch.bank_account_sealed = existing.bank_account_sealed;
      if (dept !== null) patch.department_id = dept.id;
      if (offerJobTitle !== null) patch.job_title = offerJobTitle;

      await ctx.trx
        .updateTable('ludy_hr.payroll_employee')
        .set(patch)
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', employeeId)
        .execute();
    } else {
      // Preserve invite.id as payroll_employee.id so subject_key ('employee:' || invite.id) matches without unsealing.
      employeeId = existing.id;
      createdEmployee = true;
      await ctx.trx
        .insertInto('ludy_hr.payroll_employee')
        .values({
          org_id: ctx.orgId,
          id: employeeId,
          legal_entity_id: existing.legal_entity_id,
          department_id: dept?.id ?? null,
          job_title: offerJobTitle,
          display_name: existing.display_name,
          address: existing.address,
          phone: existing.phone,
          emergency_contact: null,
          national_id_sealed: existing.national_id_sealed,
          bank_account_sealed: existing.bank_account_sealed,
          bank_code: existing.bank_code,
          birth_date: toIsoDate(existing.birth_date),
          tax_code_sealed: existing.tax_code_sealed,
          insurance_number_sealed: existing.insurance_number_sealed,
          is_foreign: false,
          work_permit_exempt: false,
          work_permit_expires_on: null,
          work_permit_number_sealed: null,
          created_by: actorUserId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .execute();
    }

    await ctx.trx
      .updateTable('ludy_hr.preboarding_invite')
      .set({
        status: 'approved',
        employee_id: employeeId,
        reviewed_at: ctx.now,
        reviewed_by: actorUserId,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    ctx.audit({
      inviteId: existing.id,
      employeeId,
      legalEntityId: existing.legal_entity_id,
      createdEmployee,
      hasNationalId: existing.national_id_sealed !== null,
      hasTaxCode: existing.tax_code_sealed !== null,
      hasInsuranceNumber: existing.insurance_number_sealed !== null,
      hasBankAccount: existing.bank_account_sealed !== null,
      dependentsCount: parseDependentsJson(existing.dependents_json).length,
    });

    return {
      inviteId: existing.id,
      employeeId,
      status: 'approved',
      createdEmployee,
    };
  },
});

export const hrPreboardingCommands = [
  preboardingInviteCreate,
  preboardingInviteRevoke,
  preboardingInviteApprove,
  preboardingInviteReject,
];

export const hrPreboardingQueries = [
  preboardingInviteList,
  preboardingInviteGet,
];
