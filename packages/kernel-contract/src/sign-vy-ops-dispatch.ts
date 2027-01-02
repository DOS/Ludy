// SPDX-License-Identifier: AGPL-3.0-only
// Shared contracts for Wave 41-2 Vy -> eSign non-confidential operational dispatch v1 (#14017).
// Architecture (DESIGN.md 1.1, owner 2026-12-12):
// - Vy (gm) is the sole user-facing conversational Q&A and task-dispatch interface.
// - No separate eSign chat drawer or "Hoi ..." buttons exist anywhere.
// - Strictly whole-org owner/admin human sessions (member_vy_sealed_closed, mcp_sealed_closed,
//   and branch_scope_sealed_closed enforced).
// - All 10 operational packs expose ONLY non-confidential aggregate counts, closed enums, currency-grouped
//   decimal totals, ephemeral aliases (S1..Sn), and day buckets. Excludes hr_contract, meeting_minutes,
//   and retained_org_visible = false everywhere. Zero envelope IDs, titles, signer names, emails, or clauses.
// - Zero auto-send, zero auto-sign, zero signing-token minting.
import { z } from 'zod';
import { zId } from './schemas.ts';

export const SIGN_VY_OPS_READINESS_QUERY = 'sign.vy_ops.readiness' as const;
export const SIGN_VY_OPS_DISPATCH_COMMAND = 'sign.vy_ops.dispatch' as const;

export const SIGN_VY_OPS_DISPATCH_KINDS = [
  'renewal_and_expiry_pack',
  'post_seal_handoff_pack',
  'stuck_signers_and_installments_pack',
  'obligations_and_milestones_pack',
  'bulk_velocity_and_deposit_health_pack',
  'dossier_readiness_and_playbook_pack',
  'approvals_redlines_and_kyc_pack',
  'ca_webhooks_and_turnaround_health_pack',
  'vault_seal_and_scheduled_send_health_pack',
  'api_keys_templates_and_messaging_health_pack',
] as const;
export type SignVyOpsDispatchKind = (typeof SIGN_VY_OPS_DISPATCH_KINDS)[number];
export const zSignVyOpsDispatchKind = z.enum(SIGN_VY_OPS_DISPATCH_KINDS);

export const SIGN_VY_OPS_ALERT_KINDS = [
  'renewal_notice_due',
  'renewal_upcoming',
  'renewal_overdue',
  'envelope_expiring_soon',
] as const;
export type SignVyOpsAlertKind = (typeof SIGN_VY_OPS_ALERT_KINDS)[number];

export const SIGN_VY_OPS_DAY_BUCKETS = ['overdue', 'd0_7', 'd8_14', 'd15_30', 'd31_90', 'd91_plus'] as const;
export type SignVyOpsDayBucket = (typeof SIGN_VY_OPS_DAY_BUCKETS)[number];

export const SIGN_VY_OPS_AI_STATES = ['used', 'off', 'budget', 'busy', 'failed'] as const;
export type SignVyOpsAiState = (typeof SIGN_VY_OPS_AI_STATES)[number];

export const SIGN_VY_OPS_TASK_MAX_CHARS = 600;
export const SIGN_VY_OPS_ALERTS_MAX = 50;
export const SIGN_VY_OPS_HORIZON_DEFAULT = 30;
export const SIGN_VY_OPS_HORIZON_MAX = 90;

const zDecimalStr = z.string().regex(/^\d+(?:\.\d+)?$/);

export const zSignVyOpsDispatchKey = z
  .string()
  .trim()
  .min(8)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/, 'idempotencyKey must be 8-128 safe ASCII characters');

export const zSignVyOpsReadinessInput = z.strictObject({
  // Optional owner guard matching hr.vy_ops.* cross-admin (403) / null-owner (409) semantics.
  expectedOwnerUserId: zId.nullable().optional(),
});
export type SignVyOpsReadinessInput = z.input<typeof zSignVyOpsReadinessInput>;

export const zSignVyOpsReadinessResult = z.strictObject({
  coworkerKey: z.literal('gm'),
  appEnabled: z.boolean(),
  aiStopped: z.boolean(),
  aiBudgetSpent: z.boolean(),
  supportedPacks: z.array(zSignVyOpsDispatchKind).min(1).max(10),
  actionHintVi: z.string().min(1).max(300),
  actionHintEn: z.string().min(1).max(300),
});
export type SignVyOpsReadinessResult = z.infer<typeof zSignVyOpsReadinessResult>;

export const zSignVyOpsDraftTaskSpec = z.strictObject({
  key: z.string().min(1).max(80).regex(/^[a-z0-9_.-]+$/),
  titleVi: z.string().min(1).max(200),
  titleEn: z.string().min(1).max(200),
  priority: z.enum(['high', 'medium', 'low']),
  count: z.number().int().nonnegative(),
});
export type SignVyOpsDraftTaskSpec = z.infer<typeof zSignVyOpsDraftTaskSpec>;

