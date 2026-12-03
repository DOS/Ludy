// SPDX-License-Identifier: AGPL-3.0-only
// ADR-0063 (#5914, Slice C): HR side of frozen meeting minutes copies attached to candidate
// or employee records. Enforces O1 legal sign-off, off-by-default org switch, owner/admin +
// legal-entity scope, sensitive read auditing, and keeping-duty deletion while HR is off.
import { sql } from 'kysely';
import { readHrMinutesAttach } from '@ludy/kernel';
import {
  HR_MINUTES_APPROVED_NOTICE_VERSIONS,
  zHrMinutesCopyActionItem,
  zHrMinutesCopyCreateInput,
  zHrMinutesCopyCreateResult,
  zHrMinutesCopyDeleteInput,
  zHrMinutesCopyDeleteResult,
  zHrMinutesCopyGetInput,
  zHrMinutesCopyListInput,
  zHrMinutesCopyListResult,
  zHrMinutesCopyView,
  type HrMinutesCopyActionItem,
  type HrMinutesCopyConsentMethod,
  type HrMinutesCopyCreateResult,
  type HrMinutesCopyDeleteResult,
  type HrMinutesCopyFeature,
  type HrMinutesCopyKind,
  type HrMinutesCopyLanguage,
  type HrMinutesCopyListResult,
  type HrMinutesCopySourceStatus,
  type HrMinutesCopyView,
  type MeetingsHrLinksResult,
  type MeetingsHrStatusResult,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';

const MANAGERS = ['owner', 'admin'] as const;

function userOf(actor: CommandContext['actor'] | QueryContext['actor']): string {
  if (actor.type !== 'user') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng đã xác thực mới thực hiện được thao tác này');
  }
  return actor.userId;
}

async function requireOwnerOrAdmin(trx: QueryContext['trx'], orgId: string, userId: string): Promise<void> {
  const member = await trx
    .selectFrom('ludy_kernel.tenant_member')
    .select('role')
    .where('org_id', '=', orgId)
    .where('user_id', '=', userId)
    .executeTakeFirst();
  if (member?.role !== 'owner' && member?.role !== 'admin') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ chủ sở hữu hoặc quản trị viên mới truy cập được bản sao biên bản nhân sự');
  }
}

function parseDecisions(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === 'string');
}

function parseActionItems(raw: unknown): HrMinutesCopyActionItem[] {
  if (!Array.isArray(raw)) return [];
  const out: HrMinutesCopyActionItem[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      out.push({ title: item.slice(0, 300), who: '', when: '' });
      continue;
    }
    const parsed = zHrMinutesCopyActionItem.safeParse(item);
    if (parsed.success) {
      out.push(parsed.data);
      continue;
    }
    if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      out.push({
        title: typeof rec.title === 'string' ? rec.title.slice(0, 300) : '',
        who: typeof rec.who === 'string' ? rec.who.slice(0, 200) : '',
        when: typeof rec.when === 'string' ? rec.when.slice(0, 200) : '',
      });
    }
  }
  return out;
}

async function resolveProfileNames(trx: QueryContext['trx'], userIds: readonly string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  const unique = [...new Set(userIds)];
  if (unique.length === 0) return names;
  const { rows } = await sql<{ user_id: string; display_name: string | null }>`
    SELECT user_id, display_name FROM ludy_kernel.member_profiles(${unique}::uuid[])
  `.execute(trx);
  for (const row of rows) {
    const clean = row.display_name?.trim() ?? '';
    if (clean !== '') names.set(row.user_id, clean);
  }
  return names;
}

async function resolveSourceStatuses(
  ctx: QueryContext,
  rows: ReadonlyArray<{ id: string; meeting_id: string; minutes_key: string; created_at: Date | string }>,
): Promise<Map<string, HrMinutesCopySourceStatus>> {
  const statuses = new Map<string, HrMinutesCopySourceStatus>();
  if (rows.length === 0 || !ctx.installed('meetings')) return statuses;
  const res = await ctx.query<MeetingsHrStatusResult>('meetings.minutes.hr_status', {
    items: rows.map((r) => ({
      copyId: r.id,
      meetingId: r.meeting_id,
      minutesKey: r.minutes_key,
      attachedAt: new Date(r.created_at).toISOString(),
    })),
  });
  if (res.status === 'ok') {
    for (const item of res.value.items) {
      statuses.set(item.copyId, item.status);
    }
  }
  return statuses;
}

