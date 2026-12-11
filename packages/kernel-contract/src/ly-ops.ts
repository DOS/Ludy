// SPDX-License-Identifier: AGPL-3.0-only
// Shared contract for Wave 67b: Interactive Finance Coworker (Ly) Operations Drawer,
// SSE Tool-Trace Chips, and Human-Approved Confirmation Action Cards (#7934).
import { z } from 'zod';
import { zId } from './schemas.ts';

export const LY_OPS_MAX_TOOL_STEPS = 4;
export const LY_OPS_TURN_TIMEOUT_MS = 45_000;
export const LY_OPS_TOOL_TIMEOUT_MS = 8_000;
export const LY_OPS_MESSAGE_MAX_CHARS = 600;
export const LY_OPS_MAX_ACTION_CARDS = 3;

export const LY_OPS_TOOL_NAMES = [
  'ly_finance_overview',
  'ly_receivables_aging',
  'ly_payables_open',
  'ly_cash_forecast',
  'ly_vat_position',
  'ly_month_close',
  'ly_expense_variance',
  'ly_unusual_entries',
] as const;

export type LyOpsToolName = (typeof LY_OPS_TOOL_NAMES)[number];
export const zLyOpsToolName = z.enum(LY_OPS_TOOL_NAMES);

export const LY_OPS_TRACE_STATUSES = ['running', 'done', 'denied', 'truncated', 'error'] as const;
export type LyOpsTraceStatus = (typeof LY_OPS_TRACE_STATUSES)[number];
export const zLyOpsTraceStatus = z.enum(LY_OPS_TRACE_STATUSES);

export const LY_OPS_ACTION_KINDS = [
  'prepare_supplier_payment',
  'draft_payment_reminder',
  'draft_journal_voucher',
] as const;
export type LyOpsActionKind = (typeof LY_OPS_ACTION_KINDS)[number];
export const zLyOpsActionKind = z.enum(LY_OPS_ACTION_KINDS);

export const LY_OPS_FALLBACK_REASONS = [
  'AI_OFF',
  'KILL_SWITCH_ON',
  'AI_BUDGET_EXHAUSTED',
  'AI_NOT_CONFIGURED',
] as const;
export type LyOpsFallbackReason = (typeof LY_OPS_FALLBACK_REASONS)[number];
export const zLyOpsFallbackReason = z.enum(LY_OPS_FALLBACK_REASONS);

export const zLyOpsLanguage = z.enum(['vi', 'en']);
export type LyOpsLanguage = z.infer<typeof zLyOpsLanguage>;

export const zLyOpsStreamRequest = z.strictObject({
  message: z.string().trim().min(1).max(LY_OPS_MESSAGE_MAX_CHARS),
  legalEntityId: zId.optional(),
  language: zLyOpsLanguage.default('vi'),
});
export type LyOpsStreamRequest = z.infer<typeof zLyOpsStreamRequest>;

export const zLyConfirmationActionCard = z.object({
  id: z.string().min(1).max(120),
  kind: zLyOpsActionKind,
  title: z.string().min(1).max(200),
  reason: z.string().min(1).max(300),
  partyId: zId.optional(),
  partyName: z.string().min(1).max(200).optional(),
  purchaseDocumentId: zId.optional(),
  invoiceRef: z.string().min(1).max(120).optional(),
  amount: z.string().regex(/^-?\d+(?:\.\d+)?$/).optional(),
  currency: z.string().min(1).max(10).optional(),
  overdueCount: z.number().int().min(0).optional(),
  oldestOverdueDays: z.number().int().min(0).optional(),
  month: z.string().regex(/^\d{4}-\d{2}$/).optional(),
  canExecute: z.boolean(),
  roleRestricted: z.boolean().optional(),
});
export type LyConfirmationActionCard = z.infer<typeof zLyConfirmationActionCard>;

export const zLyOpsToolTraceEvent = z.object({
  type: z.literal('tool_trace'),
  step: z.number().int().min(1).max(LY_OPS_MAX_TOOL_STEPS),
  tool: zLyOpsToolName,
  status: zLyOpsTraceStatus,
  periodLabel: z.string().max(40).optional(),
  rowCount: z.number().int().min(0).optional(),
  durationMs: z.number().int().min(0).optional(),
});

export const zLyOpsTextDeltaEvent = z.object({
  type: z.literal('text_delta'),
  delta: z.string(),
});

