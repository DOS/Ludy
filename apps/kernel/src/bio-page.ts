// The public side of link-in-bio pages (#707): PUBLIC_URL/b/<slug> is drawn here as plain HTML from the page's definer
// (no script, no third party, every text escaped), its links go out through /b/<slug>/go/<target> (counted, the link
// read from the database, never from the request), and its images come from /b/<slug>/img/<file> (only the avatar
// and the images of the posts the page shows). Each runs a definer on the control plane as the API login role.
import { sql } from 'kysely';
import { z } from 'zod';
import { BIO_INQUIRY_CONSENT_LINE_VI, BIO_INQUIRY_CONSENT_VERSION } from '@ludy/kernel-contract';
import { DomainError, readVerified, type BlobStore, type Runtime } from '@ludy/kernel-runtime';
import { DEFAULT_BRAND_NAME } from './config.ts';
import { publicPageAllowed } from './public-page-gate.ts';

export const BIO_HITS_PER_MINUTE = 120;
// Shared abuse-gate defaults matching booking-page.ts (5/min per IP, 15/min per slug, 4 KB body cap).
export const BIO_INQUIRY_REQUESTS_PER_MINUTE = 5;
export const BIO_INQUIRY_PER_SLUG_PER_MINUTE = 15;
export const BIO_INQUIRY_BODY_MAX = 4096;
const SLUG = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;
const TARGET = /^(button:[0-9]{1,2}|post:[0-9a-f-]{36})$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// The largest image the page sends (a post image is at most 10 MB in the library).
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
// Link previews and crawlers fetch a link without a person behind them: they follow it, uncounted. Only their own
// signatures: an app's in-app browser (Zalo, Telegram) is a person and counts. TelegramBot and Discordbot match 'bot';
// WhatsApp's preview fetcher names itself WhatsApp/<version>.
const AUTOMATED = /bot|crawl|spider|slurp|preview|facebookexternalhit|embedly|headless|whatsapp\/|curl|wget|python|okhttp/i;

export const BIO_PAGE_CSP = "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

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
});

export interface BioView {
  title: string;
  about: string | null;
  avatar: boolean;
  avatarId: string | null;
  buttons: { label: string }[];
  posts: { postId: string; fileId: string; excerpt: string | null; linked: boolean }[];
  inquiryEnabled: boolean;
}

export async function bioView(runtime: Runtime, slug: string): Promise<BioView | null> {
  if (!SLUG.test(slug)) return null;
  if (!(await publicPageAllowed(runtime, { module: 'social', kind: 'bio' }, slug))) return null;
  return runtime.orgless(async (db) => {
    const { rows } = await sql<{ page: BioView | null }>`SELECT ludy_social.bio_page_view(${slug}) AS page`.execute(db);
    return rows[0]?.page ?? null;
  });
}

// The link behind a button or a shown post, counted unless the visitor is automated; null for anything else.
export async function bioGo(runtime: Runtime, slug: string, target: string, userAgent: string | undefined): Promise<string | null> {
  if (!SLUG.test(slug) || !TARGET.test(target)) return null;
  if (!(await publicPageAllowed(runtime, { module: 'social', kind: 'bio' }, slug))) return null;
  const count = Boolean(userAgent) && !AUTOMATED.test(userAgent as string);
  const url = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ url: string | null }>`SELECT ludy_social.bio_page_go(${slug}, ${target}, ${count}) AS url`.execute(db);
    return rows[0]?.url ?? null;
  });
  return url && /^https?:\/\//.test(url) ? url : null;
}

// An image the page shows, read as stored and checked against its hash; null for any other file.
export async function bioImage(runtime: Runtime, store: BlobStore, slug: string, fileId: string): Promise<{ bytes: Uint8Array; contentType: string } | null> {
  if (!SLUG.test(slug) || !UUID.test(fileId)) return null;
  if (!(await publicPageAllowed(runtime, { module: 'social', kind: 'bio' }, slug))) return null;
  const file = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ storage_key: string; generation: string | null; sha256: string; content_type: string; size_bytes: string }>`
      SELECT storage_key, generation, sha256, content_type, size_bytes FROM ludy_social.bio_page_file(${slug}, ${fileId}::uuid)`.execute(db);
    return rows[0] ?? null;
  });
  if (!file || Number(file.size_bytes) > MAX_IMAGE_BYTES) return null;
  const bytes = await readVerified(store, { key: file.storage_key, generation: file.generation, sha256: file.sha256 });
  return { bytes, contentType: file.content_type };
}

/**
 * Accepts a visitor inquiry from a published bio page with inquiryEnabled = true (#6828).
 * Enforces honeypot drop, explicit consent + version check, strict size caps, and publicPageAllowed
 * (org_app_on + entitlement), then resolves org_id strictly inside ludy_social.bio_page_inquiry_submit.
 */
