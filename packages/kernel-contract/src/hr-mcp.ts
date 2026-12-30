// SPDX-License-Identifier: AGPL-3.0-only
// Wave 37-3 (#13753): PDPL-safe read-only HRM MCP tool schemas and output types (Stage 15 PDPL boundary).
// Exposes aggregate counts, masked aliases (E1..En), and day buckets ONLY.
// Zero salary figures, zero CCCD/BHXH/tax IDs, zero bank numbers, zero contact PII,
// zero confidential notes, zero sensitive journey items, and zero pre-exit undisclosed exit items.
import { z } from 'zod';
import { HR_JOURNEY_MILESTONES, HR_JOURNEY_OWNER_ROLES } from './hr-journey.ts';
import { zId } from './schemas.ts';

export const HR_MCP_LIFECYCLE_HORIZON_DEFAULT = 30;
export const HR_MCP_LIFECYCLE_HORIZON_MAX = 90;
export const HR_MCP_LIFECYCLE_ALERTS_MAX = 50;

export const HR_MCP_ALERT_KINDS = ['probation_ending', 'contract_expiring'] as const;
export type HrMcpAlertKind = (typeof HR_MCP_ALERT_KINDS)[number];

export const HR_MCP_DAY_BUCKETS = ['overdue', 'd0_7', 'd8_14', 'd15_30', 'd31_90'] as const;
export type HrMcpDayBucket = (typeof HR_MCP_DAY_BUCKETS)[number];

export const HR_MCP_JOURNEY_FILTER_KINDS = ['all', 'onboarding', 'exit'] as const;
export type HrMcpJourneyFilterKind = (typeof HR_MCP_JOURNEY_FILTER_KINDS)[number];

export const zMcpHrPendingApprovalsInput = z.strictObject({
  legalEntityId: zId
    .optional()
    .describe('Optional legal entity UUID inside the caller scope. Omit to aggregate all entities visible to this connection.'),
});
export type McpHrPendingApprovalsInput = z.infer<typeof zMcpHrPendingApprovalsInput>;

export interface McpHrPendingApprovalsResult {
  asOf: string;
  totalPending: number;
  counts: {
    leave: number;
    overtime: number;
    attendanceCorrection: number;
    shiftSwap: number;
    businessTrip: number;
    profileChange: number;
    employmentLetter: number;
  };
  tainted: true;
}

export const zMcpHrLifecycleAlertsInput = z.strictObject({
  legalEntityId: zId
    .optional()
    .describe('Optional legal entity UUID inside the caller scope. Omit to check all entities visible to this connection.'),
  horizonDays: z
    .number()
    .int()
    .min(1)
    .max(HR_MCP_LIFECYCLE_HORIZON_MAX)
    .default(HR_MCP_LIFECYCLE_HORIZON_DEFAULT)
    .describe(`Days ahead from today (Vietnam time) to inspect for probation end or contract expiry (1 to ${HR_MCP_LIFECYCLE_HORIZON_MAX}, default ${HR_MCP_LIFECYCLE_HORIZON_DEFAULT}).`),
});
export type McpHrLifecycleAlertsInput = z.infer<typeof zMcpHrLifecycleAlertsInput>;

export interface McpHrLifecycleAlertItem {
  alias: string;
  kind: HrMcpAlertKind;
  dayBucket: HrMcpDayBucket;
}

export interface McpHrLifecycleAlertsResult {
  asOf: string;
  horizonDays: number;
  counts: {
    probationEnding: number;
    contractExpiring: number;
    overdue: number;
    d0_7: number;
    d8_14: number;
    d15_30: number;
    d31_90: number;
  };
  alerts: McpHrLifecycleAlertItem[];
  truncated: boolean;
  tainted: true;
}

export const zMcpHrJourneyGapsInput = z.strictObject({
  legalEntityId: zId
    .optional()
    .describe('Optional legal entity UUID inside the caller scope. Omit to aggregate all entities visible to this connection.'),
  journeyKind: z
    .enum(HR_MCP_JOURNEY_FILTER_KINDS)
    .default('all')
    .describe('Filter journey gaps to onboarding, exit (disclosed exits only where ended_on is set), or all.'),
});
export type McpHrJourneyGapsInput = z.infer<typeof zMcpHrJourneyGapsInput>;

export interface McpHrJourneyGapMilestoneRow {
  milestone: (typeof HR_JOURNEY_MILESTONES)[number];
  pending: number;
  overdue: number;
}

export interface McpHrJourneyGapOwnerRoleRow {
  ownerRole: (typeof HR_JOURNEY_OWNER_ROLES)[number];
  pending: number;
  overdue: number;
}

export interface McpHrJourneyGapsResult {
  asOf: string;
  counts: {
    totalPending: number;
    totalOverdue: number;
    onboardingPending: number;
    onboardingOverdue: number;
    exitPending: number;
    exitOverdue: number;
  };
  byMilestone: McpHrJourneyGapMilestoneRow[];
  byOwnerRole: McpHrJourneyGapOwnerRoleRow[];
  tainted: true;
}
