// SPDX-License-Identifier: AGPL-3.0-only
// Wave 36D Slice 2 (#11627): Mobile-First Voice-to-Task Capture with Deterministic VI/EN Parser
// and Metered @Vy Structuring contract schemas.
import { z } from 'zod';
import { zProjectTaskPriority } from './projects.ts';
import { zId, zLocalDate } from './schemas.ts';

export const PROJECT_VOICE_CAPTURE_TRANSCRIPT_MAX = 2000;
export const PROJECT_VOICE_CAPTURE_TITLE_MAX = 300;
export const PROJECT_VOICE_CAPTURE_DESCRIPTION_MAX = 2000;
export const PROJECT_VOICE_CAPTURE_CHECKLIST_MAX = 20;
export const PROJECT_VOICE_CAPTURE_CHECKLIST_ITEM_MAX = 200;
export const PROJECT_VOICE_CAPTURE_CANDIDATES_MAX = 100;

const PROJECT_VOICE_CAPTURE_TARGETS = ['todo', 'project_task'] as const;
export type ProjectVoiceCaptureTarget = (typeof PROJECT_VOICE_CAPTURE_TARGETS)[number];
const zProjectVoiceCaptureTarget = z.enum(PROJECT_VOICE_CAPTURE_TARGETS);

const PROJECT_VOICE_CAPTURE_AI_STATES = [
  'used',
  'off',
  'paused',
  'forbidden',
  'budget',
  'busy',
  'refused',
  'unavailable',
] as const;
export type ProjectVoiceCaptureAiState = (typeof PROJECT_VOICE_CAPTURE_AI_STATES)[number];
const zProjectVoiceCaptureAiState = z.enum(PROJECT_VOICE_CAPTURE_AI_STATES);

const PROJECT_VOICE_CAPTURE_FALLBACK_REASONS = [
  'off',
  'paused',
  'forbidden',
  'budget',
  'busy',
  'refused',
  'unavailable',
] as const;
export type ProjectVoiceCaptureFallbackReason =
  (typeof PROJECT_VOICE_CAPTURE_FALLBACK_REASONS)[number];
const zProjectVoiceCaptureFallbackReason = z.enum(PROJECT_VOICE_CAPTURE_FALLBACK_REASONS);

const zVoiceTimeZone = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine((tz) => {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
      return true;
    } catch {
      return false;
    }
  }, 'Invalid IANA time zone');

const zVoiceDueTime = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);

const zProjectVoiceCaptureCandidate = z.object({
  id: zId,
  name: z.string(),
});
export type ProjectVoiceCaptureCandidate = z.infer<typeof zProjectVoiceCaptureCandidate>;

export const zProjectVoiceCaptureContextInput = z.strictObject({});

export const zProjectVoiceCaptureContextResult = z.object({
  notesEnabled: z.boolean(),
  canCreateTodo: z.boolean(),
  canCreateProjectTask: z.boolean(),
  projects: z.array(zProjectVoiceCaptureCandidate),
  lists: z.array(zProjectVoiceCaptureCandidate),
});

export const zProjectVoiceCaptureInput = z.strictObject({
  transcript: z.string().trim().min(1).max(PROJECT_VOICE_CAPTURE_TRANSCRIPT_MAX),
  locale: z.enum(['vi', 'en']).optional(),
  timeZone: zVoiceTimeZone.optional(),
  preferredTarget: zProjectVoiceCaptureTarget.optional(),
  preferredProjectId: zId.nullable().optional(),
  preferredListId: zId.nullable().optional(),
});
export type ProjectVoiceCaptureInput = z.infer<typeof zProjectVoiceCaptureInput>;

const zProjectVoiceCaptureDraft = z.object({
  target: zProjectVoiceCaptureTarget,
  projectId: zId.nullable(),
  projectName: z.string().nullable(),
  listId: zId.nullable(),
  listName: z.string().nullable(),
  title: z.string().min(1).max(PROJECT_VOICE_CAPTURE_TITLE_MAX),
  description: z.string().max(PROJECT_VOICE_CAPTURE_DESCRIPTION_MAX),
  dueOn: zLocalDate.nullable(),
  dueTime: zVoiceDueTime.nullable(),
  todoPriority: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)]),
  projectPriority: zProjectTaskPriority,
  checklist: z
    .array(z.string().min(1).max(PROJECT_VOICE_CAPTURE_CHECKLIST_ITEM_MAX))
    .max(PROJECT_VOICE_CAPTURE_CHECKLIST_MAX),
});

export const zProjectVoiceCaptureResult = z.object({
  agent: z.literal('gm'),
  operation: z.literal('projects.voice_capture'),
  locale: z.enum(['vi', 'en']),
  timeZone: z.string(),
  draft: zProjectVoiceCaptureDraft,
  notesEnabled: z.boolean(),
  canCreateTodo: z.boolean(),
  canCreateProjectTask: z.boolean(),
  projects: z.array(zProjectVoiceCaptureCandidate),
  lists: z.array(zProjectVoiceCaptureCandidate),
  source: z.enum(['ai', 'deterministic']),
  aiState: zProjectVoiceCaptureAiState,
  fallbackReason: zProjectVoiceCaptureFallbackReason.optional(),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
});
export type ProjectVoiceCaptureResult = z.infer<typeof zProjectVoiceCaptureResult>;
