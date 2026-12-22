// SPDX-License-Identifier: AGPL-3.0-only
// Wave 36D Slice 3 (#11628): Metered @Vy Import Cleanup & Smart Column/Status Mapping
// Assistant contract schemas. Zero DB writes, strictly read-only/proposal-only (tainted: true,
// humanApprovalRequired: true), strictly closed-enum column & status outputs, bounded PII-free
// inputs (<= 30 headers, <= 5 sanitized sample rows, <= 30 distinct status labels).
import { z } from 'zod';

export const PROJECT_IMPORT_ASSIST_HEADERS_MAX = 30;
export const PROJECT_IMPORT_ASSIST_HEADER_CHARS_MAX = 100;
export const PROJECT_IMPORT_ASSIST_SAMPLE_ROWS_MAX = 5;
export const PROJECT_IMPORT_ASSIST_CELL_CHARS_MAX = 160;
export const PROJECT_IMPORT_ASSIST_STATUSES_MAX = 30;
export const PROJECT_IMPORT_ASSIST_STATUS_CHARS_MAX = 80;
export const PROJECT_IMPORT_ASSIST_CLEANUP_NOTES_MAX = 8;
export const PROJECT_IMPORT_ASSIST_NOTE_CHARS_MAX = 240;
export const PROJECT_IMPORT_ASSIST_REASON_CHARS_MAX = 180;
export const PROJECT_IMPORT_ASSIST_SUMMARY_MAX = 360;

export const PROJECT_IMPORT_ASSIST_FORMATS = [
  'trello_json',
  'asana_csv',
  'asana_json',
  'csv',
  'tsv',
  'xlsx',
  'paste',
  'unknown',
] as const;
export type ProjectImportAssistFormat = (typeof PROJECT_IMPORT_ASSIST_FORMATS)[number];
export const zProjectImportAssistFormat = z.enum(PROJECT_IMPORT_ASSIST_FORMATS);

export const PROJECT_IMPORT_ASSIST_FIELDS = [
  'title',
  'description',
  'status',
  'priority',
  'due_date',
  'assignee',
  'labels',
  'checklist',
  'section',
  'ignore',
] as const;
export type ProjectImportAssistField = (typeof PROJECT_IMPORT_ASSIST_FIELDS)[number];
export const zProjectImportAssistField = z.enum(PROJECT_IMPORT_ASSIST_FIELDS);

export const PROJECT_IMPORT_ASSIST_STATUSES = [
  'todo',
  'in_progress',
  'in_review',
  'done',
] as const;
export type ProjectImportAssistStatus = (typeof PROJECT_IMPORT_ASSIST_STATUSES)[number];
export const zProjectImportAssistStatus = z.enum(PROJECT_IMPORT_ASSIST_STATUSES);

export const PROJECT_IMPORT_ASSIST_CONFIDENCES = ['high', 'medium', 'low'] as const;
export type ProjectImportAssistConfidence = (typeof PROJECT_IMPORT_ASSIST_CONFIDENCES)[number];
export const zProjectImportAssistConfidence = z.enum(PROJECT_IMPORT_ASSIST_CONFIDENCES);

export const PROJECT_IMPORT_ASSIST_NOTE_KINDS = [
  'duplicate_titles',
  'overdue_tasks',
  'missing_title_column',
  'unmapped_columns',
  'unmapped_statuses',
  'pii_redacted',
  'general_cleanup',
] as const;
export type ProjectImportAssistNoteKind = (typeof PROJECT_IMPORT_ASSIST_NOTE_KINDS)[number];
export const zProjectImportAssistNoteKind = z.enum(PROJECT_IMPORT_ASSIST_NOTE_KINDS);

export const PROJECT_IMPORT_ASSIST_NOTE_SEVERITIES = ['warn', 'info'] as const;
export type ProjectImportAssistNoteSeverity =
  (typeof PROJECT_IMPORT_ASSIST_NOTE_SEVERITIES)[number];
export const zProjectImportAssistNoteSeverity = z.enum(PROJECT_IMPORT_ASSIST_NOTE_SEVERITIES);

