// SPDX-License-Identifier: AGPL-3.0-only
// The public side of client review links (#589, #9796): the review page sends the link's token and gets the post as
// each channel shows it, or records the client's answer (optionally pinned to an image coordinate or video timestamp).
// All calls run the migration's definers on the control plane as the API login role; the token is the only credential,
// and nothing else of the org comes back.
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import { DomainError, readVerified, type BlobStore, type Runtime } from '@ludy/kernel-runtime';
import { publicPageAllowed } from './public-page-gate.ts';
import type { RateLimiter } from './rate-limit.ts';
import type { PageBrand } from './report-link.ts';

export const REVIEW_VIEWS_PER_MINUTE = 60;
export const REVIEW_ANSWERS_PER_MINUTE = 10;
export const REVIEW_ANSWERS_PER_TOKEN_PER_MINUTE = 20;
// The post's files on the review page (#624): a page of five images asks five times, so its own, larger budget.
export const REVIEW_FILES_PER_MINUTE = 120;
// The largest file the page gets through the API when the store hands out no download URL (local disk): a whole
// file is read to check its hash, so a larger video shows as a count, as before.
export const REVIEW_FILE_MAX_BYTES = 25 * 1024 * 1024;
export const REVIEW_PIN_MAX_TIMESTAMP_MS = 86_400_000;

const zToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const zView = z.strictObject({ token: zToken });
const zFile = z.strictObject({ token: zToken, fileId: z.string().uuid() });
// No NUL: PostgreSQL text cannot hold it, and it would end as a server error rather than a refusal.
const zText = (max: number) => z.string().trim().max(max).refine((s) => !s.includes('\u0000'), 'NUL is not allowed');
const zPinCoord = z.number().finite().min(0).max(1);
// Optional media pin (#9796): either an image coordinate (x, y in [0, 1]) or a video timestamp (timestampMs >= 0 int),
// never both and never neither.
export const zReviewPin = z.union([
  z.strictObject({ mediaId: z.string().uuid(), x: zPinCoord, y: zPinCoord }),
  z.strictObject({ mediaId: z.string().uuid(), timestampMs: z.number().int().min(0).max(REVIEW_PIN_MAX_TIMESTAMP_MS) }),
]);
const zAnswer = z.strictObject({
  token: zToken,
  // The post answered on a plan link (#902); a single-post link's answer names none.
  postId: z.string().uuid().optional(),
  name: zText(100).pipe(z.string().min(1)),
  verdict: z.enum(['approved', 'changes_requested', 'comment']),
  body: zText(2000).optional(),
  pin: zReviewPin.optional(),
});

// signature (#1190): the variant's signature, sent after the body, or null; the page appends it as effectiveContent does.
type ReviewChannel = { provider: string; channel: string; status: string; body: string; signature: string | null; title: string | null; linkUrl: string | null };
export type ReviewAnswerPin = { fileId: string; x: number | null; y: number | null; timestampMs: number | null };
// reply (#1301): the team's reply under the answer, which the page signs with the org's name, or null.
// pin & resolvedAt (#9796): optional media pin and resolution timestamp (never member name or id).
type ReviewAnswer = {
  id: string;
  name: string;
  verdict: string;
  body: string | null;
  at: string;
  reply: { body: string; at: string } | null;
  pin: ReviewAnswerPin | null;
  resolvedAt: string | null;
};
export interface ReviewPostPage {
  kind?: undefined;
  org: string;
  // The org's white-label branding (#1053), or null.
  brand: PageBrand | null;
  expiresAt: string;
  changed: boolean;
  acceptsFeedback: boolean;
  channels: (ReviewChannel & { mediaCount: number })[];
  feedback: ReviewAnswer[];
}
// A plan link's page (#902): its posts in schedule order, each with its files' ids, or only gone when cancelled since.
// Each post's body comes once (#930): a channel's body is null when it shows the post's body.
export interface ReviewPlanPage {
  kind: 'plan';
  org: string;
  brand: PageBrand | null;
  expiresAt: string;
  from: string | null;
  to: string | null;
  posts: (
    | { id: string; gone: true }
    | {
        id: string;
        gone: false;
        at: string | null;
        changed: boolean;
        acceptsFeedback: boolean;
        body: string | null;
        channels: (Omit<ReviewChannel, 'body'> & { body: string | null; media: { id: string; type: string }[] })[];
        answers: number;
        feedback: ReviewAnswer[];
      }
  )[];
}
export type ReviewPage = ReviewPostPage | ReviewPlanPage;

