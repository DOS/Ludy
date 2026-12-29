// SPDX-License-Identifier: AGPL-3.0-only
// Wave 37-3 (#13753): Strictly read-only, PDPL-safe HRM MCP queries (Stage 15 PDPL boundary).
// Exposes aggregate counts, masked aliases (E1..En), and day buckets ONLY for owner/admin company grants.
// Delegates reads to narrow STABLE SECURITY DEFINER functions in ludy_hr (20270613180000_ludy_hr_mcp_pdpl_readers.sql)
// so 100% of ludy_hr.* table RLS policies remain sealed (`owner_admin`, `mcp_sealed_closed`, `member_vy_sealed_closed`).
// Never returns: employee names, raw employee UUIDs, salaries/wages/rates, CCCD/BHXH/tax IDs,
// bank account numbers/codes, emails, phones, addresses, job titles, confidential notes,
// sensitive journey items (`is_sensitive = true`), or undisclosed exit journey items (`ended_on IS NULL`).
// Zero HR write tools exist in this module.
import { sql } from 'kysely';
import {
  zMcpHrJourneyGapsInput,
  zMcpHrLifecycleAlertsInput,
  zMcpHrPendingApprovalsInput,
  type McpHrJourneyGapMilestoneRow,
  type McpHrJourneyGapOwnerRoleRow,
  type McpHrJourneyGapsResult,
  type McpHrLifecycleAlertItem,
  type McpHrLifecycleAlertsResult,
  type McpHrPendingApprovalsResult,
} from '@ludy/kernel-contract';
import { DomainError, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { MANAGERS, assertLegalEntityAllowed, vietnamDay } from './employees.ts';

function companyGrantOnly(ctx: QueryContext): void {
  if (ctx.actor.type !== 'user' || !ctx.actor.mcp) {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ khách MCP mới dùng được truy vấn này');
  }
  if (ctx.actor.mcp.kind === 'member') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ kết nối của công ty mới đọc được số liệu nhân sự này', {
      rule: 'mcp_company_grant_only',
    });
  }
}

async function resolveOptionalLegalEntity(ctx: QueryContext, legalEntityId: string | undefined): Promise<string | null> {
  if (legalEntityId === undefined) return null;
  const entity = await ctx.trx
    .selectFrom('ludy_kernel.legal_entity')
    .select('id')
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', legalEntityId)
    .executeTakeFirst();
  if (!entity) {
    throw new DomainError('HR_LEGAL_ENTITY_NOT_FOUND', 404, 'Không tìm thấy pháp nhân này');
  }
  await assertLegalEntityAllowed(ctx, entity.id);
  return entity.id;
}

export const mcpHrPendingApprovals = defineQuery({
  name: 'hr.mcp.pending_approvals',
  input: zMcpHrPendingApprovalsInput,
  access: MANAGERS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpHrPendingApprovalsResult> => {
    companyGrantOnly(ctx);
    const entityId = await resolveOptionalLegalEntity(ctx, input.legalEntityId);
    const asOf = vietnamDay(new Date());

    const { rows } = await sql<{
      payload: {
        totalPending: number;
        counts: McpHrPendingApprovalsResult['counts'];
      };
    }>`SELECT ludy_hr.mcp_pending_approvals_counts(${ctx.orgId}::uuid, ${entityId}::uuid) AS payload`.execute(ctx.trx);

    const payload = rows[0]?.payload;
    return {
      asOf,
      totalPending: Number(payload?.totalPending ?? 0),
      counts: {
        leave: Number(payload?.counts?.leave ?? 0),
        overtime: Number(payload?.counts?.overtime ?? 0),
        attendanceCorrection: Number(payload?.counts?.attendanceCorrection ?? 0),
        shiftSwap: Number(payload?.counts?.shiftSwap ?? 0),
        businessTrip: Number(payload?.counts?.businessTrip ?? 0),
        profileChange: Number(payload?.counts?.profileChange ?? 0),
        employmentLetter: Number(payload?.counts?.employmentLetter ?? 0),
      },
      tainted: true,
    };
  },
});

