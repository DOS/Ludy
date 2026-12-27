// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 44B Slice 3 (#13100): Metered click-only @Vy (gm) Drawing Revision
// Checklist & Outdated/Unapproved IFC Advisor contract schemas.
// Strictly read-only & human-in-the-loop: zero automatic mutations to drawings,
// revisions, IFC approvals, or client portal visibility. Bounded scan/prompt caps,
// deterministic server-computed verdict & discipline readiness coverage, tainted=true,
// and humanApprovalRequired=true on both top-level results and recommendations.
import { z } from 'zod';
import {
  PROJECT_DRAWING_NUMBER_MAX,
  PROJECT_DRAWING_REVISION_CODE_MAX,
  zProjectDrawingDiscipline,
} from './projects-drawings.ts';
import { zId, zLocalDate } from './schemas.ts';

export const PROJECT_DRAWING_ADVISOR_SCAN_MAX = 200;
export const PROJECT_DRAWING_ADVISOR_PROMPT_DRAWINGS_CAP = 40;
export const PROJECT_DRAWING_ADVISOR_FINDINGS_MAX = 20;
export const PROJECT_DRAWING_ADVISOR_RECOMMENDATIONS_MAX = 10;
export const PROJECT_DRAWING_ADVISOR_HIGHLIGHTS_MAX = 6;
export const PROJECT_DRAWING_ADVISOR_STALE_PENDING_DAYS = 7;
export const PROJECT_DRAWING_ADVISOR_CHURN_SUPERSEDED_MIN = 3;

export const PROJECT_DRAWING_ADVISOR_VERDICTS = ['ready', 'attention', 'critical'] as const;
export type ProjectDrawingAdvisorVerdict = (typeof PROJECT_DRAWING_ADVISOR_VERDICTS)[number];
export const zProjectDrawingAdvisorVerdict = z.enum(PROJECT_DRAWING_ADVISOR_VERDICTS);

export const PROJECT_DRAWING_ADVISOR_MODES = ['ai', 'deterministic_fallback'] as const;
export type ProjectDrawingAdvisorMode = (typeof PROJECT_DRAWING_ADVISOR_MODES)[number];
export const zProjectDrawingAdvisorMode = z.enum(PROJECT_DRAWING_ADVISOR_MODES);

export const PROJECT_DRAWING_ADVISOR_SEVERITIES = ['critical', 'warn', 'info'] as const;
export type ProjectDrawingAdvisorSeverity = (typeof PROJECT_DRAWING_ADVISOR_SEVERITIES)[number];
export const zProjectDrawingAdvisorSeverity = z.enum(PROJECT_DRAWING_ADVISOR_SEVERITIES);

export const PROJECT_DRAWING_ADVISOR_PRIORITIES = ['high', 'medium', 'low'] as const;
export type ProjectDrawingAdvisorPriority = (typeof PROJECT_DRAWING_ADVISOR_PRIORITIES)[number];
export const zProjectDrawingAdvisorPriority = z.enum(PROJECT_DRAWING_ADVISOR_PRIORITIES);

export const PROJECT_DRAWING_ADVISOR_ISSUE_CATEGORIES = [
  'portal_visible_missing_ifc',
  'missing_ifc',
  'pending_review_revision',
  'stale_draft_revision',
  'high_revision_churn',
  'discipline_incomplete_ifc',
] as const;
export type ProjectDrawingAdvisorIssueCategory =
  (typeof PROJECT_DRAWING_ADVISOR_ISSUE_CATEGORIES)[number];
export const zProjectDrawingAdvisorIssueCategory = z.enum(
  PROJECT_DRAWING_ADVISOR_ISSUE_CATEGORIES,
);

export const PROJECT_DRAWING_ADVISOR_FALLBACK_REASONS = [
  'ai_off',
  'ai_paused',
  'budget_exhausted',
  'provider_unavailable',
  'provider_refused',
  'busy',
] as const;
export type ProjectDrawingAdvisorFallbackReason =
  (typeof PROJECT_DRAWING_ADVISOR_FALLBACK_REASONS)[number];
export const zProjectDrawingAdvisorFallbackReason = z.enum(
  PROJECT_DRAWING_ADVISOR_FALLBACK_REASONS,
);

export const PROJECT_DRAWING_ADVISOR_AI_STATES = [
  'used',
  ...PROJECT_DRAWING_ADVISOR_FALLBACK_REASONS,
] as const;
export type ProjectDrawingAdvisorAiState = (typeof PROJECT_DRAWING_ADVISOR_AI_STATES)[number];
export const zProjectDrawingAdvisorAiState = z.enum(PROJECT_DRAWING_ADVISOR_AI_STATES);

export const zProjectDrawingAdvisorAnalyzeInput = z.strictObject({
  projectId: zId,
  drawingId: zId.optional(),
  locale: z.enum(['vi', 'en']).optional(),
});
export type ProjectDrawingAdvisorAnalyzeInput = z.input<typeof zProjectDrawingAdvisorAnalyzeInput>;

