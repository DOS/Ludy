// SPDX-License-Identifier: AGPL-3.0-only
// Projects Client Portals contract (#5893 Slice 1, #5894 Slice 2, parent #2603, ADR-0062).
// 256-bit capability links (43-char base64url, stored only as SHA-256 token_hash),
// strict per-task allowlists with optional clientTitle / clientSummary overrides,
// optional email OTP verification, opt-in tainted client feedback, and published status updates.
import { z } from 'zod';
import {
  PROJECT_CHANGE_ORDER_PORTAL_LIMIT,
  zProjectPortalPublicChangeOrder,
  type ProjectPortalPublicChangeOrder,
} from './projects-change-orders.ts';
import {
  PROJECT_CUSTOM_FIELDS_MAX,
  zProjectPortalPublicCustomField,
  type ProjectPortalPublicCustomField,
} from './projects-custom-fields.ts';
import {
  PROJECT_SNAG_PORTAL_LIST_MAX,
  zProjectPortalPublicDefectTicket,
  zProjectPortalPublicWarrantyCard,
  type ProjectPortalPublicDefectTicket,
  type ProjectPortalPublicWarrantyCard,
} from './projects-snags-warranty.ts';
import {
  PROJECT_PROOF_PORTAL_LIST_MAX,
  zProjectPortalPublicProof,
  type ProjectPortalPublicProof,
} from './projects-proofs.ts';
import {
  PROJECT_SITE_LOG_PORTAL_LIST_MAX,
  zProjectPortalPublicSiteLog,
  type ProjectPortalPublicSiteLog,
} from './projects-site-logs.ts';
import {
  PROJECT_HANDOVER_PORTAL_LIST_MAX,
  zProjectPortalPublicHandover,
  zProjectPortalPublicPunchReadiness,
  type ProjectPortalPublicHandover,
  type ProjectPortalPublicPunchReadiness,
} from './projects-punch-handover.ts';
import {
  PROJECT_DRAWING_PORTAL_LIST_MAX,
  zProjectPortalPublicDrawing,
  type ProjectPortalPublicDrawing,
} from './projects-drawings.ts';
import {
  PROJECT_RFI_SUBMITTAL_PORTAL_LIST_MAX,
  zProjectPortalPublicRfiSubmittal,
  type ProjectPortalPublicRfiSubmittal,
} from './projects-rfi-submittals.ts';
import { zId, zLocalDate, zTaskStatus } from './schemas.ts';

type PortalTaskStatus = z.infer<typeof zTaskStatus>;

export const PROJECT_PORTAL_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const PROJECT_PORTAL_PAGE_PREFIX = '/-/portal';
export const PROJECT_INTAKE_PAGE_PREFIX = '/-/intake';
export const PROJECT_INTAKE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const PROJECT_INTAKE_TITLE_MAX = 120;
export const PROJECT_INTAKE_DESCRIPTION_MAX = 2000;
export const PROJECT_INTAKE_FORMS_MAX = 20;
export const PROJECT_INTAKE_SUBMIT_TITLE_MAX = 300;
export const PROJECT_INTAKE_SUBMIT_DESC_MAX = 8000;
export const PROJECT_INTAKE_SUBMIT_NAME_MAX = 120;
export const PROJECT_INTAKE_SUBMIT_CONTACT_MAX = 200;
export const PROJECT_INTAKE_CUSTOM_QUESTIONS_MAX = 8;
// Leave headroom below PostgreSQL's 8192-byte jsonb::text CHECK for pretty-print spaces.
export const PROJECT_INTAKE_CUSTOM_QUESTIONS_MAX_BYTES = 7680;
export const PROJECT_INTAKE_CUSTOM_QUESTION_KEY_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
export const PROJECT_INTAKE_CUSTOM_QUESTION_LABEL_MAX = 100;
export const PROJECT_INTAKE_CUSTOM_QUESTION_PLACEHOLDER_MAX = 120;
export const PROJECT_INTAKE_CUSTOM_QUESTION_OPTIONS_MIN = 2;
export const PROJECT_INTAKE_CUSTOM_QUESTION_OPTIONS_MAX = 12;
export const PROJECT_INTAKE_CUSTOM_QUESTION_OPTION_MAX = 80;
export const PROJECT_INTAKE_CUSTOM_ANSWER_VALUE_MAX = 500;
export const PROJECT_INTAKE_CUSTOM_ANSWERS_MAX_BYTES = 7680;

export const PROJECT_INTAKE_CUSTOM_QUESTION_TYPES = ['text', 'textarea', 'select', 'date', 'url'] as const;
export type ProjectIntakeCustomQuestionType = (typeof PROJECT_INTAKE_CUSTOM_QUESTION_TYPES)[number];
export const zProjectIntakeCustomQuestionType = z.enum(PROJECT_INTAKE_CUSTOM_QUESTION_TYPES);

export const PROJECT_PORTAL_DELIVERABLES_MAX = 200;
export const PROJECT_PORTAL_WIKI_GUIDE_MAX_PAGES = 50;
export const PROJECT_PORTAL_PAYMENT_MILESTONES_MAX = 50;
export const PROJECT_PORTAL_RETAINER_CYCLES_MAX = 12;
export const PROJECT_PORTAL_CSAT_MAX_RATINGS = 50;
export const PROJECT_PORTAL_CSAT_MAX_HANDOVER_PACKS = 20;
export const PROJECT_PORTAL_CSAT_AUTHOR_MAX = 120;
export const PROJECT_PORTAL_CSAT_NOTE_MAX = 1000;
export const PROJECT_PORTAL_CSAT_RECOVERY_NOTE_MAX = 1000;
export const PROJECT_PORTAL_DOC_REQUESTS_MAX = 50;
export const PROJECT_PORTAL_DOC_REQUEST_TITLE_MAX = 200;
export const PROJECT_PORTAL_DOC_REQUEST_DESCRIPTION_MAX = 2000;
export const PROJECT_PORTAL_DOC_REQUEST_REUPLOAD_NOTE_MAX = 1000;
export const PROJECT_PORTAL_DOC_REQUEST_UPLOADER_NAME_MAX = 120;
export const PROJECT_PORTAL_DOC_REQUEST_MAX_BYTES = 10 * 1024 * 1024;
export const PORTAL_TOKEN_HEADER = 'x-portal-token';
export const PORTAL_SESSION_HEADER = 'x-ludy-portal-session';
export const PROJECT_PORTAL_LABEL_MAX = 120;
export const PROJECT_PORTAL_BRAND_NAME_MAX = 80;
export const PROJECT_PORTAL_BRAND_ACCENT_PATTERN = /^#[0-9a-fA-F]{6}$/;
export const PROJECT_PORTAL_BRAND_LOGO_MAX_BYTES = 87382;
export const PROJECT_PORTAL_BRAND_LOGO_PATTERN = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;
export const PROJECT_PORTAL_TASK_TITLE_MAX = 200;
export const PROJECT_PORTAL_TASK_SUMMARY_MAX = 2000;
export const PROJECT_PORTAL_EMAILS_MAX = 10;
export const PROJECT_PORTAL_LINKS_MAX = 50;
export const PROJECT_PORTAL_TASKS_MAX = 200;
export const PROJECT_PORTAL_FEEDBACK_MAX = 200;
export const PROJECT_PORTAL_FEEDBACK_AUTHOR_MAX = 100;
export const PROJECT_PORTAL_FEEDBACK_BODY_MAX = 2000;
export const PROJECT_PORTAL_FEEDBACK_RESOLUTION_NOTE_MAX = 500;
export const PROJECT_PORTAL_FEEDBACK_SHARE_NOTE_MAX = 500;
export const PROJECT_PORTAL_FEEDBACK_TASK_TITLE_MAX = 200;
export const PROJECT_PORTAL_FEEDBACK_DIGEST_SUMMARY_MAX = 1000;
export const PROJECT_PORTAL_UPDATES_MAX = 200;
export const PROJECT_PORTAL_UPDATE_TITLE_MAX = 200;
export const PROJECT_PORTAL_UPDATE_BODY_MAX = 8000;
export const PROJECT_PORTAL_OTP_CODE_PATTERN = /^\d{6}$/;
export const PROJECT_PORTAL_EXPIRY_DAYS_DEFAULT = 30;
export const PROJECT_PORTAL_EXPIRY_DAYS_MIN = 1;
export const PROJECT_PORTAL_EXPIRY_DAYS_MAX = 365;

export const PROJECT_PORTAL_FEEDBACK_VERDICTS = ['approved', 'changes_requested', 'comment'] as const;
export type ProjectPortalFeedbackVerdict = (typeof PROJECT_PORTAL_FEEDBACK_VERDICTS)[number];

export const PROJECT_PORTAL_FEEDBACK_RESOLUTION_STATUSES = ['open', 'resolved'] as const;
export type ProjectPortalFeedbackResolutionStatus = (typeof PROJECT_PORTAL_FEEDBACK_RESOLUTION_STATUSES)[number];

export const PROJECT_PORTAL_UPDATE_STATUSES = ['draft', 'published'] as const;
export type ProjectPortalUpdateStatus = (typeof PROJECT_PORTAL_UPDATE_STATUSES)[number];

export const PROJECT_PORTAL_DOC_REQUEST_STATUSES = ['requested', 'uploaded', 'accepted', 'reupload_requested'] as const;
export type ProjectPortalDocRequestStatus = (typeof PROJECT_PORTAL_DOC_REQUEST_STATUSES)[number];

export const PROJECT_PORTAL_DOC_REQUEST_REVIEW_ACTIONS = ['accept', 'request_reupload'] as const;
export type ProjectPortalDocRequestReviewAction = (typeof PROJECT_PORTAL_DOC_REQUEST_REVIEW_ACTIONS)[number];

export const PROJECT_PORTAL_PAYMENT_BILLING_STATUSES = [
  'accepted',
  'invoice_proposed',
  'invoiced',
  'partially_collected',
  'collected',
] as const;
export type ProjectPortalPaymentBillingStatus = (typeof PROJECT_PORTAL_PAYMENT_BILLING_STATUSES)[number];

export const PROJECT_PORTAL_MILESTONE_BILLING_STATUSES = [
  'none',
  'ready_for_acceptance',
  'acceptance_sent',
  'accepted',
  'invoice_proposed',
  'invoiced',
  'partially_collected',
  'collected',
] as const;
export type ProjectPortalMilestoneBillingStatus = (typeof PROJECT_PORTAL_MILESTONE_BILLING_STATUSES)[number];

export const PROJECT_PORTAL_PAYMENT_INTENT_STATUSES = ['pending', 'partial', 'paid'] as const;
export type ProjectPortalPaymentIntentStatus = (typeof PROJECT_PORTAL_PAYMENT_INTENT_STATUSES)[number];

export const PROJECT_PORTAL_RETAINER_CADENCES = ['monthly', 'quarterly'] as const;
export type ProjectPortalRetainerCadence = (typeof PROJECT_PORTAL_RETAINER_CADENCES)[number];

export const PROJECT_PORTAL_RETAINER_ROLLOVER_MODES = ['none', 'carry_unused'] as const;
export type ProjectPortalRetainerRolloverMode = (typeof PROJECT_PORTAL_RETAINER_ROLLOVER_MODES)[number];

export const PROJECT_PORTAL_RETAINER_BURN_STATUSES = ['none', 'healthy', 'warning_80', 'over_100'] as const;
export type ProjectPortalRetainerBurnStatus = (typeof PROJECT_PORTAL_RETAINER_BURN_STATUSES)[number];

export const PROJECT_PORTAL_RETAINER_RENEWAL_STATUSES = ['none', 'upcoming_30', 'urgent_7', 'expired'] as const;
export type ProjectPortalRetainerRenewalStatus = (typeof PROJECT_PORTAL_RETAINER_RENEWAL_STATUSES)[number];

export const PROJECT_PORTAL_HANDOVER_PACK_KINDS = ['completion', 'retainer_end'] as const;
export type ProjectPortalHandoverPackKind = (typeof PROJECT_PORTAL_HANDOVER_PACK_KINDS)[number];

export const PROJECT_PORTAL_CSAT_TARGET_KINDS = ['project', 'milestone', 'handover_pack'] as const;
export type ProjectPortalCsatTargetKind = (typeof PROJECT_PORTAL_CSAT_TARGET_KINDS)[number];

export const PROJECT_PORTAL_CSAT_RECOVERY_STATUSES = [
  'none',
  'needs_recovery',
  'acknowledged',
  'resolved',
] as const;
export type ProjectPortalCsatRecoveryStatus = (typeof PROJECT_PORTAL_CSAT_RECOVERY_STATUSES)[number];

export const PROJECT_PORTAL_CSAT_RESOLVE_STATUSES = ['acknowledged', 'resolved'] as const;
export type ProjectPortalCsatResolveStatus = (typeof PROJECT_PORTAL_CSAT_RESOLVE_STATUSES)[number];

export const PROJECT_PORTAL_DOC_REQUEST_ALLOWED_MIMES = [
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/csv',
  'text/plain',
  'application/zip',
] as const;
export type ProjectPortalDocRequestAllowedMime = (typeof PROJECT_PORTAL_DOC_REQUEST_ALLOWED_MIMES)[number];

export const PROJECT_PORTAL_AI_STATES = [
  'used',
  'off',
  'paused',
  'budget',
  'busy',
  'empty',
  'refused',
  'failed',
] as const;
export type ProjectPortalAiState = (typeof PROJECT_PORTAL_AI_STATES)[number];

const noNul = (s: string) => !s.includes('\u0000');