function toCopyView(
  row: {
    id: string;
    kind: string;
    candidate_id: string | null;
    employee_id: string | null;
    meeting_id: string;
    language: string;
    minutes_key: string;
    summary: string;
    decisions: unknown;
    action_items: unknown;
    feature: string;
    consent_method: string;
    consent_confirmed_by: string;
    consent_confirmed_at: Date | string;
    consent_notice_version: string;
    consent_subject_name: string;
    erased_at: Date | string | null;
    created_at: Date | string;
    updated_at: Date | string;
  },
  names: Map<string, string>,
  statuses: Map<string, HrMinutesCopySourceStatus>,
): HrMinutesCopyView {
  return zHrMinutesCopyView.parse({
    id: row.id,
    kind: row.kind as HrMinutesCopyKind,
    candidateId: row.candidate_id,
    employeeId: row.employee_id,
    meetingId: row.meeting_id,
    language: (row.language === 'en' ? 'en' : 'vi') as HrMinutesCopyLanguage,
    minutesKey: row.minutes_key,
    summary: row.summary,
    decisions: parseDecisions(row.decisions),
    actionItems: parseActionItems(row.action_items),
    feature: row.feature as HrMinutesCopyFeature,
    consentMethod: row.consent_method as HrMinutesCopyConsentMethod,
    consentConfirmedBy: row.consent_confirmed_by,
    consentConfirmedByName: names.get(row.consent_confirmed_by) ?? null,
    consentConfirmedAt: new Date(row.consent_confirmed_at).toISOString(),
    consentNoticeVersion: row.consent_notice_version,
    consentSubjectName: row.consent_subject_name,
    erasedAt: row.erased_at === null ? null : new Date(row.erased_at).toISOString(),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    sourceStatus: statuses.get(row.id) ?? 'unknown',
  });
}

/**
 * Builds HR minutes-copy commands. Production callers always pass the frozen `HR_MINUTES_APPROVED_NOTICE_VERSIONS`.
 */
