// SPDX-License-Identifier: AGPL-3.0-only
// The public side of link-in-bio pages (#707, #8199): PUBLIC_URL/b/<slug> is drawn here as plain HTML from the page's definer
// (no script, no third party, every text escaped), its links go out through /b/<slug>/go/<target> (counted, the link
// read from the database, never from the request), and its images come from /b/<slug>/img/<file> (only the avatar
// and the images of the posts the page shows, with bounded concurrency and grid thumbnails). Each runs a definer on
// the control plane as the API login role.
import { sql } from 'kysely';
import { z } from 'zod';
import {
  BIO_INQUIRY_CONSENT_LINE_VI,
  BIO_INQUIRY_CONSENT_VERSION,
  WEB_CHAT_WIDGET_KEY,
  mergePublicUtm,
  sanitizePublicUtmPayload,
  sanitizeReferralCode,
  serializePublicUtmGuc,
  zPublicUtmInputShape,
  zPublicVerifiedTestimonial,
  type PublicUtmFields,
  type PublicVerifiedTestimonial,
} from '@ludy/kernel-contract';
import { DomainError, readVerified, type BlobStore, type Runtime } from '@ludy/kernel-runtime';
import { DEFAULT_BRAND_NAME } from './config.ts';
import {
  ConcurrencySemaphore,
  PUBLIC_CSS_TOKENS,
  PUBLIC_PAGE_CSP,
  escapeHtml,
  isAutomated,
  type EdgeChallengePrompt,
} from './public-edge.ts';
import { publicPageAllowed, publicPageAllowedOrg } from './public-page-gate.ts';

export const BIO_HITS_PER_MINUTE = 120;
// Fair abuse-gate defaults (#8199): 3/min burst per IP (trips lightweight challenge), 5/hour fair share per (IP, slug)
// out of the DB's 30/hour page cap so one IP cannot lock out other visitors, 15/min per slug, 4 KB body cap.
export const BIO_INQUIRY_REQUESTS_PER_MINUTE = 3;
export const BIO_INQUIRY_PER_IP_PER_SLUG_PER_HOUR = 5;
export const BIO_INQUIRY_PER_SLUG_PER_MINUTE = 15;
export const BIO_INQUIRY_BODY_MAX = 4096;
export const BIO_IMAGE_MAX_CONCURRENT_READS = 4;
const SLUG = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;
const TARGET = /^(button:[0-9]{1,2}|post:[0-9a-f-]{36})$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// The largest image the page sends (a post image is at most 10 MB in the library).
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const DEFAULT_IMAGE_SEMAPHORE = new ConcurrencySemaphore({ maxConcurrent: BIO_IMAGE_MAX_CONCURRENT_READS });

export const BIO_PAGE_CSP = PUBLIC_PAGE_CSP;

export function bioPageCsp(withWebChat = false): string {
  if (!withWebChat) return PUBLIC_PAGE_CSP;
  return `${PUBLIC_PAGE_CSP}; script-src 'self'; connect-src 'self'`;
}

const noNul = (s: string) => !s.includes('\u0000');
const zBioInquiryBody = z.strictObject({
  name: z
    .string()
    .trim()
    .transform((s) => s.normalize('NFC'))
    .pipe(z.string().min(1).max(100))
    .refine(noNul, 'invalid text'),
  phone: z
    .string()
    .trim()
    .min(6)
    .max(30)
    .refine(noNul, 'invalid text')
    .refine((s) => s.replace(/[^0-9]/g, '').length >= 6, 'invalid phone'),
  message: z
    .string()
    .trim()
    .transform((s) => s.normalize('NFC'))
    .pipe(z.string().min(1).max(2000))
    .refine(noNul, 'invalid text'),
  consent: z.union([z.literal(true), z.literal('on'), z.literal('true'), z.literal('1')]),
  consentVersion: z.literal(BIO_INQUIRY_CONSENT_VERSION),
  website: z.string().max(200).optional(),
  referralCode: z.string().trim().max(32).optional(),
  ref: z.string().trim().max(32).optional(),
  ...zPublicUtmInputShape,
});

