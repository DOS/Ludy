// SPDX-License-Identifier: AGPL-3.0-only
// Wave 34A Slice 3 (#10710): Contract schemas for metered @Vy eSign Handoff drafting:
//   - addendum_clauses: legal addendum clauses grounded in Change Order commercial deltas
//   - handover_clauses: client-safe handover acceptance summary & defect/warranty terms
//   - unsigned_followup: copy-only reminder message for pending (sent/in_progress) eSign envelopes
// Strictly read-only, draft-only, tainted: true, humanApprovalRequired: true.
import { z } from 'zod';
import { zId } from './schemas.ts';

export const PROJECT_ESIGN_HANDOFF_DRAFT_MODES = [
  'addendum_clauses',
  'handover_clauses',
  'unsigned_followup',
] as const;

export const PROJECT_ESIGN_HANDOFF_AI_STATES = [
  'used',
  'off',
  'paused',
  'forbidden',
  'budget',
  'busy',
  'refused',
  'empty',
  'failed',
] as const;

export const PROJECT_ESIGN_HANDOFF_FALLBACK_REASONS = [
  'ai_off',
  'paused',
  'forbidden',
  'budget_exceeded',
  'busy',
  'leak_refused',
  'empty',
  'unavailable',
] as const;

export const PROJECT_ESIGN_HANDOFF_CLAUSE_MAX = 450;
export const PROJECT_ESIGN_HANDOFF_CLAUSES_MAX = 6;
export const PROJECT_ESIGN_HANDOFF_SUMMARY_MAX = 1000;
export const PROJECT_ESIGN_HANDOFF_SUBJECT_MAX = 180;
export const PROJECT_ESIGN_HANDOFF_BODY_MAX = 2000;
export const PROJECT_ESIGN_HANDOFF_NOTES_MAX = 1000;

export const zProjectEsignHandoffDraftMode = z.enum(PROJECT_ESIGN_HANDOFF_DRAFT_MODES);
export const zProjectEsignHandoffAiState = z.enum(PROJECT_ESIGN_HANDOFF_AI_STATES);
export const zProjectEsignHandoffFallbackReason = z.enum(PROJECT_ESIGN_HANDOFF_FALLBACK_REASONS);

export const zProjectEsignHandoffVyDraftInput = z
  .strictObject({
    projectId: zId,
    mode: zProjectEsignHandoffDraftMode,
    changeOrderId: zId.optional(),
    packId: zId.optional(),
    envelopeId: zId.optional(),
    existingNotes: z.string().trim().max(PROJECT_ESIGN_HANDOFF_NOTES_MAX).optional(),
    locale: z.enum(['vi', 'en']).optional(),
  })
  .superRefine((val, ctx) => {
    if (val.mode === 'addendum_clauses' && !val.changeOrderId) {
      ctx.addIssue({
        code: 'custom',
        path: ['changeOrderId'],
        message: 'changeOrderId is required for addendum_clauses',
      });
    }
    if (val.mode === 'handover_clauses' && !val.packId) {
      ctx.addIssue({
        code: 'custom',
        path: ['packId'],
        message: 'packId is required for handover_clauses',
      });
    }
    if (
      val.mode === 'unsigned_followup' &&
      !val.changeOrderId &&
      !val.packId &&
      !val.envelopeId
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['envelopeId'],
        message: 'changeOrderId, packId, or envelopeId is required for unsigned_followup',
      });
    }
  });

export const zProjectEsignHandoffFollowupStats = z.object({
  envelopeStatus: z.enum(['sent', 'in_progress']),
  daysWaiting: z.number().int().min(0),
  pendingSignerCount: z.number().int().min(0),
  signedCount: z.number().int().min(0),
  totalSigners: z.number().int().min(0),
  expiresOn: z.string().nullable(),
});

export const zProjectEsignHandoffVyDraftResult = z.object({
  projectId: zId,
  mode: zProjectEsignHandoffDraftMode,
  locale: z.enum(['vi', 'en']),
  clauses: z
    .array(z.string().min(1).max(PROJECT_ESIGN_HANDOFF_CLAUSE_MAX))
    .max(PROJECT_ESIGN_HANDOFF_CLAUSES_MAX),
  summary: z.string().max(PROJECT_ESIGN_HANDOFF_SUMMARY_MAX).nullable(),
  subject: z.string().max(PROJECT_ESIGN_HANDOFF_SUBJECT_MAX).nullable(),
  body: z.string().max(PROJECT_ESIGN_HANDOFF_BODY_MAX).nullable(),
  followupStats: zProjectEsignHandoffFollowupStats.nullable(),
  source: z.enum(['ai', 'deterministic']),
  aiState: zProjectEsignHandoffAiState,
  fallbackReason: zProjectEsignHandoffFallbackReason.optional(),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
});

export type ProjectEsignHandoffDraftMode = z.infer<typeof zProjectEsignHandoffDraftMode>;
export type ProjectEsignHandoffAiState = z.infer<typeof zProjectEsignHandoffAiState>;
export type ProjectEsignHandoffFallbackReason = z.infer<typeof zProjectEsignHandoffFallbackReason>;
export type ProjectEsignHandoffFollowupStats = z.infer<typeof zProjectEsignHandoffFollowupStats>;
export type ProjectEsignHandoffVyDraftInput = z.infer<typeof zProjectEsignHandoffVyDraftInput>;
export type ProjectEsignHandoffVyDraftResult = z.infer<typeof zProjectEsignHandoffVyDraftResult>;
