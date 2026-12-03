// SPDX-License-Identifier: AGPL-3.0-only
// ADR-0063 (#5914, Slice C, O1): per-org setting for attaching published interview or 1:1
// meeting minutes to an HR record. Off by default and gated behind HR_MINUTES_APPROVED_NOTICE_VERSIONS
// until PDPL lawyer sign-off (#5916) is recorded in a reviewed PR.
import {
  HR_MINUTES_APPROVED_NOTICE_VERSIONS,
  zHrMinutesAttachSwitch,
  zHrMinutesAttachSwitchGet,
  type HrMinutesAttachSwitchState,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';

/** Reads whether the org allows attaching published minutes to HR records; defaults to false. */
export async function readHrMinutesAttach(trx: QueryContext['trx'], orgId: string): Promise<boolean> {
  const row = await trx
    .selectFrom('ludy_kernel.tenant')
    .select(['hr_minutes_attach'])
    .where('org_id', '=', orgId)
    .executeTakeFirst();
  return row?.hr_minutes_attach === true;
}

function hasApprovedNoticeVersion(approvedVersions: readonly string[]): boolean {
  return approvedVersions.some((v) => v.trim() !== '');
}

/**
 * Builds the `kernel.org.set_hr_minutes_attach` command.
 * Production callers always use the default frozen `HR_MINUTES_APPROVED_NOTICE_VERSIONS`.
 */
export function buildHrMinutesAttachCommands(
  approvedNoticeVersions: readonly string[] = HR_MINUTES_APPROVED_NOTICE_VERSIONS,
) {
  const legalSignOffReady = hasApprovedNoticeVersion(approvedNoticeVersions);
  const setHrMinutesAttach = defineCommand({
    name: 'kernel.org.set_hr_minutes_attach',
    input: zHrMinutesAttachSwitch,
    risk: 'R2',
    sideEffect: 'internal',
    access: ['owner', 'admin'],
    handler: async (ctx, input): Promise<HrMinutesAttachSwitchState> => {
      if (ctx.actor.type !== 'user') {
        throw new DomainError('FORBIDDEN', 403, 'Chỉ người dùng đã xác thực mới thay đổi được cài đặt này');
      }
      if (input.enabled && !legalSignOffReady) {
        throw new DomainError(
          'HR_MINUTES_LEGAL_SIGNOFF_MISSING',
          409,
          'Tính năng gắn biên bản vào hồ sơ nhân sự chưa thể bật vì chưa có xác nhận pháp lý PDPL',
        );
      }
      const previous = await readHrMinutesAttach(ctx.trx, ctx.orgId);
      await ctx.trx
        .updateTable('ludy_kernel.tenant')
        .set({ hr_minutes_attach: input.enabled })
        .where('org_id', '=', ctx.orgId)
        .execute();
      ctx.audit({ enabled: input.enabled, previous });
      return { enabled: input.enabled, legalSignOffReady };
    },
  });
  return [setHrMinutesAttach];
}

/**
 * Builds the `kernel.org.hr_minutes_attach.get` query.
 * Production callers always use the default frozen `HR_MINUTES_APPROVED_NOTICE_VERSIONS`.
 */
export function buildHrMinutesAttachQueries(
  approvedNoticeVersions: readonly string[] = HR_MINUTES_APPROVED_NOTICE_VERSIONS,
) {
  const legalSignOffReady = hasApprovedNoticeVersion(approvedNoticeVersions);
  const getHrMinutesAttach = defineQuery({
    name: 'kernel.org.hr_minutes_attach.get',
    input: zHrMinutesAttachSwitchGet,
    access: ['owner', 'admin', 'member'],
    handler: async (ctx): Promise<HrMinutesAttachSwitchState> => ({
      enabled: await readHrMinutesAttach(ctx.trx, ctx.orgId),
      legalSignOffReady,
    }),
  });
  return [getHrMinutesAttach];
}

export const hrMinutesAttachCommands = buildHrMinutesAttachCommands();
export const hrMinutesAttachQueries = buildHrMinutesAttachQueries();