export const zSignVyOpsRenewalAlertItem = z.strictObject({
  alias: z.string().regex(/^S\d{1,3}$/),
  kind: z.enum(SIGN_VY_OPS_ALERT_KINDS),
  dayBucket: z.enum(SIGN_VY_OPS_DAY_BUCKETS),
});
export type SignVyOpsRenewalAlertItem = z.infer<typeof zSignVyOpsRenewalAlertItem>;

export const zSignVyOpsRenewalExpiryPack = z.strictObject({
  kind: z.literal('renewal_and_expiry_pack'),
  horizonDays: z.number().int().min(1).max(SIGN_VY_OPS_HORIZON_MAX),
  counts: z.strictObject({
    upcomingRenewalsCount: z.number().int().nonnegative(),
    overdueRenewalsCount: z.number().int().nonnegative(),
    noticeWindowDueCount: z.number().int().nonnegative(),
    noticeWindowBeyondHorizonCount: z.number().int().nonnegative(),
    expiringSoonSentCount: z.number().int().nonnegative(),
    expiringSoonHorizonCount: z.number().int().nonnegative(),
  }),
  alerts: z.array(zSignVyOpsRenewalAlertItem).max(SIGN_VY_OPS_ALERTS_MAX),
  truncated: z.boolean(),
});
export type SignVyOpsRenewalExpiryPack = z.infer<typeof zSignVyOpsRenewalExpiryPack>;

export const zSignVyOpsPostSealHandoffPack = z.strictObject({
  kind: z.literal('post_seal_handoff_pack'),
  counts: z.strictObject({
    totalPending: z.number().int().nonnegative(),
    revenuePending: z.number().int().nonnegative(),
    expensePending: z.number().int().nonnegative(),
    internalPending: z.number().int().nonnegative(),
    missingInvoiceDraftCount: z.number().int().nonnegative(),
    missingExpenseRefCount: z.number().int().nonnegative(),
    missingProjectKickoffCount: z.number().int().nonnegative(),
    missingCrmSyncCount: z.number().int().nonnegative(),
    skippedCount: z.number().int().nonnegative(),
  }),
  truncated: z.boolean(),
});
export type SignVyOpsPostSealHandoffPack = z.infer<typeof zSignVyOpsPostSealHandoffPack>;

export const zSignVyOpsCurrencyTotals = z.strictObject({
  currency: z.string().regex(/^[A-Z]{3}$/),
  overdueTotal: zDecimalStr,
  dueSoon7dTotal: zDecimalStr,
});
export type SignVyOpsCurrencyTotals = z.infer<typeof zSignVyOpsCurrencyTotals>;

export const zSignVyOpsStuckAndInstallmentsPack = z.strictObject({
  kind: z.literal('stuck_signers_and_installments_pack'),
  windowDays: z.union([z.literal(30), z.literal(90)]),
  horizonDays: z.number().int().min(1).max(SIGN_VY_OPS_HORIZON_MAX),
  pulse: z.strictObject({
    sentCount: z.number().int().nonnegative(),
    completedCount: z.number().int().nonnegative(),
    conversionRatePct: z.string().regex(/^\d+(?:\.\d+)?$/).nullable(),
    medianTurnaroundHours: z.string().regex(/^\d+(?:\.\d+)?$/).nullable(),
    avgTurnaroundHours: z.string().regex(/^\d+(?:\.\d+)?$/).nullable(),
    stuckViewed48hCount: z.number().int().nonnegative(),
    stuckHoursMax: z.number().int().nonnegative().nullable(),
    truncated: z.boolean(),
  }),
  installments: z.strictObject({
    overdueCount: z.number().int().nonnegative(),
    dueSoon7dCount: z.number().int().nonnegative(),
    dueInHorizonCount: z.number().int().nonnegative(),
    autoRemindEnabledCount: z.number().int().nonnegative(),
    totalsByCurrency: z.array(zSignVyOpsCurrencyTotals).max(8),
    truncated: z.boolean(),
  }),
});
export type SignVyOpsStuckAndInstallmentsPack = z.infer<typeof zSignVyOpsStuckAndInstallmentsPack>;

export const zSignVyOpsDayBucketCounts = z.strictObject({
  overdue: z.number().int().nonnegative(),
  d0_7: z.number().int().nonnegative(),
  d8_14: z.number().int().nonnegative(),
  d15_30: z.number().int().nonnegative(),
  d31_90: z.number().int().nonnegative(),
  d91_plus: z.number().int().nonnegative(),
});
export type SignVyOpsDayBucketCounts = z.infer<typeof zSignVyOpsDayBucketCounts>;