function tokenBucketKey(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

// null: a malformed body, or a token that names no live link (the same answer either way).
export async function reviewView(runtime: Runtime, body: unknown): Promise<ReviewPage | null> {
  const input = zView.safeParse(body);
  if (!input.success) return null;
  if (!(await publicPageAllowed(runtime, { module: 'social', kind: 'review_link' }, input.data.token))) return null;
  return runtime.orgless(async (db) => {
    const { rows } = await sql<{ page: ReviewPage | null }>`SELECT ludy_social.review_link_view(${input.data.token}) AS page`.execute(db);
    return rows[0]?.page ?? null;
  });
}

// Each channel's files on a live link (ids and types), in the order of the view's channels; null otherwise.
export async function reviewMedia(runtime: Runtime, body: unknown): Promise<{ id: string; type: string }[][] | null> {
  const input = zView.safeParse(body);
  if (!input.success) return null;
  if (!(await publicPageAllowed(runtime, { module: 'social', kind: 'review_link' }, input.data.token))) return null;
  return runtime.orgless(async (db) => {
    const { rows } = await sql<{ media: { id: string; type: string }[][] | null }>`SELECT ludy_social.review_link_media(${input.data.token}) AS media`.execute(db);
    return rows[0]?.media ?? null;
  });
}

export type ReviewFile = { url: string } | { bytes: Uint8Array; type: string; filename: string };

// One file a channel of the link's post shows: a short-lived download URL where the store makes one, else its bytes
// (checked against the recorded sha256). null: a malformed body, a dead link, or a file the post does not show.
export async function reviewFile(
  runtime: Runtime,
  store: Pick<BlobStore, 'get' | 'direct'>,
  body: unknown,
): Promise<ReviewFile | null> {
  const input = zFile.safeParse(body);
  if (!input.success) return null;
  if (!(await publicPageAllowed(runtime, { module: 'social', kind: 'review_link' }, input.data.token))) return null;
  const meta = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ file: { key: string; generation: string | null; sha256: string; type: string; size: string | number; filename: string } | null }>`SELECT ludy_social.review_link_file(${input.data.token}, ${input.data.fileId}::uuid) AS file`.execute(db);
    return rows[0]?.file ?? null;
  });
  if (!meta) return null;
  const ref = { key: meta.key, generation: meta.generation, sha256: meta.sha256 };
  const url = store.direct ? await store.direct.presignDownload(ref, { filename: meta.filename, contentType: meta.type }) : null;
  if (url) return { url };
  if (Number(meta.size) > REVIEW_FILE_MAX_BYTES) throw new DomainError('TOO_LARGE', 413, 'Tệp này quá lớn để xem trên trang duyệt');
  return { bytes: await readVerified(store as BlobStore, ref), type: meta.type, filename: meta.filename };
}