export const zLyOpsActionCardEvent = z.object({
  type: z.literal('action_card'),
  card: zLyConfirmationActionCard,
});

export const zLyOpsDoneEvent = z.object({
  type: z.literal('done'),
  stepsUsed: z.number().int().min(0).max(LY_OPS_MAX_TOOL_STEPS),
  privacyShield: z.object({
    maskedCount: z.number().int().min(0),
  }),
  mode: z.enum(['ai', 'deterministic_fallback']),
  fallbackReason: zLyOpsFallbackReason.optional(),
});

export const zLyOpsErrorEvent = z.object({
  type: z.literal('error'),
  code: z.string().min(1).max(80),
});

export const zLyOpsSseEvent = z.discriminatedUnion('type', [
  zLyOpsToolTraceEvent,
  zLyOpsTextDeltaEvent,
  zLyOpsActionCardEvent,
  zLyOpsDoneEvent,
  zLyOpsErrorEvent,
]);
export type LyOpsSseEvent = z.infer<typeof zLyOpsSseEvent>;

// Wave 68a (#8065): Natural-Language Ly Action Drafts with Pre-Filled Navigation & Proposal Cards.
// Closed intent catalog; Ly never executes writes, only returns a validated draft for human review.
export const LY_ACTION_INTENT_VALUES = [
  'prefill_cash_voucher',
  'prefill_payment_reminder',
  'open_vat_report',
  'open_month_end_hub',
  'open_expense_budgets',
  'open_intake_dropzone',
] as const;

export type LyActionIntentContract = (typeof LY_ACTION_INTENT_VALUES)[number];
export const zLyActionIntent = z.enum(LY_ACTION_INTENT_VALUES);

export const LY_ACTION_TARGET_PATH_VALUES = [
  '/vouchers',
  '/payment-reminders',
  '/vat',
  '/accounting/month-end',
  '/budgets',
  '/intake',
] as const;

export type LyActionTargetPathContract = (typeof LY_ACTION_TARGET_PATH_VALUES)[number];
export const zLyActionTargetPath = z.enum(LY_ACTION_TARGET_PATH_VALUES);

export const zLyActionVoucherType = z.enum(['cash_receipt', 'cash_payment', 'bank_credit', 'bank_debit']);
export type LyActionVoucherTypeContract = z.infer<typeof zLyActionVoucherType>;

export const zLyActionDraftPrefill = z.object({
  voucherType: zLyActionVoucherType.optional(),
  amount: z.string().regex(/^[1-9]\d{0,14}$/).optional(),
  currency: z.string().min(1).max(10).optional(),
  memo: z.string().min(1).max(200).optional(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  partyQuery: z.string().min(1).max(120).optional(),
  partyId: zId.optional(),
  partyName: z.string().min(1).max(200).optional(),
  period: z.string().regex(/^\d{4}-(?:0[1-9]|1[0-2]|Q[1-4])$/).optional(),
  month: z.string().regex(/^\d{4}-(?:0[1-9]|1[0-2])$/).optional(),
});
export type LyActionDraftPrefillContract = z.infer<typeof zLyActionDraftPrefill>;

export const zLyActionDraft = z.object({
  intent: zLyActionIntent,
  targetPath: zLyActionTargetPath,
  prefill: zLyActionDraftPrefill,
  summaryVi: z.string().min(1).max(240),
  summaryEn: z.string().min(1).max(240),
  confidence: z.enum(['high', 'medium']),
  source: z.enum(['deterministic', 'ai']),
});
export type LyActionDraftContract = z.infer<typeof zLyActionDraft>;

export const zLyActionDraftAiStatus = z.enum(['not_needed', 'ok', 'off', 'budget_exceeded', 'failed']);
export type LyActionDraftAiStatusContract = z.infer<typeof zLyActionDraftAiStatus>;

export const zLyActionDraftInput = z.object({
  prompt: z.string().trim().min(1).max(LY_OPS_MESSAGE_MAX_CHARS),
  language: zLyOpsLanguage.default('vi'),
  legalEntityId: zId.optional(),
  /** When true, skips Tier 2 AI fallback (used when client knows AI is off). */
  deterministicOnly: z.boolean().optional(),
});
export type LyActionDraftInput = z.infer<typeof zLyActionDraftInput>;

export const zLyActionDraftOutput = z.object({
  draft: zLyActionDraft.nullable(),
  aiStatus: zLyActionDraftAiStatus,
});
export type LyActionDraftOutput = z.infer<typeof zLyActionDraftOutput>;