export const zSignVyOpsObligationCurrencyTotals = z.strictObject({
  currency: z.string().regex(/^[A-Z]{3}$/),
  proposedTotal: zDecimalStr,
  dueMilestoneContractTotal: zDecimalStr,
});
export type SignVyOpsObligationCurrencyTotals = z.infer<typeof zSignVyOpsObligationCurrencyTotals>;

export const zSignVyOpsObligationsAndMilestonesPack = z.strictObject({
  kind: z.literal('obligations_and_milestones_pack'),
  horizonDays: z.number().int().min(1).max(SIGN_VY_OPS_HORIZON_MAX),
  counts: z.strictObject({
    pendingProposalsCount: z.number().int().nonnegative(),
    proposedMilestonesCount: z.number().int().nonnegative(),
    envelopesWithDueMilestonesCount: z.number().int().nonnegative(),
    overdueMilestonesCount: z.number().int().nonnegative(),
    dueSoon7dMilestonesCount: z.number().int().nonnegative(),
    dueInHorizonMilestonesCount: z.number().int().nonnegative(),
    undatedPendingMilestonesCount: z.number().int().nonnegative(),
  }),
  dayBuckets: zSignVyOpsDayBucketCounts,
  totalsByCurrency: z.array(zSignVyOpsObligationCurrencyTotals).max(8),
  truncated: z.boolean(),
});
export type SignVyOpsObligationsAndMilestonesPack = z.infer<typeof zSignVyOpsObligationsAndMilestonesPack>;

export const zSignVyOpsDepositCurrencyTotals = z.strictObject({
  currency: z.string().regex(/^[A-Z]{3}$/),
  frozenUnmatchedTotal: zDecimalStr,
  overdueTotal: zDecimalStr,
  dueSoon7dTotal: zDecimalStr,
});
export type SignVyOpsDepositCurrencyTotals = z.infer<typeof zSignVyOpsDepositCurrencyTotals>;

export const zSignVyOpsBulkVelocityAndDepositHealthPack = z.strictObject({
  kind: z.literal('bulk_velocity_and_deposit_health_pack'),
  windowDays: z.union([z.literal(30), z.literal(90)]),
  horizonDays: z.number().int().min(1).max(SIGN_VY_OPS_HORIZON_MAX),
  velocity: z.strictObject({
    sentCount: z.number().int().nonnegative(),
    completedCount: z.number().int().nonnegative(),
    inProgressCount: z.number().int().nonnegative(),
    declinedCount: z.number().int().nonnegative(),
    expiredCount: z.number().int().nonnegative(),
    completionRatePct: z.string().regex(/^\d+(?:\.\d+)?$/).nullable(),
    avgTurnaroundHours: z.string().regex(/^\d+(?:\.\d+)?$/).nullable(),
    medianTurnaroundHours: z.string().regex(/^\d+(?:\.\d+)?$/).nullable(),
    bulkSentCount: z.number().int().nonnegative(),
    bulkCompletedCount: z.number().int().nonnegative(),
    bulkInProgressCount: z.number().int().nonnegative(),
    bulkConversionRatePct: z.string().regex(/^\d+(?:\.\d+)?$/).nullable(),
    bulkMedianTurnaroundHours: z.string().regex(/^\d+(?:\.\d+)?$/).nullable(),
    bulkAvgTurnaroundHours: z.string().regex(/^\d+(?:\.\d+)?$/).nullable(),
    truncated: z.boolean(),
  }),
  deposits: z.strictObject({
    frozenUnmatchedCount: z.number().int().nonnegative(),
    overdueCount: z.number().int().nonnegative(),
    dueSoon7dCount: z.number().int().nonnegative(),
    dueInHorizonCount: z.number().int().nonnegative(),
    undatedCount: z.number().int().nonnegative(),
    signerNoticedCount: z.number().int().nonnegative(),
    withProofCount: z.number().int().nonnegative(),
    dayBuckets: zSignVyOpsDayBucketCounts,
    totalsByCurrency: z.array(zSignVyOpsDepositCurrencyTotals).max(8),
    truncated: z.boolean(),
  }),
  truncated: z.boolean(),
});
export type SignVyOpsBulkVelocityAndDepositHealthPack = z.infer<
  typeof zSignVyOpsBulkVelocityAndDepositHealthPack
>;

export const SIGN_VY_OPS_DOSSIER_SEVERITIES = ['none', 'info', 'warn', 'critical'] as const;
export type SignVyOpsDossierSeverity = (typeof SIGN_VY_OPS_DOSSIER_SEVERITIES)[number];

