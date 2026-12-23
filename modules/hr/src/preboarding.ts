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
import { kernelManifest } from '@ludy/kernel';
import {
  HR_PREBOARDING_INVITE_KINDS,
  HR_PREBOARDING_PAGE_PATH,
  HR_PREBOARDING_REQUESTABLE_FIELDS,
  HR_RELATIONS,
  tableWrite,
  vietnamDayOf,
  zHrPreboardingInviteApprove,
  zHrPreboardingInviteCreate,
  zHrPreboardingInviteList,
  zHrPreboardingInviteRef,
  type HrPreboardingDependentView,
  type HrPreboardingInviteActionResult,
  type HrPreboardingInviteApproveResult,
  type HrPreboardingInviteCreated,
  type HrPreboardingInviteDetail,
  type HrPreboardingInviteKind,
  type HrPreboardingInviteSummary,
  type HrPreboardingRequestableField,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  hasFreshMfa,
  type CommandContext,
  type QueryContext,
} from '@ludy/kernel-runtime';
import {
  ACCOUNT_PLACE,
  DEPENDENT_COLUMNS,
  EMPLOYEE_COLUMNS,
  IDENTITY_PLACE,
  INSURANCE_PLACE,
  MANAGERS,
  TAX_CODE_PLACE,
  assertLegalEntityAllowed,
  legalEntityScopeSql,
  requireKnownBankForOrg,
  resolveDepartment,
  resolveEntity,
  subjectOf,
  userOf,
} from './employees.ts';
import { hrManifest } from './manifest.ts';

const MAX_ACTIVE_INVITES_PER_CANDIDATE = 5;
const MAX_ACTIVE_INVITES_PER_EMPLOYEE = 5;
const NORMALIZED_BANK_CODE_PATTERN = /^[A-Z0-9]{2,12}$/;

/**
 * Resolves the bank code to store on `ludy_hr.payroll_employee.bank_code`: prefers explicit `bankCode`,
 * otherwise normalizes a Global `bankRoutingCode` (SWIFT/BIC, ABA, sort code, BSB) when it fits `[A-Z0-9]{2,12}`.
 */
export function resolveEffectiveBankCode(
  bankCode: string | null,
  bankRoutingCode: string | null,
): string | null {
  if (bankCode !== null && bankCode.trim().length > 0) {
    return bankCode.trim().toUpperCase();
  }
  if (bankRoutingCode !== null) {
    const normalized = bankRoutingCode.replace(/[\s\-/.]+/g, '').toUpperCase();
    if (NORMALIZED_BANK_CODE_PATTERN.test(normalized)) {
      return normalized;
    }
  }
  return null;
}