export const zProjectPortalLabel = z
  .string()
  .trim()
  .min(1)
  .max(PROJECT_PORTAL_LABEL_MAX)
  .refine(noNul, 'NUL is not allowed');

export const zProjectPortalBrandName = z
  .string()
  .trim()
  .min(1)
  .max(PROJECT_PORTAL_BRAND_NAME_MAX)
  .refine(noNul, 'NUL is not allowed');

export const zProjectPortalBrandAccent = z
  .string()
  .trim()
  .regex(PROJECT_PORTAL_BRAND_ACCENT_PATTERN, 'Mã màu thương hiệu phải có dạng #RRGGBB')
  .refine(noNul, 'NUL is not allowed');

export const zProjectPortalBrandLogo = z
  .string()
  .regex(
    PROJECT_PORTAL_BRAND_LOGO_PATTERN,
    'Logo chỉ hỗ trợ ảnh PNG, JPEG hoặc WebP dạng data URI base64 (không hỗ trợ SVG hoặc URL ngoài)',
  )
  .refine(
    (s) => new TextEncoder().encode(s).length <= PROJECT_PORTAL_BRAND_LOGO_MAX_BYTES,
    'Dung lượng logo vượt quá giới hạn 64 KB',
  );

export const zProjectPortalFeedbackResolutionNote = z
  .string()
  .trim()
  .max(PROJECT_PORTAL_FEEDBACK_RESOLUTION_NOTE_MAX)
  .refine(noNul, 'NUL is not allowed');

export const zProjectPortalEmail = z
  .string()
  .trim()
  .toLowerCase()
  .email()
  .max(254)
  .refine(noNul, 'NUL is not allowed');

export const zProjectPortalAllowedEmails = z.array(zProjectPortalEmail).max(PROJECT_PORTAL_EMAILS_MAX);

export const zProjectPortalTaskClientTitle = z
  .string()
  .trim()
  .min(1)
  .max(PROJECT_PORTAL_TASK_TITLE_MAX)
  .refine(noNul, 'NUL is not allowed');

export const zProjectPortalTaskClientSummary = z
  .string()
  .trim()
  .max(PROJECT_PORTAL_TASK_SUMMARY_MAX)
  .refine(noNul, 'NUL is not allowed');

export const zProjectPortalExpiryDays = z
  .number()
  .int()
  .min(PROJECT_PORTAL_EXPIRY_DAYS_MIN)
  .max(PROJECT_PORTAL_EXPIRY_DAYS_MAX);

export interface ProjectPortalBrand {
  name: string | null;
  logo: string | null;
  accent: string | null;
  hideCrove: boolean;
}

export const zProjectPortalBrand: z.ZodType<ProjectPortalBrand, ProjectPortalBrand> = z.strictObject({
  name: z.string().nullable(),
  logo: z.string().nullable(),
  accent: z.string().nullable(),
  hideCrove: z.boolean(),
});

export interface ProjectPortalPublicTask {
  id: string;
  title: string;
  summary: string | null;
  status: PortalTaskStatus;
  due: string | null;
  milestoneId?: string | null | undefined;
  latestVerdict?: ProjectPortalFeedbackVerdict | null | undefined;
  customFields?: ProjectPortalPublicCustomField[] | undefined;
}

export interface ProjectPortalPublicTaskInput {
  id: string;
  title: string;
  summary: string | null;
  status: PortalTaskStatus;
  due: string | null;
  milestoneId?: string | null | undefined;
  latestVerdict?: ProjectPortalFeedbackVerdict | null | undefined;
  customFields?: z.input<typeof zProjectPortalPublicCustomField>[] | undefined;
}

export const zProjectPortalPublicTask: z.ZodType<ProjectPortalPublicTask, ProjectPortalPublicTaskInput> =
  z.strictObject({
    id: zId,
    title: z.string().max(300),
    summary: z.string().max(PROJECT_PORTAL_TASK_SUMMARY_MAX).nullable(),
    status: zTaskStatus,
    due: z.string().nullable(),
    milestoneId: zId.nullable().optional(),
    latestVerdict: z.enum(PROJECT_PORTAL_FEEDBACK_VERDICTS).nullable().optional(),
    customFields: z.array(zProjectPortalPublicCustomField).max(PROJECT_CUSTOM_FIELDS_MAX).optional(),
  });

export interface ProjectPortalPublicMilestone {
  id: string;
  name: string;
  status: 'open' | 'completed' | 'archived';
  targetDate: string | null;
  totalTasks: number;
  doneTasks: number;
  progressPct: number;
}

export const zProjectPortalPublicMilestone: z.ZodType<
  ProjectPortalPublicMilestone,
  ProjectPortalPublicMilestone
> = z.strictObject({
  id: zId,
  name: z.string().max(120),
  status: z.enum(['open', 'completed', 'archived']),
  targetDate: z.string().nullable(),
  totalTasks: z.number().int().positive(),
  doneTasks: z.number().int().nonnegative(),
  progressPct: z.number().int().min(0).max(100),
});

export interface ProjectPortalPublicUpdate {
  id: string;
  title: string;
  bodyMd: string;
  aiAssisted: boolean;
  publishedAt: string;
}

export const zProjectPortalPublicUpdate: z.ZodType<ProjectPortalPublicUpdate, ProjectPortalPublicUpdate> =
  z.strictObject({
    id: zId,
    title: z.string().max(PROJECT_PORTAL_UPDATE_TITLE_MAX),
    bodyMd: z.string().max(PROJECT_PORTAL_UPDATE_BODY_MAX),
    aiAssisted: z.boolean(),
    publishedAt: z.string(),
  });

export interface ProjectPortalPublicFeedback {
  id: string;
  portalTaskId: string | null;
  verdict: ProjectPortalFeedbackVerdict;
  authorName: string;
  body: string | null;
  tainted: true;
  replyBody: string | null;
  repliedAt: string | null;
  createdAt: string;
}

export const zProjectPortalPublicFeedback: z.ZodType<ProjectPortalPublicFeedback, ProjectPortalPublicFeedback> =
  z.strictObject({
    id: zId,
    portalTaskId: zId.nullable(),
    verdict: z.enum(PROJECT_PORTAL_FEEDBACK_VERDICTS),
    authorName: z.string().max(PROJECT_PORTAL_FEEDBACK_AUTHOR_MAX),
    body: z.string().max(PROJECT_PORTAL_FEEDBACK_BODY_MAX).nullable(),
    tainted: z.literal(true),
    replyBody: z.string().max(PROJECT_PORTAL_FEEDBACK_BODY_MAX).nullable(),
    repliedAt: z.string().nullable(),
    createdAt: z.string(),
  });

export interface ProjectPortalPublicDeliverable {
  id: string;
  portalTaskId: string;
  taskTitle: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
}

export const zProjectPortalPublicDeliverable: z.ZodType<
  ProjectPortalPublicDeliverable,
  ProjectPortalPublicDeliverable
> = z.strictObject({
  id: zId,
  portalTaskId: zId,
  taskTitle: z.string().max(300),
  filename: z.string().max(255),
  contentType: z.string().max(128),
  sizeBytes: z.number().int().positive(),
});

export const zProjectPortalDeliverableDownloadInput = z.union([
  z.strictObject({
    token: z.string().regex(PROJECT_PORTAL_TOKEN_PATTERN),
    attachmentId: zId,
  }),
  z.strictObject({
    token: z.string().regex(PROJECT_PORTAL_TOKEN_PATTERN),
    drawingRevisionId: zId,
  }),
]);
export type ProjectPortalDeliverableDownloadInput = z.infer<typeof zProjectPortalDeliverableDownloadInput>;

export interface ProjectIntakeAllowedFields {
  description: boolean;
  priority: boolean;
  submitterName: boolean;
  submitterContact: boolean;
}

export interface ProjectIntakeAllowedFieldsInput {
  description?: boolean | undefined;
  priority?: boolean | undefined;
  submitterName?: boolean | undefined;
  submitterContact?: boolean | undefined;
}

export const zProjectIntakeAllowedFields: z.ZodType<
  ProjectIntakeAllowedFields,
  ProjectIntakeAllowedFieldsInput
> = z.strictObject({
  description: z.boolean().default(true),
  priority: z.boolean().default(true),
  submitterName: z.boolean().default(true),
  submitterContact: z.boolean().default(true),
});

const intakeUtf8Bytes = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length;

export const zProjectIntakeCustomQuestionKey = z
  .string()
  .trim()
  .regex(PROJECT_INTAKE_CUSTOM_QUESTION_KEY_PATTERN, 'Mã câu hỏi không hợp lệ')
  .refine((k) => !/\d{6,}/.test(k), 'Mã câu hỏi không được chứa 6 chữ số liên tiếp');

export const zProjectIntakeCustomQuestionOption = z
  .string()
  .trim()
  .min(1)
  .max(PROJECT_INTAKE_CUSTOM_QUESTION_OPTION_MAX)
  .refine(noNul, 'NUL is not allowed');

export interface ProjectIntakeCustomQuestion {
  key: string;
  label: string;
  type: ProjectIntakeCustomQuestionType;
  required: boolean;
  options?: string[] | undefined;
  placeholder?: string | undefined;
}

export interface ProjectIntakeCustomQuestionInput {
  key: string;
  label: string;
  type: ProjectIntakeCustomQuestionType;
  required?: boolean | undefined;
  options?: string[] | undefined;
  placeholder?: string | undefined;
}

export const zProjectIntakeCustomQuestion: z.ZodType<
  ProjectIntakeCustomQuestion,
  ProjectIntakeCustomQuestionInput
> = z
  .strictObject({
    key: zProjectIntakeCustomQuestionKey,
    label: z
      .string()
      .trim()
      .min(1)
      .max(PROJECT_INTAKE_CUSTOM_QUESTION_LABEL_MAX)
      .refine(noNul, 'NUL is not allowed'),
    type: zProjectIntakeCustomQuestionType,
    required: z.boolean().default(false),
    options: z
      .array(zProjectIntakeCustomQuestionOption)
      .min(PROJECT_INTAKE_CUSTOM_QUESTION_OPTIONS_MIN)
      .max(PROJECT_INTAKE_CUSTOM_QUESTION_OPTIONS_MAX)
      .optional(),
    placeholder: z
      .string()
      .trim()
      .max(PROJECT_INTAKE_CUSTOM_QUESTION_PLACEHOLDER_MAX)
      .refine(noNul, 'NUL is not allowed')
      .optional(),
  })
  .superRefine((q, ctx) => {
    if (q.type === 'select') {
      if (!q.options || q.options.length < PROJECT_INTAKE_CUSTOM_QUESTION_OPTIONS_MIN) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Câu hỏi chọn danh sách cần ít nhất 2 lựa chọn',
          path: ['options'],
        });
      }
    } else if (q.options !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Chỉ câu hỏi loại chọn danh sách mới có danh sách lựa chọn',
        path: ['options'],
      });
    }
  });

export const zProjectIntakeCustomQuestions: z.ZodType<
  ProjectIntakeCustomQuestion[],
  ProjectIntakeCustomQuestionInput[]