export const zSignVyOpsDossierAlertItem = z.strictObject({
  alias: z.string().regex(/^S\d{1,3}$/),
  readinessStatus: z.enum(['ready', 'incomplete', 'attention']),
  missingPieces: z.array(z.enum(['contract', 'acceptance', 'invoice', 'bank_proof'])).max(4),
  highestPlaybookSeverity: z.enum(SIGN_VY_OPS_DOSSIER_SEVERITIES),
});
export type SignVyOpsDossierAlertItem = z.infer<typeof zSignVyOpsDossierAlertItem>;

export const zSignVyOpsDossierReadinessAndPlaybookPack = z.strictObject({
  kind: z.literal('dossier_readiness_and_playbook_pack'),
  windowDays: z.union([z.literal(30), z.literal(90)]),
  dossier: z.strictObject({
    scannedCount: z.number().int().nonnegative(),
    readyCount: z.number().int().nonnegative(),
    incompleteCount: z.number().int().nonnegative(),
    attentionCount: z.number().int().nonnegative(),
    taxMatrixApplicableCount: z.number().int().nonnegative(),
    taxMatrixCompleteCount: z.number().int().nonnegative(),
    missingPieceCounts: z.strictObject({
      contract: z.number().int().nonnegative(),
      acceptance: z.number().int().nonnegative(),
      invoice: z.number().int().nonnegative(),
      bankProof: z.number().int().nonnegative(),
    }),
    issueCounts: z.strictObject({
      notCompleted: z.number().int().nonnegative(),
      notSealed: z.number().int().nonnegative(),
      missingContractValue: z.number().int().nonnegative(),
      formulaValueMismatch: z.number().int().nonnegative(),
      kycMissing: z.number().int().nonnegative(),
      kycPending: z.number().int().nonnegative(),
      kycMismatch: z.number().int().nonnegative(),
      kycNeedsReview: z.number().int().nonnegative(),
      missingFollowupTermination: z.number().int().nonnegative(),
      depositMissingProof: z.number().int().nonnegative(),
      coreEvidenceRestricted: z.number().int().nonnegative(),
    }),
    attentionAliases: z.array(zSignVyOpsDossierAlertItem).max(SIGN_VY_OPS_ALERTS_MAX),
    truncated: z.boolean(),
  }),
  playbook: z.strictObject({
    checkedFreshEnvelopesCount: z.number().int().nonnegative(),
    envelopesWithRiskFindingsCount: z.number().int().nonnegative(),
    riskFindingCounts: z.strictObject({
      critical: z.number().int().nonnegative(),
      warn: z.number().int().nonnegative(),
      info: z.number().int().nonnegative(),
    }),
    failFindingCount: z.number().int().nonnegative(),
    warnFindingCount: z.number().int().nonnegative(),
    unknownFindingCount: z.number().int().nonnegative(),
    truncated: z.boolean(),
  }),
  truncated: z.boolean(),
});
export type SignVyOpsDossierReadinessAndPlaybookPack = z.infer<
  typeof zSignVyOpsDossierReadinessAndPlaybookPack
>;

export const SIGN_VY_OPS_PRE_SEND_BLOCKER_KINDS = [
  'approval_pending_stalled',
  'approval_changes_requested',
  'redlines_open',
  'kyc_mismatch',
  'kyc_needs_review',
  'kyc_pending',
] as const;
export type SignVyOpsPreSendBlockerKind = (typeof SIGN_VY_OPS_PRE_SEND_BLOCKER_KINDS)[number];

export const SIGN_VY_OPS_PRE_SEND_AGE_BUCKETS = ['lt_24h', 'h24_48', 'h48_72', 'd3_7', 'd8_plus'] as const;
export type SignVyOpsPreSendAgeBucket = (typeof SIGN_VY_OPS_PRE_SEND_AGE_BUCKETS)[number];

export const zSignVyOpsPreSendAlertItem = z.strictObject({
  alias: z.string().regex(/^S\d{1,3}$/),
  blockers: z.array(z.enum(SIGN_VY_OPS_PRE_SEND_BLOCKER_KINDS)).min(1).max(6),
  ageBucket: z.enum(SIGN_VY_OPS_PRE_SEND_AGE_BUCKETS),
});
export type SignVyOpsPreSendAlertItem = z.infer<typeof zSignVyOpsPreSendAlertItem>;