export const PROJECT_IMPORT_ASSIST_AI_STATES = [
  'used',
  'off',
  'paused',
  'forbidden',
  'budget',
  'busy',
  'refused',
  'unavailable',
] as const;
export type ProjectImportAssistAiState = (typeof PROJECT_IMPORT_ASSIST_AI_STATES)[number];
export const zProjectImportAssistAiState = z.enum(PROJECT_IMPORT_ASSIST_AI_STATES);

export const PROJECT_IMPORT_ASSIST_FALLBACK_REASONS = [
  'off',
  'paused',
  'forbidden',
  'budget',
  'busy',
  'refused',
  'unavailable',
] as const;
export type ProjectImportAssistFallbackReason =
  (typeof PROJECT_IMPORT_ASSIST_FALLBACK_REASONS)[number];
export const zProjectImportAssistFallbackReason = z.enum(
  PROJECT_IMPORT_ASSIST_FALLBACK_REASONS,
);

export const zProjectImportAssistInput = z.object({
  format: zProjectImportAssistFormat.optional(),
  locale: z.enum(['vi', 'en']).optional(),
  headers: z
    .array(z.string().max(PROJECT_IMPORT_ASSIST_HEADER_CHARS_MAX))
    .min(1)
    .max(PROJECT_IMPORT_ASSIST_HEADERS_MAX),
  sampleRows: z
    .array(
      z
        .array(z.string().max(PROJECT_IMPORT_ASSIST_CELL_CHARS_MAX))
        .max(PROJECT_IMPORT_ASSIST_HEADERS_MAX),
    )
    .max(PROJECT_IMPORT_ASSIST_SAMPLE_ROWS_MAX)
    .optional(),
  distinctStatuses: z
    .array(z.string().max(PROJECT_IMPORT_ASSIST_STATUS_CHARS_MAX))
    .max(PROJECT_IMPORT_ASSIST_STATUSES_MAX)
    .optional(),
  duplicateCount: z.number().int().min(0).max(100_000).optional(),
  overdueCount: z.number().int().min(0).max(100_000).optional(),
  totalRowCount: z.number().int().min(0).max(100_000).optional(),
});
export type ProjectImportAssistInput = z.infer<typeof zProjectImportAssistInput>;

export const zProjectImportAssistColumnSuggestion = z.object({
  header: z.string(),
  field: zProjectImportAssistField,
  confidence: zProjectImportAssistConfidence,
  reason: z.string(),
});
export type ProjectImportAssistColumnSuggestion = z.infer<
  typeof zProjectImportAssistColumnSuggestion
>;

export const zProjectImportAssistStatusSuggestion = z.object({
  rawStatus: z.string(),
  targetStatus: zProjectImportAssistStatus,
  confidence: zProjectImportAssistConfidence,
  reason: z.string(),
});
export type ProjectImportAssistStatusSuggestion = z.infer<
  typeof zProjectImportAssistStatusSuggestion
>;

export const zProjectImportAssistCleanupNote = z.object({
  kind: zProjectImportAssistNoteKind,
  severity: zProjectImportAssistNoteSeverity,
  message: z.string(),
});
export type ProjectImportAssistCleanupNote = z.infer<typeof zProjectImportAssistCleanupNote>;

export const zProjectImportAssistResult = z.object({
  agent: z.literal('gm'),
  operation: z.literal('projects.import_assist'),
  locale: z.enum(['vi', 'en']),
  format: zProjectImportAssistFormat,
  columnMappings: z.array(zProjectImportAssistColumnSuggestion),
  statusMappings: z.array(zProjectImportAssistStatusSuggestion),
  summary: z.string(),
  cleanupNotes: z.array(zProjectImportAssistCleanupNote),
  piiRedactedCount: z.number().int().nonnegative(),
  source: z.enum(['ai', 'deterministic']),
  aiState: zProjectImportAssistAiState,
  fallbackReason: zProjectImportAssistFallbackReason.optional(),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
});
export type ProjectImportAssistResult = z.infer<typeof zProjectImportAssistResult>;
