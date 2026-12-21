// SPDX-License-Identifier: AGPL-3.0-only
// Shared self-service employee resolution & L1/self-approval guards (leaf module to avoid circular imports).
import type { MemberRole } from '@ludy/db';
import { vietnamToday } from '@ludy/kernel-contract';
import { DomainError, type QueryContext } from '@ludy/kernel-runtime';

export const STAFF_ROLES: readonly MemberRole[] = ['owner', 'admin', 'member'];

export const selfNotLinked = () =>
  new DomainError('HR_SELF_NOT_LINKED', 403, 'Tài khoản của bạn chưa được liên kết với hồ sơ nhân viên nào');

const selfApprovalBlocked = () =>
  new DomainError('HR_LEAVE_REQUEST_SELF_APPROVAL', 403, 'Bạn không thể tự duyệt hoặc từ chối đơn của chính mình');

export async function resolveSelfEmployee(trx: QueryContext['trx'], orgId: string, userId: string) {
  return trx
    .selectFrom('ludy_hr.payroll_employee as e')
    .leftJoin('ludy_kernel.legal_entity as le', (j) =>
      j.onRef('le.org_id', '=', 'e.org_id').onRef('le.id', '=', 'e.legal_entity_id'),
    )
    .leftJoin('ludy_hr.department as d', (j) => j.onRef('d.org_id', '=', 'e.org_id').onRef('d.id', '=', 'e.department_id'))
    .select([
      'e.id',
      'e.legal_entity_id',
      'le.name as legal_entity_name',
      'e.display_name',
      'e.department_id',
      'd.name as department_name',
      'd.manager_user_id as department_manager_user_id',
      'e.job_title',
      'e.status',
      'e.ended_on',
      'e.erased_at',
    ])
    .where('e.org_id', '=', orgId)
    .where('e.user_id', '=', userId)
    .where('e.erased_at', 'is', null)
    .executeTakeFirst();
}

export async function assertNotSelfApprover(
  trx: QueryContext['trx'],
  orgId: string,
  callerUserId: string,
  role: MemberRole,
  employeeId: string,
  allowSoleOwner: boolean,
): Promise<boolean> {
  const callerEmp = await resolveSelfEmployee(trx, orgId, callerUserId);
  if (!callerEmp || callerEmp.id !== employeeId) return false;
  if (!allowSoleOwner || role !== 'owner') {
    throw selfApprovalBlocked();
  }
  const otherApprover = await trx
    .selectFrom('ludy_kernel.tenant_member')
    .select('user_id')
    .where('org_id', '=', orgId)
    .where('user_id', '!=', callerUserId)
    .where('role', 'in', ['owner', 'admin'])
    .limit(1)
    .executeTakeFirst();
  if (otherApprover) {
    throw selfApprovalBlocked();
  }
  return true;
}

export async function isActiveOperationalDelegateForDelegator(
  trx: QueryContext['trx'],
  orgId: string,
  legalEntityId: string,
  delegatorUserId: string,
  delegateUserId: string,
  todayVn: string,
): Promise<boolean> {
  const row = await trx
    .selectFrom('ludy_hr.approval_delegation')
    .select('id')
    .where('org_id', '=', orgId)
    .where('legal_entity_id', '=', legalEntityId)
    .where('delegator_user_id', '=', delegatorUserId)
    .where('delegate_user_id', '=', delegateUserId)
    .where('status', '=', 'active')
    .where('scope', '=', 'hr_operational')
    .where('starts_on', '<=', todayVn)
    .where('ends_on', '>=', todayVn)
    .limit(1)
    .executeTakeFirst();
  return row !== undefined;
}

export async function resolveOperationalL1Authority(
  trx: QueryContext['trx'],
  orgId: string,
  callerUserId: string,
  req: { employee_id: string; department_id: string | null },
  now: Date = new Date(),
): Promise<{ role: 'owner' | 'admin' | 'member'; viaDelegation: boolean; delegatorUserId: string | null }> {
  const member = await trx
    .selectFrom('ludy_kernel.tenant_member')
    .select('role')
    .where('org_id', '=', orgId)
    .where('user_id', '=', callerUserId)
    .executeTakeFirstOrThrow();
  const role = member.role as MemberRole;
  if (role === 'viewer') {
    throw new DomainError('FORBIDDEN', 403, 'Người xem (viewer) không có quyền duyệt đơn');
  }
  await assertNotSelfApprover(trx, orgId, callerUserId, role, req.employee_id, false);
  if (role === 'owner' || role === 'admin') {
    return { role, viaDelegation: false, delegatorUserId: null };
  }
  if (req.department_id === null) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ quản lý phòng ban được phân công hoặc quản trị viên mới duyệt được đơn này');
  }
  const dept = await trx
    .selectFrom('ludy_hr.department')
    .select(['legal_entity_id', 'manager_user_id', 'archived_at'])
    .where('org_id', '=', orgId)
    .where('id', '=', req.department_id)
    .executeTakeFirst();
  if (!dept || dept.archived_at !== null || dept.manager_user_id === null) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ quản lý phòng ban được phân công hoặc quản trị viên mới duyệt được đơn này');
  }
  if (dept.manager_user_id === callerUserId) {
    return { role, viaDelegation: false, delegatorUserId: null };
  }
  const todayVn = vietnamToday(now);
  const delegated = await isActiveOperationalDelegateForDelegator(
    trx,
    orgId,
    dept.legal_entity_id,
    dept.manager_user_id,
    callerUserId,
    todayVn,
  );
  if (delegated) {
    return { role, viaDelegation: true, delegatorUserId: dept.manager_user_id };
  }
  throw new DomainError('FORBIDDEN', 403, 'Chỉ quản lý phòng ban được phân công hoặc quản trị viên mới duyệt được đơn này');
}

export async function assertL1Authority(
  trx: QueryContext['trx'],
  orgId: string,
  callerUserId: string,
  req: { employee_id: string; department_id: string | null },
  now: Date = new Date(),
): Promise<'owner' | 'admin' | 'member'> {
  const res = await resolveOperationalL1Authority(trx, orgId, callerUserId, req, now);
  return res.role;
}