export const zSignVyOpsApprovalsRedlinesAndKycPack = z.strictObject({
  kind: z.literal('approvals_redlines_and_kyc_pack'),
  windowDays: z.union([z.literal(30), z.literal(90)]),
  approvals: z.strictObject({
    pendingEnvelopesCount: z.number().int().nonnegative(),
    changesRequestedEnvelopesCount: z.number().int().nonnegative(),
    pendingStepsCount: z.number().int().nonnegative(),
    waitingStepsCount: z.number().int().nonnegative(),
    stalledOver48hEnvelopesCount: z.number().int().nonnegative(),
    stalledOver72hEnvelopesCount: z.number().int().nonnegative(),
    maxPendingHours: z.number().int().nonnegative().nullable(),
    truncated: z.boolean(),
  }),
  redlines: z.strictObject({
    envelopesWithOpenRedlinesCount: z.number().int().nonnegative(),
    openRequestsCount: z.number().int().nonnegative(),
    addressedRequestsCount: z.number().int().nonnegative(),
    dismissedRequestsCount: z.number().int().nonnegative(),
    oldestOpenHours: z.number().int().nonnegative().nullable(),
    truncated: z.boolean(),
  }),
  kyc: z.strictObject({
    envelopesWithOpenKycCount: z.number().int().nonnegative(),
    pendingChecksCount: z.number().int().nonnegative(),
    matchedChecksCount: z.number().int().nonnegative(),
    mismatchChecksCount: z.number().int().nonnegative(),
    needsReviewChecksCount: z.number().int().nonnegative(),
    truncated: z.boolean(),
  }),
  attentionAliases: z.array(zSignVyOpsPreSendAlertItem).max(SIGN_VY_OPS_ALERTS_MAX),
  truncated: z.boolean(),
});
export type SignVyOpsApprovalsRedlinesAndKycPack = z.infer<
  typeof zSignVyOpsApprovalsRedlinesAndKycPack
>;

export const SIGN_VY_OPS_CA_WEBHOOK_HEALTH_FLAGS = [
  'ca_live_gated',
  'ca_test_failing',
  'ca_request_stalled_48h',
  'ca_request_failed',
  'webhook_endpoint_paused',
  'webhook_failing_consecutive',
  'webhook_http_429',
  'webhook_http_5xx',
  'webhook_http_4xx',
  'webhook_network_error',
  'turnaround_stuck_viewed_48h',
] as const;
export type SignVyOpsCaWebhookHealthFlag = (typeof SIGN_VY_OPS_CA_WEBHOOK_HEALTH_FLAGS)[number];

export const zSignVyOpsTurnaroundWindow = z.strictObject({
  windowDays: z.union([z.literal(30), z.literal(90)]),
  sentCount: z.number().int().nonnegative(),
  completedCount: z.number().int().nonnegative(),
  inProgressCount: z.number().int().nonnegative(),
  declinedCount: z.number().int().nonnegative(),
  expiredCount: z.number().int().nonnegative(),
  completionRatePct: z.string().regex(/^\d+(?:\.\d+)?$/).nullable(),
  medianTurnaroundHours: z.string().regex(/^\d+(?:\.\d+)?$/).nullable(),
  avgTurnaroundHours: z.string().regex(/^\d+(?:\.\d+)?$/).nullable(),
  truncated: z.boolean(),
});
export type SignVyOpsTurnaroundWindow = z.infer<typeof zSignVyOpsTurnaroundWindow>;