export interface BioView {
  title: string;
  about: string | null;
  avatar: boolean;
  avatarId: string | null;
  buttons: { label: string }[];
  posts: { postId: string; fileId: string; excerpt: string | null; linked: boolean }[];
  inquiryEnabled: boolean;
  webChatWidgetKey?: string | null;
  testimonials?: PublicVerifiedTestimonial[];
}

export interface BioInquiryFormValues {
  readonly name?: string | undefined;
  readonly phone?: string | undefined;
  readonly message?: string | undefined;
  readonly consent?: boolean | undefined;
}

export interface BioInquiryRenderState {
  readonly status?: 'sent' | undefined;
  readonly error?: string | undefined;
  readonly values?: BioInquiryFormValues | undefined;
  readonly challenge?: EdgeChallengePrompt | null | undefined;
  readonly utm?: PublicUtmFields | undefined;
  readonly referralCode?: string | null | undefined;
}

export type BioImageSize = 'full' | 'thumb';

export interface BioImageOptions {
  readonly size?: BioImageSize | undefined;
  readonly semaphore?: ConcurrencySemaphore | undefined;
}

export async function bioView(runtime: Runtime, slug: string): Promise<BioView | null> {
  if (!SLUG.test(slug)) return null;
  if (!(await publicPageAllowed(runtime, { module: 'social', kind: 'bio' }, slug))) return null;
  const raw = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ page: (BioView & { testimonials?: unknown }) | null }>`SELECT ludy_social.bio_page_view(${slug}) AS page`.execute(db);
    return rows[0]?.page ?? null;
  });
  if (!raw) return null;
  const { testimonials: rawTestimonials, ...rest } = raw;
  const hasRawTestimonials = Array.isArray(rawTestimonials) && rawTestimonials.length > 0;
  if (!hasRawTestimonials || !runtime.installed('crm')) return rest;
  const orgId = await publicPageAllowedOrg(runtime, { module: 'social', kind: 'bio' }, slug);
  const crmEntitled = Boolean(orgId) && (await runtime.appEntitled(orgId!, 'crm').catch(() => false));
  if (!crmEntitled) return rest;
  const testimonials: PublicVerifiedTestimonial[] = [];
  for (const entry of rawTestimonials) {
    const parsed = zPublicVerifiedTestimonial.safeParse(entry);
    if (parsed.success) testimonials.push(parsed.data);
  }
  return testimonials.length > 0 ? { ...rest, testimonials } : rest;
}

// The link behind a button or a shown post, counted unless the visitor is automated; null for anything else.
export async function bioGo(runtime: Runtime, slug: string, target: string, userAgent: string | undefined): Promise<string | null> {
  if (!SLUG.test(slug) || !TARGET.test(target)) return null;
  if (!(await publicPageAllowed(runtime, { module: 'social', kind: 'bio' }, slug))) return null;
  const count = !isAutomated(userAgent);
  const url = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ url: string | null }>`SELECT ludy_social.bio_page_go(${slug}, ${target}, ${count}) AS url`.execute(db);
    return rows[0]?.url ?? null;
  });
  return url && /^https?:\/\//.test(url) ? url : null;
}