export function buildHrMinutesCopyCommands(
  approvedNoticeVersions: readonly string[] = HR_MINUTES_APPROVED_NOTICE_VERSIONS,
) {
  const hrMinutesCopyCreate = defineCommand({
    name: 'hr.minutes_copy.create',
    input: zHrMinutesCopyCreateInput,
    risk: 'R2',
    sideEffect: 'internal',
    access: [...MANAGERS],
    target: (input) => ({
      type: input.kind === 'interview' ? 'hr.candidate' : 'hr.payroll_employee',
      id: input.targetId,
    }),
    handler: async (ctx, input): Promise<HrMinutesCopyCreateResult> => {
      const userId = userOf(ctx.actor);
      await requireOwnerOrAdmin(ctx.trx, ctx.orgId, userId);

      if (!(await readHrMinutesAttach(ctx.trx, ctx.orgId))) {
        throw new DomainError('HR_MINUTES_OFF', 409, 'Tổ chức chưa bật gắn biên bản vào hồ sơ nhân sự');
      }
      if (!approvedNoticeVersions.includes(input.consentNoticeVersion)) {
        throw new DomainError(
          'HR_MINUTES_LEGAL_SIGNOFF_MISSING',
          409,
          'Phiên bản thông báo đồng ý chưa được phê duyệt pháp lý PDPL',
        );
      }

      if (!ctx.installed('meetings')) {
        throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Họp chưa được cài đặt trong hệ thống');
      }

      // Defense in depth: verify through Meetings that the caller is the recorder of an attendees-only meeting.
      const meeting = await ctx.query<{ isRecorder: boolean; visibility: string }>('meetings.meeting.get', {
        meetingId: input.meetingId,
      });
      if (meeting.status !== 'ok') {
        throw new DomainError('FORBIDDEN', 403, 'Không thể xác minh quyền người ghi cuộc họp');
      }
      if (!meeting.value.isRecorder) {
        throw new DomainError('FORBIDDEN', 403, 'Chỉ người ghi cuộc họp mới gắn được biên bản vào hồ sơ nhân sự');
      }
      if (meeting.value.visibility !== 'attendees') {
        throw new DomainError(
          'HR_MINUTES_MEETING_VISIBILITY',
          422,
          'Chỉ gắn được biên bản của cuộc họp giới hạn cho người tham dự',
        );
      }

      if (input.kind === 'interview') {
        const cand = await ctx.trx
          .selectFrom('ludy_hr.candidate')
          .select(['id', 'erased_at'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', input.targetId)
          .forShare()
          .executeTakeFirst();
        if (!cand) throw new DomainError('HR_CANDIDATE_NOT_FOUND', 404, 'Không tìm thấy hồ sơ ứng viên');
        if (cand.erased_at !== null) {
          throw new DomainError('HR_CANDIDATE_ERASED', 409, 'Hồ sơ ứng viên này đã bị xóa dữ liệu cá nhân');
        }
      } else {
        const emp = await ctx.trx
          .selectFrom('ludy_hr.payroll_employee')
          .select(['id', 'erased_at'])
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', input.targetId)
          .forShare()
          .executeTakeFirst();
        if (!emp) throw new DomainError('HR_EMPLOYEE_NOT_FOUND', 404, 'Không tìm thấy hồ sơ nhân viên');
        if (emp.erased_at !== null) {
          throw new DomainError('HR_EMPLOYEE_ERASED', 409, 'Hồ sơ nhân viên này đã bị xóa dữ liệu cá nhân');
        }
      }

      const existing = await ctx.trx
        .selectFrom('ludy_hr.record_minutes')
        .select(['id'])
        .where('org_id', '=', ctx.orgId)
        .where('meeting_id', '=', input.meetingId)
        .where(input.kind === 'interview' ? 'candidate_id' : 'employee_id', '=', input.targetId)
        .forUpdate()
        .executeTakeFirst();

      let replaced = false;
      let replacedCopyId: string | null = null;
      if (existing) {
        if (input.confirmRepeat !== true) {
          throw new DomainError(
            'HR_MINUTES_ALREADY_ATTACHED',
            409,
            'Biên bản cuộc họp này đã được gắn vào hồ sơ này; hãy xác nhận để thay thế bằng bản mới',
          );
        }
        await ctx.trx
          .deleteFrom('ludy_hr.record_minutes')
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', existing.id)
          .execute();
        replaced = true;
        replacedCopyId = existing.id;
      }

      const inserted = await ctx.trx
        .insertInto('ludy_hr.record_minutes')
        .values({
          org_id: ctx.orgId,
          kind: input.kind,
          candidate_id: input.kind === 'interview' ? input.targetId : null,
          employee_id: input.kind === 'one_on_one' ? input.targetId : null,
          meeting_id: input.meetingId,
          language: input.language,
          minutes_key: input.minutesKey,
          summary: input.summary,
          decisions: sql`${JSON.stringify(input.decisions)}::jsonb`,
          action_items: sql`${JSON.stringify(input.actionItems)}::jsonb`,
          feature: input.feature,
          consent_method: input.consentMethod,
          consent_confirmed_by: userId,
          consent_confirmed_at: new Date(input.consentConfirmedAt),
          consent_notice_version: input.consentNoticeVersion,
          consent_subject_name: input.consentSubjectName,
          created_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning('id')
        .executeTakeFirstOrThrow();

      ctx.audit({
        copyId: inserted.id,
        kind: input.kind,
        targetId: input.targetId,
        meetingId: input.meetingId,
        language: input.language,
        feature: input.feature,
        consentMethod: input.consentMethod,
        consentNoticeVersion: input.consentNoticeVersion,
        replaced,
      });

      return zHrMinutesCopyCreateResult.parse({
        copyId: inserted.id,
        replaced,
        replacedCopyId,
      });
    },
  });

  const hrMinutesCopyDelete = defineCommand({
    name: 'hr.minutes_copy.delete',
    runsWhenOff: 'Deletes an attached HR copy of meeting minutes while HR is off (#5914)',
    input: zHrMinutesCopyDeleteInput,
    risk: 'R2',
    sideEffect: 'internal',
    access: [...MANAGERS],
    target: (input) => ({ type: 'hr.record_minutes', id: input.copyId }),
    handler: async (ctx, input): Promise<HrMinutesCopyDeleteResult> => {
      const userId = userOf(ctx.actor);
      await requireOwnerOrAdmin(ctx.trx, ctx.orgId, userId);

      const deleted = await ctx.trx
        .deleteFrom('ludy_hr.record_minutes')
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', input.copyId)
        .returning(['id', 'kind', 'candidate_id', 'employee_id', 'meeting_id'])
        .executeTakeFirst();
      if (!deleted) {
        throw new DomainError('HR_MINUTES_COPY_NOT_FOUND', 404, 'Không tìm thấy bản sao biên bản nhân sự này');
      }

      ctx.audit({
        copyId: deleted.id,
        meetingId: deleted.meeting_id,
        kind: deleted.kind,
        ...(deleted.candidate_id ? { candidateId: deleted.candidate_id } : {}),
        ...(deleted.employee_id ? { employeeId: deleted.employee_id } : {}),
      });

      if (ctx.installed('meetings')) {
        const links = await ctx.query<MeetingsHrLinksResult>('meetings.minutes.hr_links', {
          meetingId: deleted.meeting_id,
        });
        if (links.status !== 'ok' || links.value.items.some((item) => item.copyId === deleted.id)) {
          await ctx.tryRun(
            'meetings.minutes.detach_hr',
            { meetingId: deleted.meeting_id, copyId: deleted.id },
            {
              recover: (refusal) =>
                refusal.code === 'HR_MINUTES_LINK_NOT_FOUND' ||
                refusal.code === 'MEETING_NOT_FOUND' ||
                refusal.code === 'COMMAND_NOT_FOUND' ||
                refusal.code === 'MODULE_OFF',
            },
          );
        }
      }

      return zHrMinutesCopyDeleteResult.parse({ copyId: deleted.id, deleted: true });
    },
  });

  return [hrMinutesCopyCreate, hrMinutesCopyDelete];
}

export const hrMinutesCopyList = defineQuery({
  name: 'hr.minutes_copy.list',
  input: zHrMinutesCopyListInput,
  access: [...MANAGERS],
  sensitive: true,
  target: (input) =>
    input.candidateId
      ? { type: 'hr.candidate', id: input.candidateId }
      : input.employeeId
        ? { type: 'hr.payroll_employee', id: input.employeeId }
        : null,
  handler: async (ctx, input): Promise<HrMinutesCopyListResult> => {
    const userId = userOf(ctx.actor);
    await requireOwnerOrAdmin(ctx.trx, ctx.orgId, userId);

    let q = ctx.trx
      .selectFrom('ludy_hr.record_minutes')
      .select([
        'id',
        'kind',
        'candidate_id',
        'employee_id',
        'meeting_id',
        'language',
        'minutes_key',
        'summary',
        'decisions',
        'action_items',
        'feature',
        'consent_method',
        'consent_confirmed_by',
        'consent_confirmed_at',
        'consent_notice_version',
        'consent_subject_name',
        'erased_at',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId);

    if (input.kind !== undefined) q = q.where('kind', '=', input.kind);
    if (input.candidateId !== undefined) q = q.where('candidate_id', '=', input.candidateId);
    if (input.employeeId !== undefined) q = q.where('employee_id', '=', input.employeeId);

    const rows = await q.orderBy('created_at', 'desc').orderBy('id', 'desc').limit(100).execute();
    const [names, statuses] = await Promise.all([
      resolveProfileNames(
        ctx.trx,
        rows.map((r) => r.consent_confirmed_by),
      ),
      resolveSourceStatuses(ctx, rows),
    ]);

    return zHrMinutesCopyListResult.parse({
      items: rows.map((row) => toCopyView(row, names, statuses)),
    });
  },
});

export const hrMinutesCopyGet = defineQuery({
  name: 'hr.minutes_copy.get',
  input: zHrMinutesCopyGetInput,
  access: [...MANAGERS],
  sensitive: true,
  target: (input) => ({ type: 'hr.record_minutes', id: input.copyId }),
  handler: async (ctx, input): Promise<HrMinutesCopyView> => {
    const userId = userOf(ctx.actor);
    await requireOwnerOrAdmin(ctx.trx, ctx.orgId, userId);

    const row = await ctx.trx
      .selectFrom('ludy_hr.record_minutes')
      .select([
        'id',
        'kind',
        'candidate_id',
        'employee_id',
        'meeting_id',
        'language',
        'minutes_key',
        'summary',
        'decisions',
        'action_items',
        'feature',
        'consent_method',
        'consent_confirmed_by',
        'consent_confirmed_at',
        'consent_notice_version',
        'consent_subject_name',
        'erased_at',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.copyId)
      .executeTakeFirst();

    if (!row) {
      throw new DomainError('HR_MINUTES_COPY_NOT_FOUND', 404, 'Không tìm thấy bản sao biên bản nhân sự này');
    }

    const [names, statuses] = await Promise.all([
      resolveProfileNames(ctx.trx, [row.consent_confirmed_by]),
      resolveSourceStatuses(ctx, [row]),
    ]);

    return toCopyView(row, names, statuses);
  },
});

export const hrMinutesCopyCommands = buildHrMinutesCopyCommands();
export const hrMinutesCopyQueries = [hrMinutesCopyList, hrMinutesCopyGet];