export const zSignVyOpsCaWebhooksAndTurnaroundHealthPack = z.strictObject({
  kind: z.literal('ca_webhooks_and_turnaround_health_pack'),
  windowDays: z.union([z.literal(30), z.literal(90)]),
  ca: z.strictObject({
    liveCaEnabled: z.boolean(),
    connections: z.strictObject({
      totalCount: z.number().int().nonnegative(),
      activeCount: z.number().int().nonnegative(),
      disabledCount: z.number().int().nonnegative(),
      sandboxCount: z.number().int().nonnegative(),
      liveProviderCount: z.number().int().nonnegative(),
      liveCaGatedCount: z.number().int().nonnegative(),
      testedWorksCount: z.number().int().nonnegative(),
      failingTestCount: z.number().int().nonnegative(),
      untestedCount: z.number().int().nonnegative(),
      byProvider: z.strictObject({
        sandbox: z.number().int().nonnegative(),
        vnpt_smartca: z.number().int().nonnegative(),
        viettel_mysign: z.number().int().nonnegative(),
        misa_wesign: z.number().int().nonnegative(),
      }),
      testStateCounts: z.strictObject({
        works: z.number().int().nonnegative(),
        wrong_credentials: z.number().int().nonnegative(),
        api_not_enabled: z.number().int().nonnegative(),
        ip_not_allowed: z.number().int().nonnegative(),
        unreachable: z.number().int().nonnegative(),
        signing_needs_person: z.number().int().nonnegative(),
        usb_token_unsupported: z.number().int().nonnegative(),
      }),
    }),
    requests: z.strictObject({
      pendingCount: z.number().int().nonnegative(),
      stalledOver48hCount: z.number().int().nonnegative(),
      signedCount: z.number().int().nonnegative(),
      rejectedCount: z.number().int().nonnegative(),
      expiredCount: z.number().int().nonnegative(),
      failedCount: z.number().int().nonnegative(),
      maxPendingHours: z.number().int().nonnegative().nullable(),
      truncated: z.boolean(),
    }),
  }),
  webhooks: z.strictObject({
    totalEndpointsCount: z.number().int().nonnegative(),
    enabledEndpointsCount: z.number().int().nonnegative(),
    disabledEndpointsCount: z.number().int().nonnegative(),
    pausedFailingEndpointsCount: z.number().int().nonnegative(),
    endpointsWithFailuresCount: z.number().int().nonnegative(),
    maxConsecutiveFailures: z.number().int().nonnegative(),
    sampledDeliveriesCount: z.number().int().nonnegative(),
    queuedCount: z.number().int().nonnegative(),
    sentCount: z.number().int().nonnegative(),
    failedCount: z.number().int().nonnegative(),
    droppedCount: z.number().int().nonnegative(),
    failureRatePct: z.string().regex(/^\d+(?:\.\d+)?$/).nullable(),
    httpStatusBuckets: z.strictObject({
      s4xx: z.number().int().nonnegative(),
      s429: z.number().int().nonnegative(),
      s5xx: z.number().int().nonnegative(),
      otherOrNetwork: z.number().int().nonnegative(),
    }),
    deliveriesTruncated: z.boolean(),
  }),
  turnaround: z.strictObject({
    window30d: zSignVyOpsTurnaroundWindow,
    window90d: zSignVyOpsTurnaroundWindow,
    stuckViewed48hCount: z.number().int().nonnegative(),
  }),
  healthFlags: z.array(z.enum(SIGN_VY_OPS_CA_WEBHOOK_HEALTH_FLAGS)).max(11),
  truncated: z.boolean(),
});
export type SignVyOpsCaWebhooksAndTurnaroundHealthPack = z.infer<
  typeof zSignVyOpsCaWebhooksAndTurnaroundHealthPack
>;

export const SIGN_VY_OPS_VAULT_SEAL_HEALTH_FLAGS = [
  'vault_expiring_overdue',
  'vault_expiring_30d',
  'vault_playbook_risks',
  'vault_kyc_mismatch',
  'vault_kyc_needs_review',
  'seal_cert_expiring_soon',
  'seal_cert_expired',
  'seal_byo_disabled_self_signed',
  'scheduled_send_missed',
  'scheduled_send_failed',
  'scheduled_send_due_now',
] as const;
export type SignVyOpsVaultSealHealthFlag = (typeof SIGN_VY_OPS_VAULT_SEAL_HEALTH_FLAGS)[number];

export const zSignVyOpsVaultCurrencyAmount = z.strictObject({
  currency: z.string().regex(/^[A-Z]{3}$/),
  amount: zDecimalStr,
  contractCount: z.number().int().nonnegative(),
});
export type SignVyOpsVaultCurrencyAmount = z.infer<typeof zSignVyOpsVaultCurrencyAmount>;

export const zSignVyOpsVaultExpiryBucket = z.strictObject({
  count: z.number().int().nonnegative(),
  valuesByCurrency: z.array(zSignVyOpsVaultCurrencyAmount).max(8),
});
export type SignVyOpsVaultExpiryBucket = z.infer<typeof zSignVyOpsVaultExpiryBucket>;

export const zSignVyOpsVaultCurrencySummary = z.strictObject({
  currency: z.string().regex(/^[A-Z]{3}$/),
  totalValue: zDecimalStr,
  activeValue: zDecimalStr,
  completedValue: zDecimalStr,
  totalCount: z.number().int().nonnegative(),
  activeCount: z.number().int().nonnegative(),
  completedCount: z.number().int().nonnegative(),
});
export type SignVyOpsVaultCurrencySummary = z.infer<typeof zSignVyOpsVaultCurrencySummary>;