// An image the page shows, read as stored and checked against its hash under a bounded concurrency semaphore;
// when size is 'thumb', serves the stored bounded thumbnail (<= 512 KiB) if attached to the post media.
export async function bioImage(
  runtime: Runtime,
  store: BlobStore,
  slug: string,
  fileId: string,
  options: BioImageOptions = {},
): Promise<{ bytes: Uint8Array; contentType: string; variant: BioImageSize } | null> {
  if (!SLUG.test(slug) || !UUID.test(fileId)) return null;
  if (!(await publicPageAllowed(runtime, { module: 'social', kind: 'bio' }, slug))) return null;
  const requestedSize: BioImageSize = options.size === 'thumb' ? 'thumb' : 'full';
  const file = await runtime.orgless(async (db) => {
    const { rows } = await sql<{
      storage_key: string;
      generation: string | null;
      sha256: string;
      content_type: string;
      size_bytes: string;
      resolved_variant: string;
    }>`
      WITH _cfg AS MATERIALIZED (
        SELECT pg_catalog.set_config('ludy_social.bio_file_variant', ${requestedSize}, true) AS _v,
               pg_catalog.set_config('ludy_social.bio_file_resolved_variant', 'full', true) AS _r
      ),
      resolved AS MATERIALIZED (
        SELECT f.storage_key, f.generation, f.sha256, f.content_type, f.size_bytes
          FROM _cfg
          CROSS JOIN LATERAL ludy_social.bio_page_file(
            CASE WHEN _cfg._v IS NOT NULL THEN ${slug} END,
            ${fileId}::uuid
          ) AS f
      )
      SELECT r.storage_key, r.generation, r.sha256, r.content_type, r.size_bytes,
             CASE WHEN r.storage_key IS NOT NULL
                  THEN COALESCE(NULLIF(pg_catalog.current_setting('ludy_social.bio_file_resolved_variant', true), ''), 'full')
                  ELSE 'full' END AS resolved_variant
        FROM resolved r`.execute(db);
    return rows[0] ?? null;
  });
  const declaredBytes = file ? Number(file.size_bytes) : 0;
  if (!file || !Number.isFinite(declaredBytes) || declaredBytes < 0 || declaredBytes > MAX_IMAGE_BYTES) return null;
  const maxReadBytes = Math.min(Math.trunc(declaredBytes), MAX_IMAGE_BYTES);
  const semaphore = options.semaphore ?? DEFAULT_IMAGE_SEMAPHORE;
  const bytes = await semaphore.withPermit(() =>
    readVerified(store, { key: file.storage_key, generation: file.generation, sha256: file.sha256 }, maxReadBytes),
  );
  const variant: BioImageSize = file.resolved_variant === 'thumb' ? 'thumb' : 'full';
  return { bytes, contentType: file.content_type, variant };
}

/**
 * Accepts a visitor inquiry from a published bio page with inquiryEnabled = true (#6828).
 * Enforces honeypot drop, explicit consent + version check, strict size caps, and publicPageAllowed
 * (org_app_on + entitlement), then resolves org_id strictly inside ludy_social.bio_page_inquiry_submit.
 */
export async function bioInquirySubmit(
  runtime: Runtime,
  slug: string,
  body: unknown,
  fallbackUtm?: PublicUtmFields | null,
  fallbackReferralCode?: string | null,
): Promise<{ accepted: boolean; inquiryId: string | null } | null> {
  if (!SLUG.test(slug)) return null;
  if (!(await publicPageAllowed(runtime, { module: 'social', kind: 'bio' }, slug))) return null;
  // Honeypot trap: if the hidden website field is filled, silently accept without touching the database.
  if (body && typeof body === 'object' && 'website' in body) {
    const trap = (body as { website?: unknown }).website;
    if (typeof trap === 'string' && trap.trim().length > 0) return { accepted: true, inquiryId: null };
  }
  const parsed = zBioInquiryBody.safeParse(body);
  if (!parsed.success) {
    throw new DomainError('VALIDATION', 422, 'Vui lòng điền đầy đủ thông tin và đánh dấu đồng ý trước khi gửi');
  }
  const r = parsed.data;
  const mergedUtm = mergePublicUtm(sanitizePublicUtmPayload(r), fallbackUtm ?? sanitizePublicUtmPayload(null));
  const referralCode = sanitizeReferralCode(r.referralCode ?? r.ref ?? fallbackReferralCode);
  const utmGuc = serializePublicUtmGuc(mergedUtm, referralCode);
  const id = await runtime.orgless(async (db) => {
    try {
      const { rows } = await sql<{ id: string | null }>`
        WITH _cfg AS MATERIALIZED (
          SELECT pg_catalog.set_config('ludy.public_utm', ${utmGuc}, true) AS _v
        )
        SELECT ludy_social.bio_page_inquiry_submit(${slug}, ${r.name}, ${r.phone}, ${r.message}, ${r.consentVersion}) AS id
        FROM _cfg`.execute(db);
      return rows[0]?.id ?? null;
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (code === '22023') throw new DomainError('VALIDATION', 422, 'Thông tin gửi lên không hợp lệ');
      if (code === '54000') throw new DomainError('RATE_LIMITED', 429, 'Trang này đang nhận quá nhiều yêu cầu, hãy thử lại sau');
      throw error;
    }
  });
  return id ? { accepted: true, inquiryId: id } : null;
}

