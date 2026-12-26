// SPDX-License-Identifier: AGPL-3.0-only
// Public edge handlers for Native Post-Order & Post-Booking CSAT Collector (/-/feedback#<token>, #12508, Wave G4):
// - The SPA reads the opaque 43-char 256-bit base64url token strictly from window.location.hash and posts it
//   in a JSON body (never in URL query/path) to POST /api/feedback/view and POST /api/feedback/submit.
// - Every handler checks ADR-0053 publicPageAllowed(runtime, { module: 'crm', kind: 'feedback_link' }, token)
//   before running the ludy_app SECURITY DEFINER SQL RPC; any bad, expired, revoked, erased, off-org, or
//   unentitled token returns null (uniform opaque 404).
// - Zero internal UUIDs and zero customer PII (phone, email, address) are returned.
import { sql } from 'kysely';
import { z } from 'zod';
import {
  FEEDBACK_TOKEN_PATTERN,
  zFeedbackPublicSubmitInput,
  zFeedbackPublicSubmitResult,
  zFeedbackPublicView,
  type FeedbackPublicSubmitResult,
  type FeedbackPublicView,
} from '@ludy/kernel-contract';
import { DomainError, type Runtime } from '@ludy/kernel-runtime';
import { publicPageAllowed } from './public-page-gate.ts';

export const FEEDBACK_VIEWS_PER_MINUTE = 60;
export const FEEDBACK_SUBMITS_PER_MINUTE = 10;

const zTokenBody = z.strictObject({
  token: z.string().regex(FEEDBACK_TOKEN_PATTERN),
});

function extractToken(body: unknown): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const raw = (body as { token?: unknown }).token;
  return typeof raw === 'string' && FEEDBACK_TOKEN_PATTERN.test(raw) ? raw : null;
}

// null: a malformed body, or a token that names no live non-erased feedback link (uniform opaque 404).
export async function feedbackLinkView(runtime: Runtime, body: unknown): Promise<FeedbackPublicView | null> {
  const input = zTokenBody.safeParse(body);
  if (!input.success) return null;
  if (!(await publicPageAllowed(runtime, { module: 'crm', kind: 'feedback_link' }, input.data.token))) return null;
  const raw = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ page: unknown }>`
      SELECT ludy_crm.feedback_link_view(${input.data.token}) AS page
    `.execute(db);
    return rows[0]?.page ?? null;
  });
  if (!raw) return null;
  const parsed = zFeedbackPublicView.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

// Single-submission idempotent CSAT submit via signed feedback link (#12508):
// - Invalid/expired/revoked/erased/off-org token -> uniform null (404).
// - Invalid rating/comment/displayName on a live token -> 422 VALIDATION.
export async function feedbackLinkSubmit(runtime: Runtime, body: unknown): Promise<FeedbackPublicSubmitResult | null> {
  const token = extractToken(body);
  if (!token) return null;
  if (!(await publicPageAllowed(runtime, { module: 'crm', kind: 'feedback_link' }, token))) return null;
  const parsed = zFeedbackPublicSubmitInput.safeParse(body);
  if (!parsed.success) {
    throw new DomainError('VALIDATION', 422, 'Thông tin đánh giá không hợp lệ. Vui lòng chọn số sao và kiểm tra nội dung nhập.');
  }
  const d = parsed.data;
  const raw = await runtime.orgless(async (db) => {
    try {
      const { rows } = await sql<{ result: unknown }>`
        SELECT ludy_crm.feedback_link_submit(
          ${d.token},
          ${d.rating}::smallint,
          ${d.comment ?? null},
          ${d.publicConsent ?? false},
          ${d.displayName ?? null}
        ) AS result
      `.execute(db);
      return rows[0]?.result ?? null;
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (code === '22023') {
        throw new DomainError('VALIDATION', 422, 'Thông tin đánh giá không hợp lệ');
      }
      throw error;
    }
  });
  if (!raw) return null;
  const checked = zFeedbackPublicSubmitResult.safeParse(raw);
  return checked.success ? checked.data : null;
}
