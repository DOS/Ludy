// SPDX-License-Identifier: AGPL-3.0-only
// Wave 34D Slice 3 (Refs #10721): Contract for metered @Vy Wiki Freshness Auditor & Client FAQ / SOP Drafter.
// Strictly read-only, proposal-only audit over shared ('org') wiki pages and Onboarding SOP Packs (ADR-0037).
// Never auto-publishes or overwrites active SOPs; explicit human confirmation creates a new draft via notes.create.
import { z } from 'zod';
import { zId } from './schemas.ts';

export const NOTE_WIKI_SOP_AUDIT_PAGES_MAX = 40;
export const NOTE_WIKI_SOP_AUDIT_PACKS_MAX = 20;
export const NOTE_WIKI_SOP_AUDIT_ASSIGNMENTS_MAX = 500;
export const NOTE_WIKI_SOP_AUDIT_EXCERPT_MAX = 320;
export const NOTE_WIKI_SOP_AUDIT_FINDINGS_MAX = 20;
export const NOTE_WIKI_SOP_AUDIT_DRAFTS_MAX = 6;
export const NOTE_WIKI_SOP_AUDIT_DRAFT_BODY_MAX = 4000;
export const NOTE_WIKI_SOP_AUDIT_STALE_DAYS = 90;

export const NOTE_WIKI_SOP_AUDIT_FINDING_KINDS = [
  'stale_page',
  'overdue_sop_review',
  'unverified_sop',
  'onboarding_ack_gap',
  'orphan_page',
  'missing_client_faq',
] as const;
export type NoteWikiSopAuditFindingKind = (typeof NOTE_WIKI_SOP_AUDIT_FINDING_KINDS)[number];

export const NOTE_WIKI_SOP_AUDIT_SEVERITIES = ['high', 'medium', 'low'] as const;
export type NoteWikiSopAuditSeverity = (typeof NOTE_WIKI_SOP_AUDIT_SEVERITIES)[number];

export const NOTE_WIKI_SOP_AUDIT_DRAFT_KINDS = [
  'client_faq',
  'sop_refresh',
  'onboarding_sop',
] as const;
export type NoteWikiSopAuditDraftKind = (typeof NOTE_WIKI_SOP_AUDIT_DRAFT_KINDS)[number];

export const NOTE_WIKI_SOP_AUDIT_STATES = [
  'used',
  'off',
  'paused',
  'budget',
  'busy',
  'forbidden',
  'empty',
  'unavailable',
] as const;
export type NoteWikiSopAuditState = (typeof NOTE_WIKI_SOP_AUDIT_STATES)[number];

export const zNoteWikiSopAuditInput = z.strictObject({
  notebookId: zId.optional(),
  language: z.enum(['vi', 'en']).default('vi'),
});
export type NoteWikiSopAuditInput = z.infer<typeof zNoteWikiSopAuditInput>;

export const zNoteWikiSopAuditFinding = z.strictObject({
  kind: z.enum(NOTE_WIKI_SOP_AUDIT_FINDING_KINDS),
  severity: z.enum(NOTE_WIKI_SOP_AUDIT_SEVERITIES),
  noteId: zId.nullable(),
  packId: zId.nullable(),
  title: z.string().min(1).max(200),
  reason: z.string().min(1).max(400),
  actionHint: z.string().min(1).max(300),
});
export type NoteWikiSopAuditFinding = z.infer<typeof zNoteWikiSopAuditFinding>;

export const zNoteWikiSopAuditDraft = z.strictObject({
  kind: z.enum(NOTE_WIKI_SOP_AUDIT_DRAFT_KINDS),
  targetDocKind: z.enum(['note', 'sop']),
  sourceNoteId: zId.nullable(),
  title: z.string().min(1).max(200),
  markdown: z.string().min(1).max(NOTE_WIKI_SOP_AUDIT_DRAFT_BODY_MAX),
  tags: z.array(z.string().min(1).max(40)).max(8),
  rationale: z.string().min(1).max(400),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
});
export type NoteWikiSopAuditDraft = z.infer<typeof zNoteWikiSopAuditDraft>;

export const zNoteWikiSopAuditCounts = z.strictObject({
  scannedPages: z.number().int().min(0),
  sopCount: z.number().int().min(0),
  stalePages: z.number().int().min(0),
  overdueSopReviews: z.number().int().min(0),
  unverifiedSops: z.number().int().min(0),
  orphanPages: z.number().int().min(0),
  activeOnboardingPacks: z.number().int().min(0),
  onboardingPendingAcks: z.number().int().min(0),
  onboardingOutdatedAcks: z.number().int().min(0),
  onboardingOverdueAssignees: z.number().int().min(0),
});
export type NoteWikiSopAuditCounts = z.infer<typeof zNoteWikiSopAuditCounts>;

export const zNoteWikiSopAuditResult = z.strictObject({
  asOfDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  notebookId: zId.nullable(),
  notebookName: z.string().nullable(),
  language: z.enum(['vi', 'en']),
  aiState: z.enum(NOTE_WIKI_SOP_AUDIT_STATES),
  source: z.enum(['ai', 'deterministic']),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
  freshnessScore: z.number().int().min(0).max(100),
  summary: z.string().min(1).max(600),
  counts: zNoteWikiSopAuditCounts,
  findings: z.array(zNoteWikiSopAuditFinding).max(NOTE_WIKI_SOP_AUDIT_FINDINGS_MAX),
  drafts: z.array(zNoteWikiSopAuditDraft).max(NOTE_WIKI_SOP_AUDIT_DRAFTS_MAX),
  truncated: z.boolean(),
});
export type NoteWikiSopAuditResult = z.infer<typeof zNoteWikiSopAuditResult>;