export const zSignVyOpsVaultSealAndScheduledSendHealthPack = z.strictObject({
  kind: z.literal('vault_seal_and_scheduled_send_health_pack'),
  vault: z.strictObject({
    asOfDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    totalEnvelopes: z.number().int().nonnegative(),
    statusCounts: z.strictObject({
      activeCount: z.number().int().nonnegative(),
      completedCount: z.number().int().nonnegative(),
      draftCount: z.number().int().nonnegative(),
      closedCount: z.number().int().nonnegative(),
    }),
    currencyTotals: z.array(zSignVyOpsVaultCurrencySummary).max(8),
    expiring: z.strictObject({
      overdueExpired: zSignVyOpsVaultExpiryBucket,
      within30Days: zSignVyOpsVaultExpiryBucket,
      within60Days: zSignVyOpsVaultExpiryBucket,
      within90Days: zSignVyOpsVaultExpiryBucket,
    }),
    risks: z.strictObject({
      playbookOpenRiskEnvelopes: z.number().int().nonnegative(),
      playbookFailFindings: z.number().int().nonnegative(),
      playbookWarnFindings: z.number().int().nonnegative(),
      kycPendingCount: z.number().int().nonnegative(),
      kycMismatchCount: z.number().int().nonnegative(),
      kycNeedsReviewCount: z.number().int().nonnegative(),
    }),
    truncated: z.boolean(),
  }),
  seal: z.strictObject({
    mode: z.enum(['self_signed', 'pkcs12', 'csc']),
    enabled: z.boolean(),
    expiryStatus: z.enum(['none', 'valid', 'expiring_soon', 'expired']),
    daysUntilExpiry: z.number().int().nonnegative().nullable(),
  }),
  scheduledSend: z.strictObject({
    totalScheduledCount: z.number().int().nonnegative(),
    dueNowCount: z.number().int().nonnegative(),
    missedCount: z.number().int().nonnegative(),
    failedOtherCount: z.number().int().nonnegative(),
    upcomingCount: z.number().int().nonnegative(),
    oldestMissedHours: z.number().int().nonnegative().nullable(),
    ageBuckets: z.strictObject({
      missed: z.number().int().nonnegative(),
      dueNow: z.number().int().nonnegative(),
      d0_7: z.number().int().nonnegative(),
      d8_14: z.number().int().nonnegative(),
      d15_30: z.number().int().nonnegative(),
      d31_plus: z.number().int().nonnegative(),
    }),
    truncated: z.boolean(),
  }),
  healthFlags: z.array(z.enum(SIGN_VY_OPS_VAULT_SEAL_HEALTH_FLAGS)).max(11),
  truncated: z.boolean(),
});
export type SignVyOpsVaultSealAndScheduledSendHealthPack = z.infer<
  typeof zSignVyOpsVaultSealAndScheduledSendHealthPack
>;

export const SIGN_VY_OPS_API_KEYS_TEMPLATES_MESSAGING_HEALTH_FLAGS = [
  'api_key_expired_not_revoked',
  'api_key_expiring_30d',
  'api_key_stale_unused_90d',
  'template_failed_inspect',
  'template_pending_inspect',
  'messaging_zns_enabled',
  'messaging_sms_enabled',
  'messaging_delivery_failed',
  'messaging_delivery_unknown',
] as const;
export type SignVyOpsApiKeysTemplatesMessagingHealthFlag =
  (typeof SIGN_VY_OPS_API_KEYS_TEMPLATES_MESSAGING_HEALTH_FLAGS)[number];

export const zSignVyOpsMessagingChannelStatusCounts = z.strictObject({
  queued: z.number().int().nonnegative(),
  claimed: z.number().int().nonnegative(),
  sent: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  unknown: z.number().int().nonnegative(),
});
export type SignVyOpsMessagingChannelStatusCounts = z.infer<
  typeof zSignVyOpsMessagingChannelStatusCounts
>;

export const zSignVyOpsMessagingChannelSummary = z.strictObject({
  totalCount: z.number().int().nonnegative(),
  statusCounts: zSignVyOpsMessagingChannelStatusCounts,
  totalCostVnd: zDecimalStr,
  spentCostVnd: zDecimalStr,
});
export type SignVyOpsMessagingChannelSummary = z.infer<
  typeof zSignVyOpsMessagingChannelSummary
>;

export const zSignVyOpsApiKeysTemplatesAndMessagingHealthPack = z.strictObject({
  kind: z.literal('api_keys_templates_and_messaging_health_pack'),
  apiKeys: z.strictObject({
    activeCount: z.number().int().nonnegative(),
    expiringWithin30dCount: z.number().int().nonnegative(),
    expiredNotRevokedCount: z.number().int().nonnegative(),
    staleUnused90dCount: z.number().int().nonnegative(),
    revokedCount: z.number().int().nonnegative(),
    draftScopeEnabledCount: z.number().int().nonnegative(),
    sendScopeEnabledCount: z.number().int().nonnegative(),
  }),
  templates: z.strictObject({
    activeCount: z.number().int().nonnegative(),
    draftCount: z.number().int().nonnegative(),
    archivedCount: z.number().int().nonnegative(),
    pendingInspectCount: z.number().int().nonnegative(),
    failedInspectCount: z.number().int().nonnegative(),
    directLinkEnabledCount: z.number().int().nonnegative(),
  }),
  templateCatalog: z.strictObject({
    totalCount: z.number().int().nonnegative(),
    enabledCount: z.number().int().nonnegative(),
    disabledCount: z.number().int().nonnegative(),
    missingCredentialCount: z.number().int().nonnegative(),
  }),
  messaging: z.strictObject({
    monthKey: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
    znsEnabled: z.boolean(),
    smsEnabled: z.boolean(),
    znsMonthlyCapVnd: zDecimalStr,
    smsMonthlyCap: z.number().int().nonnegative(),
    totalDeliveriesCount: z.number().int().nonnegative(),
    totalCostVnd: zDecimalStr,
    spentCostVnd: zDecimalStr,
    zns: zSignVyOpsMessagingChannelSummary,
    sms: zSignVyOpsMessagingChannelSummary,
  }),
  healthFlags: z.array(z.enum(SIGN_VY_OPS_API_KEYS_TEMPLATES_MESSAGING_HEALTH_FLAGS)).max(9),
  truncated: z.boolean(),
});
export type SignVyOpsApiKeysTemplatesAndMessagingHealthPack = z.infer<
  typeof zSignVyOpsApiKeysTemplatesAndMessagingHealthPack