export const zProjectDrawingAdvisorDisciplineCoverage = z.strictObject({
  discipline: zProjectDrawingDiscipline,
  activeDrawings: z.number().int().nonnegative(),
  withCurrentIfc: z.number().int().nonnegative(),
  missingIfc: z.number().int().nonnegative(),
  pendingRevisions: z.number().int().nonnegative(),
  portalVisibleMissingIfc: z.number().int().nonnegative(),
});
export type ProjectDrawingAdvisorDisciplineCoverage = z.infer<
  typeof zProjectDrawingAdvisorDisciplineCoverage
>;

export const zProjectDrawingAdvisorStats = z.strictObject({
  totalDrawings: z.number().int().nonnegative(),
  activeDrawings: z.number().int().nonnegative(),
  archivedDrawings: z.number().int().nonnegative(),
  withCurrentIfc: z.number().int().nonnegative(),
  missingIfc: z.number().int().nonnegative(),
  portalVisibleCount: z.number().int().nonnegative(),
  portalVisibleMissingIfc: z.number().int().nonnegative(),
  pendingDraftRevisions: z.number().int().nonnegative(),
  pendingInReviewRevisions: z.number().int().nonnegative(),
  stalePendingRevisions: z.number().int().nonnegative(),
  highChurnDrawings: z.number().int().nonnegative(),
  disciplinesTotal: z.number().int().nonnegative(),
  disciplinesFullyReady: z.number().int().nonnegative(),
  criticalCount: z.number().int().nonnegative(),
  warnCount: z.number().int().nonnegative(),
  infoCount: z.number().int().nonnegative(),
});
export type ProjectDrawingAdvisorStats = z.infer<typeof zProjectDrawingAdvisorStats>;

export const zProjectDrawingAdvisorFinding = z.strictObject({
  id: z.string().min(1).max(64),
  severity: zProjectDrawingAdvisorSeverity,
  category: zProjectDrawingAdvisorIssueCategory,
  drawingId: zId.nullable(),
  drawingNumber: z.string().min(1).max(PROJECT_DRAWING_NUMBER_MAX).nullable(),
  revisionId: zId.nullable(),
  revisionCode: z.string().min(1).max(PROJECT_DRAWING_REVISION_CODE_MAX).nullable(),
  discipline: zProjectDrawingDiscipline.nullable(),
  title: z.string().min(1).max(200),
  detail: z.string().min(1).max(500),
});
export type ProjectDrawingAdvisorFinding = z.infer<typeof zProjectDrawingAdvisorFinding>;

export const zProjectDrawingAdvisorRecommendation = z.strictObject({
  id: z.string().min(1).max(64),
  priority: zProjectDrawingAdvisorPriority,
  drawingId: zId,
  drawingNumber: z.string().min(1).max(PROJECT_DRAWING_NUMBER_MAX),
  discipline: zProjectDrawingDiscipline,
  title: z.string().min(1).max(200),
  actionHint: z.string().min(1).max(400),
  rationale: z.string().min(1).max(260),
  categories: z.array(zProjectDrawingAdvisorIssueCategory).min(1).max(6),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
});
export type ProjectDrawingAdvisorRecommendation = z.infer<
  typeof zProjectDrawingAdvisorRecommendation
>;

export const zProjectDrawingAdvisorResult = z.strictObject({
  projectId: zId,
  projectName: z.string().max(200),
  drawingId: zId.nullable(),
  asOfDate: zLocalDate,
  locale: z.enum(['vi', 'en']),
  mode: zProjectDrawingAdvisorMode,
  aiState: zProjectDrawingAdvisorAiState,
  fallbackReason: zProjectDrawingAdvisorFallbackReason.optional(),
  agent: z.literal('gm'),
  operation: z.literal('projects.drawing_advisor'),
  verdict: zProjectDrawingAdvisorVerdict,
  summary: z.string().min(1).max(600),
  stats: zProjectDrawingAdvisorStats,
  disciplineCoverage: z.array(zProjectDrawingAdvisorDisciplineCoverage),
  highlights: z.array(z.string().min(1).max(260)).max(PROJECT_DRAWING_ADVISOR_HIGHLIGHTS_MAX),
  findings: z.array(zProjectDrawingAdvisorFinding).max(PROJECT_DRAWING_ADVISOR_FINDINGS_MAX),
  checklistDraft: z.string().min(1).max(1600),
  recommendations: z
    .array(zProjectDrawingAdvisorRecommendation)
    .max(PROJECT_DRAWING_ADVISOR_RECOMMENDATIONS_MAX),
  verifiedCategories: z.array(zProjectDrawingAdvisorIssueCategory),
  notice: z.string().max(360).nullable(),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
});
export type ProjectDrawingAdvisorResult = z.infer<typeof zProjectDrawingAdvisorResult>;