> = z
  .array(zProjectIntakeCustomQuestion)
  .max(PROJECT_INTAKE_CUSTOM_QUESTIONS_MAX)
  .superRefine((questions, ctx) => {
    const seenKeys = new Set<string>();
    for (let i = 0; i < questions.length; i += 1) {
      const q = questions[i]!;
      if (seenKeys.has(q.key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Trùng mã câu hỏi "${q.key}"`,
          path: [i, 'key'],
        });
      }
      seenKeys.add(q.key);
      if (q.type === 'select' && q.options) {
        const seenOpts = new Set<string>();
        for (let j = 0; j < q.options.length; j += 1) {
          const opt = q.options[j]!;
          if (seenOpts.has(opt)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `Trùng lựa chọn "${opt}"`,
              path: [i, 'options', j],
            });
          }
          seenOpts.add(opt);
        }
      }
    }
    if (intakeUtf8Bytes(questions) > PROJECT_INTAKE_CUSTOM_QUESTIONS_MAX_BYTES) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Tổng dung lượng câu hỏi tùy chỉnh vượt quá giới hạn cho phép',
      });
    }
  });

export interface ProjectIntakeCustomAnswer {
  key: string;
  label: string;
  type: ProjectIntakeCustomQuestionType;
  value: string;
}

export const zProjectIntakeCustomAnswer: z.ZodType<
  ProjectIntakeCustomAnswer,
  ProjectIntakeCustomAnswer
> = z.strictObject({
  key: z.string().regex(PROJECT_INTAKE_CUSTOM_QUESTION_KEY_PATTERN),
  label: z.string().min(1).max(PROJECT_INTAKE_CUSTOM_QUESTION_LABEL_MAX),
  type: zProjectIntakeCustomQuestionType,
  value: z.string().max(PROJECT_INTAKE_CUSTOM_ANSWER_VALUE_MAX),
});

export interface ProjectIntakeCustomAnswerInput {
  key: string;
  value: string;
}

export const zProjectIntakeCustomAnswerInput: z.ZodType<
  ProjectIntakeCustomAnswerInput,
  ProjectIntakeCustomAnswerInput
> = z.strictObject({
  key: z.string().trim().regex(PROJECT_INTAKE_CUSTOM_QUESTION_KEY_PATTERN),
  value: z
    .string()
    .trim()
    .max(PROJECT_INTAKE_CUSTOM_ANSWER_VALUE_MAX)
    .refine(noNul, 'NUL is not allowed'),
});

export interface ProjectPortalEmbeddedIntakeForm {
  title: string;
  description: string | null;
  allowedFields: ProjectIntakeAllowedFields;
  customQuestions?: ProjectIntakeCustomQuestion[] | undefined;
}

export interface ProjectPortalEmbeddedIntakeFormInput {
  title: string;
  description: string | null;
  allowedFields: ProjectIntakeAllowedFieldsInput;
  customQuestions?: ProjectIntakeCustomQuestionInput[] | undefined;
}

export const zProjectPortalEmbeddedIntakeForm: z.ZodType<
  ProjectPortalEmbeddedIntakeForm,
  ProjectPortalEmbeddedIntakeFormInput
> = z.strictObject({
  title: z.string().max(PROJECT_INTAKE_TITLE_MAX),
  description: z.string().max(PROJECT_INTAKE_DESCRIPTION_MAX).nullable(),
  allowedFields: zProjectIntakeAllowedFields,
  customQuestions: z.array(zProjectIntakeCustomQuestion).max(PROJECT_INTAKE_CUSTOM_QUESTIONS_MAX).optional(),
});

export interface ProjectPortalPublicEsignAcceptance {
  url: string;
  title: string;
  kind: 'public_hub' | 'verify';
}

export const zProjectPortalPublicEsignAcceptance: z.ZodType<
  ProjectPortalPublicEsignAcceptance,
  ProjectPortalPublicEsignAcceptance
> = z.strictObject({
  url: z.string().min(1).max(300),
  title: z.string().max(200),
  kind: z.enum(['public_hub', 'verify']),
});

export interface ProjectPortalPublicDocumentRequest {
  id: string;
  portalTaskId: string | null;
  title: string;
  description: string | null;
  dueOn: string | null;
  status: ProjectPortalDocRequestStatus;
  reuploadNote: string | null;
  filename: string | null;
  contentType: string | null;
  sizeBytes: number | null;
  uploadedAt: string | null;
  uploaderName: string | null;
  tainted: true;
  createdAt: string;
}

export const zProjectPortalPublicDocumentRequest: z.ZodType<
  ProjectPortalPublicDocumentRequest,
  ProjectPortalPublicDocumentRequest
> = z.strictObject({
  id: zId,
  portalTaskId: zId.nullable(),
  title: z.string().max(PROJECT_PORTAL_DOC_REQUEST_TITLE_MAX),
  description: z.string().max(PROJECT_PORTAL_DOC_REQUEST_DESCRIPTION_MAX).nullable(),
  dueOn: zLocalDate.nullable(),
  status: z.enum(PROJECT_PORTAL_DOC_REQUEST_STATUSES),
  reuploadNote: z.string().max(PROJECT_PORTAL_DOC_REQUEST_REUPLOAD_NOTE_MAX).nullable(),
  filename: z.string().max(255).nullable(),
  contentType: z.string().max(200).nullable(),
  sizeBytes: z.number().int().positive().nullable(),
  uploadedAt: z.string().nullable(),
  uploaderName: z.string().max(PROJECT_PORTAL_DOC_REQUEST_UPLOADER_NAME_MAX).nullable(),
  tainted: z.literal(true),
  createdAt: z.string(),
});

export interface ProjectPortalDocumentRequestUploadResult {
  documentRequest: ProjectPortalPublicDocumentRequest;
}

export const zProjectPortalDocumentRequestUploadResult: z.ZodType<
  ProjectPortalDocumentRequestUploadResult,
  ProjectPortalDocumentRequestUploadResult
> = z.strictObject({
  documentRequest: zProjectPortalPublicDocumentRequest,
});

export interface ProjectPortalPublicWikiGuidePage {
  id: string;
  parentNoteId: string | null;
  depth: number;
  title: string;
  body: string;
  tags: string[];
  updatedAt: string;
}

export const zProjectPortalPublicWikiGuidePage: z.ZodType<
  ProjectPortalPublicWikiGuidePage,
  ProjectPortalPublicWikiGuidePage
> = z.strictObject({
  id: zId,
  parentNoteId: zId.nullable(),
  depth: z.number().int().min(0).max(4),
  title: z.string().max(500),
  body: z.string().max(200_000),
  tags: z.array(z.string().max(100)).max(100),
  updatedAt: z.string(),
});

export interface ProjectPortalPublicWikiGuide {
  notebookId: string;
  notebookName: string;
  pages: ProjectPortalPublicWikiGuidePage[];
}

export const zProjectPortalPublicWikiGuide: z.ZodType<
  ProjectPortalPublicWikiGuide,
  ProjectPortalPublicWikiGuide
> = z.strictObject({
  notebookId: zId,
  notebookName: z.string().max(120),
  pages: z.array(zProjectPortalPublicWikiGuidePage).max(PROJECT_PORTAL_WIKI_GUIDE_MAX_PAGES),
});

export interface ProjectPortalPublicPaymentBankAccount {
  bankCode: string | null;
  bankName: string | null;
  accountNumber: string;
  vietQrSupported: boolean;
}

export const zProjectPortalPublicPaymentBankAccount: z.ZodType<
  ProjectPortalPublicPaymentBankAccount,
  ProjectPortalPublicPaymentBankAccount
> = z.strictObject({
  bankCode: z.string().max(32).nullable(),
  bankName: z.string().max(120).nullable(),
  accountNumber: z.string().min(1).max(64),
  vietQrSupported: z.boolean(),
});

export interface ProjectPortalPublicPaymentIntent {
  status: ProjectPortalPaymentIntentStatus;
  amount: string;
  paidAmount: string;
  currency: string;
  paymentUrl: string | null;
  qrData: string | null;
  virtualAccountNumber: string | null;
  bankCode: string | null;
  expiresAt: string | null;
}

export const zProjectPortalPublicPaymentIntent: z.ZodType<
  ProjectPortalPublicPaymentIntent,
  ProjectPortalPublicPaymentIntent
> = z.strictObject({
  status: z.enum(PROJECT_PORTAL_PAYMENT_INTENT_STATUSES),
  amount: z.string().max(40),
  paidAmount: z.string().max(40),
  currency: z.string().max(16),
  paymentUrl: z.string().max(2048).nullable(),
  qrData: z.string().max(2000).nullable(),
  virtualAccountNumber: z.string().max(64).nullable(),
  bankCode: z.string().max(32).nullable(),
  expiresAt: z.string().nullable(),
});

export interface ProjectPortalPublicPaymentMilestone {
  milestoneId: string;
  name: string;
  billingStatus: ProjectPortalPaymentBillingStatus;
  dueOn: string | null;
  currency: string;
  billedAmount: string;
  collectedAmount: string;
  remainingAmount: string;
  invoiceRef: string | null;
  vietQrPayload: string | null;
  vietQrMemo: string | null;
  paymentUrl: string | null;
  paymentIntent: ProjectPortalPublicPaymentIntent | null;
}

export const zProjectPortalPublicPaymentMilestone: z.ZodType<
  ProjectPortalPublicPaymentMilestone,
  ProjectPortalPublicPaymentMilestone
> = z.strictObject({
  milestoneId: zId,
  name: z.string().max(120),
  billingStatus: z.enum(PROJECT_PORTAL_PAYMENT_BILLING_STATUSES),
  dueOn: zLocalDate.nullable(),
  currency: z.string().max(16),
  billedAmount: z.string().max(40),
  collectedAmount: z.string().max(40),
  remainingAmount: z.string().max(40),
  invoiceRef: z.string().max(120).nullable(),
  vietQrPayload: z.string().max(1024).nullable(),
  vietQrMemo: z.string().max(32).nullable(),
  paymentUrl: z.string().max(2048).nullable(),
  paymentIntent: zProjectPortalPublicPaymentIntent.nullable(),
});

export interface ProjectPortalPublicPaymentStrip {
  currency: string;
  totalBilledAmount: string;
  totalCollectedAmount: string;
  totalRemainingAmount: string;
  bankAccount: ProjectPortalPublicPaymentBankAccount | null;
  milestones: ProjectPortalPublicPaymentMilestone[];
}

export const zProjectPortalPublicPaymentStrip: z.ZodType<
  ProjectPortalPublicPaymentStrip,
  ProjectPortalPublicPaymentStrip
> = z.strictObject({
  currency: z.string().max(16),
  totalBilledAmount: z.string().max(40),
  totalCollectedAmount: z.string().max(40),
  totalRemainingAmount: z.string().max(40),
  bankAccount: zProjectPortalPublicPaymentBankAccount.nullable(),
  milestones: z.array(zProjectPortalPublicPaymentMilestone).max(PROJECT_PORTAL_PAYMENT_MILESTONES_MAX),
});

export interface ProjectPortalPublicRetainerCycle {
  milestoneId: string;
  name: string;
  periodKey: string;
  startOn: string | null;
  endOn: string | null;
  billingStatus: ProjectPortalMilestoneBillingStatus;
  hoursCap: string | null;
  carryInHours: string;
  effectiveCapHours: string | null;
  billableMinutes: number;
  usedBillableHours: string;
  remainingHours: string | null;
  overageHours: string;
  burnPct: string | null;
  burnStatus: ProjectPortalRetainerBurnStatus;
}

export const zProjectPortalPublicRetainerCycle: z.ZodType<
  ProjectPortalPublicRetainerCycle,
  ProjectPortalPublicRetainerCycle
> = z.strictObject({
  milestoneId: zId,
  name: z.string().max(120),
  periodKey: z.string().max(32),
  startOn: zLocalDate.nullable(),
  endOn: zLocalDate.nullable(),
  billingStatus: z.enum(PROJECT_PORTAL_MILESTONE_BILLING_STATUSES),
  hoursCap: z.string().max(32).nullable(),
  carryInHours: z.string().max(32),
  effectiveCapHours: z.string().max(32).nullable(),
  billableMinutes: z.number().int().nonnegative(),
  usedBillableHours: z.string().max(32),
  remainingHours: z.string().max(32).nullable(),
  overageHours: z.string().max(32),
  burnPct: z.string().max(32).nullable(),
  burnStatus: z.enum(PROJECT_PORTAL_RETAINER_BURN_STATUSES),
});

export interface ProjectPortalPublicRetainerStatement {
  cadence: ProjectPortalRetainerCadence | null;
  hoursCap: string | null;
  rolloverMode: ProjectPortalRetainerRolloverMode | null;
  rolloverCapHours: string | null;
  renewalOn: string | null;
  daysUntilRenewal: number | null;
  renewalStatus: ProjectPortalRetainerRenewalStatus;
  cycles: ProjectPortalPublicRetainerCycle[];
}

export const zProjectPortalPublicRetainerStatement: z.ZodType<
  ProjectPortalPublicRetainerStatement,
  ProjectPortalPublicRetainerStatement
> = z.strictObject({
  cadence: z.enum(PROJECT_PORTAL_RETAINER_CADENCES).nullable(),
  hoursCap: z.string().max(32).nullable(),
  rolloverMode: z.enum(PROJECT_PORTAL_RETAINER_ROLLOVER_MODES).nullable(),
  rolloverCapHours: z.string().max(32).nullable(),
  renewalOn: zLocalDate.nullable(),
  daysUntilRenewal: z.number().int().nullable(),
  renewalStatus: z.enum(PROJECT_PORTAL_RETAINER_RENEWAL_STATUSES),
  cycles: z.array(zProjectPortalPublicRetainerCycle).max(PROJECT_PORTAL_RETAINER_CYCLES_MAX),
});

export interface ProjectPortalPublicHandoverPackRef {
  id: string;
  kind: ProjectPortalHandoverPackKind;
  publishedAt: string;
}

export const zProjectPortalPublicHandoverPackRef: z.ZodType<
  ProjectPortalPublicHandoverPackRef,
  ProjectPortalPublicHandoverPackRef
> = z.strictObject({
  id: zId,
  kind: z.enum(PROJECT_PORTAL_HANDOVER_PACK_KINDS),
  publishedAt: z.string(),
});

export interface ProjectPortalPublicCsatRating {
  id: string;
  targetKind: ProjectPortalCsatTargetKind;
  targetId: string;
  rating: number;
  authorName: string;
  note: string | null;
  allowTestimonialUse: boolean;
  tainted: true;
  createdAt: string;
}

export const zProjectPortalPublicCsatRating: z.ZodType<
  ProjectPortalPublicCsatRating,
  ProjectPortalPublicCsatRating
> = z.strictObject({
  id: zId,
  targetKind: z.enum(PROJECT_PORTAL_CSAT_TARGET_KINDS),
  targetId: zId,
  rating: z.number().int().min(1).max(5),
  authorName: z.string().min(1).max(PROJECT_PORTAL_CSAT_AUTHOR_MAX),
  note: z.string().max(PROJECT_PORTAL_CSAT_NOTE_MAX).nullable(),
  allowTestimonialUse: z.boolean(),
  tainted: z.literal(true),
  createdAt: z.string(),
});

export interface ProjectPortalPublicCsatSection {
  projectId: string;
  maxRatings: number;
  publishedHandoverPacks: ProjectPortalPublicHandoverPackRef[];
  ratings: ProjectPortalPublicCsatRating[];
}

export const zProjectPortalPublicCsatSection: z.ZodType<
  ProjectPortalPublicCsatSection,
  ProjectPortalPublicCsatSection
> = z.strictObject({
  projectId: zId,
  maxRatings: z.number().int().positive(),
  publishedHandoverPacks: z
    .array(zProjectPortalPublicHandoverPackRef)
    .max(PROJECT_PORTAL_CSAT_MAX_HANDOVER_PACKS),
  ratings: z.array(zProjectPortalPublicCsatRating).max(PROJECT_PORTAL_CSAT_MAX_RATINGS),
});

export const zProjectPortalCsatSubmitInput = z.strictObject({
  targetKind: z.enum(PROJECT_PORTAL_CSAT_TARGET_KINDS),
  targetId: zId,
  rating: z.number().int().min(1).max(5),
  authorName: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_PORTAL_CSAT_AUTHOR_MAX)
    .refine(noNul, 'NUL is not allowed'),
  note: z
    .string()
    .trim()
    .max(PROJECT_PORTAL_CSAT_NOTE_MAX)
    .refine(noNul, 'NUL is not allowed')
    .nullable()
    .optional(),
  allowTestimonialUse: z.boolean().default(false),
});
export type ProjectPortalCsatSubmitInput = z.input<typeof zProjectPortalCsatSubmitInput>;

export interface ProjectPortalCsatSubmitResult {
  rating: ProjectPortalPublicCsatRating;
}

export const zProjectPortalCsatSubmitResult: z.ZodType<
  ProjectPortalCsatSubmitResult,
  ProjectPortalCsatSubmitResult
> = z.strictObject({
  rating: zProjectPortalPublicCsatRating,
});

export interface ProjectPortalPublicViewOtpRequired {
  requiresEmailOtp: true;
  org: string;
  brand: ProjectPortalBrand | null;
  expiresAt: string;
}

export const zProjectPortalPublicViewOtpRequired: z.ZodType<
  ProjectPortalPublicViewOtpRequired,
  ProjectPortalPublicViewOtpRequired
> = z.strictObject({
  requiresEmailOtp: z.literal(true),
  org: z.string().max(200),
  brand: zProjectPortalBrand.nullable(),
  expiresAt: z.string(),
});

export interface ProjectPortalPublicViewOpen {
  requiresEmailOtp: false;
  org: string;
  brand: ProjectPortalBrand | null;
  portalLabel: string;
  expiresAt: string;
  showDueDate: boolean;
  allowClientFeedback: boolean;
  allowDefectIntake?: boolean | undefined;
  tasks: ProjectPortalPublicTask[];
  milestones?: ProjectPortalPublicMilestone[] | undefined;
  updates: ProjectPortalPublicUpdate[];
  feedback: ProjectPortalPublicFeedback[];
  deliverables?: ProjectPortalPublicDeliverable[] | undefined;
  intakeForm?: ProjectPortalEmbeddedIntakeForm | null | undefined;
  esignAcceptance?: ProjectPortalPublicEsignAcceptance | null | undefined;
  documentRequests?: ProjectPortalPublicDocumentRequest[] | undefined;
  changeOrders?: ProjectPortalPublicChangeOrder[] | undefined;
  wikiGuide?: ProjectPortalPublicWikiGuide | null | undefined;
  paymentStrip?: ProjectPortalPublicPaymentStrip | null | undefined;
  retainerStatement?: ProjectPortalPublicRetainerStatement | null | undefined;
  csat?: ProjectPortalPublicCsatSection | null | undefined;
  warrantyCard?: ProjectPortalPublicWarrantyCard | null | undefined;
  defectTickets?: ProjectPortalPublicDefectTicket[] | undefined;
  proofs?: ProjectPortalPublicProof[] | undefined;
  siteLogs?: ProjectPortalPublicSiteLog[] | undefined;
  handovers?: ProjectPortalPublicHandover[] | undefined;
  punchReadiness?: ProjectPortalPublicPunchReadiness | null | undefined;
  drawings?: ProjectPortalPublicDrawing[] | undefined;
  rfiSubmittals?: ProjectPortalPublicRfiSubmittal[] | undefined;
}

export interface ProjectPortalPublicViewOpenInput {
  requiresEmailOtp: false;
  org: string;
  brand: ProjectPortalBrand | null;
  portalLabel: string;
  expiresAt: string;
  showDueDate: boolean;
  allowClientFeedback: boolean;
  allowDefectIntake?: boolean | undefined;
  tasks: ProjectPortalPublicTaskInput[];
  milestones?: ProjectPortalPublicMilestone[] | undefined;
  updates: ProjectPortalPublicUpdate[];
  feedback: ProjectPortalPublicFeedback[];
  deliverables?: ProjectPortalPublicDeliverable[] | undefined;
  intakeForm?: ProjectPortalEmbeddedIntakeFormInput | null | undefined;
  esignAcceptance?: ProjectPortalPublicEsignAcceptance | null | undefined;
  documentRequests?: ProjectPortalPublicDocumentRequest[] | undefined;
  changeOrders?: ProjectPortalPublicChangeOrder[] | undefined;
  wikiGuide?: ProjectPortalPublicWikiGuide | null | undefined;
  paymentStrip?: ProjectPortalPublicPaymentStrip | null | undefined;
  retainerStatement?: ProjectPortalPublicRetainerStatement | null | undefined;
  csat?: ProjectPortalPublicCsatSection | null | undefined;
  warrantyCard?: ProjectPortalPublicWarrantyCard | null | undefined;
  defectTickets?: ProjectPortalPublicDefectTicket[] | undefined;
  proofs?: ProjectPortalPublicProof[] | undefined;
  siteLogs?: ProjectPortalPublicSiteLog[] | undefined;
  handovers?: ProjectPortalPublicHandover[] | undefined;
  punchReadiness?: ProjectPortalPublicPunchReadiness | null | undefined;
  drawings?: ProjectPortalPublicDrawing[] | undefined;
  rfiSubmittals?: ProjectPortalPublicRfiSubmittal[] | undefined;
}

export const zProjectPortalPublicViewOpen: z.ZodType<
  ProjectPortalPublicViewOpen,
  ProjectPortalPublicViewOpenInput
> = z.strictObject({
  requiresEmailOtp: z.literal(false),
  org: z.string().max(200),
  brand: zProjectPortalBrand.nullable(),
  portalLabel: z.string().max(PROJECT_PORTAL_LABEL_MAX),
  expiresAt: z.string(),
  showDueDate: z.boolean(),
  allowClientFeedback: z.boolean(),
  allowDefectIntake: z.boolean().optional(),
  tasks: z.array(zProjectPortalPublicTask).max(PROJECT_PORTAL_TASKS_MAX),
  milestones: z.array(zProjectPortalPublicMilestone).max(PROJECT_PORTAL_TASKS_MAX).optional(),
  updates: z.array(zProjectPortalPublicUpdate).max(PROJECT_PORTAL_UPDATES_MAX),
  feedback: z.array(zProjectPortalPublicFeedback).max(PROJECT_PORTAL_FEEDBACK_MAX),
  deliverables: z.array(zProjectPortalPublicDeliverable).max(PROJECT_PORTAL_DELIVERABLES_MAX).optional(),
  intakeForm: zProjectPortalEmbeddedIntakeForm.nullable().optional(),
  esignAcceptance: zProjectPortalPublicEsignAcceptance.nullable().optional(),
  documentRequests: z.array(zProjectPortalPublicDocumentRequest).max(PROJECT_PORTAL_DOC_REQUESTS_MAX).optional(),
  changeOrders: z
    .array(zProjectPortalPublicChangeOrder)
    .max(PROJECT_CHANGE_ORDER_PORTAL_LIMIT)
    .optional(),
  wikiGuide: zProjectPortalPublicWikiGuide.nullable().optional(),
  paymentStrip: zProjectPortalPublicPaymentStrip.nullable().optional(),
  retainerStatement: zProjectPortalPublicRetainerStatement.nullable().optional(),
  csat: zProjectPortalPublicCsatSection.nullable().optional(),
  warrantyCard: zProjectPortalPublicWarrantyCard.nullable().optional(),
  defectTickets: z.array(zProjectPortalPublicDefectTicket).max(PROJECT_SNAG_PORTAL_LIST_MAX).optional(),
  proofs: z.array(zProjectPortalPublicProof).max(PROJECT_PROOF_PORTAL_LIST_MAX).optional(),
  siteLogs: z.array(zProjectPortalPublicSiteLog).max(PROJECT_SITE_LOG_PORTAL_LIST_MAX).optional(),
  handovers: z.array(zProjectPortalPublicHandover).max(PROJECT_HANDOVER_PORTAL_LIST_MAX).optional(),
  punchReadiness: zProjectPortalPublicPunchReadiness.nullable().optional(),
  drawings: z.array(zProjectPortalPublicDrawing).max(PROJECT_DRAWING_PORTAL_LIST_MAX).optional(),
  rfiSubmittals: z
    .array(zProjectPortalPublicRfiSubmittal)
    .max(PROJECT_RFI_SUBMITTAL_PORTAL_LIST_MAX)
    .optional(),
});

export type ProjectPortalPublicView = ProjectPortalPublicViewOtpRequired | ProjectPortalPublicViewOpen;
export type ProjectPortalPublicViewInput = ProjectPortalPublicViewOtpRequired | ProjectPortalPublicViewOpenInput;

export const zProjectPortalPublicView: z.ZodType<ProjectPortalPublicView, ProjectPortalPublicViewInput> = z.union([
  zProjectPortalPublicViewOtpRequired,
  zProjectPortalPublicViewOpen,
]);

export const zProjectPortalOtpRequestInput = z.strictObject({
  token: z.string().regex(PROJECT_PORTAL_TOKEN_PATTERN),
  email: zProjectPortalEmail,
});
export type ProjectPortalOtpRequestInput = z.infer<typeof zProjectPortalOtpRequestInput>;

export const zProjectPortalOtpRequestResult = z.strictObject({
  sent: z.literal(true),
});
export type ProjectPortalOtpRequestResult = z.infer<typeof zProjectPortalOtpRequestResult>;

export const zProjectPortalOtpVerifyInput = z.strictObject({
  token: z.string().regex(PROJECT_PORTAL_TOKEN_PATTERN),
  email: zProjectPortalEmail,
  code: z.string().trim().regex(PROJECT_PORTAL_OTP_CODE_PATTERN),
});
export type ProjectPortalOtpVerifyInput = z.infer<typeof zProjectPortalOtpVerifyInput>;

export const zProjectPortalOtpVerifyResult = z.strictObject({
  verified: z.literal(true),
  sessionToken: z.string().min(1).max(700).optional(),
});
export type ProjectPortalOtpVerifyResult = z.infer<typeof zProjectPortalOtpVerifyResult>;

export const zProjectPortalFeedbackSubmitInput = z.strictObject({
  token: z.string().regex(PROJECT_PORTAL_TOKEN_PATTERN),
  portalTaskId: zId.nullable().optional(),
  verdict: z.enum(PROJECT_PORTAL_FEEDBACK_VERDICTS),
  authorName: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_PORTAL_FEEDBACK_AUTHOR_MAX)
    .refine(noNul, 'NUL is not allowed'),
  body: z
    .string()
    .trim()
    .max(PROJECT_PORTAL_FEEDBACK_BODY_MAX)
    .refine(noNul, 'NUL is not allowed')
    .nullable()
    .optional(),
}).refine(
  (v) => v.verdict !== 'comment' || (typeof v.body === 'string' && v.body.trim().length > 0),
  { message: 'Comment body is required', path: ['body'] },
);
export type ProjectPortalFeedbackSubmitInput = z.input<typeof zProjectPortalFeedbackSubmitInput>;

export const zProjectPortalFeedbackSubmitResult = z.strictObject({
  feedback: zProjectPortalPublicFeedback,
});
export type ProjectPortalFeedbackSubmitResult = z.infer<typeof zProjectPortalFeedbackSubmitResult>;

export const PROJECT_PORTAL_LINK_STATES = ['live', 'expired', 'revoked'] as const;
export type ProjectPortalLinkState = (typeof PROJECT_PORTAL_LINK_STATES)[number];

export interface ProjectPortalApprovalSummary {
  total: number;
  approved: number;
  changesRequested: number;
  pending: number;
}

export const zProjectPortalApprovalSummary: z.ZodType<
  ProjectPortalApprovalSummary,
  ProjectPortalApprovalSummary
> = z.strictObject({
  total: z.number().int().min(0),
  approved: z.number().int().min(0),
  changesRequested: z.number().int().min(0),
  pending: z.number().int().min(0),
});

export interface ProjectPortalTaskItem {
  id: string;
  portalLinkId: string;
  projectId: string;
  taskId: string;
  clientTitle: string | null;
  clientSummary: string | null;
  approvalRequired: boolean;
  sortOrder: number;
  addedBy: string | null;
  taskTitle: string | null;
  taskStatus: PortalTaskStatus | null;
  taskDue: string | null;
  hiddenByLegalEntity: boolean;
  createdAt: string;
  updatedAt: string;
}

export const zProjectPortalTaskItem: z.ZodType<ProjectPortalTaskItem, ProjectPortalTaskItem> = z.strictObject({
  id: zId,
  portalLinkId: zId,
  projectId: zId,
  taskId: zId,
  clientTitle: z.string().nullable(),
  clientSummary: z.string().nullable(),
  approvalRequired: z.boolean(),
  sortOrder: z.number().int(),
  addedBy: zId.nullable(),
  taskTitle: z.string().nullable(),
  taskStatus: zTaskStatus.nullable(),
  taskDue: z.string().nullable(),
  hiddenByLegalEntity: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export interface ProjectPortalFeedbackItem {
  id: string;
  portalLinkId: string;
  projectId: string;
  portalTaskId: string | null;
  verdict: ProjectPortalFeedbackVerdict;
  authorName: string;
  body: string | null;
  tainted: boolean;
  replyBody: string | null;
  repliedBy: string | null;
  repliedByName: string | null;
  repliedAt: string | null;
  replyCount: number;
  replyUpdatedAt: string | null;
  resolutionStatus: ProjectPortalFeedbackResolutionStatus;
  resolvedBy: string | null;
  resolvedByName: string | null;
  resolvedAt: string | null;
  resolutionNote: string | null;
  linkedTaskId: string | null;
  linkedTaskKey: string | null;
  createdAt: string;
}

export const zProjectPortalFeedbackItem: z.ZodType<ProjectPortalFeedbackItem, ProjectPortalFeedbackItem> =
  z.strictObject({
    id: zId,
    portalLinkId: zId,
    projectId: zId,
    portalTaskId: zId.nullable(),
    verdict: z.enum(PROJECT_PORTAL_FEEDBACK_VERDICTS),
    authorName: z.string(),
    body: z.string().nullable(),
    tainted: z.boolean(),
    replyBody: z.string().nullable(),
    repliedBy: zId.nullable(),
    repliedByName: z.string().nullable(),
    repliedAt: z.string().nullable(),
    replyCount: z.number().int().min(0),
    replyUpdatedAt: z.string().nullable(),
    resolutionStatus: z.enum(PROJECT_PORTAL_FEEDBACK_RESOLUTION_STATUSES),
    resolvedBy: zId.nullable(),
    resolvedByName: z.string().nullable(),
    resolvedAt: z.string().nullable(),
    resolutionNote: z.string().nullable(),
    linkedTaskId: zId.nullable(),
    linkedTaskKey: z.string().max(64).nullable(),
    createdAt: z.string(),
  });

export interface ProjectPortalUpdateItem {
  id: string;
  portalLinkId: string;
  projectId: string;
  title: string;
  bodyMd: string;
  status: ProjectPortalUpdateStatus;
  aiAssisted: boolean;
  publishedAt: string | null;
  publishedBy: string | null;
  publishedByName: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export const zProjectPortalUpdateItem: z.ZodType<ProjectPortalUpdateItem, ProjectPortalUpdateItem> = z.strictObject({
  id: zId,
  portalLinkId: zId,
  projectId: zId,
  title: z.string(),
  bodyMd: z.string(),
  status: z.enum(PROJECT_PORTAL_UPDATE_STATUSES),
  aiAssisted: z.boolean(),
  publishedAt: z.string().nullable(),
  publishedBy: zId.nullable(),
  publishedByName: z.string().nullable(),
  createdBy: zId,
  createdAt: z.string(),
  updatedAt: z.string(),
});

export interface ProjectPortalLinkItem {
  id: string;
  projectId: string;
  label: string;
  brand: ProjectPortalBrand | null;
  allowedEmails: string[] | null;
  allowClientFeedback: boolean;
  showDueDate: boolean;
  wikiNotebookId: string | null;
  showPaymentStrip: boolean;
  paymentBankAccountId: string | null;
  showRetainerStatement: boolean;
  allowHandoverCsat: boolean;
  showWarrantyCard?: boolean | undefined;
  allowDefectIntake?: boolean | undefined;
  state: ProjectPortalLinkState;
  expiresAt: string;
  revokedAt: string | null;
  createdBy: string;
  createdByName: string | null;
  canManage: boolean;
  approvalSummary: ProjectPortalApprovalSummary;
  tasks: ProjectPortalTaskItem[];
  feedback: ProjectPortalFeedbackItem[];
  updates: ProjectPortalUpdateItem[];
  createdAt: string;
  updatedAt: string;
}

export const zProjectPortalLinkItem: z.ZodType<ProjectPortalLinkItem, ProjectPortalLinkItem> = z.strictObject({
  id: zId,
  projectId: zId,
  label: z.string(),
  brand: zProjectPortalBrand.nullable(),
  allowedEmails: z.array(z.string()).nullable(),
  allowClientFeedback: z.boolean(),
  showDueDate: z.boolean(),
  wikiNotebookId: zId.nullable(),
  showPaymentStrip: z.boolean(),
  paymentBankAccountId: zId.nullable(),
  showRetainerStatement: z.boolean(),
  allowHandoverCsat: z.boolean(),
  showWarrantyCard: z.boolean().optional(),
  allowDefectIntake: z.boolean().optional(),
  state: z.enum(PROJECT_PORTAL_LINK_STATES),
  expiresAt: z.string(),
  revokedAt: z.string().nullable(),
  createdBy: zId,
  createdByName: z.string().nullable(),
  canManage: z.boolean(),
  approvalSummary: zProjectPortalApprovalSummary,
  tasks: z.array(zProjectPortalTaskItem),
  feedback: z.array(zProjectPortalFeedbackItem),
  updates: z.array(zProjectPortalUpdateItem),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export interface ProjectPortalLinkListInput {
  projectId: string;
}

export const zProjectPortalLinkListInput: z.ZodType<ProjectPortalLinkListInput, ProjectPortalLinkListInput> =
  z.strictObject({
    projectId: zId,
  });

export interface ProjectPortalLinkListResult {
  projectId: string;
  canWrite: boolean;
  canManage: boolean;
  links: ProjectPortalLinkItem[];
  clientTitleRequiredTaskIds?: string[] | undefined;
}

export const zProjectPortalLinkListResult: z.ZodType<ProjectPortalLinkListResult, ProjectPortalLinkListResult> =
  z.strictObject({
    projectId: zId,
    canWrite: z.boolean(),
    canManage: z.boolean(),
    links: z.array(zProjectPortalLinkItem),
    // The tasks of the project that came from a meeting (directly, through a recurring series of one, or from a roadmap item a meeting signal supports): the public page shows them only under a client title, so the forms say a client title is required (#6123).
    clientTitleRequiredTaskIds: z.array(zId).max(1000).optional(),
  });

export const zProjectPortalLinkCreateInput = z.strictObject({
  projectId: zId,
  label: zProjectPortalLabel,
  expiresInDays: zProjectPortalExpiryDays.default(PROJECT_PORTAL_EXPIRY_DAYS_DEFAULT),
  showDueDate: z.boolean().default(true),
  allowClientFeedback: z.boolean().default(false),
  allowedEmails: zProjectPortalAllowedEmails.optional(),
  brandName: zProjectPortalBrandName.nullable().optional(),
  brandAccent: zProjectPortalBrandAccent.nullable().optional(),
  brandLogo: zProjectPortalBrandLogo.nullable().optional(),
  hideBrandFooter: z.boolean().default(false),
  wikiNotebookId: zId.nullable().optional(),
  showPaymentStrip: z.boolean().default(false),
  paymentBankAccountId: zId.nullable().optional(),
  showRetainerStatement: z.boolean().default(false),
  allowHandoverCsat: z.boolean().default(false),
  showWarrantyCard: z.boolean().default(false),
  allowDefectIntake: z.boolean().default(false),
});
export type ProjectPortalLinkCreateInput = z.input<typeof zProjectPortalLinkCreateInput>;

export interface ProjectPortalLinkCreateResult {
  link: ProjectPortalLinkItem;
  token: string;
  portalPath: string;
}

export const zProjectPortalLinkCreateResult: z.ZodType<ProjectPortalLinkCreateResult, ProjectPortalLinkCreateResult> =
  z.strictObject({
    link: zProjectPortalLinkItem,
    token: z.string().regex(PROJECT_PORTAL_TOKEN_PATTERN),
    portalPath: z.string(),
  });

export const zProjectPortalLinkUpdateInput = z.strictObject({
  portalLinkId: zId,
  label: zProjectPortalLabel.optional(),
  expiresInDays: zProjectPortalExpiryDays.optional(),
  showDueDate: z.boolean().optional(),
  allowClientFeedback: z.boolean().optional(),
  allowedEmails: zProjectPortalAllowedEmails.nullable().optional(),
  brandName: zProjectPortalBrandName.nullable().optional(),
  brandAccent: zProjectPortalBrandAccent.nullable().optional(),
  brandLogo: zProjectPortalBrandLogo.nullable().optional(),
  hideBrandFooter: z.boolean().optional(),
  wikiNotebookId: zId.nullable().optional(),
  showPaymentStrip: z.boolean().optional(),
  paymentBankAccountId: zId.nullable().optional(),
  showRetainerStatement: z.boolean().optional(),
  allowHandoverCsat: z.boolean().optional(),
  showWarrantyCard: z.boolean().optional(),
  allowDefectIntake: z.boolean().optional(),
});
export type ProjectPortalLinkUpdateInput = z.input<typeof zProjectPortalLinkUpdateInput>;

export interface ProjectPortalLinkMutateResult {
  link: ProjectPortalLinkItem;
}

export const zProjectPortalLinkMutateResult: z.ZodType<ProjectPortalLinkMutateResult, ProjectPortalLinkMutateResult> =
  z.strictObject({
    link: zProjectPortalLinkItem,
  });

export const zProjectPortalLinkRotateInput = z.strictObject({
  portalLinkId: zId,
  expiresInDays: zProjectPortalExpiryDays.optional(),
});
export type ProjectPortalLinkRotateInput = z.input<typeof zProjectPortalLinkRotateInput>;

export const zProjectPortalLinkRevokeInput = z.strictObject({
  portalLinkId: zId,
});
export type ProjectPortalLinkRevokeInput = z.infer<typeof zProjectPortalLinkRevokeInput>;

export const zProjectPortalTaskAddInput = z.strictObject({
  portalLinkId: zId,
  taskId: zId,
  clientTitle: zProjectPortalTaskClientTitle.nullable().optional(),
  clientSummary: zProjectPortalTaskClientSummary.nullable().optional(),
  approvalRequired: z.boolean().default(false),
});
export type ProjectPortalTaskAddInput = z.input<typeof zProjectPortalTaskAddInput>;

export const zProjectPortalTaskUpdateInput = z.strictObject({
  portalTaskId: zId,
  clientTitle: zProjectPortalTaskClientTitle.nullable().optional(),
  clientSummary: zProjectPortalTaskClientSummary.nullable().optional(),
  approvalRequired: z.boolean().optional(),
});
export type ProjectPortalTaskUpdateInput = z.input<typeof zProjectPortalTaskUpdateInput>;

export interface ProjectPortalTaskMutateResult {
  portalTask: ProjectPortalTaskItem;
}

export const zProjectPortalTaskMutateResult: z.ZodType<ProjectPortalTaskMutateResult, ProjectPortalTaskMutateResult> =
  z.strictObject({
    portalTask: zProjectPortalTaskItem,
  });

export const zProjectPortalTaskRemoveInput = z.strictObject({
  portalTaskId: zId,
});
export type ProjectPortalTaskRemoveInput = z.infer<typeof zProjectPortalTaskRemoveInput>;

export interface ProjectPortalTaskRemoveResult {
  portalTaskId: string;
  removed: boolean;
}

export const zProjectPortalTaskRemoveResult: z.ZodType<ProjectPortalTaskRemoveResult, ProjectPortalTaskRemoveResult> =
  z.strictObject({
    portalTaskId: zId,
    removed: z.boolean(),
  });

export const zProjectPortalTaskReorderInput = z.strictObject({
  portalLinkId: zId,
  portalTaskIds: z.array(zId).min(1).max(PROJECT_PORTAL_TASKS_MAX),
});
export type ProjectPortalTaskReorderInput = z.infer<typeof zProjectPortalTaskReorderInput>;

export interface ProjectPortalTaskReorderResult {
  portalLinkId: string;
  tasks: ProjectPortalTaskItem[];
}

export const zProjectPortalTaskReorderResult: z.ZodType<
  ProjectPortalTaskReorderResult,
  ProjectPortalTaskReorderResult
> = z.strictObject({
  portalLinkId: zId,
  tasks: z.array(zProjectPortalTaskItem),
});

export const zProjectPortalFeedbackListInput = z.strictObject({
  portalLinkId: zId,
});
export type ProjectPortalFeedbackListInput = z.infer<typeof zProjectPortalFeedbackListInput>;

export interface ProjectPortalFeedbackListResult {
  portalLinkId: string;
  feedback: ProjectPortalFeedbackItem[];
}

export const zProjectPortalFeedbackListResult: z.ZodType<
  ProjectPortalFeedbackListResult,
  ProjectPortalFeedbackListResult
> = z.strictObject({
  portalLinkId: zId,
  feedback: z.array(zProjectPortalFeedbackItem),
});

export const zProjectPortalFeedbackReplyInput = z.strictObject({
  feedbackId: zId,
  replyBody: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_PORTAL_FEEDBACK_BODY_MAX)
    .refine(noNul, 'NUL is not allowed'),
});
export type ProjectPortalFeedbackReplyInput = z.input<typeof zProjectPortalFeedbackReplyInput>;

export interface ProjectPortalFeedbackReplyResult {
  feedback: ProjectPortalFeedbackItem;
}

export const zProjectPortalFeedbackReplyResult: z.ZodType<
  ProjectPortalFeedbackReplyResult,
  ProjectPortalFeedbackReplyResult
> = z.strictObject({
  feedback: zProjectPortalFeedbackItem,
});

const zProjectPortalFeedbackTaskPriority = z.enum(['none', 'low', 'medium', 'high', 'urgent']);

export const zProjectPortalFeedbackShareToCommsInput = z.strictObject({
  projectId: zId,
  feedbackId: zId,
  channelId: zId.optional(),
  threadId: zId.optional(),
  note: z
    .string()
    .trim()
    .max(PROJECT_PORTAL_FEEDBACK_SHARE_NOTE_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
});
export type ProjectPortalFeedbackShareToCommsInput = z.input<typeof zProjectPortalFeedbackShareToCommsInput>;

export const zProjectPortalFeedbackShareToCommsResult = z.strictObject({
  channelId: zId,
  threadId: zId,
  messageId: zId,
});
export type ProjectPortalFeedbackShareToCommsResult = z.infer<typeof zProjectPortalFeedbackShareToCommsResult>;

export const zProjectPortalFeedbackConvertToTaskInput = z.strictObject({
  projectId: zId,
  feedbackId: zId,
  title: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_PORTAL_FEEDBACK_TASK_TITLE_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
  priority: zProjectPortalFeedbackTaskPriority.optional(),
  fromDigest: z.boolean().optional(),
  digestSummary: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_PORTAL_FEEDBACK_DIGEST_SUMMARY_MAX)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
});
export type ProjectPortalFeedbackConvertToTaskInput = z.input<typeof zProjectPortalFeedbackConvertToTaskInput>;

export const zProjectPortalFeedbackConvertToTaskResult = z.strictObject({
  taskId: zId,
  projectTaskId: zId,
  taskKey: z.string().max(64).nullable(),
});
export type ProjectPortalFeedbackConvertToTaskResult = z.infer<typeof zProjectPortalFeedbackConvertToTaskResult>;

export const zProjectPortalFeedbackResolveInput = z.strictObject({
  feedbackId: zId,
  resolutionNote: zProjectPortalFeedbackResolutionNote.nullable().optional(),
});
export type ProjectPortalFeedbackResolveInput = z.input<typeof zProjectPortalFeedbackResolveInput>;

export const zProjectPortalFeedbackReopenInput = z.strictObject({
  feedbackId: zId,
});
export type ProjectPortalFeedbackReopenInput = z.infer<typeof zProjectPortalFeedbackReopenInput>;

export interface ProjectPortalFeedbackResolutionResult {
  feedbackId: string;
  portalLinkId: string;
  projectId: string;
  resolutionStatus: ProjectPortalFeedbackResolutionStatus;
  resolvedBy: string | null;
  resolvedAt: string | null;
}

export const zProjectPortalFeedbackResolutionResult: z.ZodType<
  ProjectPortalFeedbackResolutionResult,
  ProjectPortalFeedbackResolutionResult
> = z.strictObject({
  feedbackId: zId,
  portalLinkId: zId,
  projectId: zId,
  resolutionStatus: z.enum(PROJECT_PORTAL_FEEDBACK_RESOLUTION_STATUSES),
  resolvedBy: zId.nullable(),
  resolvedAt: z.string().nullable(),
});

export const zProjectPortalUpdateTitle = z
  .string()
  .trim()
  .min(1)
  .max(PROJECT_PORTAL_UPDATE_TITLE_MAX)
  .refine(noNul, 'NUL is not allowed');

export const zProjectPortalUpdateBodyMd = z
  .string()
  .trim()
  .min(1)
  .max(PROJECT_PORTAL_UPDATE_BODY_MAX)
  .refine(noNul, 'NUL is not allowed');

export const zProjectPortalUpdateSaveDraftInput = z.strictObject({
  portalLinkId: zId,
  updateId: zId.optional(),
  title: zProjectPortalUpdateTitle,
  bodyMd: zProjectPortalUpdateBodyMd,
  aiAssisted: z.boolean().default(false),
  // The meeting a new draft is made from (the meeting card sets it): the draft's text goes with that meeting while it is still a draft (#7196). Ignored when updateId is set; a draft made by hand has none.
  sourceMeetingId: zId.optional(),
});
export type ProjectPortalUpdateSaveDraftInput = z.input<typeof zProjectPortalUpdateSaveDraftInput>;

export const zProjectPortalUpdatePublishInput = z.strictObject({
  updateId: zId,
  // The `updatedAt` of the draft as the person saw it when they chose to publish (#7195): a draft edited since is refused (PORTAL_UPDATE_STALE) so text nobody opened is never made public.
  // Required (#7242): every caller names the version it looked at (the portal panel, and any MCP tool, Vy or automation publisher), so none publishes the latest text unguarded.
  expectedUpdatedAt: z.string().min(1).max(40),
});
export type ProjectPortalUpdatePublishInput = z.infer<typeof zProjectPortalUpdatePublishInput>;

export interface ProjectPortalUpdateMutateResult {
  update: ProjectPortalUpdateItem;
}

export const zProjectPortalUpdateMutateResult: z.ZodType<
  ProjectPortalUpdateMutateResult,
  ProjectPortalUpdateMutateResult
> = z.strictObject({
  update: zProjectPortalUpdateItem,
});

export const zProjectPortalUpdateDeleteInput = z.strictObject({
  updateId: zId,
});
export type ProjectPortalUpdateDeleteInput = z.infer<typeof zProjectPortalUpdateDeleteInput>;

export interface ProjectPortalUpdateDeleteResult {
  updateId: string;
  deleted: boolean;
}

export const zProjectPortalUpdateDeleteResult: z.ZodType<
  ProjectPortalUpdateDeleteResult,
  ProjectPortalUpdateDeleteResult
> = z.strictObject({
  updateId: zId,
  deleted: z.boolean(),
});

export const zProjectPortalUpdateDraftWithVyInput = z.strictObject({
  portalLinkId: zId,
  language: z.enum(['vi', 'en']).default('vi'),
  periodLabel: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .refine(noNul, 'NUL is not allowed')
    .optional(),
});
export type ProjectPortalUpdateDraftWithVyInput = z.input<typeof zProjectPortalUpdateDraftWithVyInput>;

export interface ProjectPortalUpdateDraftWithVyResult {
  ai: ProjectPortalAiState;
  title: string | null;
  bodyMd: string | null;
}

export const zProjectPortalUpdateDraftWithVyResult: z.ZodType<
  ProjectPortalUpdateDraftWithVyResult,
  ProjectPortalUpdateDraftWithVyResult
> = z.strictObject({
  ai: z.enum(PROJECT_PORTAL_AI_STATES),
  title: z.string().nullable(),
  bodyMd: z.string().nullable(),
});

export const PROJECT_PORTAL_FEEDBACK_DIGEST_FALLBACK_REASONS = [
  'ai_off',
  'budget_exceeded',
  'unavailable',
  'leak_refused',
] as const;
export type ProjectPortalFeedbackDigestFallbackReason =
  (typeof PROJECT_PORTAL_FEEDBACK_DIGEST_FALLBACK_REASONS)[number];

export interface ProjectPortalFeedbackDigestCounts {
  total: number;
  changesRequested: number;
  approved: number;
  comment: number;
  unreplied: number;
}

export const zProjectPortalFeedbackDigestCounts: z.ZodType<
  ProjectPortalFeedbackDigestCounts,
  ProjectPortalFeedbackDigestCounts
> = z.strictObject({
  total: z.number().int().min(0),
  changesRequested: z.number().int().min(0),
  approved: z.number().int().min(0),
  comment: z.number().int().min(0),
  unreplied: z.number().int().min(0),
});

export interface ProjectPortalFeedbackDigestItem {
  sourceFeedbackId: string;
  portalTaskId: string | null;
  taskTitle: string | null;
  verdict: ProjectPortalFeedbackVerdict;
  authorName: string;
  issueSummary: string;
  suggestedTaskTitle: string;
  draftReply: string;
}

export const zProjectPortalFeedbackDigestItem: z.ZodType<
  ProjectPortalFeedbackDigestItem,
  ProjectPortalFeedbackDigestItem
> = z.strictObject({
  sourceFeedbackId: zId,
  portalTaskId: zId.nullable(),
  taskTitle: z.string().nullable(),
  verdict: z.enum(PROJECT_PORTAL_FEEDBACK_VERDICTS),
  authorName: z.string(),
  issueSummary: z.string(),
  suggestedTaskTitle: z.string(),
  draftReply: z.string(),
});

export const zProjectPortalFeedbackDigestInput = z.strictObject({
  projectId: zId,
  portalLinkId: zId.optional(),
  locale: z.enum(['vi', 'en']).optional(),
});
export type ProjectPortalFeedbackDigestInput = z.input<typeof zProjectPortalFeedbackDigestInput>;

export interface ProjectPortalFeedbackDigestResult {
  projectId: string;
  portalLinkId: string | null;
  summary: string;
  counts: ProjectPortalFeedbackDigestCounts;
  items: ProjectPortalFeedbackDigestItem[];
  source: 'ai' | 'deterministic';
  fallbackReason?: ProjectPortalFeedbackDigestFallbackReason | undefined;
  tainted: true;
}

export const zProjectPortalFeedbackDigestResult: z.ZodType<
  ProjectPortalFeedbackDigestResult,
  ProjectPortalFeedbackDigestResult
> = z.strictObject({
  projectId: zId,
  portalLinkId: zId.nullable(),
  summary: z.string(),
  counts: zProjectPortalFeedbackDigestCounts,
  items: z.array(zProjectPortalFeedbackDigestItem),
  source: z.enum(['ai', 'deterministic']),
  fallbackReason: z.enum(PROJECT_PORTAL_FEEDBACK_DIGEST_FALLBACK_REASONS).optional(),
  tainted: z.literal(true),
});

export const PROJECT_PORTAL_REPLY_DRAFT_TONES = ['polite', 'concise'] as const;
export type ProjectPortalReplyDraftTone = (typeof PROJECT_PORTAL_REPLY_DRAFT_TONES)[number];

export const PROJECT_PORTAL_REPLY_DRAFT_FALLBACK_REASONS = [
  'ai_off',
  'budget_exceeded',
  'unavailable',
  'leak_refused',
] as const;
export type ProjectPortalReplyDraftFallbackReason =
  (typeof PROJECT_PORTAL_REPLY_DRAFT_FALLBACK_REASONS)[number];

export const zProjectPortalFeedbackDraftReplyInput = z.strictObject({
  projectId: zId,
  feedbackId: zId,
  tone: z.enum(PROJECT_PORTAL_REPLY_DRAFT_TONES).default('polite'),
  locale: z.enum(['vi', 'en']).optional(),
});
export type ProjectPortalFeedbackDraftReplyInput = z.input<typeof zProjectPortalFeedbackDraftReplyInput>;

export interface ProjectPortalFeedbackDraftReplyResult {
  projectId: string;
  portalLinkId: string;
  feedbackId: string;
  tone: ProjectPortalReplyDraftTone;
  locale: 'vi' | 'en';
  draftReply: string;
  source: 'ai' | 'deterministic';
  fallbackReason?: ProjectPortalReplyDraftFallbackReason | undefined;
  tainted: true;
  humanApprovalRequired: true;
}

export const zProjectPortalFeedbackDraftReplyResult: z.ZodType<
  ProjectPortalFeedbackDraftReplyResult,
  ProjectPortalFeedbackDraftReplyResult
> = z.strictObject({
  projectId: zId,
  portalLinkId: zId,
  feedbackId: zId,
  tone: z.enum(PROJECT_PORTAL_REPLY_DRAFT_TONES),
  locale: z.enum(['vi', 'en']),
  draftReply: z.string().min(1).max(PROJECT_PORTAL_FEEDBACK_BODY_MAX),
  source: z.enum(['ai', 'deterministic']),
  fallbackReason: z.enum(PROJECT_PORTAL_REPLY_DRAFT_FALLBACK_REASONS).optional(),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
});

export const PORTAL_OTP_MAIL_SOURCE = 'projects.portal.otp_request';
export const PORTAL_OTP_MAIL_TEMPLATE = 'projects.portal_otp';

export const zPortalOtpMailPayload = z.strictObject({
  lang: z.enum(['vi', 'en']).default('vi'),
  orgName: z.string().trim().min(1).max(200),
  portalLinkId: zId,
  portalLabel: z.string().trim().min(1).max(PROJECT_PORTAL_LABEL_MAX),
  otpId: zId,
  expiresAt: z.string().min(1).max(80),
});
export type PortalOtpMailPayload = z.infer<typeof zPortalOtpMailPayload>;

// --- Wave 17F (#8342): Per-Project Shareable Public Intake Forms -> Triage ---

export const zProjectIntakeTitle = z
  .string()
  .trim()
  .min(1)
  .max(PROJECT_INTAKE_TITLE_MAX)
  .refine(noNul, 'NUL is not allowed');

export const zProjectIntakeDescription = z
  .string()
  .trim()
  .max(PROJECT_INTAKE_DESCRIPTION_MAX)
  .refine(noNul, 'NUL is not allowed');

export interface ProjectIntakeFormItem {
  id: string;
  projectId: string;
  title: string;
  description: string | null;
  allowedFields: ProjectIntakeAllowedFields;
  customQuestions: ProjectIntakeCustomQuestion[];
  state: ProjectPortalLinkState;
  expiresAt: string | null;
  revokedAt: string | null;
  createdBy: string;
  createdByName: string | null;
  canManage: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectIntakeFormItemInput {
  id: string;
  projectId: string;
  title: string;
  description: string | null;
  allowedFields: ProjectIntakeAllowedFieldsInput;
  customQuestions: ProjectIntakeCustomQuestionInput[];
  state: ProjectPortalLinkState;
  expiresAt: string | null;
  revokedAt: string | null;
  createdBy: string;
  createdByName: string | null;
  canManage: boolean;
  createdAt: string;
  updatedAt: string;
}

export const zProjectIntakeFormItem: z.ZodType<ProjectIntakeFormItem, ProjectIntakeFormItemInput> = z.strictObject({
  id: zId,
  projectId: zId,
  title: z.string(),
  description: z.string().nullable(),
  allowedFields: zProjectIntakeAllowedFields,
  customQuestions: z.array(zProjectIntakeCustomQuestion).max(PROJECT_INTAKE_CUSTOM_QUESTIONS_MAX),
  state: z.enum(PROJECT_PORTAL_LINK_STATES),
  expiresAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
  createdBy: zId,
  createdByName: z.string().nullable(),
  canManage: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export interface ProjectIntakeFormListInput {
  projectId: string;
}

export const zProjectIntakeFormListInput: z.ZodType<ProjectIntakeFormListInput, ProjectIntakeFormListInput> =
  z.strictObject({
    projectId: zId,
  });

export interface ProjectIntakeFormListResult {
  projectId: string;
  canWrite: boolean;
  canManage: boolean;
  forms: ProjectIntakeFormItem[];
}

export interface ProjectIntakeFormListResultInput {
  projectId: string;
  canWrite: boolean;
  canManage: boolean;
  forms: ProjectIntakeFormItemInput[];
}

export const zProjectIntakeFormListResult: z.ZodType<ProjectIntakeFormListResult, ProjectIntakeFormListResultInput> =
  z.strictObject({
    projectId: zId,
    canWrite: z.boolean(),
    canManage: z.boolean(),
    forms: z.array(zProjectIntakeFormItem),
  });

export interface ProjectIntakeFormCreateParsed {
  projectId: string;
  title: string;
  description?: string | null | undefined;
  allowedFields?: ProjectIntakeAllowedFields | undefined;
  customQuestions?: ProjectIntakeCustomQuestion[] | undefined;
  expiresInDays?: number | null | undefined;
}

export interface ProjectIntakeFormCreateInput {
  projectId: string;
  title: string;
  description?: string | null | undefined;
  allowedFields?: ProjectIntakeAllowedFieldsInput | undefined;
  customQuestions?: ProjectIntakeCustomQuestionInput[] | undefined;
  expiresInDays?: number | null | undefined;
}

export const zProjectIntakeFormCreateInput: z.ZodType<ProjectIntakeFormCreateParsed, ProjectIntakeFormCreateInput> =
  z.strictObject({
    projectId: zId,
    title: zProjectIntakeTitle,
    description: zProjectIntakeDescription.nullable().optional(),
    allowedFields: zProjectIntakeAllowedFields.optional(),
    customQuestions: zProjectIntakeCustomQuestions.optional(),
    expiresInDays: zProjectPortalExpiryDays.nullable().optional(),
  });

export interface ProjectIntakeFormCreateResult {
  form: ProjectIntakeFormItem;
  token: string;
  intakePath: string;
}

export interface ProjectIntakeFormCreateResultInput {
  form: ProjectIntakeFormItemInput;
  token: string;
  intakePath: string;
}

export const zProjectIntakeFormCreateResult: z.ZodType<
  ProjectIntakeFormCreateResult,
  ProjectIntakeFormCreateResultInput
> = z.strictObject({
  form: zProjectIntakeFormItem,
  token: z.string().regex(PROJECT_INTAKE_TOKEN_PATTERN),
  intakePath: z.string(),
});

const zProjectIntakeFormUpdateFields = z.strictObject({
  intakeFormId: zId,
  title: zProjectIntakeTitle.optional(),
  description: zProjectIntakeDescription.nullable().optional(),
  allowedFields: zProjectIntakeAllowedFields.optional(),
  customQuestions: zProjectIntakeCustomQuestions.optional(),
  expiryDays: zProjectPortalExpiryDays.nullable().optional(),
  clearExpiry: z.boolean().optional(),
});

function validateProjectIntakeFormUpdateInput(
  value: {
    title?: string | undefined;
    description?: string | null | undefined;
    allowedFields?: ProjectIntakeAllowedFields | undefined;
    customQuestions?: ProjectIntakeCustomQuestion[] | undefined;
    expiryDays?: number | null | undefined;
    clearExpiry?: boolean | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  if (
    value.title === undefined &&
    value.description === undefined &&
    value.allowedFields === undefined &&
    value.customQuestions === undefined &&
    value.expiryDays === undefined &&
    value.clearExpiry !== true
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Cần cung cấp ít nhất một trường để cập nhật biểu mẫu',
    });
  }
  if (value.clearExpiry === true && value.expiryDays !== undefined && value.expiryDays !== null) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Không thể đồng thời đặt thời hạn mới và xóa thời hạn',
      path: ['expiryDays'],
    });
  }
}

export interface ProjectIntakeFormUpdateParsed {
  intakeFormId: string;
  title?: string | undefined;
  description?: string | null | undefined;
  allowedFields?: ProjectIntakeAllowedFields | undefined;
  customQuestions?: ProjectIntakeCustomQuestion[] | undefined;
  expiryDays?: number | null | undefined;
  clearExpiry?: boolean | undefined;
}

export interface ProjectIntakeFormUpdateInput {
  intakeFormId: string;
  title?: string | undefined;
  description?: string | null | undefined;
  allowedFields?: ProjectIntakeAllowedFieldsInput | undefined;
  customQuestions?: ProjectIntakeCustomQuestionInput[] | undefined;
  expiryDays?: number | null | undefined;
  clearExpiry?: boolean | undefined;
}

export interface ProjectIntakeFormUpdateRpcParsed extends ProjectIntakeFormUpdateParsed {
  idempotencyKey: string;
}

export interface ProjectIntakeFormUpdateRpcInput extends ProjectIntakeFormUpdateInput {
  idempotencyKey: string;
}

export const zProjectIntakeFormUpdateInput: z.ZodType<
  ProjectIntakeFormUpdateParsed,
  ProjectIntakeFormUpdateInput
> = zProjectIntakeFormUpdateFields.superRefine(validateProjectIntakeFormUpdateInput);

export const zProjectIntakeFormUpdateRpcInput: z.ZodType<
  ProjectIntakeFormUpdateRpcParsed,
  ProjectIntakeFormUpdateRpcInput
> = zProjectIntakeFormUpdateFields
  .extend({ idempotencyKey: zId })
  .superRefine(validateProjectIntakeFormUpdateInput);

export interface ProjectIntakeFormUpdateResult {
  id: string;
  projectId: string;
  state: ProjectPortalLinkState;
  expiresAt: string | null;
  updatedAt: string;
}

export const zProjectIntakeFormUpdateResult: z.ZodType<
  ProjectIntakeFormUpdateResult,
  ProjectIntakeFormUpdateResult
> = z.strictObject({
  id: zId,
  projectId: zId,
  state: z.enum(PROJECT_PORTAL_LINK_STATES),
  expiresAt: z.string().nullable(),
  updatedAt: z.string(),
});

export const zProjectIntakeFormRevokeInput = z.strictObject({
  intakeFormId: zId,
});
export type ProjectIntakeFormRevokeInput = z.infer<typeof zProjectIntakeFormRevokeInput>;

export interface ProjectIntakeFormMutateResult {
  form: ProjectIntakeFormItem;
}

export interface ProjectIntakeFormMutateResultInput {
  form: ProjectIntakeFormItemInput;
}

export const zProjectIntakeFormMutateResult: z.ZodType<
  ProjectIntakeFormMutateResult,
  ProjectIntakeFormMutateResultInput
> = z.strictObject({
  form: zProjectIntakeFormItem,
});

export interface ProjectIntakePublicView {
  title: string;
  description: string | null;
  projectName: string;
  org: string;
  allowedFields: ProjectIntakeAllowedFields;
  customQuestions?: ProjectIntakeCustomQuestion[] | undefined;
  expiresAt: string | null;
}

export interface ProjectIntakePublicViewInput {
  title: string;
  description: string | null;
  projectName: string;
  org: string;
  allowedFields: ProjectIntakeAllowedFieldsInput;
  customQuestions?: ProjectIntakeCustomQuestionInput[] | undefined;
  expiresAt: string | null;
}

export const zProjectIntakePublicView: z.ZodType<ProjectIntakePublicView, ProjectIntakePublicViewInput> =
  z.strictObject({
    title: z.string().max(PROJECT_INTAKE_TITLE_MAX),
    description: z.string().max(PROJECT_INTAKE_DESCRIPTION_MAX).nullable(),
    projectName: z.string().max(160),
    org: z.string().max(200),
    allowedFields: zProjectIntakeAllowedFields,
    customQuestions: z.array(zProjectIntakeCustomQuestion).max(PROJECT_INTAKE_CUSTOM_QUESTIONS_MAX).optional(),
    expiresAt: z.string().nullable(),
  });

export const PROJECT_INTAKE_PRIORITIES = ['urgent', 'high', 'medium', 'low', 'none'] as const;
export type ProjectIntakePriority = (typeof PROJECT_INTAKE_PRIORITIES)[number];

export interface ProjectIntakePublicSubmitInput {
  token: string;
  title: string;
  description?: string | null | undefined;
  priority?: ProjectIntakePriority | undefined;
  submitterName?: string | null | undefined;
  submitterContact?: string | null | undefined;
  customAnswers?: ProjectIntakeCustomAnswerInput[] | undefined;
}

export const zProjectIntakePublicSubmitInput: z.ZodType<
  ProjectIntakePublicSubmitInput,
  ProjectIntakePublicSubmitInput
> = z.strictObject({
  token: z.string().regex(PROJECT_INTAKE_TOKEN_PATTERN),
  title: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_INTAKE_SUBMIT_TITLE_MAX)
    .refine(noNul, 'NUL is not allowed'),
  description: z
    .string()
    .trim()
    .max(PROJECT_INTAKE_SUBMIT_DESC_MAX)
    .refine(noNul, 'NUL is not allowed')
    .nullable()
    .optional(),
  priority: z.enum(PROJECT_INTAKE_PRIORITIES).optional(),
  submitterName: z
    .string()
    .trim()
    .max(PROJECT_INTAKE_SUBMIT_NAME_MAX)
    .refine(noNul, 'NUL is not allowed')
    .nullable()
    .optional(),
  submitterContact: z
    .string()
    .trim()
    .max(PROJECT_INTAKE_SUBMIT_CONTACT_MAX)
    .refine(noNul, 'NUL is not allowed')
    .nullable()
    .optional(),
  customAnswers: z
    .array(zProjectIntakeCustomAnswerInput)
    .max(PROJECT_INTAKE_CUSTOM_QUESTIONS_MAX)
    .superRefine((items, ctx) => {
      const seen = new Set<string>();
      for (let i = 0; i < items.length; i += 1) {
        const key = items[i]!.key;
        if (seen.has(key)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Trùng mã câu hỏi "${key}"`,
            path: [i, 'key'],
          });
        }
        seen.add(key);
      }
      if (intakeUtf8Bytes(items) > PROJECT_INTAKE_CUSTOM_ANSWERS_MAX_BYTES) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Tổng dung lượng câu trả lời tùy chỉnh vượt quá giới hạn cho phép',
        });
      }
    })
    .optional(),
});

