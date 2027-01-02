// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 12A (#6670, S12-1): Employee document vault & onboarding mandatory file checklist.
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { memberProfiles, readAccessibleOrgFile } from '@ludy/kernel';
import {
  HR_EMPLOYEE_DOCUMENT_KINDS,
  HR_EMPLOYEE_DOCUMENT_LIST_LIMIT_MAX,
  auditValue,
  mandatoryOnboardingDocumentKindsForPack,
  tableWrite,
  vietnamToday,
  zHrEmployeeDocumentChecklistAsk,
  zHrEmployeeDocumentChecklistAuditInput,
  zHrEmployeeDocumentChecklistSummaryAsk,
  zHrEmployeeDocumentList,
  zHrEmployeeDocumentRevoke,
  zHrEmployeeDocumentUpsert,
  zHrEmployeeDocumentVerify,
  zHrSelfEmployeeDocumentListAsk,
  zHrSelfEmployeeDocumentSubmit,
  type HrEmployeeDocumentChecklistAuditInput,
  type HrEmployeeDocumentChecklistEmployee,
  type HrEmployeeDocumentChecklistItem,
  type HrEmployeeDocumentChecklistResult,
  type HrEmployeeDocumentExpiryState,
  type HrEmployeeDocumentKind,
  type HrEmployeeDocumentListResult,
  type HrEmployeeDocumentStatus,
  type HrEmployeeDocumentView,
  type HrEmployeeDocumentWriteResult,
  type HrMandatoryOnboardingDocumentKind,
  type HrSelfEmployeeDocumentListResult,
  type HrSelfEmployeeDocumentView,
  type LocalizationPack,
} from '@ludy/kernel-contract';
import { diffCalendarDays, parseIsoCalendarDate } from '@ludy/l10n-vn';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import {
  MANAGERS,
  legalEntityScopeSql,
  loadEmployee,
  lockEmployeeErasure,
  memberLabel,
  requireActive,
  userOf,
} from './employees.ts';
import { hrManifest } from './manifest.ts';
import { isoDate as iso } from './payroll-dates.ts';
import { assertNotSelfApprover, resolveSelfEmployee, selfNotLinked, STAFF_ROLES } from './self-helpers.ts';

const DOC_COLS = hrManifest.tables.ludy_hr.employee_document;

const sanitizeNoEmDash = (value: string): string => value.replace(/[\u2013\u2014]/gu, '-');

const isoTimestamp = (v: Date | string | null): string | null =>
  v === null ? null : v instanceof Date ? v.toISOString() : String(v);

const empTarget = (input: { employeeId: string }) => ({ type: 'hr.payroll_employee', id: input.employeeId });
const docTarget = (input: { documentId: string }) => ({ type: 'hr.employee_document', id: input.documentId });

const documentNotFound = () =>
  new DomainError('HR_DOCUMENT_NOT_FOUND', 404, 'Không tìm thấy hồ sơ tài liệu nhân sự này');

const documentFileNotFound = () =>
  new DomainError('HR_DOCUMENT_FILE_NOT_FOUND', 404, 'Không tìm thấy tệp đính kèm trong kho lưu trữ của tổ chức');

const rethrowDocumentFileHistoryLimit = (error: unknown): void => {
  const pg = error as { code?: string; message?: string };
  if (pg.code === '23514' && pg.message?.includes('HR_DOCUMENT_FILE_HISTORY_LIMIT')) {
    throw new DomainError(
      'HR_DOCUMENT_FILE_HISTORY_LIMIT',
      409,
      'Tài liệu này đã đạt giới hạn 500 lần thay tệp đính kèm; hãy thu hồi và tạo tài liệu mới',
    );
  }
};