export function isValidBioSlug(slug: string): boolean {
  return SLUG.test(slug);
}

// brand: the product name users see (BRAND_NAME, #1045), in the footer.
export function renderBioPage(
  slug: string,
  view: BioView,
  brand = DEFAULT_BRAND_NAME,
  inquiryState?: 'sent' | BioInquiryRenderState,
): string {
  const state: BioInquiryRenderState = inquiryState === 'sent' ? { status: 'sent' } : (inquiryState ?? {});
  const base = `/b/${slug}`;
  const buttons = view.buttons.map((b, i) => `<a class="button" href="${base}/go/button:${i}" rel="noopener">${escapeHtml(b.label)}</a>`).join('\n');
  const posts = view.posts
    .filter((p) => UUID.test(p.fileId) && UUID.test(p.postId))
    .map((p) => {
      const img = `<img src="${base}/img/${p.fileId}?size=thumb" alt="${escapeHtml(p.excerpt ?? '')}" width="320" height="320" loading="lazy" decoding="async">`;
      return p.linked ? `<a class="post" href="${base}/go/post:${p.postId}" rel="noopener">${img}</a>` : `<span class="post">${img}</span>`;
    })
    .join('\n');
  const avatar =
    view.avatar && view.avatarId && UUID.test(view.avatarId)
      ? `<img class="avatar" src="${base}/img/${view.avatarId}?size=thumb" alt="" width="96" height="96" decoding="async">`
      : '';
  const values = state.values ?? {};
  const safeName = typeof values.name === 'string' ? values.name.slice(0, 100) : '';
  const safePhone = typeof values.phone === 'string' ? values.phone.slice(0, 30) : '';
  const safeMessage = typeof values.message === 'string' ? values.message.slice(0, 2000) : '';
  const challengeHtml =
    state.challenge && state.challenge.kind === 'math'
      ? `<div class="field challenge"><input type="hidden" name="challengeToken" value="${escapeHtml(state.challenge.token)}"><label for="inq-challenge">Xác minh bạn không phải máy: ${escapeHtml(state.challenge.prompt ?? '')}</label><input id="inq-challenge" name="challengeAnswer" type="text" inputmode="numeric" pattern="[0-9]{1,3}" maxlength="3" required autocomplete="off"></div>`
      : '';
  const utmHiddenInputs = state.utm
    ? [
        state.utm.utmSource ? `<input type="hidden" name="utm_source" value="${escapeHtml(state.utm.utmSource)}">` : '',
        state.utm.utmMedium ? `<input type="hidden" name="utm_medium" value="${escapeHtml(state.utm.utmMedium)}">` : '',
        state.utm.utmCampaign ? `<input type="hidden" name="utm_campaign" value="${escapeHtml(state.utm.utmCampaign)}">` : '',
        state.utm.utmContent ? `<input type="hidden" name="utm_content" value="${escapeHtml(state.utm.utmContent)}">` : '',
        state.utm.referrerHost ? `<input type="hidden" name="referrer_host" value="${escapeHtml(state.utm.referrerHost)}">` : '',
        state.utm.clickId && state.utm.clickIdKind
          ? `<input type="hidden" name="click_id" value="${escapeHtml(state.utm.clickId)}">\n<input type="hidden" name="click_id_kind" value="${escapeHtml(state.utm.clickIdKind)}">`
          : '',
      ]
        .filter(Boolean)
        .join('\n')
    : '';
  const sanitizedBioRef = sanitizeReferralCode(state.referralCode);
  const bioRefHiddenInput = sanitizedBioRef
    ? `<input type="hidden" name="referralCode" value="${escapeHtml(sanitizedBioRef)}">`
    : '';
  const testimonials = Array.isArray(view.testimonials) ? view.testimonials : [];
  const testimonialsSection =
    testimonials.length > 0
      ? `<section class="testimonials" aria-labelledby="bio-testimonials-heading">
<h2 id="bio-testimonials-heading">Đánh giá đã xác thực</h2>
${testimonials
          .map((item) => {
            const stars = '★'.repeat(Math.max(4, Math.min(5, item.rating)));
            return `<article class="testimonial-item">
<div class="testimonial-head"><span class="testimonial-stars" aria-label="${item.rating} trên 5 sao">${stars}</span><span class="testimonial-badge">Đã xác thực</span></div>
${item.comment ? `<p class="testimonial-quote">${escapeHtml(item.comment)}</p>` : ''}
<p class="testimonial-author">${escapeHtml(item.displayName)}</p>
</article>`;
          })
          .join('\n')}
</section>`
      : '';
  const inquirySection = view.inquiryEnabled
    ? `<section id="inquiry" class="inquiry" aria-labelledby="inquiry-heading">
<h2 id="inquiry-heading">Gửi tin nhắn</h2>
${state.status === 'sent' ? '<p class="notice" role="status">Đã gửi tin nhắn. Cửa hàng sẽ liên hệ lại với bạn sớm.</p>' : ''}
${state.error ? `<p class="error" role="alert">${escapeHtml(state.error)}</p>` : ''}
<form method="post" action="${base}/inquiry">
<div class="hp" aria-hidden="true"><label for="inq-website">Website</label><input id="inq-website" name="website" type="text" tabindex="-1" autocomplete="off"></div>
<input type="hidden" name="consentVersion" value="${escapeHtml(BIO_INQUIRY_CONSENT_VERSION)}">
${utmHiddenInputs}
${bioRefHiddenInput}
<div class="field"><label for="inq-name">Họ và tên</label><input id="inq-name" name="name" type="text" maxlength="100" required autocomplete="name" value="${escapeHtml(safeName)}"></div>
<div class="field"><label for="inq-phone">Số điện thoại</label><input id="inq-phone" name="phone" type="tel" maxlength="30" required autocomplete="tel" value="${escapeHtml(safePhone)}"></div>
<div class="field"><label for="inq-message">Nội dung cần tư vấn</label><textarea id="inq-message" name="message" rows="3" maxlength="2000" required>${escapeHtml(safeMessage)}</textarea></div>
${challengeHtml}
<label class="consent"><input id="inq-consent" name="consent" type="checkbox" value="on" required${values.consent ? ' checked' : ''}><span>${escapeHtml(BIO_INQUIRY_CONSENT_LINE_VI)}</span></label>
<button class="submit" type="submit">Gửi tin nhắn</button>
</form>
</section>`
    : '';
  const webChatScript =
    view.webChatWidgetKey && WEB_CHAT_WIDGET_KEY.test(view.webChatWidgetKey)
      ? `<script src="/api/web-chat/widget.js" data-widget="${escapeHtml(view.webChatWidgetKey)}" data-source="bio_page" data-slug="${escapeHtml(slug)}" defer></script>`
      : '';
  return `<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(view.title)}</title>
<style>
${PUBLIC_CSS_TOKENS}
* { box-sizing: border-box; }
body { margin: 0; font: 16px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--fg); }
main { max-width: 32rem; margin: 0 auto; padding: 2.5rem 1rem 3rem; text-align: center; }
.avatar { width: 96px; height: 96px; border-radius: 50%; object-fit: cover; border: 1px solid var(--line); }
h1 { font-size: 1.375rem; margin: 0.75rem 0 0.25rem; }
p.about { color: var(--muted); margin: 0 0 1.5rem; white-space: pre-line; }
.button { display: block; margin: 0.625rem 0; padding: 0.875rem 1rem; border: 1px solid var(--line); border-radius: 0.75rem; background: var(--card); color: var(--fg); text-decoration: none; font-weight: 600; min-height: 44px; }
.button:hover { border-color: var(--field-border); }
.button:focus-visible, .post:focus-visible, .inquiry input:focus-visible, .inquiry textarea:focus-visible, .inquiry .submit:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
.grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 0.25rem; margin-top: 1.5rem; }
.post { display: block; aspect-ratio: 1; overflow: hidden; border-radius: 0.375rem; background: var(--line); }
.post img { width: 100%; height: 100%; object-fit: cover; display: block; }
.testimonials { margin-top: 1.5rem; padding: 1.125rem; border: 1px solid var(--line); border-radius: 0.75rem; background: var(--card); text-align: left; display: grid; gap: 0.625rem; }
.testimonials h2 { font-size: 1rem; margin: 0 0 0.25rem; }
.testimonial-item { border: 1px solid var(--line); border-radius: 0.5rem; padding: 0.75rem; background: var(--bg); }
.testimonial-head { display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; margin-bottom: 0.25rem; }
.testimonial-stars { color: #d97706; font-size: 0.875rem; letter-spacing: 0.05em; }
.testimonial-badge { font-size: 0.75rem; font-weight: 600; color: var(--muted); }
.testimonial-quote { margin: 0 0 0.375rem; font-size: 0.875rem; white-space: pre-line; }
.testimonial-author { margin: 0; font-size: 0.8125rem; font-weight: 600; color: var(--muted); }
.inquiry { margin-top: 1.75rem; padding: 1.25rem; border: 1px solid var(--line); border-radius: 0.75rem; background: var(--card); text-align: left; }
.inquiry h2 { font-size: 1.125rem; margin: 0 0 0.75rem; }
.inquiry .notice { padding: 0.75rem; border: 1px solid var(--line); border-radius: 0.5rem; margin: 0 0 0.75rem; font-size: 0.875rem; }
.inquiry .error { padding: 0.75rem; border: 1px solid var(--error-border); border-radius: 0.5rem; background: var(--error-bg); color: var(--error-fg); margin: 0 0 0.75rem; font-size: 0.875rem; }
.inquiry .field { margin-bottom: 0.75rem; }
.inquiry .field label { display: block; font-size: 0.875rem; font-weight: 600; margin-bottom: 0.25rem; }
.inquiry input[type="text"], .inquiry input[type="tel"], .inquiry textarea { width: 100%; padding: 0.625rem 0.75rem; min-height: 44px; border: 1px solid var(--field-border); border-radius: 0.5rem; background: var(--bg); color: var(--fg); font: inherit; }
.inquiry .consent { display: flex; align-items: flex-start; gap: 0.5rem; font-size: 0.875rem; color: var(--muted); margin: 0.75rem 0 1rem; cursor: pointer; min-height: 44px; }
.inquiry .consent input { width: 20px; height: 20px; margin-top: 0.125rem; flex-shrink: 0; }
.inquiry .submit { width: 100%; min-height: 44px; padding: 0.75rem 1rem; border: 0; border-radius: 0.5rem; background: var(--accent); color: var(--accent-fg); font: inherit; font-weight: 600; cursor: pointer; }
.hp { position: absolute; left: -9999px; width: 1px; height: 1px; overflow: hidden; }
footer { margin-top: 2rem; font-size: 0.75rem; color: var(--muted); }
</style>
</head>
<body>
<main>
${avatar}
<h1>${escapeHtml(view.title)}</h1>
${view.about ? `<p class="about">${escapeHtml(view.about)}</p>` : ''}
${buttons}
${posts ? `<div class="grid">\n${posts}\n</div>` : ''}
${testimonialsSection}
${inquirySection}
<footer>${escapeHtml(brand)}</footer>
</main>
${webChatScript}
</body>
</html>`;
}