export interface ProjectIntakePublicSubmitResult {
  submitted: true;
  submittedAt: string;
}

export const zProjectIntakePublicSubmitResult: z.ZodType<
  ProjectIntakePublicSubmitResult,
  ProjectIntakePublicSubmitResult
> = z.strictObject({
  submitted: z.literal(true),
  submittedAt: z.string(),
});

// ---------------------------------------------------------------------------
// Client Portal Document Requests (#10250 Wave 32B Slice 1)
// ---------------------------------------------------------------------------

export interface ProjectPortalDocumentRequestItem {
  id: string;
  portalLinkId: string;
  projectId: string;
  portalTaskId: string | null;
  title: string;
  description: string | null;
  dueOn: string | null;
  status: ProjectPortalDocRequestStatus;
  reuploadNote: string | null;
  hasFile: boolean;
  filename: string | null;
  contentType: string | null;
  sizeBytes: number | null;
  uploadedAt: string | null;
  uploaderName: string | null;
  tainted: boolean;
  reviewedBy: string | null;
  reviewedByName: string | null;
  reviewedAt: string | null;
  createdBy: string | null;
  createdByName: string | null;
  createdAt: string;
  updatedAt: string;
}

export const zProjectPortalDocumentRequestItem: z.ZodType<
  ProjectPortalDocumentRequestItem,
  ProjectPortalDocumentRequestItem