export async function bioInquirySubmit(runtime: Runtime, slug: string, body: unknown): Promise<{ accepted: boolean; inquiryId: string | null } | null> {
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
  const id = await runtime.orgless(async (db) => {
    try {
      const { rows } = await sql<{ id: string | null }>`
        SELECT ludy_social.bio_page_inquiry_submit(${slug}, ${r.name}, ${r.phone}, ${r.message}, ${r.consentVersion}) AS id`.execute(db);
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

const escape = (text: string) => text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);

// brand: the product name users see (BRAND_NAME, #1045), in the footer.
export function renderBioPage(slug: string, view: BioView, brand = DEFAULT_BRAND_NAME, inquiryStatus?: 'sent'): string {
  const base = `/b/${slug}`;
  const buttons = view.buttons.map((b, i) => `<a class="button" href="${base}/go/button:${i}" rel="noopener">${escape(b.label)}</a>`).join('\n');
  const posts = view.posts
    .filter((p) => UUID.test(p.fileId) && UUID.test(p.postId))
    .map((p) => {
      const img = `<img src="${base}/img/${p.fileId}" alt="${escape(p.excerpt ?? '')}" loading="lazy">`;
      return p.linked ? `<a class="post" href="${base}/go/post:${p.postId}" rel="noopener">${img}</a>` : `<span class="post">${img}</span>`;
    })
    .join('\n');
  const avatar = view.avatar && view.avatarId && UUID.test(view.avatarId) ? `<img class="avatar" src="${base}/img/${view.avatarId}" alt="">` : '';
  const inquirySection = view.inquiryEnabled
    ? `<section class="inquiry" aria-labelledby="inquiry-heading">
<h2 id="inquiry-heading">Gửi tin nhắn</h2>
${inquiryStatus === 'sent' ? '<p class="notice" role="status">Đã gửi tin nhắn. Cửa hàng sẽ liên hệ lại với bạn sớm.</p>' : ''}
<form method="post" action="${base}/inquiry">
<div class="hp" aria-hidden="true"><label for="inq-website">Website</label><input id="inq-website" name="website" type="text" tabindex="-1" autocomplete="off"></div>
<input type="hidden" name="consentVersion" value="${escape(BIO_INQUIRY_CONSENT_VERSION)}">
<div class="field"><label for="inq-name">Họ và tên</label><input id="inq-name" name="name" type="text" maxlength="100" required autocomplete="name"></div>
<div class="field"><label for="inq-phone">Số điện thoại</label><input id="inq-phone" name="phone" type="tel" maxlength="30" required autocomplete="tel"></div>
<div class="field"><label for="inq-message">Nội dung cần tư vấn</label><textarea id="inq-message" name="message" rows="3" maxlength="2000" required></textarea></div>
<label class="consent"><input id="inq-consent" name="consent" type="checkbox" value="on" required><span>${escape(BIO_INQUIRY_CONSENT_LINE_VI)}</span></label>
<button class="submit" type="submit">Gửi tin nhắn</button>
</form>
</section>`
    : '';
  return `<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escape(view.title)}</title>
<style>
:root { color-scheme: light dark; --bg: #fafafa; --fg: #18181b; --muted: #52525b; --card: #ffffff; --line: #e4e4e7; --accent: #18181b; --accent-fg: #fafafa; }
@media (prefers-color-scheme: dark) { :root { --bg: #09090b; --fg: #fafafa; --muted: #a1a1aa; --card: #18181b; --line: #27272a; --accent: #fafafa; --accent-fg: #09090b; } }
* { box-sizing: border-box; }
body { margin: 0; font: 16px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--fg); }
main { max-width: 32rem; margin: 0 auto; padding: 2.5rem 1rem 3rem; text-align: center; }
.avatar { width: 96px; height: 96px; border-radius: 50%; object-fit: cover; border: 1px solid var(--line); }
h1 { font-size: 1.375rem; margin: 0.75rem 0 0.25rem; }
p.about { color: var(--muted); margin: 0 0 1.5rem; white-space: pre-line; }
.button { display: block; margin: 0.625rem 0; padding: 0.875rem 1rem; border: 1px solid var(--line); border-radius: 0.75rem; background: var(--card); color: var(--fg); text-decoration: none; font-weight: 600; min-height: 44px; }
.button:hover { border-color: var(--muted); }
.grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 0.25rem; margin-top: 1.5rem; }
.post { display: block; aspect-ratio: 1; overflow: hidden; border-radius: 0.375rem; background: var(--line); }
.post img { width: 100%; height: 100%; object-fit: cover; display: block; }
.inquiry { margin-top: 1.75rem; padding: 1.25rem; border: 1px solid var(--line); border-radius: 0.75rem; background: var(--card); text-align: left; }
.inquiry h2 { font-size: 1.125rem; margin: 0 0 0.75rem; }
.inquiry .notice { padding: 0.75rem; border: 1px solid var(--line); border-radius: 0.5rem; margin: 0 0 0.75rem; font-size: 0.875rem; }
.inquiry .field { margin-bottom: 0.75rem; }
.inquiry .field label { display: block; font-size: 0.875rem; font-weight: 600; margin-bottom: 0.25rem; }
.inquiry input[type="text"], .inquiry input[type="tel"], .inquiry textarea { width: 100%; padding: 0.625rem 0.75rem; min-height: 44px; border: 1px solid var(--line); border-radius: 0.5rem; background: var(--bg); color: var(--fg); font: inherit; }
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
<h1>${escape(view.title)}</h1>
${view.about ? `<p class="about">${escape(view.about)}</p>` : ''}
${buttons}
${posts ? `<div class="grid">\n${posts}\n</div>` : ''}
${inquirySection}
<footer>${escape(brand)}</footer>
</main>
</body>
</html>`;
}