>;

export const zSignVyOpsPackPayload = z.discriminatedUnion('kind', [
  zSignVyOpsRenewalExpiryPack,
  zSignVyOpsPostSealHandoffPack,
  zSignVyOpsStuckAndInstallmentsPack,
  zSignVyOpsObligationsAndMilestonesPack,
  zSignVyOpsBulkVelocityAndDepositHealthPack,
  zSignVyOpsDossierReadinessAndPlaybookPack,
  zSignVyOpsApprovalsRedlinesAndKycPack,
  zSignVyOpsCaWebhooksAndTurnaroundHealthPack,
  zSignVyOpsVaultSealAndScheduledSendHealthPack,
  zSignVyOpsApiKeysTemplatesAndMessagingHealthPack,
]);
export type SignVyOpsPackPayload = z.infer<typeof zSignVyOpsPackPayload>;

export const zSignVyOpsDispatchInput = z.strictObject({
  kind: zSignVyOpsDispatchKind,
  windowDays: z.union([z.literal(30), z.literal(90)]).optional(),
  horizonDays: z.number().int().min(1).max(SIGN_VY_OPS_HORIZON_MAX).default(SIGN_VY_OPS_HORIZON_DEFAULT),
  stageTasks: z.boolean().default(false),
  language: z.enum(['vi', 'en']).default('vi'),
  idempotencyKey: zSignVyOpsDispatchKey.optional(),
  expectedOwnerUserId: zId.nullable().optional(),
  taintedAiInput: z.boolean().default(false),
});
export type SignVyOpsDispatchInput = z.input<typeof zSignVyOpsDispatchInput>;

export const zSignVyOpsDispatchRpcInput = z
  .strictObject({
    kind: zSignVyOpsDispatchKind.optional(),
    taskText: z.string().max(SIGN_VY_OPS_TASK_MAX_CHARS).optional(),
    // Keep optional without defaults so natural-language routing preserves extracted window/horizon.
    windowDays: z.union([z.literal(30), z.literal(90)]).optional(),
    horizonDays: z.number().int().min(1).max(SIGN_VY_OPS_HORIZON_MAX).optional(),
    stageTasks: z.boolean().default(false),
    language: z.enum(['vi', 'en']).default('vi'),
    idempotencyKey: zSignVyOpsDispatchKey.optional(),
    expectedOwnerUserId: zId.nullable().optional(),
  })
  .refine((v) => v.idempotencyKey === undefined || v.kind !== undefined || (v.taskText?.trim().length ?? 0) > 0, {
    message: 'kind or taskText is required when idempotencyKey is supplied',
    path: ['kind'],
  });
export type SignVyOpsDispatchRpcInput = z.input<typeof zSignVyOpsDispatchRpcInput>;

export const zSignVyOpsDispatchResult = z.strictObject({
  kind: zSignVyOpsDispatchKind,
  asOf: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  pack: zSignVyOpsPackPayload,
  draftTasks: z.array(zSignVyOpsDraftTaskSpec).max(10),
  stagedTaskIds: z.array(zId).max(10),
  summaryVi: z.string().min(1).max(500),
  summaryEn: z.string().min(1).max(500),
  rationale: z.string().max(260).nullable(),
  ai: z.enum(SIGN_VY_OPS_AI_STATES),
  fallback: z.boolean(),
  tainted: z.boolean(),
  requiresHumanApproval: z.literal(true),
  autoSent: z.literal(0),
  autoSigned: z.literal(0),
  tokensMinted: z.literal(0),
});
export type SignVyOpsDispatchResult = z.infer<typeof zSignVyOpsDispatchResult>;