const PREBOARDING_CREATE_COLUMNS = [
  'org_id',
  'legal_entity_id',
  'candidate_id',
  'job_offer_id',
  'employee_id',
  'invite_kind',
  'requested_fields',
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

function normalizeInviteKind(raw: string | null | undefined): HrPreboardingInviteKind {
  return raw && (HR_PREBOARDING_INVITE_KINDS as readonly string[]).includes(raw)
    ? (raw as HrPreboardingInviteKind)
    : 'candidate';
}

export function parseRequestedFieldsJson(raw: unknown): HrPreboardingRequestableField[] | null {
  if (!Array.isArray(raw)) return null;
  const out: HrPreboardingRequestableField[] = [];
  for (const item of raw) {
    if (
      typeof item === 'string' &&
      (HR_PREBOARDING_REQUESTABLE_FIELDS as readonly string[]).includes(item) &&
      !out.includes(item as HrPreboardingRequestableField)
    ) {
      out.push(item as HrPreboardingRequestableField);
    }
  }
  return out;
}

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

function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [yStr, mStr, dStr] = value.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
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
    const birthDate = typeof rec.birthDate === 'string' && isValidIsoDate(rec.birthDate)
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
    invite_kind: string;
    requested_fields: unknown;
    staging_subject_ref: string | null;
    status: 'pending' | 'submitted' | 'approved' | 'rejected' | 'revoked';
    expires_at: Date;
    welcome_note: string | null;
    expected_start_date: string | Date | null;
    display_name: string | null;
    email: string | null;
    phone: string | null;
    address: string | null;
    emergency_contact: string | null;
    birth_date: string | Date | null;
    bank_code: string | null;
    bank_name: string | null;
    bank_routing_code: string | null;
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

async function resolveOfferJobTitle(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
  jobOfferId: string | null,
  candidateId: string | null,
  employeeId: string | null = null,
): Promise<string | null> {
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
  if (employeeId) {
    const emp = await ctx.trx
      .selectFrom('ludy_hr.payroll_employee')
      .select('job_title')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', employeeId)
      .executeTakeFirst();
    if (emp?.job_title) return emp.job_title;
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
        .select(['id', 'legal_entity_id', 'display_name', 'phone', 'status', 'erased_at'])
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

    if (employeeId) {
      const activeEmployeeCount = await ctx.trx
        .selectFrom('ludy_hr.preboarding_invite')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('org_id', '=', ctx.orgId)
        .where('employee_id', '=', employeeId)
        .where('status', '=', 'pending')
        .where('expires_at', '>', ctx.now)
        .executeTakeFirstOrThrow();
      if (Number(activeEmployeeCount.n) >= MAX_ACTIVE_INVITES_PER_EMPLOYEE) {
        throw new DomainError(
          'HR_PREBOARDING_LIMIT',
          409,
          `Nhân viên này đã có ${MAX_ACTIVE_INVITES_PER_EMPLOYEE} liên kết tự khai hồ sơ đang hiệu lực; hãy thu hồi bớt trước khi tạo mới`,
        );
      }
    }

    const token = randomBytes(32).toString('base64url');
    const tokenHash = sha256Hex(token);
    const expiresAt = new Date(ctx.now.getTime() + input.expiresInHours * 3_600_000);
    const inviteKind: HrPreboardingInviteKind =
      input.inviteKind ?? (employeeId ? 'employee_self_onboarding' : 'candidate');
    if (inviteKind === 'employee_self_onboarding' && !employeeId) {
      throw new DomainError(
        'VALIDATION',
        422,
        'Liên kết tự khai hồ sơ nhân viên bắt buộc phải gắn với employeeId hợp lệ',
      );
    }
    const requestedFieldsJson =
      input.requestedFields !== undefined ? JSON.stringify([...new Set(input.requestedFields)]) : null;

    const inserted = await ctx.trx
      .insertInto('ludy_hr.preboarding_invite')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: resolvedEntityId,
        candidate_id: candidateId,
        job_offer_id: jobOfferId,
        employee_id: employeeId,
        invite_kind: inviteKind,
        requested_fields: requestedFieldsJson,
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
      inviteKind,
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
    scope: 'hr.preboarding_invite',
    ...(input.status ? { status: input.status } : {}),
    ...(input.inviteKind ? { invite_kind: input.inviteKind } : {}),
    candidate_filtered: input.candidateId ? 'true' : 'false',
    employee_filtered: input.employeeId ? 'true' : 'false',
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
          .on('op.id', '=', sql<string>`COALESCE(jo.opening_id, c.opening_id)`),
      )
      .leftJoin('ludy_hr.payroll_employee as emp', (join) =>
        join.onRef('emp.org_id', '=', 'pi.org_id').onRef('emp.id', '=', 'pi.employee_id'),
      )
      .select([
        'pi.id',
        'pi.legal_entity_id',
        'pi.candidate_id',
        'pi.job_offer_id',
        'pi.employee_id',
        'pi.invite_kind',
        'pi.requested_fields',
        'pi.status',
        'pi.display_name',
        'pi.email',
        'pi.phone',
        sql<string | null>`COALESCE(jo.job_title, op.title, emp.job_title)`.as('job_title'),
        'pi.expected_start_date',
        'pi.welcome_note',
        'pi.bank_code',
        'pi.bank_name',
        'pi.bank_routing_code',
        sql<boolean>`pi.emergency_contact IS NOT NULL`.as('has_emergency_contact'),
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
      .where(legalEntityScopeSql('pi.legal_entity_id'));

    if (input.status !== undefined) {
      query = query.where('pi.status', '=', input.status);
    }
    if (input.candidateId !== undefined) {
      query = query.where('pi.candidate_id', '=', input.candidateId);
    }
    if (input.jobOfferId !== undefined) {
      query = query.where('pi.job_offer_id', '=', input.jobOfferId);
    }
    if (input.employeeId !== undefined) {
      query = query.where('pi.employee_id', '=', input.employeeId);
    }
    if (input.inviteKind !== undefined) {
      query = query.where('pi.invite_kind', '=', input.inviteKind);
    }

    const rows = await query.orderBy('pi.created_at', 'desc').limit(200).execute();
    return rows.map((row) => ({
      id: row.id,
      legalEntityId: row.legal_entity_id,
      candidateId: row.candidate_id,
      jobOfferId: row.job_offer_id,
      employeeId: row.employee_id,
      inviteKind: normalizeInviteKind(row.invite_kind),
      requestedFields: parseRequestedFieldsJson(row.requested_fields),
      status: row.status,
      displayName: row.display_name,
      email: row.email,
      phone: row.phone,
      jobTitle: row.job_title,
      expectedStartDate: toIsoDate(row.expected_start_date),
      welcomeNote: row.welcome_note,
      bankCode: row.bank_code,
      bankName: row.bank_name,
      bankRoutingCode: row.bank_routing_code,
      hasEmergencyContact: Boolean(row.has_emergency_contact),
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
  auditDetail: () => ({ scope: 'hr.preboarding_invite' }),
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

    const jobTitle = await resolveOfferJobTitle(ctx, row.job_offer_id, row.candidate_id, row.employee_id);
    const subjectRef = row.staging_subject_ref ?? subjectOf(row.employee_id ?? row.id);
    const items: { sealed: string; place: string; ref: string }[] = [];
    if (row.national_id_sealed !== null) items.push({ sealed: row.national_id_sealed, place: IDENTITY_PLACE, ref: subjectRef });
    if (row.tax_code_sealed !== null) items.push({ sealed: row.tax_code_sealed, place: TAX_CODE_PLACE, ref: subjectRef });
    if (row.insurance_number_sealed !== null) items.push({ sealed: row.insurance_number_sealed, place: INSURANCE_PLACE, ref: subjectRef });
    if (row.bank_account_sealed !== null) items.push({ sealed: row.bank_account_sealed, place: ACCOUNT_PLACE, ref: subjectRef });
    const opened = items.length === 0 ? [] : await ctx.openMany(items);
    let next = 0;
    const take = (present: boolean): string | null => {
      if (!present) return null;
      const val = opened[next++];
      return typeof val === 'string' ? val : null;
    };
    const dependents = parseDependentsJson(row.dependents_json);

    return {
      id: row.id,
      legalEntityId: row.legal_entity_id,
      candidateId: row.candidate_id,
      jobOfferId: row.job_offer_id,
      employeeId: row.employee_id,
      inviteKind: normalizeInviteKind(row.invite_kind),
      requestedFields: parseRequestedFieldsJson(row.requested_fields),
      status: row.status,
      displayName: row.display_name,
      email: row.email,
      phone: row.phone,
      jobTitle,
      expectedStartDate: toIsoDate(row.expected_start_date),
      welcomeNote: row.welcome_note,
      bankCode: row.bank_code,
      bankName: row.bank_name,
      bankRoutingCode: row.bank_routing_code,
      hasEmergencyContact: row.emergency_contact !== null,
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
      emergencyContact: row.emergency_contact,
      birthDate: toIsoDate(row.birth_date),
      nationalId: take(row.national_id_sealed !== null),
      taxCode: take(row.tax_code_sealed !== null),
      insuranceNumber: take(row.insurance_number_sealed !== null),
      bankAccount: take(row.bank_account_sealed !== null),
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
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'preboarding_invite', [
      'status',
      'reviewed_at',
      'reviewed_by',
      'emergency_contact',
      'bank_name',
      'bank_routing_code',
      'national_id_sealed',
      'tax_code_sealed',
      'insurance_number_sealed',
      'bank_account_sealed',
      'staging_subject_ref',
      'updated_at',
    ]),
    tableWrite(kernelManifest.tables, 'ludy_kernel', 'subject_key', ['ref']),
  ],
  handler: async (ctx, input): Promise<HrPreboardingInviteActionResult> => {
    const actorUserId = userOf(ctx.actor);
    const existing = await lockInviteForUpdate(ctx, input.inviteId);
    if (existing.status !== 'pending') {
      throw new DomainError('HR_PREBOARDING_STATE_CONFLICT', 409, 'Chỉ có thể thu hồi liên kết đang ở trạng thái chờ gửi');
    }

    const stagingRef = existing.staging_subject_ref;
    await ctx.trx
      .updateTable('ludy_hr.preboarding_invite')
      .set({
        status: 'revoked',
        reviewed_at: ctx.now,
        reviewed_by: actorUserId,
        emergency_contact: null,
        bank_name: null,
        bank_routing_code: null,
        ...(stagingRef !== null
          ? {
              national_id_sealed: null,
              tax_code_sealed: null,
              insurance_number_sealed: null,
              bank_account_sealed: null,
              staging_subject_ref: null,
            }
          : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    let shreddedStagingKey = false;
    if (stagingRef !== null) {
      const { rows } = await sql<{ n: number }>`SELECT ludy_kernel.subject_key_shred(${[stagingRef]}::text[]) AS n`.execute(
        ctx.trx,
      );
      shreddedStagingKey = Number(rows[0]?.n ?? 0) > 0;
    }

    ctx.audit({
      inviteId: existing.id,
      legalEntityId: existing.legal_entity_id,
      previousStatus: existing.status,
      newStatus: 'revoked',
      shreddedStagingKey,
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
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'preboarding_invite', [
      'status',
      'reviewed_at',
      'reviewed_by',
      'address',
      'birth_date',
      'bank_code',
      'emergency_contact',
      'bank_name',
      'bank_routing_code',
      'dependents_json',
      'national_id_sealed',
      'tax_code_sealed',
      'insurance_number_sealed',
      'bank_account_sealed',
      'staging_subject_ref',
      'updated_at',
    ]),
    tableWrite(kernelManifest.tables, 'ludy_kernel', 'subject_key', ['ref']),
  ],
  handler: async (ctx, input): Promise<HrPreboardingInviteActionResult> => {
    const actorUserId = userOf(ctx.actor);
    const existing = await lockInviteForUpdate(ctx, input.inviteId);
    if (existing.status !== 'submitted') {
      throw new DomainError('HR_PREBOARDING_STATE_CONFLICT', 409, 'Chỉ có thể từ chối hồ sơ đã được ứng viên gửi lên');
    }

    const stagingRef = existing.staging_subject_ref;
    await ctx.trx
      .updateTable('ludy_hr.preboarding_invite')
      .set({
        status: 'rejected',
        reviewed_at: ctx.now,
        reviewed_by: actorUserId,
        address: null,
        birth_date: null,
        bank_code: null,
        emergency_contact: null,
        bank_name: null,
        bank_routing_code: null,
        dependents_json: null,
        national_id_sealed: null,
        tax_code_sealed: null,
        insurance_number_sealed: null,
        bank_account_sealed: null,
        staging_subject_ref: null,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    let shreddedKey = false;
    if (stagingRef !== null) {
      const { rows } = await sql<{ n: number }>`SELECT ludy_kernel.subject_key_shred(${[stagingRef]}::text[]) AS n`.execute(
        ctx.trx,
      );
      shreddedKey = Number(rows[0]?.n ?? 0) > 0;
    } else if (existing.employee_id === null && ctx.role === 'owner') {
      // Stage 17b legacy candidate invites (employee_id IS NULL, staging_subject_ref IS NULL) seal PII under
      // subjectOf(invite.id) = 'employee:<invite.id>' so approve can create payroll_employee.id = invite.id without
      // re-sealing. Only 'submitted' invites can reach reject (never approved ones); verify no payroll_employee row
      // shares this id before shredding the legacy key (owner-only per subject_key_shred RBAC).
      const existingEmp = await ctx.trx
        .selectFrom('ludy_hr.payroll_employee')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .executeTakeFirst();
      if (!existingEmp) {
        const { rows } = await sql<{ n: number }>`SELECT ludy_kernel.subject_key_shred(${[subjectOf(existing.id)]}::text[]) AS n`.execute(
          ctx.trx,
        );
        shreddedKey = Number(rows[0]?.n ?? 0) > 0;
      }
    }

    ctx.audit({
      inviteId: existing.id,
      legalEntityId: existing.legal_entity_id,
      previousStatus: existing.status,
      newStatus: 'rejected',
      shreddedStagingKey: shreddedKey,
    });

    return { inviteId: existing.id, status: 'rejected' };
  },
});

/**
 * Idempotently syncs submitted VN tax dependents from a preboarding invite into `ludy_hr.payroll_dependent`.
 * Never creates VN tax dependents on Global Mode organizations.
 */
export async function syncVnPreboardingDependents(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  params: {
    legalEntityId: string;
    employeeId: string;
    dependentsJson: unknown;
    expectedStartDate: Date | string | null | undefined;
    actorUserId: string;
  },
): Promise<number> {
  const tenant = await ctx.trx
    .selectFrom('ludy_kernel.tenant')
    .select('localization_pack')
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  if (tenant?.localization_pack === 'global') return 0;

  const submittedDependents = parseDependentsJson(params.dependentsJson);
  if (submittedDependents.length === 0) return 0;

  let fallbackStartDate = toIsoDate(params.expectedStartDate);
  if (fallbackStartDate === null) {
    const latestEmployment = await ctx.trx
      .selectFrom('ludy_hr.payroll_employment')
      .select('effective_from')
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', params.employeeId)
      .orderBy('effective_from', 'desc')
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(1)
      .executeTakeFirst();
    fallbackStartDate = toIsoDate(latestEmployment?.effective_from);
  }
  const baseRegisteredOn = fallbackStartDate ?? vietnamDayOf(ctx.now);

  // Check active or future-ended dependents overlapping each dependent's effective registered_on
  // so re-submission never double-counts PIT deductions. Because each dependent's effective
  // registered_on is >= baseRegisteredOn, querying ended_on IS NULL OR ended_on >= baseRegisteredOn
  // covers every possible overlapping row, and exact overlap is checked per dependent below.
  const existingDeps = await ctx.trx
    .selectFrom('ludy_hr.payroll_dependent')
    .select(['display_name', 'relation', 'birth_date', 'ended_on'])
    .where('org_id', '=', ctx.orgId)
    .where('employee_id', '=', params.employeeId)
    .where((eb) => eb.or([eb('ended_on', 'is', null), eb('ended_on', '>=', baseRegisteredOn)]))
    .execute();
  const baseKey = (name: string, relation: string) => `${name.trim().toLowerCase()}|${relation}`;
  const seenByBase = new Map<string, Array<{ birthIso: string | null; endedOn: string | null }>>();
  const recordSeen = (key: string, birthIso: string | null, endedOn: string | null) => {
    let entries = seenByBase.get(key);
    if (!entries) {
      entries = [];
      seenByBase.set(key, entries);
    }
    entries.push({ birthIso, endedOn });
  };
  const isDuplicateDependent = (key: string, birthIso: string | null, effectiveRegisteredOn: string): boolean => {
    const entries = seenByBase.get(key);
    if (!entries || entries.length === 0) return false;
    // Treat same normalized name + relation as duplicate whenever an overlapping row has matching birth date
    // or either birth date is unknown, inserting a second row only when both birth dates are known and differ.
    return entries.some(
      (entry) =>
        (entry.endedOn === null || entry.endedOn >= effectiveRegisteredOn) &&
        (birthIso === null || entry.birthIso === null || entry.birthIso === birthIso),
    );
  };
  for (const d of existingDeps) {
    recordSeen(baseKey(d.display_name, d.relation), toIsoDate(d.birth_date), toIsoDate(d.ended_on));
  }
  let dependentsCreated = 0;
  for (const dep of submittedDependents) {
    const cleanName = dep.fullName.trim();
    if (!cleanName) continue;
    const birthIso = dep.birthDate ?? null;
    // Clamp registered_on to max(start_date, birth_date) so retroactive payroll recalculation
    // for months before a child's birth month never over-applies dependent PIT deduction (#12236).
    const dependentRegisteredOn =
      birthIso !== null && birthIso > baseRegisteredOn ? birthIso : baseRegisteredOn;
    const key = baseKey(cleanName, dep.relationship);
    if (isDuplicateDependent(key, birthIso, dependentRegisteredOn)) continue;
    recordSeen(key, birthIso, null);
    await ctx.trx
      .insertInto('ludy_hr.payroll_dependent')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: params.legalEntityId,
        employee_id: params.employeeId,
        display_name: cleanName,
        relation: dep.relationship,
        birth_date: birthIso,
        registered_on: dependentRegisteredOn,
        national_id_sealed: null,
        tax_code_sealed: null,
        created_by: params.actorUserId,
        created_at: ctx.now,
      })
      .execute();
    dependentsCreated += 1;
  }
  return dependentsCreated;
}

export const preboardingInviteApprove = defineCommand({
  name: 'hr.preboarding.invite.approve',
  input: zHrPreboardingInviteApprove,
  risk: 'R2',
  sideEffect: 'internal',
  access: MANAGERS,
  target: targetOf,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_employee', EMPLOYEE_COLUMNS),
    tableWrite(hrManifest.tables, 'ludy_hr', 'payroll_dependent', DEPENDENT_COLUMNS),
    tableWrite(hrManifest.tables, 'ludy_hr', 'preboarding_invite', [
      'status',
      'employee_id',
      'reviewed_at',
      'reviewed_by',
      'national_id_sealed',
      'tax_code_sealed',
      'insurance_number_sealed',
      'bank_account_sealed',
      'staging_subject_ref',
      'updated_at',
    ]),
    tableWrite(kernelManifest.tables, 'ludy_kernel', 'subject_key', ['ref']),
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

    const requestedFields = parseRequestedFieldsJson(existing.requested_fields);
    const requestedSet =
      requestedFields && requestedFields.length > 0 ? new Set<HrPreboardingRequestableField>(requestedFields) : null;
    const fieldAllowed = (field: HrPreboardingRequestableField): boolean =>
      requestedSet === null || requestedSet.has(field);

    const resolvedBankCode = fieldAllowed('bankPayout')
      ? resolveEffectiveBankCode(existing.bank_code, existing.bank_routing_code)
      : null;
    await requireKnownBankForOrg(ctx, resolvedBankCode);

    const dept =
      input.departmentId !== undefined
        ? await resolveDepartment(ctx, input.departmentId, existing.legal_entity_id)
        : null;
    const offerJobTitle =
      input.jobTitle ?? (await resolveOfferJobTitle(ctx, existing.job_offer_id, existing.candidate_id, existing.employee_id));

    const stagingRef = existing.staging_subject_ref;
    let employeeId = existing.employee_id;
    let createdEmployee = false;
    const changed: string[] = [];

    const resolveAllowedSealed = async (targetEmployeeId: string) => {
      let nationalIdSealed = fieldAllowed('nationalId') ? existing.national_id_sealed : null;
      let taxCodeSealed = fieldAllowed('taxCode') ? existing.tax_code_sealed : null;
      let insuranceNumberSealed = fieldAllowed('insuranceNumber') ? existing.insurance_number_sealed : null;
      let bankAccountSealed = fieldAllowed('bankPayout') ? existing.bank_account_sealed : null;

      if (stagingRef !== null) {
        const resealItems: { field: 'nationalId' | 'taxCode' | 'insuranceNumber' | 'bankAccount'; sealed: string; place: string }[] = [];
        if (nationalIdSealed !== null) resealItems.push({ field: 'nationalId', sealed: nationalIdSealed, place: IDENTITY_PLACE });
        if (taxCodeSealed !== null) resealItems.push({ field: 'taxCode', sealed: taxCodeSealed, place: TAX_CODE_PLACE });
        if (insuranceNumberSealed !== null) resealItems.push({ field: 'insuranceNumber', sealed: insuranceNumberSealed, place: INSURANCE_PLACE });
        if (bankAccountSealed !== null) resealItems.push({ field: 'bankAccount', sealed: bankAccountSealed, place: ACCOUNT_PLACE });
        if (resealItems.length > 0) {
          const resealed = await ctx.resealSubject(
            stagingRef,
            subjectOf(targetEmployeeId),
            resealItems.map(({ sealed, place }) => ({ sealed, place })),
          );
          resealItems.forEach((item, idx) => {
            const val = resealed[idx] ?? null;
            if (item.field === 'nationalId') nationalIdSealed = val;
            else if (item.field === 'taxCode') taxCodeSealed = val;
            else if (item.field === 'insuranceNumber') insuranceNumberSealed = val;
            else if (item.field === 'bankAccount') bankAccountSealed = val;
          });
        }
      }

      return { nationalIdSealed, taxCodeSealed, insuranceNumberSealed, bankAccountSealed };
    };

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

      const { nationalIdSealed, taxCodeSealed, insuranceNumberSealed, bankAccountSealed } =
        await resolveAllowedSealed(employeeId);

      const patch: {
        display_name: string;
        address?: string | null;
        phone?: string | null;
        emergency_contact?: string | null;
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
      changed.push('displayName');
      if (fieldAllowed('address') && existing.address !== null) {
        patch.address = existing.address;
        changed.push('address');
      }
      if (fieldAllowed('phone') && existing.phone !== null) {
        patch.phone = existing.phone;
        changed.push('phone');
      }
      if (fieldAllowed('emergencyContact') && existing.emergency_contact !== null) {
        patch.emergency_contact = existing.emergency_contact;
        changed.push('emergencyContact');
      }
      if (fieldAllowed('birthDate') && existing.birth_date !== null) {
        patch.birth_date = toIsoDate(existing.birth_date);
        changed.push('birthDate');
      }
      if (fieldAllowed('bankPayout')) {
        if (resolvedBankCode !== null) {
          patch.bank_code = resolvedBankCode;
          changed.push('bankCode');
        } else if (
          bankAccountSealed !== null &&
          (existing.bank_name !== null || existing.bank_routing_code !== null)
        ) {
          // Avoid pairing a newly submitted Global bank account with an obsolete bank_code.
          patch.bank_code = null;
          changed.push('bankCode');
        }
        if (bankAccountSealed !== null) {
          patch.bank_account_sealed = bankAccountSealed;
          changed.push('bankAccount');
        }
      }
      if (nationalIdSealed !== null) {
        patch.national_id_sealed = nationalIdSealed;
        changed.push('nationalId');
      }
      if (taxCodeSealed !== null) {
        patch.tax_code_sealed = taxCodeSealed;
        changed.push('taxCode');
      }
      if (insuranceNumberSealed !== null) {
        patch.insurance_number_sealed = insuranceNumberSealed;
        changed.push('insuranceNumber');
      }
      if (dept !== null) {
        patch.department_id = dept.id;
        changed.push('departmentId');
      }
      if (offerJobTitle !== null) {
        patch.job_title = offerJobTitle;
        changed.push('jobTitle');
      }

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
      const { nationalIdSealed, taxCodeSealed, insuranceNumberSealed, bankAccountSealed } =
        await resolveAllowedSealed(employeeId);
      await ctx.trx
        .insertInto('ludy_hr.payroll_employee')
        .values({
          org_id: ctx.orgId,
          id: employeeId,
          legal_entity_id: existing.legal_entity_id,
          department_id: dept?.id ?? null,
          job_title: offerJobTitle,
          display_name: existing.display_name,
          address: fieldAllowed('address') ? existing.address : null,
          phone: fieldAllowed('phone') ? existing.phone : null,
          emergency_contact: fieldAllowed('emergencyContact') ? existing.emergency_contact : null,
          national_id_sealed: nationalIdSealed,
          bank_account_sealed: bankAccountSealed,
          bank_code: fieldAllowed('bankPayout') ? resolvedBankCode : null,
          birth_date: fieldAllowed('birthDate') ? toIsoDate(existing.birth_date) : null,
          tax_code_sealed: taxCodeSealed,
          insurance_number_sealed: insuranceNumberSealed,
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

    let dependentsCreated = 0;
    if (fieldAllowed('dependents')) {
      dependentsCreated = await syncVnPreboardingDependents(ctx, {
        legalEntityId: existing.legal_entity_id,
        employeeId,
        dependentsJson: existing.dependents_json,
        expectedStartDate: existing.expected_start_date,
        actorUserId,
      });
    }
    if (dependentsCreated > 0) {
      changed.push('dependents');
    }

    await ctx.trx
      .updateTable('ludy_hr.preboarding_invite')
      .set({
        status: 'approved',
        employee_id: employeeId,
        reviewed_at: ctx.now,
        reviewed_by: actorUserId,
        ...(stagingRef !== null
          ? {
              national_id_sealed: null,
              tax_code_sealed: null,
              insurance_number_sealed: null,
              bank_account_sealed: null,
              staging_subject_ref: null,
            }
          : {}),
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .execute();

    let shreddedStagingKey = false;
    if (stagingRef !== null) {
      const { rows } = await sql<{ n: number }>`SELECT ludy_kernel.subject_key_shred(${[stagingRef]}::text[]) AS n`.execute(
        ctx.trx,
      );
      shreddedStagingKey = Number(rows[0]?.n ?? 0) > 0;
    }

    ctx.audit({
      inviteId: existing.id,
      employeeId,
      legalEntityId: existing.legal_entity_id,
      createdEmployee,
      shreddedStagingKey,
      ...(dependentsCreated > 0 ? { dependentsCreated } : {}),
      ...(changed.length > 0 ? { changed } : {}),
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