export interface HrEmployeeDocumentChecklistAiSource {
  todayVn: string;
  totalEmployees: number;
  completeEmployees: number;
  missingAnyEmployees: number;
  missingTax08Count: number;
  missingHealthCheckCount: number;
  missingCccdCount: number;
  missingDegreeCount: number;
  pendingReviewCount: number;
  expiring30dCount: number;
  expiring60dCount: number;
  expiredCount: number;
  kindBreakdown: Array<{
    documentKind: HrEmployeeDocumentKind;
    validCount: number;
    pendingReviewCount: number;
    expiring30dCount: number;
    expiring60dCount: number;
    expiredCount: number;
  }>;
  gapEmployees: Array<{
    alias: string;
    missingKinds: HrMandatoryOnboardingDocumentKind[];
    expiredKinds: HrMandatoryOnboardingDocumentKind[];
    pendingReviewKinds: HrMandatoryOnboardingDocumentKind[];
  }>;
  dueItems: Array<{
    alias: string;
    documentKind: HrEmployeeDocumentKind;
    expiresOn: string;
    daysRemaining: number;
    state: 'expired' | 'expiring_soon';
  }>;
  forbiddenNames: string[];
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

export function computeDocumentExpiryState(
  status: HrEmployeeDocumentStatus,
  expiresOn: string | null,
  todayVn: string,
  windowDays: number = 60,
): { expiryState: HrEmployeeDocumentExpiryState; daysRemaining: number | null } {
  if (status === 'revoked') return { expiryState: 'revoked', daysRemaining: null };
  if (status === 'pending_review') return { expiryState: 'pending_review', daysRemaining: null };
  if (status === 'expired') {
    if (expiresOn === null) return { expiryState: 'expired', daysRemaining: null };
    const todayCal = parseIsoCalendarDate(todayVn);
    const expCal = parseIsoCalendarDate(expiresOn);
    const daysRemaining = todayCal && expCal ? diffCalendarDays(todayCal, expCal) : null;
    return { expiryState: 'expired', daysRemaining };
  }
  if (expiresOn === null) return { expiryState: 'no_expiry', daysRemaining: null };

  const todayCal = parseIsoCalendarDate(todayVn);
  const expCal = parseIsoCalendarDate(expiresOn);
  if (todayCal === null || expCal === null) {
    return { expiryState: 'valid', daysRemaining: null };
  }
  const daysRemaining = diffCalendarDays(todayCal, expCal);
  if (daysRemaining < 0) return { expiryState: 'expired', daysRemaining };
  if (daysRemaining <= windowDays) return { expiryState: 'expiring_soon', daysRemaining };
  return { expiryState: 'valid', daysRemaining };
}

function assertValidDocumentDates(issuedOn: string | null, expiresOn: string | null): void {
  if (issuedOn !== null && expiresOn !== null && expiresOn < issuedOn) {
    throw new DomainError(
      'HR_DOCUMENT_INVALID_DATES',
      422,
      'Ngày hết hạn tài liệu không thể trước ngày cấp',
    );
  }
}

async function assertFileExistsInOrg(
  ctx: QueryContext,
  fileId: string | null,
  employeeLegalEntityId: string,
): Promise<void> {
  if (fileId === null) return;
  let row: { source: string; upload_entity_id: string | null };
  try {
    row = await readAccessibleOrgFile(ctx, fileId);
  } catch (err) {
    if (err instanceof DomainError && err.code === 'NOT_FOUND') {
      throw documentFileNotFound();
    }
    throw err;
  }
  if (
    row.source === 'hr_evidence' &&
    row.upload_entity_id !== null &&
    row.upload_entity_id !== employeeLegalEntityId
  ) {
    throw documentFileNotFound();
  }
}

async function preReadAndLockDocument(ctx: CommandContext, documentId: string) {
  const preRead = await ctx.trx
    .selectFrom('ludy_hr.employee_document')
    .select(['id', 'employee_id'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', documentId)
    .executeTakeFirst();
  if (!preRead) throw documentNotFound();

  await lockEmployeeErasure(ctx.trx, ctx.orgId, preRead.employee_id);
  const employee = await loadEmployee(ctx, preRead.employee_id);

  const existing = await ctx.trx
    .selectFrom('ludy_hr.employee_document')
    .selectAll()
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', documentId)
    .forUpdate()
    .executeTakeFirst();
  if (!existing) throw documentNotFound();

  return { employee, existing };
}

async function assertEmployeeNotErased(ctx: QueryContext, employeeId: string): Promise<void> {
  const row = await ctx.trx
    .selectFrom('ludy_hr.payroll_employee')
    .select(['id', 'erased_at'])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', employeeId)
    .executeTakeFirst();
  if (!row) throw new DomainError('HR_EMPLOYEE_NOT_FOUND', 404, 'Không tìm thấy nhân viên này');
  if (row.erased_at !== null) {
    throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên này đã được xóa theo yêu cầu');
  }
}

interface RawDocChecklistRow {
  id: string;
  employee_id: string;
  document_kind: HrEmployeeDocumentKind;
  status: HrEmployeeDocumentStatus;
  expires_on: Date | string | null;
  erased_at: Date | string | null;
}

export async function resolveTenantLocalizationPack(
  ctx: Pick<QueryContext, 'trx' | 'orgId'>,
): Promise<LocalizationPack> {
  const tenant = await ctx.trx
    .selectFrom('ludy_kernel.tenant')
    .select(['localization_pack'])
    .where('org_id', '=', ctx.orgId)
    .executeTakeFirst();
  return tenant?.localization_pack === 'global' ? 'global' : 'vn';
}

export function buildMandatoryChecklistForEmployee(
  docs: readonly RawDocChecklistRow[],
  todayVn: string,
  localizationPack: LocalizationPack = 'vn',
): {
  items: HrEmployeeDocumentChecklistItem[];
  completedCount: number;
  missingKinds: HrMandatoryOnboardingDocumentKind[];
  pendingReviewKinds: HrMandatoryOnboardingDocumentKind[];
  expiredKinds: HrMandatoryOnboardingDocumentKind[];
} {
  const mandatoryKinds = mandatoryOnboardingDocumentKindsForPack(localizationPack);
  const items: HrEmployeeDocumentChecklistItem[] = [];
  const missingKinds: HrMandatoryOnboardingDocumentKind[] = [];
  const pendingReviewKinds: HrMandatoryOnboardingDocumentKind[] = [];
  const expiredKinds: HrMandatoryOnboardingDocumentKind[] = [];
  let completedCount = 0;

  for (const kind of mandatoryKinds) {
    const matching = docs.filter((d) => d.document_kind === kind && d.erased_at === null && d.status !== 'revoked');
    const validDoc = matching.find((d) => {
      if (d.status !== 'valid') return false;
      if (d.expires_on === null) return true;
      return iso(d.expires_on) >= todayVn;
    });
    if (validDoc) {
      completedCount += 1;
      items.push({
        documentKind: kind,
        state: 'valid',
        documentId: validDoc.id,
        expiresOn: validDoc.expires_on === null ? null : iso(validDoc.expires_on),
      });
      continue;
    }

    const pendingDoc = matching.find((d) => d.status === 'pending_review');
    if (pendingDoc) {
      pendingReviewKinds.push(kind);
      items.push({
        documentKind: kind,
        state: 'pending_review',
        documentId: pendingDoc.id,
        expiresOn: pendingDoc.expires_on === null ? null : iso(pendingDoc.expires_on),
      });
      continue;
    }

    const expiredDoc = matching.find(
      (d) =>
        d.status === 'expired' ||
        (d.status === 'valid' && d.expires_on !== null && iso(d.expires_on) < todayVn),
    );
    if (expiredDoc) {
      expiredKinds.push(kind);
      items.push({
        documentKind: kind,
        state: 'expired',
        documentId: expiredDoc.id,
        expiresOn: expiredDoc.expires_on === null ? null : iso(expiredDoc.expires_on),
      });
      continue;
    }

    missingKinds.push(kind);
    items.push({
      documentKind: kind,
      state: 'missing',
      documentId: null,
      expiresOn: null,
    });
  }

  return { items, completedCount, missingKinds, pendingReviewKinds, expiredKinds };
}

export const employeeDocumentList = defineQuery({
  name: 'hr.employee_document.list',
  input: zHrEmployeeDocumentList,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrEmployeeDocumentListResult> => {
    if (input.employeeId) {
      await assertEmployeeNotErased(ctx, input.employeeId).catch((err) => {
        if (err instanceof DomainError && err.code === 'HR_EMPLOYEE_ERASED') return;
        throw err;
      });
    }

    const todayVn = vietnamToday();
    let q = ctx.trx
      .selectFrom('ludy_hr.employee_document as doc')
      .innerJoin('ludy_hr.payroll_employee as e', (join) =>
        join.onRef('e.org_id', '=', 'doc.org_id').onRef('e.id', '=', 'doc.employee_id'),
      )
      .leftJoin('ludy_hr.department as d', (join) =>
        join.onRef('d.org_id', '=', 'e.org_id').onRef('d.id', '=', 'e.department_id'),
      )
      .select([
        'doc.id',
        'doc.employee_id',
        'doc.legal_entity_id',
        'doc.uploaded_by',
        'doc.document_kind',
        'doc.title',
        'doc.file_id',
        'doc.issuer',
        'doc.issued_on',
        'doc.expires_on',
        'doc.status',
        'doc.notes',
        'doc.reviewed_by',
        'doc.reviewed_at',
        'doc.erased_at',
        'doc.created_at',
        'doc.updated_at',
        'e.display_name as employee_name',
        'e.status as employee_status',
        'd.name as department_name',
      ])
      .where('doc.org_id', '=', ctx.orgId)
      .where(legalEntityScopeSql('doc.legal_entity_id'));

    if (input.employeeId) {
      q = q.where('doc.employee_id', '=', input.employeeId);
    }
    if (input.legalEntityId) {
      q = q.where('doc.legal_entity_id', '=', input.legalEntityId);
    }
    if (input.documentKind) {
      q = q.where('doc.document_kind', '=', input.documentKind);
    }

    const rows = await q
      .orderBy(sql`CASE WHEN doc.status = 'pending_review' THEN 0 WHEN doc.status = 'valid' THEN 1 ELSE 2 END`, 'asc')
      .orderBy(sql`doc.expires_on ASC NULLS LAST`)
      .orderBy('doc.created_at', 'desc')
      .limit(500)
      .execute();

    const reviewerIds = rows
      .map((r) => r.reviewed_by)
      .filter((id): id is string => id !== null);
    const profiles = reviewerIds.length > 0 ? await memberProfiles(ctx.trx, reviewerIds) : new Map();

    const counts = {
      total: rows.length,
      valid: 0,
      pendingReview: 0,
      expiring30d: 0,
      expiring60d: 0,
      expired: 0,
      revoked: 0,
    };

    const windowDays = input.expiringWindow === '60d' ? 60 : input.expiringWindow === '30d' ? 30 : 60;
    const filtered: HrEmployeeDocumentView[] = [];

    for (const r of rows) {
      const issuedOn = r.issued_on === null ? null : iso(r.issued_on);
      const expiresOn = r.expires_on === null ? null : iso(r.expires_on);
      const { expiryState, daysRemaining } = computeDocumentExpiryState(
        r.status,
        expiresOn,
        todayVn,
        windowDays,
      );

      if (r.status === 'valid') {
        counts.valid += 1;
        if (daysRemaining !== null) {
          if (daysRemaining < 0) counts.expired += 1;
          else {
            if (daysRemaining <= 30) counts.expiring30d += 1;
            if (daysRemaining <= 60) counts.expiring60d += 1;
          }
        }
      } else if (r.status === 'pending_review') {
        counts.pendingReview += 1;
      } else if (r.status === 'expired') {
        counts.expired += 1;
      } else if (r.status === 'revoked') {
        counts.revoked += 1;
      }

      if (input.status && input.status !== 'all' && r.status !== input.status) {
        continue;
      }
      if (input.expiredOnly) {
        if (expiryState !== 'expired') continue;
      } else if (input.expiringWindow) {
        const maxDays = input.expiringWindow === '30d' ? 30 : 60;
        if (r.status !== 'valid' || daysRemaining === null || daysRemaining < 0 || daysRemaining > maxDays) {
          continue;
        }
      }

      const erased = r.erased_at !== null;
      filtered.push({
        id: r.id,
        employeeId: r.employee_id,
        employeeName: r.employee_name,
        employeeStatus: r.employee_status,
        legalEntityId: r.legal_entity_id,
        departmentName: erased ? null : (r.department_name ?? null),
        uploadedBy: erased ? null : r.uploaded_by,
        documentKind: r.document_kind,
        title: r.title,
        fileId: erased ? null : r.file_id,
        issuer: erased ? null : r.issuer,
        issuedOn,
        expiresOn,
        status: r.status,
        expiryState,
        daysRemaining,
        notes: erased ? null : r.notes,
        reviewedBy: r.reviewed_by,
        reviewedByName: r.reviewed_by ? memberLabel(profiles.get(r.reviewed_by)) : null,
        reviewedAt: isoTimestamp(r.reviewed_at),
        erasedAt: isoTimestamp(r.erased_at),
        createdAt: isoTimestamp(r.created_at) ?? '',
        updatedAt: isoTimestamp(r.updated_at) ?? '',
      });
    }

    const limit = input.limit ?? HR_EMPLOYEE_DOCUMENT_LIST_LIMIT_MAX;
    return {
      todayVn,
      items: filtered.slice(0, limit),
      counts,
    };
  },
});

export const employeeDocumentUpsert = defineCommand({
  name: 'hr.employee_document.upsert',
  input: zHrEmployeeDocumentUpsert,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: empTarget,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'employee_document', [
      'id',
      'legal_entity_id',
      'employee_id',
      'uploaded_by',
      'document_kind',
      'title',
      'file_id',
      'issuer',
      'issued_on',
      'expires_on',
      'status',
      'notes',
      'reviewed_by',
      'reviewed_at',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrEmployeeDocumentWriteResult> => {
    const actorUserId = userOf(ctx.actor);

    if (input.documentId) {
      const { employee, existing } = await preReadAndLockDocument(ctx, input.documentId);
      if (existing.employee_id !== input.employeeId) {
        throw new DomainError('HR_DOCUMENT_EMPLOYEE_MISMATCH', 409, 'Tài liệu không thuộc nhân viên được chọn');
      }
      requireActive(employee);
      if (existing.erased_at !== null) {
        throw new DomainError('HR_DOCUMENT_ERASED', 409, 'Tài liệu này đã bị xóa theo yêu cầu PDPL');
      }
      if (existing.status === 'revoked') {
        throw new DomainError('HR_DOCUMENT_REVOKED', 409, 'Không thể sửa tài liệu đã thu hồi');
      }

      const nextIssuedOn =
        input.issuedOn !== undefined
          ? input.issuedOn
          : existing.issued_on === null
            ? null
            : iso(existing.issued_on);
      const nextExpiresOn =
        input.expiresOn !== undefined
          ? input.expiresOn
          : existing.expires_on === null
            ? null
            : iso(existing.expires_on);
      assertValidDocumentDates(nextIssuedOn, nextExpiresOn);

      const nextFileId = input.fileId !== undefined ? input.fileId : existing.file_id;
      if (input.fileId !== undefined && input.fileId !== existing.file_id) {
        await assertFileExistsInOrg(ctx, nextFileId, employee.legal_entity_id);
      }

      const nextStatus: HrEmployeeDocumentStatus = input.status ?? existing.status;
      const nextTitle = sanitizeNoEmDash(input.title);
      const nextIssuer =
        input.issuer !== undefined ? (input.issuer ? sanitizeNoEmDash(input.issuer) : null) : existing.issuer;
      const nextNotes =
        input.notes !== undefined ? (input.notes ? sanitizeNoEmDash(input.notes) : null) : existing.notes;
      const reviewedBy = nextStatus === 'valid' ? (existing.reviewed_by ?? actorUserId) : existing.reviewed_by;
      const reviewedAt = nextStatus === 'valid' ? (existing.reviewed_at ?? ctx.now) : existing.reviewed_at;

      try {
        await ctx.trx
          .updateTable('ludy_hr.employee_document')
          .set({
            document_kind: input.documentKind,
            title: nextTitle,
            file_id: nextFileId,
            issuer: nextIssuer,
            issued_on: nextIssuedOn,
            expires_on: nextExpiresOn,
            status: nextStatus,
            notes: nextNotes,
            reviewed_by: reviewedBy,
            reviewed_at: reviewedAt,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', existing.id)
          .executeTakeFirst();
      } catch (error) {
        rethrowDocumentFileHistoryLimit(error);
        throw error;
      }

      const hasFile = nextFileId !== null;
      ctx.audit({
        action: 'update',
        employeeId: existing.employee_id,
        documentId: existing.id,
        documentKind: input.documentKind,
        status: nextStatus,
        hasFile,
        issuedOn: nextIssuedOn,
        expiresOn: nextExpiresOn,
        title: auditValue(DOC_COLS, 'title', nextTitle),
        issuer: auditValue(DOC_COLS, 'issuer', nextIssuer),
        notes: auditValue(DOC_COLS, 'notes', nextNotes),
      });

      return { documentId: existing.id, status: nextStatus };
    }

    await lockEmployeeErasure(ctx.trx, ctx.orgId, input.employeeId);
    const employee = await loadEmployee(ctx, input.employeeId);
    requireActive(employee);

    const issuedOn = input.issuedOn ?? null;
    const expiresOn = input.expiresOn ?? null;
    assertValidDocumentDates(issuedOn, expiresOn);

    const fileId = input.fileId ?? null;
    await assertFileExistsInOrg(ctx, fileId, employee.legal_entity_id);

    const id = randomUUID();
    const status: HrEmployeeDocumentStatus = input.status ?? 'valid';
    const cleanTitle = sanitizeNoEmDash(input.title);
    const cleanIssuer = input.issuer ? sanitizeNoEmDash(input.issuer) : null;
    const cleanNotes = input.notes ? sanitizeNoEmDash(input.notes) : null;
    const reviewedBy = status === 'valid' ? actorUserId : null;
    const reviewedAt = status === 'valid' ? ctx.now : null;

    await ctx.trx
      .insertInto('ludy_hr.employee_document')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: employee.legal_entity_id,
        id,
        employee_id: input.employeeId,
        uploaded_by: actorUserId,
        document_kind: input.documentKind,
        title: cleanTitle,
        file_id: fileId,
        issuer: cleanIssuer,
        issued_on: issuedOn,
        expires_on: expiresOn,
        status,
        notes: cleanNotes,
        reviewed_by: reviewedBy,
        reviewed_at: reviewedAt,
        erased_at: null,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .execute();

    const hasFile = fileId !== null;
    ctx.audit({
      action: 'create',
      employeeId: input.employeeId,
      documentId: id,
      documentKind: input.documentKind,
      status,
      hasFile,
      issuedOn,
      expiresOn,
      title: auditValue(DOC_COLS, 'title', cleanTitle),
      issuer: auditValue(DOC_COLS, 'issuer', cleanIssuer),
      notes: auditValue(DOC_COLS, 'notes', cleanNotes),
    });

    return { documentId: id, status };
  },
});

export const employeeDocumentVerify = defineCommand({
  name: 'hr.employee_document.verify',
  input: zHrEmployeeDocumentVerify,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: docTarget,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'employee_document', [
      'status',
      'expires_on',
      'notes',
      'reviewed_by',
      'reviewed_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrEmployeeDocumentWriteResult> => {
    const actorUserId = userOf(ctx.actor);
    const role = ctx.role ?? 'admin';
    const { employee, existing } = await preReadAndLockDocument(ctx, input.documentId);
    requireActive(employee);

    if (existing.erased_at !== null) {
      throw new DomainError('HR_DOCUMENT_ERASED', 409, 'Tài liệu này đã bị xóa theo yêu cầu PDPL');
    }
    if (existing.status !== 'pending_review') {
      throw new DomainError('HR_DOCUMENT_NOT_PENDING_REVIEW', 409, 'Chỉ xác minh được tài liệu đang chờ duyệt');
    }

    const selfApproved = await assertNotSelfApprover(
      ctx.trx,
      ctx.orgId,
      actorUserId,
      role,
      existing.employee_id,
      true,
    );

    const nextExpiresOn =
      input.expiresOn !== undefined
        ? input.expiresOn
        : existing.expires_on === null
          ? null
          : iso(existing.expires_on);
    const issuedOn = existing.issued_on === null ? null : iso(existing.issued_on);
    assertValidDocumentDates(issuedOn, nextExpiresOn);

    const nextStatus: HrEmployeeDocumentStatus = input.decision === 'approve' ? 'valid' : 'revoked';
    const nextNotes =
      input.notes !== undefined ? (input.notes ? sanitizeNoEmDash(input.notes) : null) : existing.notes;

    await ctx.trx
      .updateTable('ludy_hr.employee_document')
      .set({
        status: nextStatus,
        expires_on: nextExpiresOn,
        notes: nextNotes,
        reviewed_by: actorUserId,
        reviewed_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .executeTakeFirst();

    ctx.audit({
      documentId: existing.id,
      employeeId: existing.employee_id,
      documentKind: existing.document_kind,
      decision: input.decision,
      status: nextStatus,
      selfApproved,
      expiresOn: nextExpiresOn,
      notes: auditValue(DOC_COLS, 'notes', nextNotes),
    });

    return { documentId: existing.id, status: nextStatus };
  },
});

export const employeeDocumentRevoke = defineCommand({
  name: 'hr.employee_document.revoke',
  input: zHrEmployeeDocumentRevoke,
  risk: 'R1',
  sideEffect: 'internal',
  access: MANAGERS,
  permission: 'hr.payroll.run',
  target: docTarget,
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'employee_document', [
      'status',
      'notes',
      'reviewed_by',
      'reviewed_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrEmployeeDocumentWriteResult> => {
    const actorUserId = userOf(ctx.actor);
    const { existing } = await preReadAndLockDocument(ctx, input.documentId);

    if (existing.erased_at !== null) {
      throw new DomainError('HR_DOCUMENT_ERASED', 409, 'Tài liệu này đã bị xóa theo yêu cầu PDPL');
    }
    if (existing.status === 'revoked') {
      throw new DomainError('HR_DOCUMENT_ALREADY_REVOKED', 409, 'Tài liệu này đã được thu hồi trước đó');
    }

    const nextNotes =
      input.notes !== undefined ? (input.notes ? sanitizeNoEmDash(input.notes) : null) : existing.notes;

    await ctx.trx
      .updateTable('ludy_hr.employee_document')
      .set({
        status: 'revoked',
        notes: nextNotes,
        reviewed_by: actorUserId,
        reviewed_at: ctx.now,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', existing.id)
      .executeTakeFirst();

    ctx.audit({
      documentId: existing.id,
      employeeId: existing.employee_id,
      documentKind: existing.document_kind,
      status: 'revoked',
      notes: auditValue(DOC_COLS, 'notes', nextNotes),
    });

    return { documentId: existing.id, status: 'revoked' };
  },
});

async function loadChecklistSnapshot(
  ctx: QueryContext,
  filters: { employeeId?: string | undefined; legalEntityId?: string | undefined },
) {
  const todayVn = vietnamToday();

  let empQ = ctx.trx
    .selectFrom('ludy_hr.payroll_employee as e')
    .leftJoin('ludy_hr.department as d', (join) =>
      join.onRef('d.org_id', '=', 'e.org_id').onRef('d.id', '=', 'e.department_id'),
    )
    .select([
      'e.id',
      'e.display_name',
      'e.legal_entity_id',
      'd.name as department_name',
    ])
    .where('e.org_id', '=', ctx.orgId)
    .where('e.erased_at', 'is', null)
    .where('e.status', '=', 'active')
    .where(legalEntityScopeSql('e.legal_entity_id'));

  if (filters.employeeId) {
    empQ = empQ.where('e.id', '=', filters.employeeId);
  }
  if (filters.legalEntityId) {
    empQ = empQ.where('e.legal_entity_id', '=', filters.legalEntityId);
  }

  let docQ = ctx.trx
    .selectFrom('ludy_hr.employee_document as doc')
    .innerJoin('ludy_hr.payroll_employee as e', (join) =>
      join.onRef('e.org_id', '=', 'doc.org_id').onRef('e.id', '=', 'doc.employee_id'),
    )
    .select([
      'doc.id',
      'doc.employee_id',
      'doc.document_kind',
      'doc.status',
      'doc.expires_on',
      'doc.erased_at',
    ])
    .where('doc.org_id', '=', ctx.orgId)
    .where('doc.erased_at', 'is', null)
    .where('doc.status', '!=', 'revoked')
    .where('e.erased_at', 'is', null)
    .where('e.status', '=', 'active')
    .where(legalEntityScopeSql('doc.legal_entity_id'));

  if (filters.employeeId) {
    docQ = docQ.where('doc.employee_id', '=', filters.employeeId);
  }
  if (filters.legalEntityId) {
    docQ = docQ.where('doc.legal_entity_id', '=', filters.legalEntityId);
  }

  const [localizationPack, employeesRows, docsRows] = await Promise.all([
    resolveTenantLocalizationPack(ctx),
    empQ.orderBy('e.id', 'asc').limit(500).execute(),
    docQ.orderBy(sql`doc.expires_on ASC NULLS LAST`).limit(2000).execute(),
  ]);
  const mandatoryKinds = mandatoryOnboardingDocumentKindsForPack(localizationPack);

  const docsByEmployee = new Map<string, RawDocChecklistRow[]>();
  for (const row of docsRows) {
    const bucket = docsByEmployee.get(row.employee_id);
    if (bucket) bucket.push(row);
    else docsByEmployee.set(row.employee_id, [row]);
  }

  const employees: HrEmployeeDocumentChecklistEmployee[] = [];
  let completeEmployees = 0;
  let missingAnyEmployees = 0;
  let missingTax08Count = 0;
  let missingHealthCheckCount = 0;
  let missingCccdCount = 0;
  let missingDegreeCount = 0;

  for (const emp of employeesRows) {
    const empDocs = docsByEmployee.get(emp.id) ?? [];
    const built = buildMandatoryChecklistForEmployee(empDocs, todayVn, localizationPack);
    if (built.completedCount === mandatoryKinds.length) {
      completeEmployees += 1;
    } else {
      missingAnyEmployees += 1;
    }
    for (const item of built.items) {
      if (item.state !== 'valid') {
        if (item.documentKind === 'tax_commitment_08') missingTax08Count += 1;
        else if (item.documentKind === 'health_check') missingHealthCheckCount += 1;
        else if (item.documentKind === 'cccd_id') missingCccdCount += 1;
        else if (item.documentKind === 'degree_certificate') missingDegreeCount += 1;
      }
    }
    employees.push({
      employeeId: emp.id,
      employeeName: emp.display_name,
      legalEntityId: emp.legal_entity_id,
      departmentName: emp.department_name ?? null,
      completedCount: built.completedCount,
      totalMandatory: mandatoryKinds.length,
      missingKinds: built.missingKinds,
      pendingReviewKinds: built.pendingReviewKinds,
      expiredKinds: built.expiredKinds,
      items: built.items,
    });
  }

  let pendingReviewCount = 0;
  let expiring30dCount = 0;
  let expiring60dCount = 0;
  let expiredCount = 0;

  for (const doc of docsRows) {
    if (doc.status === 'pending_review') {
      pendingReviewCount += 1;
      continue;
    }
    const expiresOn = doc.expires_on === null ? null : iso(doc.expires_on);
    const { expiryState, daysRemaining } = computeDocumentExpiryState(doc.status, expiresOn, todayVn, 60);
    if (expiryState === 'expired') {
      expiredCount += 1;
    } else if (expiryState === 'expiring_soon' && daysRemaining !== null) {
      if (daysRemaining <= 30) expiring30dCount += 1;
      expiring60dCount += 1;
    }
  }

  return {
    todayVn,
    mandatoryKinds,
    employeesRows,
    docsRows,
    employees,
    counts: {
      totalEmployees: employeesRows.length,
      completeEmployees,
      missingAnyEmployees,
      missingTax08Count,
      missingHealthCheckCount,
      missingCccdCount,
      missingDegreeCount,
      pendingReviewCount,
      expiring30dCount,
      expiring60dCount,
      expiredCount,
    },
  };
}

export const employeeDocumentChecklist = defineQuery({
  name: 'hr.employee_document.checklist',
  input: zHrEmployeeDocumentChecklistAsk,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrEmployeeDocumentChecklistResult> => {
    if (input.employeeId) {
      await assertEmployeeNotErased(ctx, input.employeeId);
    }
    const snapshot = await loadChecklistSnapshot(ctx, {
      employeeId: input.employeeId,
      legalEntityId: input.legalEntityId,
    });
    return {
      todayVn: snapshot.todayVn,
      mandatoryKinds: [...snapshot.mandatoryKinds],
      employees: snapshot.employees,
      counts: snapshot.counts,
    };
  },
});

export const selfEmployeeDocumentList = defineQuery({
  name: 'hr.self.employee_document.list',
  input: zHrSelfEmployeeDocumentListAsk,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input): Promise<HrSelfEmployeeDocumentListResult> => {
    const callerUserId = userOf(ctx.actor);
    const selfEmp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!selfEmp) throw selfNotLinked();

    const todayVn = vietnamToday();
    const [localizationPack, rows] = await Promise.all([
      resolveTenantLocalizationPack(ctx),
      ctx.trx
        .selectFrom('ludy_hr.employee_document')
        .select([
          'id',
          'employee_id',
          'document_kind',
          'title',
          'file_id',
          'issuer',
          'issued_on',
          'expires_on',
          'status',
          'notes',
          'reviewed_at',
          'erased_at',
          'created_at',
          'updated_at',
        ])
        .where('org_id', '=', ctx.orgId)
        .where('employee_id', '=', selfEmp.id)
        .orderBy(sql`CASE WHEN status = 'pending_review' THEN 0 WHEN status = 'valid' THEN 1 ELSE 2 END`, 'asc')
        .orderBy(sql`expires_on ASC NULLS LAST`)
        .orderBy('created_at', 'desc')
        .limit(HR_EMPLOYEE_DOCUMENT_LIST_LIMIT_MAX)
        .execute(),
    ]);

    const mandatoryKinds = mandatoryOnboardingDocumentKindsForPack(localizationPack);
    const checklist = buildMandatoryChecklistForEmployee(rows, todayVn, localizationPack).items;
    const counts = {
      total: rows.length,
      valid: 0,
      pendingReview: 0,
      expiringSoon: 0,
      expired: 0,
    };

    const items: HrSelfEmployeeDocumentView[] = [];
    for (const r of rows) {
      const issuedOn = r.issued_on === null ? null : iso(r.issued_on);
      const expiresOn = r.expires_on === null ? null : iso(r.expires_on);
      const { expiryState, daysRemaining } = computeDocumentExpiryState(r.status, expiresOn, todayVn, 60);

      if (r.status === 'valid') {
        counts.valid += 1;
        if (expiryState === 'expired') counts.expired += 1;
        else if (expiryState === 'expiring_soon') counts.expiringSoon += 1;
      } else if (r.status === 'pending_review') {
        counts.pendingReview += 1;
      } else if (r.status === 'expired') {
        counts.expired += 1;
      }

      if (input.status && input.status !== 'all' && r.status !== input.status) {
        continue;
      }

      const erased = r.erased_at !== null;
      items.push({
        id: r.id,
        documentKind: r.document_kind,
        title: r.title,
        fileId: erased ? null : r.file_id,
        issuer: erased ? null : r.issuer,
        issuedOn,
        expiresOn,
        status: r.status,
        expiryState,
        daysRemaining,
        notes: erased ? null : r.notes,
        reviewedAt: isoTimestamp(r.reviewed_at),
        createdAt: isoTimestamp(r.created_at) ?? '',
        updatedAt: isoTimestamp(r.updated_at) ?? '',
      });
    }

    return {
      todayVn,
      employeeId: selfEmp.id,
      mandatoryKinds: [...mandatoryKinds],
      checklist,
      items,
      counts,
    };
  },
});

export const selfEmployeeDocumentSubmit = defineCommand({
  name: 'hr.self.employee_document.submit',
  input: zHrSelfEmployeeDocumentSubmit,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  target: (input) => (input.documentId ? docTarget({ documentId: input.documentId }) : { type: 'hr.employee_document', id: '00000000-0000-0000-0000-000000000000' }),
  writes: [
    tableWrite(hrManifest.tables, 'ludy_hr', 'employee_document', [
      'id',
      'legal_entity_id',
      'employee_id',
      'uploaded_by',
      'document_kind',
      'title',
      'file_id',
      'issuer',
      'issued_on',
      'expires_on',
      'status',
      'notes',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<HrEmployeeDocumentWriteResult> => {
    const callerUserId = userOf(ctx.actor);
    const selfEmp = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!selfEmp) throw selfNotLinked();

    await lockEmployeeErasure(ctx.trx, ctx.orgId, selfEmp.id);
    const employee = await resolveSelfEmployee(ctx.trx, ctx.orgId, callerUserId);
    if (!employee) throw selfNotLinked();
    requireActive(employee);

    const issuedOn = input.issuedOn ?? null;
    const expiresOn = input.expiresOn ?? null;
    assertValidDocumentDates(issuedOn, expiresOn);

    if (input.fileId !== undefined) {
      await assertFileExistsInOrg(ctx, input.fileId, employee.legal_entity_id);
    }

    const cleanTitle = sanitizeNoEmDash(input.title);
    const cleanIssuer = input.issuer ? sanitizeNoEmDash(input.issuer) : null;
    const cleanNotes = input.notes ? sanitizeNoEmDash(input.notes) : null;

    if (input.documentId) {
      const existing = await ctx.trx
        .selectFrom('ludy_hr.employee_document')
        .selectAll()
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.documentId)
        .executeTakeFirst();
      if (!existing) throw documentNotFound();
      if (existing.employee_id !== selfEmp.id) {
        throw new DomainError('FORBIDDEN', 403, 'Bạn chỉ có thể cập nhật tài liệu của chính mình');
      }
      if (existing.erased_at !== null || existing.status !== 'pending_review') {
        throw new DomainError(
          'HR_DOCUMENT_SELF_UPDATE_FORBIDDEN',
          409,
          'Chỉ cập nhật được tài liệu đang chờ nhân sự duyệt',
        );
      }

      const nextFileId = input.fileId === undefined ? existing.file_id : input.fileId;

      let updated: { id: string } | undefined;
      try {
        updated = await ctx.trx
          .updateTable('ludy_hr.employee_document')
          .set({
            document_kind: input.documentKind,
            title: cleanTitle,
            file_id: nextFileId,
            issuer: cleanIssuer,
            issued_on: issuedOn,
            expires_on: expiresOn,
            notes: cleanNotes,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', existing.id)
          .where('employee_id', '=', selfEmp.id)
          .where('status', '=', 'pending_review')
          .where('erased_at', 'is', null)
          .returning('id')
          .executeTakeFirst();
      } catch (error) {
        rethrowDocumentFileHistoryLimit(error);
        throw error;
      }
      if (!updated) {
        throw new DomainError(
          'HR_DOCUMENT_SELF_UPDATE_FORBIDDEN',
          409,
          'Chỉ cập nhật được tài liệu đang chờ nhân sự duyệt',
        );
      }

      const hasFile = nextFileId !== null;
      ctx.audit({
        action: 'self_update',
        employeeId: selfEmp.id,
        documentId: existing.id,
        documentKind: input.documentKind,
        status: 'pending_review',
        hasFile,
        issuedOn,
        expiresOn,
        title: auditValue(DOC_COLS, 'title', cleanTitle),
        issuer: auditValue(DOC_COLS, 'issuer', cleanIssuer),
        notes: auditValue(DOC_COLS, 'notes', cleanNotes),
      });

      return { documentId: existing.id, status: 'pending_review' };
    }

    const fileId = input.fileId ?? null;
    const id = randomUUID();
    await ctx.trx
      .insertInto('ludy_hr.employee_document')
      .values({
        org_id: ctx.orgId,
        legal_entity_id: employee.legal_entity_id,
        id,
        employee_id: selfEmp.id,
        uploaded_by: callerUserId,
        document_kind: input.documentKind,
        title: cleanTitle,
        file_id: fileId,
        issuer: cleanIssuer,
        issued_on: issuedOn,
        expires_on: expiresOn,
        status: 'pending_review',
        notes: cleanNotes,
        reviewed_by: null,
        reviewed_at: null,
        erased_at: null,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .execute();

    const hasFile = fileId !== null;
    ctx.audit({
      action: 'self_submit',
      employeeId: selfEmp.id,
      documentId: id,
      documentKind: input.documentKind,
      status: 'pending_review',
      hasFile,
      issuedOn,
      expiresOn,
      title: auditValue(DOC_COLS, 'title', cleanTitle),
      issuer: auditValue(DOC_COLS, 'issuer', cleanIssuer),
      notes: auditValue(DOC_COLS, 'notes', cleanNotes),
    });

    return { documentId: id, status: 'pending_review' };
  },
});

export const employeeDocumentChecklistAiSource = defineQuery({
  name: 'hr.employee_document.checklist_ai_source',
  input: zHrEmployeeDocumentChecklistSummaryAsk,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrEmployeeDocumentChecklistAiSource> => {
    userOf(ctx.actor);

    const [aiStatusRows, snapshot] = await Promise.all([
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
      loadChecklistSnapshot(ctx, { legalEntityId: input.legalEntityId }),
    ]);

    const aiRow = aiStatusRows.rows[0];
    const aliasMap = new Map<string, string>();
    const forbiddenNames: string[] = [];
    for (const emp of snapshot.employeesRows) {
      if (emp.display_name.trim().length > 1) {
        forbiddenNames.push(emp.display_name.trim());
      }
      aliasMap.set(emp.id, `E${aliasMap.size + 1}`);
    }

    const kindMap = new Map<
      HrEmployeeDocumentKind,
      {
        validCount: number;
        pendingReviewCount: number;
        expiring30dCount: number;
        expiring60dCount: number;
        expiredCount: number;
      }
    >();
    for (const kind of HR_EMPLOYEE_DOCUMENT_KINDS) {
      kindMap.set(kind, {
        validCount: 0,
        pendingReviewCount: 0,
        expiring30dCount: 0,
        expiring60dCount: 0,
        expiredCount: 0,
      });
    }

    const dueItems: HrEmployeeDocumentChecklistAiSource['dueItems'] = [];
    for (const doc of snapshot.docsRows) {
      const bucket = kindMap.get(doc.document_kind)!;
      if (doc.status === 'pending_review') {
        bucket.pendingReviewCount += 1;
        continue;
      }
      if (doc.status === 'valid') {
        bucket.validCount += 1;
      }
      const expiresOn = doc.expires_on === null ? null : iso(doc.expires_on);
      const { expiryState, daysRemaining } = computeDocumentExpiryState(
        doc.status,
        expiresOn,
        snapshot.todayVn,
        60,
      );
      if (expiryState === 'expired') {
        bucket.expiredCount += 1;
        if (expiresOn !== null && daysRemaining !== null && dueItems.length < 30) {
          dueItems.push({
            alias: aliasMap.get(doc.employee_id) ?? 'E0',
            documentKind: doc.document_kind,
            expiresOn,
            daysRemaining,
            state: 'expired',
          });
        }
      } else if (expiryState === 'expiring_soon' && expiresOn !== null && daysRemaining !== null) {
        if (daysRemaining <= 30) bucket.expiring30dCount += 1;
        bucket.expiring60dCount += 1;
        if (dueItems.length < 30) {
          dueItems.push({
            alias: aliasMap.get(doc.employee_id) ?? 'E0',
            documentKind: doc.document_kind,
            expiresOn,
            daysRemaining,
            state: 'expiring_soon',
          });
        }
      }
    }

    const gapEmployees = snapshot.employees
      .filter((e) => e.missingKinds.length > 0 || e.expiredKinds.length > 0 || e.pendingReviewKinds.length > 0)
      .slice(0, 30)
      .map((e) => ({
        alias: aliasMap.get(e.employeeId) ?? 'E0',
        missingKinds: e.missingKinds,
        expiredKinds: e.expiredKinds,
        pendingReviewKinds: e.pendingReviewKinds,
      }));

    return {
      todayVn: snapshot.todayVn,
      totalEmployees: snapshot.counts.totalEmployees,
      completeEmployees: snapshot.counts.completeEmployees,
      missingAnyEmployees: snapshot.counts.missingAnyEmployees,
      missingTax08Count: snapshot.counts.missingTax08Count,
      missingHealthCheckCount: snapshot.counts.missingHealthCheckCount,
      missingCccdCount: snapshot.counts.missingCccdCount,
      missingDegreeCount: snapshot.counts.missingDegreeCount,
      pendingReviewCount: snapshot.counts.pendingReviewCount,
      expiring30dCount: snapshot.counts.expiring30dCount,
      expiring60dCount: snapshot.counts.expiring60dCount,
      expiredCount: snapshot.counts.expiredCount,
      kindBreakdown: HR_EMPLOYEE_DOCUMENT_KINDS.map((documentKind) => ({
        documentKind,
        ...kindMap.get(documentKind)!,
      })).filter(
        (k) =>
          k.validCount > 0 ||
          k.pendingReviewCount > 0 ||
          k.expiring60dCount > 0 ||
          k.expiredCount > 0,
      ),
      gapEmployees,
      dueItems,
      forbiddenNames,
      aiStopped: aiRow?.ai_stopped === true,
      aiBudgetSpent: aiRow?.budget_spent === true,
    };
  },
});

export const employeeDocumentChecklistAudit = defineCommand({
  name: 'hr.employee_document.checklist_audit',
  input: zHrEmployeeDocumentChecklistAuditInput,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  handler: async (
    ctx,
    input: HrEmployeeDocumentChecklistAuditInput,
  ): Promise<{ ok: true }> => {
    ctx.audit({
      aiStatus: input.aiStatus,
      missingAnyEmployees: input.missingAnyEmployees,
      expiring60dCount: input.expiring60dCount,
      expiredCount: input.expiredCount,
    });
    return { ok: true };
  },
});

export const hrEmployeeDocumentCommands = [
  employeeDocumentUpsert,
  employeeDocumentVerify,
  employeeDocumentRevoke,
  selfEmployeeDocumentSubmit,
  employeeDocumentChecklistAudit,
];

export const hrEmployeeDocumentQueries = [
  employeeDocumentList,
  employeeDocumentChecklist,
  selfEmployeeDocumentList,
  employeeDocumentChecklistAiSource,
];