> = z.strictObject({
  id: zId,
  portalLinkId: zId,
  projectId: zId,
  portalTaskId: zId.nullable(),
  title: z.string(),
  description: z.string().nullable(),
  dueOn: zLocalDate.nullable(),
  status: z.enum(PROJECT_PORTAL_DOC_REQUEST_STATUSES),
  reuploadNote: z.string().nullable(),
  hasFile: z.boolean(),
  filename: z.string().nullable(),
  contentType: z.string().nullable(),
  sizeBytes: z.number().int().positive().nullable(),
  uploadedAt: z.string().nullable(),
  uploaderName: z.string().nullable(),
  tainted: z.boolean(),
  reviewedBy: zId.nullable(),
  reviewedByName: z.string().nullable(),
  reviewedAt: z.string().nullable(),
  createdBy: zId.nullable(),
  createdByName: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const zProjectPortalDocRequestListInput = z.strictObject({
  projectId: zId,
  portalLinkId: zId.optional(),
});
export type ProjectPortalDocRequestListInput = z.infer<typeof zProjectPortalDocRequestListInput>;

export interface ProjectPortalDocRequestListResult {
  canManage: boolean;
  requests: ProjectPortalDocumentRequestItem[];
}

export const zProjectPortalDocRequestListResult: z.ZodType<
  ProjectPortalDocRequestListResult,
  ProjectPortalDocRequestListResult
> = z.strictObject({
  canManage: z.boolean(),
  requests: z.array(zProjectPortalDocumentRequestItem),
});

export const zProjectPortalDocRequestCreateInput = z.strictObject({
  projectId: zId,
  portalLinkId: zId,
  portalTaskId: zId.nullable().optional(),
  title: z
    .string()
    .trim()
    .min(1)
    .max(PROJECT_PORTAL_DOC_REQUEST_TITLE_MAX)
    .refine(noNul, 'NUL is not allowed'),
  description: z
    .string()
    .trim()
    .max(PROJECT_PORTAL_DOC_REQUEST_DESCRIPTION_MAX)
    .refine(noNul, 'NUL is not allowed')
    .nullable()
    .optional(),
  dueOn: zLocalDate.nullable().optional(),
});
export type ProjectPortalDocRequestCreateInput = z.input<typeof zProjectPortalDocRequestCreateInput>;

export interface ProjectPortalDocRequestMutateResult {
  request: ProjectPortalDocumentRequestItem;
}

export const zProjectPortalDocRequestMutateResult: z.ZodType<
  ProjectPortalDocRequestMutateResult,
  ProjectPortalDocRequestMutateResult
> = z.strictObject({
  request: zProjectPortalDocumentRequestItem,
});

export const zProjectPortalDocRequestReviewInput = z
  .strictObject({
    projectId: zId,
    requestId: zId,
    action: z.enum(PROJECT_PORTAL_DOC_REQUEST_REVIEW_ACTIONS),
    reuploadNote: z
      .string()
      .trim()
      .max(PROJECT_PORTAL_DOC_REQUEST_REUPLOAD_NOTE_MAX)
      .refine(noNul, 'NUL is not allowed')
      .nullable()
      .optional(),
  })
  .superRefine((val, ctx) => {
    if (val.action === 'request_reupload' && (!val.reuploadNote || val.reuploadNote.length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Vui lòng nhập lý do yêu cầu khách hàng tải lại tài liệu',
        path: ['reuploadNote'],
      });
    }
  });
export type ProjectPortalDocRequestReviewInput = z.input<typeof zProjectPortalDocRequestReviewInput>;

export const zProjectPortalDocRequestDeleteInput = z.strictObject({
  projectId: zId,
  requestId: zId,
});
export type ProjectPortalDocRequestDeleteInput = z.infer<typeof zProjectPortalDocRequestDeleteInput>;

export interface ProjectPortalDocRequestDeleteResult {
  id: string;
  deleted: true;
}

export const zProjectPortalDocRequestDeleteResult: z.ZodType<
  ProjectPortalDocRequestDeleteResult,
  ProjectPortalDocRequestDeleteResult
> = z.strictObject({
  id: zId,
  deleted: z.literal(true),
});

export const zProjectPortalDocRequestDownloadMetaInput = z.strictObject({
  requestId: zId,
});
export type ProjectPortalDocRequestDownloadMetaInput = z.infer<typeof zProjectPortalDocRequestDownloadMetaInput>;

export interface ProjectPortalDocRequestDownloadMetaResult {
  id: string;
  projectId: string;
  storageKey: string;
  filename: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  tainted: true;
}

export const zProjectPortalDocRequestDownloadMetaResult: z.ZodType<
  ProjectPortalDocRequestDownloadMetaResult,
  ProjectPortalDocRequestDownloadMetaResult
> = z.strictObject({
  id: zId,
  projectId: zId,
  storageKey: z.string().min(1),
  filename: z.string().min(1).max(255),
  contentType: z.string().min(1).max(200),
  sizeBytes: z.number().int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  tainted: z.literal(true),
});

// Wave 32B Slice 3 (#10331): Metered @Vy Missing-Docs Reminder Drafter
export const PROJECT_PORTAL_DOC_REMINDER_TONES = ['polite', 'firm'] as const;
export type ProjectPortalDocReminderTone = (typeof PROJECT_PORTAL_DOC_REMINDER_TONES)[number];

export const PROJECT_PORTAL_DOC_REMINDER_LOCALES = ['vi', 'en'] as const;
export type ProjectPortalDocReminderLocale = (typeof PROJECT_PORTAL_DOC_REMINDER_LOCALES)[number];

export const PROJECT_PORTAL_DOC_REMINDER_AI_STATES = [
  'used',
  'off',
  'paused',
  'budget',
  'busy',
  'empty',
  'forbidden',
  'refused',
  'failed',
] as const;
export type ProjectPortalDocReminderAiState = (typeof PROJECT_PORTAL_DOC_REMINDER_AI_STATES)[number];

export const PROJECT_PORTAL_DOC_REMINDER_SOURCES = ['ai', 'deterministic'] as const;
export type ProjectPortalDocReminderSource = (typeof PROJECT_PORTAL_DOC_REMINDER_SOURCES)[number];

export const PROJECT_PORTAL_DOC_REMINDER_FALLBACK_REASONS = [
  'empty',
  'forbidden',
  'ai_off',
  'paused',
  'budget_exceeded',
  'busy',
  'leak_refused',
  'unavailable',
] as const;
export type ProjectPortalDocReminderFallbackReason =
  (typeof PROJECT_PORTAL_DOC_REMINDER_FALLBACK_REASONS)[number];

export const PROJECT_PORTAL_DOC_REMINDER_ZALO_MAX = 1200;
export const PROJECT_PORTAL_DOC_REMINDER_EMAIL_SUBJECT_MAX = 180;
export const PROJECT_PORTAL_DOC_REMINDER_EMAIL_BODY_MAX = 2500;

export const zProjectPortalDocRequestReminderDraftInput = z.strictObject({
  projectId: zId,
  portalLinkId: zId.optional(),
  tone: z.enum(PROJECT_PORTAL_DOC_REMINDER_TONES).optional(),
  locale: z.enum(PROJECT_PORTAL_DOC_REMINDER_LOCALES).optional(),
});
export type ProjectPortalDocRequestReminderDraftInput = z.input<
  typeof zProjectPortalDocRequestReminderDraftInput
>;

export interface ProjectPortalDocRequestReminderDraftResult {
  projectId: string;
  portalLinkId: string | null;
  portalLabel: string | null;
  locale: ProjectPortalDocReminderLocale;
  tone: ProjectPortalDocReminderTone;
  aiState: ProjectPortalDocReminderAiState;
  source: ProjectPortalDocReminderSource;
  fallbackReason?: ProjectPortalDocReminderFallbackReason | undefined;
  zaloMessage: string;
  emailSubject: string;
  emailBody: string;
  missingCount: number;
  overdueCount: number;
  reuploadCount: number;
  tainted: true;
  humanApprovalRequired: true;
}

export const zProjectPortalDocRequestReminderDraftResult: z.ZodType<
  ProjectPortalDocRequestReminderDraftResult,
  ProjectPortalDocRequestReminderDraftResult
> = z.strictObject({
  projectId: zId,
  portalLinkId: zId.nullable(),
  portalLabel: z.string().max(120).nullable(),
  locale: z.enum(PROJECT_PORTAL_DOC_REMINDER_LOCALES),
  tone: z.enum(PROJECT_PORTAL_DOC_REMINDER_TONES),
  aiState: z.enum(PROJECT_PORTAL_DOC_REMINDER_AI_STATES),
  source: z.enum(PROJECT_PORTAL_DOC_REMINDER_SOURCES),
  fallbackReason: z.enum(PROJECT_PORTAL_DOC_REMINDER_FALLBACK_REASONS).optional(),
  zaloMessage: z.string().max(PROJECT_PORTAL_DOC_REMINDER_ZALO_MAX),
  emailSubject: z.string().max(PROJECT_PORTAL_DOC_REMINDER_EMAIL_SUBJECT_MAX),
  emailBody: z.string().max(PROJECT_PORTAL_DOC_REMINDER_EMAIL_BODY_MAX),
  missingCount: z.number().int().nonnegative(),
  overdueCount: z.number().int().nonnegative(),
  reuploadCount: z.number().int().nonnegative(),
  tainted: z.literal(true),
  humanApprovalRequired: z.literal(true),
});

// Wave 35A Slice 1 (#10803): Client Portal VietQR payment bank options & Handover CSAT management
export const zProjectPortalPaymentBankOptionsInput = z.strictObject({
  projectId: zId,
});
export type ProjectPortalPaymentBankOptionsInput = z.infer<typeof zProjectPortalPaymentBankOptionsInput>;

export interface ProjectPortalPaymentBankOption {
  id: string;
  bankAccount: string;
  accountNumber: string;
  bankCode: string | null;
  bankName: string | null;
  legalEntityId: string;
  vietQrSupported: boolean;
}

export const zProjectPortalPaymentBankOption: z.ZodType<
  ProjectPortalPaymentBankOption,
  ProjectPortalPaymentBankOption
> = z.strictObject({
  id: zId,
  bankAccount: z.string().max(32),
  accountNumber: z.string().max(64),
  bankCode: z.string().max(32).nullable(),
  bankName: z.string().max(120).nullable(),
  legalEntityId: zId,
  vietQrSupported: z.boolean(),
});

export interface ProjectPortalPaymentBankOptionsResult {
  projectId: string;
  financeAvailable: boolean;
  banks: ProjectPortalPaymentBankOption[];
}

export const zProjectPortalPaymentBankOptionsResult: z.ZodType<
  ProjectPortalPaymentBankOptionsResult,
  ProjectPortalPaymentBankOptionsResult
> = z.strictObject({
  projectId: zId,
  financeAvailable: z.boolean(),
  banks: z.array(zProjectPortalPaymentBankOption),
});

export interface ProjectPortalCsatItem {
  id: string;
  projectId: string;
  portalLinkId: string;
  targetKind: ProjectPortalCsatTargetKind;
  targetId: string;
  rating: number;
  authorName: string;
  note: string | null;
  allowTestimonialUse: boolean;
  tainted: true;
  recoveryStatus: ProjectPortalCsatRecoveryStatus;
  recoveryNote: string | null;
  resolvedBy: string | null;
  resolvedByName: string | null;
  resolvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export const zProjectPortalCsatItem: z.ZodType<ProjectPortalCsatItem, ProjectPortalCsatItem> = z.strictObject({
  id: zId,
  projectId: zId,
  portalLinkId: zId,
  targetKind: z.enum(PROJECT_PORTAL_CSAT_TARGET_KINDS),
  targetId: zId,
  rating: z.number().int().min(1).max(5),
  authorName: z.string().min(1).max(PROJECT_PORTAL_CSAT_AUTHOR_MAX),
  note: z.string().max(PROJECT_PORTAL_CSAT_NOTE_MAX).nullable(),
  allowTestimonialUse: z.boolean(),
  tainted: z.literal(true),
  recoveryStatus: z.enum(PROJECT_PORTAL_CSAT_RECOVERY_STATUSES),
  recoveryNote: z.string().max(PROJECT_PORTAL_CSAT_RECOVERY_NOTE_MAX).nullable(),
  resolvedBy: zId.nullable(),
  resolvedByName: z.string().nullable(),
  resolvedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export interface ProjectPortalCsatSummary {
  totalCount: number;
  averageRating: string | null;
  needsRecoveryCount: number;
  acknowledgedCount: number;
  resolvedCount: number;
  testimonialOptInCount: number;
}

export const zProjectPortalCsatSummary: z.ZodType<ProjectPortalCsatSummary, ProjectPortalCsatSummary> =
  z.strictObject({
    totalCount: z.number().int().nonnegative(),
    averageRating: z.string().max(16).nullable(),
    needsRecoveryCount: z.number().int().nonnegative(),
    acknowledgedCount: z.number().int().nonnegative(),
    resolvedCount: z.number().int().nonnegative(),
    testimonialOptInCount: z.number().int().nonnegative(),
  });

export const zProjectPortalCsatListInput = z.strictObject({
  projectId: zId,
  portalLinkId: zId.optional(),
  recoveryStatus: z.enum(PROJECT_PORTAL_CSAT_RECOVERY_STATUSES).optional(),
});
export type ProjectPortalCsatListInput = z.infer<typeof zProjectPortalCsatListInput>;

export interface ProjectPortalCsatListResult {
  projectId: string;
  canManage: boolean;
  summary: ProjectPortalCsatSummary;
  ratings: ProjectPortalCsatItem[];
}

export const zProjectPortalCsatListResult: z.ZodType<ProjectPortalCsatListResult, ProjectPortalCsatListResult> =
  z.strictObject({
    projectId: zId,
    canManage: z.boolean(),
    summary: zProjectPortalCsatSummary,
    ratings: z.array(zProjectPortalCsatItem),
  });

export const zProjectPortalCsatResolveInput = z.strictObject({
  projectId: zId,
  ratingId: zId,
  status: z.enum(PROJECT_PORTAL_CSAT_RESOLVE_STATUSES),
  recoveryNote: z
    .string()
    .trim()
    .max(PROJECT_PORTAL_CSAT_RECOVERY_NOTE_MAX)
    .refine(noNul, 'NUL is not allowed')
    .nullable()
    .optional(),
});
export type ProjectPortalCsatResolveInput = z.input<typeof zProjectPortalCsatResolveInput>;

export interface ProjectPortalCsatResolveResult {
  rating: ProjectPortalCsatItem;
}

export const zProjectPortalCsatResolveResult: z.ZodType<
  ProjectPortalCsatResolveResult,
  ProjectPortalCsatResolveResult
> = z.strictObject({
  rating: zProjectPortalCsatItem,
});
