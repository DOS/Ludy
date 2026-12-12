// SPDX-License-Identifier: AGPL-3.0-only
// Public Read-Only Share-to-Web Note Links contract (Wave 17A Slice 2, Refs #8344, Refs #8337).
// 256-bit capability links (43-char base64url, stored only as SHA-256 token_hash),
// shared org notes only (strictly forbidden on visibility = 'private'),
// optional expiry, instant revocation, and optional 6-digit email OTP mirroring ADR-0062.
import { z } from 'zod';
import { zId } from './schemas.ts';

export const NOTE_SHARE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const NOTE_SHARE_PAGE_PREFIX = '/-/note';
export const NOTE_SHARE_SESSION_HEADER = 'x-ludy-note-share-session';
export const NOTE_SHARE_OTP_MAIL_TEMPLATE = 'notes.share_otp';
export const NOTE_SHARE_OTP_CODE_PATTERN = /^\d{6}$/;
export const NOTE_SHARE_EMAILS_MAX = 20;
export const NOTE_SHARE_LINKS_MAX = 20;
export const NOTE_SHARE_EXPIRY_DAYS_MIN = 1;
export const NOTE_SHARE_EXPIRY_DAYS_MAX = 365;

const noNul = (s: string) => !s.includes('\u0000');

export const zNoteShareEmail = z
  .string()
  .trim()
  .toLowerCase()
  .email()
  .max(254)
  .refine(noNul, 'NUL is not allowed');

export const zNoteShareAllowedEmails = z.array(zNoteShareEmail).max(NOTE_SHARE_EMAILS_MAX);

export const zNoteShareExpiryDays = z
  .number()
  .int()
  .min(NOTE_SHARE_EXPIRY_DAYS_MIN)
  .max(NOTE_SHARE_EXPIRY_DAYS_MAX);

export const zNoteShareLinkCreate = z.strictObject({
  noteId: zId,
  requireOtp: z.boolean().optional(),
  allowedEmails: zNoteShareAllowedEmails.nullable().optional(),
  expiresInDays: zNoteShareExpiryDays.nullable().optional(),
});
export type NoteShareLinkCreate = z.infer<typeof zNoteShareLinkCreate>;

export const zNoteShareLinkItem = z.strictObject({
  id: zId,
  noteId: zId,
  requireOtp: z.boolean(),
  allowedEmails: z.array(z.string()).nullable(),
  expiresAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
  createdBy: zId,
  createdAt: z.string(),
  updatedAt: z.string(),
  active: z.boolean(),
});
export type NoteShareLinkItem = z.infer<typeof zNoteShareLinkItem>;

export const zNoteShareLinkCreated = z.strictObject({
  link: zNoteShareLinkItem,
  token: z.string().regex(NOTE_SHARE_TOKEN_PATTERN),
});
export type NoteShareLinkCreated = z.infer<typeof zNoteShareLinkCreated>;

export const zNoteShareLinkListInput = z.strictObject({
  noteId: zId,
});
export type NoteShareLinkListInput = z.infer<typeof zNoteShareLinkListInput>;

export const zNoteShareLinkRevokeInput = z.strictObject({
  shareLinkId: zId,
});
export type NoteShareLinkRevokeInput = z.infer<typeof zNoteShareLinkRevokeInput>;

export const zNoteShareLinkRevoked = z.strictObject({
  id: zId,
  noteId: zId,
  revokedAt: z.string(),
});
export type NoteShareLinkRevoked = z.infer<typeof zNoteShareLinkRevoked>;

export const zNoteSharePublicOtpGateView = z.strictObject({
  requiresEmailOtp: z.literal(true),
  org: z.string().max(200),
  expiresAt: z.string().nullable(),
});
export type NoteSharePublicOtpGateView = z.infer<typeof zNoteSharePublicOtpGateView>;

export const zNoteSharePublicOpenView = z.strictObject({
  requiresEmailOtp: z.literal(false),
  org: z.string().max(200),
  title: z.string().max(500),
  body: z.string().max(200_000),
  tags: z.array(z.string().max(100)).max(100),
  updatedAt: z.string(),
  expiresAt: z.string().nullable(),
});
export type NoteSharePublicOpenView = z.infer<typeof zNoteSharePublicOpenView>;

export const zNoteSharePublicView = z.discriminatedUnion('requiresEmailOtp', [
  zNoteSharePublicOtpGateView,
  zNoteSharePublicOpenView,
]);
export type NoteSharePublicView = z.infer<typeof zNoteSharePublicView>;

export const zNoteShareOtpRequestInput = z.strictObject({
  token: z.string().regex(NOTE_SHARE_TOKEN_PATTERN),
  email: zNoteShareEmail,
});
export type NoteShareOtpRequestInput = z.infer<typeof zNoteShareOtpRequestInput>;

export const zNoteShareOtpRequestResult = z.strictObject({
  sent: z.literal(true),
});
export type NoteShareOtpRequestResult = z.infer<typeof zNoteShareOtpRequestResult>;

export const zNoteShareOtpVerifyInput = z.strictObject({
  token: z.string().regex(NOTE_SHARE_TOKEN_PATTERN),
  email: zNoteShareEmail,
  code: z.string().trim().regex(NOTE_SHARE_OTP_CODE_PATTERN),
});
export type NoteShareOtpVerifyInput = z.infer<typeof zNoteShareOtpVerifyInput>;

export const zNoteShareOtpVerifyResult = z.strictObject({
  verified: z.literal(true),
  sessionToken: z.string().min(10).max(700),
});
export type NoteShareOtpVerifyResult = z.infer<typeof zNoteShareOtpVerifyResult>;

export const zNoteShareOtpMailPayload = z.strictObject({
  lang: z.enum(['vi', 'en']).default('vi'),
  orgName: z.string().min(1).max(200),
  shareLinkId: zId,
  otpId: zId,
  expiresAt: z.string(),
});
export type NoteShareOtpMailPayload = z.infer<typeof zNoteShareOtpMailPayload>;
