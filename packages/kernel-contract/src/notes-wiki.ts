// SPDX-License-Identifier: AGPL-3.0-only
// Public Read-Only Multi-Page Notebook Wiki Share Links contract (Wave 34D Slice 1, Refs #10619).
// 256-bit capability links (43-char base64url, stored only as SHA-256 token_hash),
// shared org notebooks only (strictly forbidden on visibility = 'private'),
// optional expiry, instant revocation, and optional 6-digit email OTP mirroring ADR-0062.
import { z } from 'zod';
import { zId } from './schemas.ts';

export const NOTEBOOK_SHARE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const NOTEBOOK_SHARE_PAGE_PREFIX = '/-/wiki';
export const NOTEBOOK_SHARE_TOKEN_HEADER = 'x-ludy-wiki-token';
export const NOTEBOOK_SHARE_SESSION_HEADER = 'x-ludy-wiki-share-session';
export const NOTEBOOK_SHARE_OTP_MAIL_TEMPLATE = 'notes.wiki_otp';
export const NOTEBOOK_SHARE_OTP_CODE_PATTERN = /^\d{6}$/;
export const NOTEBOOK_SHARE_EMAILS_MAX = 20;
export const NOTEBOOK_SHARE_LINKS_MAX = 20;
export const NOTEBOOK_SHARE_EXPIRY_DAYS_MIN = 1;
export const NOTEBOOK_SHARE_EXPIRY_DAYS_MAX = 365;
export const NOTEBOOK_SHARE_MAX_PAGES = 100;
export const NOTEBOOK_SHARE_MAX_DEPTH = 5;

const noNul = (s: string) => !s.includes('\u0000');

export const zNotebookShareEmail = z
  .string()
  .trim()
  .toLowerCase()
  .email()
  .max(254)
  .refine(noNul, 'NUL is not allowed');

export const zNotebookShareAllowedEmails = z.array(zNotebookShareEmail).max(NOTEBOOK_SHARE_EMAILS_MAX);

export const zNotebookShareExpiryDays = z
  .number()
  .int()
  .min(NOTEBOOK_SHARE_EXPIRY_DAYS_MIN)
  .max(NOTEBOOK_SHARE_EXPIRY_DAYS_MAX);

export const zNotebookShareLinkCreate = z.strictObject({
  notebookId: zId,
  requireOtp: z.boolean().optional(),
  allowedEmails: zNotebookShareAllowedEmails.nullable().optional(),
  expiresInDays: zNotebookShareExpiryDays.nullable().optional(),
});
export type NotebookShareLinkCreate = z.infer<typeof zNotebookShareLinkCreate>;

export const zNotebookShareLinkItem = z.strictObject({
  id: zId,
  notebookId: zId,
  requireOtp: z.boolean(),
  allowedEmails: z.array(z.string()).nullable(),
  expiresAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
  createdBy: zId,
  createdAt: z.string(),
  updatedAt: z.string(),
  active: z.boolean(),
});
export type NotebookShareLinkItem = z.infer<typeof zNotebookShareLinkItem>;

export const zNotebookShareLinkCreated = z.strictObject({
  link: zNotebookShareLinkItem,
  token: z.string().regex(NOTEBOOK_SHARE_TOKEN_PATTERN),
});
export type NotebookShareLinkCreated = z.infer<typeof zNotebookShareLinkCreated>;

export const zNotebookShareLinkListInput = z.strictObject({
  notebookId: zId,
});
export type NotebookShareLinkListInput = z.infer<typeof zNotebookShareLinkListInput>;

export const zNotebookShareLinkRevokeInput = z.strictObject({
  shareLinkId: zId,
});
export type NotebookShareLinkRevokeInput = z.infer<typeof zNotebookShareLinkRevokeInput>;

export const zNotebookShareLinkRevoked = z.strictObject({
  id: zId,
  notebookId: zId,
  revokedAt: z.string(),
});
export type NotebookShareLinkRevoked = z.infer<typeof zNotebookShareLinkRevoked>;

export const zNotebookSharePublicPage = z.strictObject({
  id: zId,
  parentNoteId: zId.nullable(),
  depth: z.number().int().min(0).max(NOTEBOOK_SHARE_MAX_DEPTH - 1),
  title: z.string().max(500),
  body: z.string().max(200_000),
  tags: z.array(z.string().max(100)).max(100),
  updatedAt: z.string(),
});
export type NotebookSharePublicPage = z.infer<typeof zNotebookSharePublicPage>;

export const zNotebookSharePublicOtpGateView = z.strictObject({
  requiresEmailOtp: z.literal(true),
  org: z.string().max(200),
  notebookName: z.string().max(120),
  expiresAt: z.string().nullable(),
});
export type NotebookSharePublicOtpGateView = z.infer<typeof zNotebookSharePublicOtpGateView>;

export const zNotebookSharePublicOpenView = z.strictObject({
  requiresEmailOtp: z.literal(false),
  org: z.string().max(200),
  notebookId: zId,
  notebookName: z.string().max(120),
  pages: z.array(zNotebookSharePublicPage).max(NOTEBOOK_SHARE_MAX_PAGES),
  expiresAt: z.string().nullable(),
});
export type NotebookSharePublicOpenView = z.infer<typeof zNotebookSharePublicOpenView>;

export const zNotebookSharePublicView = z.discriminatedUnion('requiresEmailOtp', [
  zNotebookSharePublicOtpGateView,
  zNotebookSharePublicOpenView,
]);
export type NotebookSharePublicView = z.infer<typeof zNotebookSharePublicView>;

export const zNotebookShareOtpRequestInput = z.strictObject({
  token: z.string().regex(NOTEBOOK_SHARE_TOKEN_PATTERN),
  email: zNotebookShareEmail,
});
export type NotebookShareOtpRequestInput = z.infer<typeof zNotebookShareOtpRequestInput>;

export const zNotebookShareOtpRequestResult = z.strictObject({
  sent: z.literal(true),
});
export type NotebookShareOtpRequestResult = z.infer<typeof zNotebookShareOtpRequestResult>;

export const zNotebookShareOtpVerifyInput = z.strictObject({
  token: z.string().regex(NOTEBOOK_SHARE_TOKEN_PATTERN),
  email: zNotebookShareEmail,
  code: z.string().trim().regex(NOTEBOOK_SHARE_OTP_CODE_PATTERN),
});
export type NotebookShareOtpVerifyInput = z.infer<typeof zNotebookShareOtpVerifyInput>;

export const zNotebookShareOtpVerifyResult = z.strictObject({
  verified: z.literal(true),
  sessionToken: z.string().min(10).max(700),
});
export type NotebookShareOtpVerifyResult = z.infer<typeof zNotebookShareOtpVerifyResult>;

export const zNotebookShareOtpMailPayload = z.strictObject({
  lang: z.enum(['vi', 'en']).default('vi'),
  orgName: z.string().min(1).max(200),
  shareLinkId: zId,
  otpId: zId,
  expiresAt: z.string(),
});
export type NotebookShareOtpMailPayload = z.infer<typeof zNotebookShareOtpMailPayload>;