export async function reviewAnswer(
  runtime: Runtime,
  body: unknown,
  options?: { tokenLimit?: RateLimiter },
): Promise<{ recorded: true } | null> {
  const rawToken = typeof body === 'object' && body !== null ? (body as { token?: unknown }).token : undefined;
  const tokenValid = zToken.safeParse(rawToken);
  if (tokenValid.success && options?.tokenLimit) {
    const decision = options.tokenLimit.take(tokenBucketKey(tokenValid.data));
    if (!decision.allowed) {
      throw new DomainError('RATE_LIMITED', 429, 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau', { retryAfterSeconds: decision.retryAfterSeconds });
    }
  }
  const parsed = zAnswer.safeParse(body);
  if (!parsed.success) {
    if (tokenValid.success) {
      const pinIssue = parsed.error.issues.some((issue) => issue.path[0] === 'pin');
      if (pinIssue) throw new DomainError('REVIEW_PIN_INVALID', 422, 'Vị trí hoặc thời điểm ghim không hợp lệ');
      throw new DomainError('REVIEW_ANSWER_INVALID', 422, 'Hãy nhập tên của bạn; một bình luận cần có nội dung');
    }
    return null;
  }
  const { token, postId, name, verdict, pin } = parsed.data;
  const text = parsed.data.body ? parsed.data.body : null;
  if ((verdict === 'comment' || pin !== undefined) && !text) {
    throw new DomainError('REVIEW_ANSWER_INVALID', 422, 'Hãy nhập tên của bạn; một bình luận cần có nội dung');
  }
  if (!(await publicPageAllowed(runtime, { module: 'social', kind: 'review_link' }, token))) return null;
  return runtime.orgless(async (db) => {
    try {
      if (pin) {
        const pinX = 'x' in pin ? pin.x : null;
        const pinY = 'y' in pin ? pin.y : null;
        const timestampMs = 'timestampMs' in pin ? pin.timestampMs : null;
        const { rows } = postId
          ? await sql<{ done: { recorded: true } | null }>`SELECT ludy_social.review_plan_feedback_add_pinned(${token}, ${postId}::uuid, ${name}, ${verdict}, ${text}, ${pin.mediaId}::uuid, ${pinX}::real, ${pinY}::real, ${timestampMs}::integer) AS done`.execute(db)
          : await sql<{ done: { recorded: true } | null }>`SELECT ludy_social.review_feedback_add_pinned(${token}, ${name}, ${verdict}, ${text}, ${pin.mediaId}::uuid, ${pinX}::real, ${pinY}::real, ${timestampMs}::integer) AS done`.execute(db);
        return rows[0]?.done ?? null;
      }
      const { rows } = postId
        ? await sql<{ done: { recorded: true } | null }>`SELECT ludy_social.review_plan_feedback_add(${token}, ${postId}::uuid, ${name}, ${verdict}, ${text}) AS done`.execute(db)
        : await sql<{ done: { recorded: true } | null }>`SELECT ludy_social.review_feedback_add(${token}, ${name}, ${verdict}, ${text}) AS done`.execute(db);
      return rows[0]?.done ?? null;
    } catch (error) {
      const err = error as { code?: unknown; message?: unknown };
      const code = err.code;
      const msg = typeof err.message === 'string' ? err.message : '';
      if (code === '54000') throw new DomainError('REVIEW_ANSWER_LIMIT', 429, 'Liên kết này đã nhận đủ số ý kiến tối đa');
      if (code === '55000') {
        if (msg.includes('REVIEW_POST_PUBLISHED')) {
          throw new DomainError('REVIEW_POST_PUBLISHED', 409, 'Bài đăng này đã được xuất bản và không còn nhận ý kiến mới');
        }
        throw new DomainError('REVIEW_POST_GONE', 409, 'Bài này không còn trong kế hoạch');
      }
      if (code === '22023') {
        if (msg.includes('REVIEW_PIN_FILE_NOT_IN_POST')) {
          throw new DomainError('REVIEW_PIN_FILE_NOT_IN_POST', 422, 'Ảnh hoặc video được ghim không thuộc bài đăng này');
        }
        if (msg.includes('REVIEW_PIN_KIND_MISMATCH')) {
          throw new DomainError('REVIEW_PIN_KIND_MISMATCH', 422, 'Ghim một vị trí trên ảnh, hoặc một thời điểm trên video');
        }
        if (msg.includes('REVIEW_PIN_INVALID')) {
          throw new DomainError('REVIEW_PIN_INVALID', 422, 'Vị trí hoặc thời điểm ghim không hợp lệ');
        }
      }
      if (code === '22023' || code === '22021' || code === '22P05') {
        throw new DomainError('REVIEW_ANSWER_INVALID', 422, 'Hãy nhập tên của bạn; một bình luận cần có nội dung');
      }
      throw error;
    }
  });
}