export const mcpHrLifecycleAlerts = defineQuery({
  name: 'hr.mcp.lifecycle_alerts',
  input: zMcpHrLifecycleAlertsInput,
  access: MANAGERS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpHrLifecycleAlertsResult> => {
    companyGrantOnly(ctx);
    const entityId = await resolveOptionalLegalEntity(ctx, input.legalEntityId);
    const asOf = vietnamDay(new Date());

    const { rows } = await sql<{
      payload: {
        counts: McpHrLifecycleAlertsResult['counts'];
        alerts: McpHrLifecycleAlertItem[];
        truncated: boolean;
      };
    }>`
      SELECT ludy_hr.mcp_lifecycle_alerts(
        ${ctx.orgId}::uuid,
        ${entityId}::uuid,
        ${asOf}::date,
        ${input.horizonDays}::integer
      ) AS payload`.execute(ctx.trx);

    const payload = rows[0]?.payload;
    return {
      asOf,
      horizonDays: input.horizonDays,
      counts: {
        probationEnding: Number(payload?.counts?.probationEnding ?? 0),
        contractExpiring: Number(payload?.counts?.contractExpiring ?? 0),
        overdue: Number(payload?.counts?.overdue ?? 0),
        d0_7: Number(payload?.counts?.d0_7 ?? 0),
        d8_14: Number(payload?.counts?.d8_14 ?? 0),
        d15_30: Number(payload?.counts?.d15_30 ?? 0),
        d31_90: Number(payload?.counts?.d31_90 ?? 0),
      },
      alerts: Array.isArray(payload?.alerts)
        ? payload.alerts.map((item) => ({
            alias: item.alias,
            kind: item.kind,
            dayBucket: item.dayBucket,
          }))
        : [],
      truncated: payload?.truncated === true,
      tainted: true,
    };
  },
});

export const mcpHrJourneyGaps = defineQuery({
  name: 'hr.mcp.journey_gaps',
  input: zMcpHrJourneyGapsInput,
  access: MANAGERS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpHrJourneyGapsResult> => {
    companyGrantOnly(ctx);
    const entityId = await resolveOptionalLegalEntity(ctx, input.legalEntityId);
    const asOf = vietnamDay(new Date());

    const { rows } = await sql<{
      payload: {
        counts: McpHrJourneyGapsResult['counts'];
        byMilestone: McpHrJourneyGapMilestoneRow[];
        byOwnerRole: McpHrJourneyGapOwnerRoleRow[];
      };
    }>`
      SELECT ludy_hr.mcp_journey_gaps(
        ${ctx.orgId}::uuid,
        ${entityId}::uuid,
        ${asOf}::date,
        ${input.journeyKind}::text
      ) AS payload`.execute(ctx.trx);

    const payload = rows[0]?.payload;
    return {
      asOf,
      counts: {
        totalPending: Number(payload?.counts?.totalPending ?? 0),
        totalOverdue: Number(payload?.counts?.totalOverdue ?? 0),
        onboardingPending: Number(payload?.counts?.onboardingPending ?? 0),
        onboardingOverdue: Number(payload?.counts?.onboardingOverdue ?? 0),
        exitPending: Number(payload?.counts?.exitPending ?? 0),
        exitOverdue: Number(payload?.counts?.exitOverdue ?? 0),
      },
      byMilestone: Array.isArray(payload?.byMilestone)
        ? payload.byMilestone.map((row) => ({
            milestone: row.milestone,
            pending: Number(row.pending ?? 0),
            overdue: Number(row.overdue ?? 0),
          }))
        : [],
      byOwnerRole: Array.isArray(payload?.byOwnerRole)
        ? payload.byOwnerRole.map((row) => ({
            ownerRole: row.ownerRole,
            pending: Number(row.pending ?? 0),
            overdue: Number(row.overdue ?? 0),
          }))
        : [],
      tainted: true,
    };
  },
});

export const mcpHrQueries = [mcpHrPendingApprovals, mcpHrLifecycleAlerts, mcpHrJourneyGaps];
