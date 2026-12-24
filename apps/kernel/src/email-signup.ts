// SPDX-License-Identifier: AGPL-3.0-only
// Public hosted & embeddable email signup forms (/-/f/:form, /-/f/:form?embed=1) and double opt-in confirmation (/-/f/confirm/:token) (#542, #8946, email plan 3.6 & 3.12).
// Both endpoints check org_app_on and billing entitlement via publicPageAllowed before querying or mutating org data, returning opaque 404 when disabled.
import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import {
  EMAIL_SIGNUP_EMBED_ORIGINS_MAX,
  normalizeEmailEmbedOrigin,
  normalizeEmailSignupRedirectUrl,
  type EmailSignupAccentPreset,
  type PublicUtmFields,
} from '@ludy/kernel-contract';
import { DomainError, type Runtime } from '@ludy/kernel-runtime';
import { formatSignupConfirmMailBody, normalizeContactEmail, sanitizeContactText } from '@ludy/mod-email';
import { DEFAULT_BRAND_NAME } from './config.ts';
import { deliver, type MailProvider } from './mail.ts';
import { publicPageAllowed } from './public-page-gate.ts';

export const EMAIL_SIGNUP_VIEWS_PER_MINUTE = 120;
export const EMAIL_SIGNUP_SUBMITS_PER_MINUTE = 15;
export const EMAIL_SIGNUP_PER_FORM_PER_MINUTE = 60;

const SLUG = /^[a-z0-9]([a-z0-9-]{0,58}[a-z0-9])?$/;
const TOKEN = /^[A-Za-z0-9_-]{32,128}$/;
const SCRIPT_NONCE = /^[A-Za-z0-9_-]{16,64}$/;

/** Strictly filters and deduplicates HTTPS-only embed origins (never wildcards, paths, queries, or non-HTTPS). */
export function validatedEmbedOrigins(origins: readonly string[] | null | undefined): string[] {
  if (!origins || origins.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of origins) {
    if (typeof raw !== 'string') continue;
    const normalized = normalizeEmailEmbedOrigin(raw);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
    if (out.length >= EMAIL_SIGNUP_EMBED_ORIGINS_MAX) break;
  }
  return out;
}

export function generateSignupScriptNonce(): string {
  return randomBytes(18).toString('base64url');
}

export function emailSignupPageCsp(
  turnstile: boolean,
  opts?: {
    embedOrigins?: readonly string[] | null | undefined;
    scriptNonce?: string | null | undefined;
  },
): string {
  const allowedOrigins = opts?.embedOrigins ? validatedEmbedOrigins(opts.embedOrigins) : [];
  const frameAncestors = allowedOrigins.length > 0 ? `frame-ancestors ${allowedOrigins.join(' ')}` : "frame-ancestors 'none'";
  const scriptSources: string[] = [];
  if (opts?.scriptNonce && SCRIPT_NONCE.test(opts.scriptNonce)) {
    scriptSources.push(`'nonce-${opts.scriptNonce}'`);
  }
  if (turnstile) {
    scriptSources.push('https://challenges.cloudflare.com');
  }
  return [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    "base-uri 'none'",
    "form-action 'self'",
    frameAncestors,
    ...(scriptSources.length > 0 ? [`script-src ${scriptSources.join(' ')}`] : []),
    ...(turnstile ? ['frame-src https://challenges.cloudflare.com'] : []),
  ].join('; ');
}

function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function safeJsonForInlineScript(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

export function requestMetaSha256(ip: string | null, userAgent: string | undefined): string {
  return sha256Hex(`${ip ?? ''}|${userAgent ?? ''}`);
}

export interface EmailSignupFormPublicView {
  slug: string;
  title: string;
  description: string | null;
  topicId?: string | undefined;
  topicName: string;
  preferenceText: string;
  consentText: string;
  consentTextVersion: string;
  doubleOptIn: boolean;
  orgName: string;
  embedEnabled?: boolean | undefined;
  embedAllowedOrigins?: readonly string[] | undefined;
  buttonLabel?: string | null | undefined;
  accentPreset?: EmailSignupAccentPreset | undefined;
  collectPhone?: boolean | undefined;
  collectCompany?: boolean | undefined;
  redirectUrl?: string | null | undefined;
}

interface SqlSubmitResult {
  orgId: string;
  formId: string;
  partyId?: string | null;
  recordAttribution?: boolean;
  doubleOptIn: boolean;
  sendConfirmation: boolean;
  contactPointId?: string;
  topicId?: string;
  welcomeEligible?: boolean;
  messageId?: string;
  messageIdHeader?: string;
  orgName?: string;
  formTitle?: string;
  topicName?: string;
  preferenceText?: string | null;
}

interface SqlConfirmResult {
  orgId?: string;
  contactPointId?: string;
  topicId?: string;
  welcomeEligible?: boolean;
  orgName: string;
  topicName: string;
  preferenceText: string | null;
  redirectUrl?: string | null;
}

export function computeSignupFormVersion(
  form: Pick<
    EmailSignupFormPublicView,
    'orgName' | 'slug' | 'title' | 'description' | 'topicId' | 'topicName' | 'preferenceText' | 'consentText' | 'consentTextVersion' | 'doubleOptIn'
  >,
): string {
  return createHash('sha256')
    .update(form.orgName)
    .update('\0')
    .update(form.slug)
    .update('\0')
    .update(form.title)
    .update('\0')
    .update(form.description ?? '')
    .update('\0')
    .update(form.topicId ?? '')
    .update('\0')
    .update(form.topicName)
    .update('\0')
    .update(form.preferenceText)
    .update('\0')
    .update(form.consentTextVersion)
    .update('\0')
    .update(form.consentText)
    .update('\0')
    .update(form.doubleOptIn ? '1' : '0')
    .digest('hex')
    .slice(0, 32);
}

export async function emailSignupFormView(runtime: Runtime, slug: string): Promise<EmailSignupFormPublicView | null> {
  if (!SLUG.test(slug)) return null;
  if (!(await publicPageAllowed(runtime, { module: 'email', kind: 'signup_form' }, slug))) return null;
  return runtime.orgless(async (db) => {
    const { rows } = await sql<{ form: EmailSignupFormPublicView | null }>`SELECT ludy_email.signup_form_view(${slug}) AS form`.execute(db);
    return rows[0]?.form ?? null;
  });
}

function sanitizeOptionalPhone(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw.replace(/\p{Cc}+/gu, ' ').trim().slice(0, 40);
}

export async function emailSignupFormSubmit(
  runtime: Runtime,
  opts: {
    slug: string;
    email: string;
    name: string | null;
    phone?: string | null | undefined;
    company?: string | null | undefined;
    metaSha256: string;
    expectedFormVersion?: string | null | undefined;
    mailer?: MailProvider | undefined;
    publicUrl: string;
    utm?: PublicUtmFields | null | undefined;
  },
): Promise<{ status: string; doubleOptIn: boolean } | null> {
  if (!SLUG.test(opts.slug)) return null;
  if (!(await publicPageAllowed(runtime, { module: 'email', kind: 'signup_form' }, opts.slug))) return null;
  const emailNorm = normalizeContactEmail(opts.email);
  if (!emailNorm) {
    throw new DomainError('INVALID_EMAIL', 422, 'Địa chỉ email không hợp lệ');
  }

  const rawToken = randomBytes(32).toString('base64url');
  const tokenHash = sha256Hex(rawToken);
  const cleanName = sanitizeContactText(opts.name, 200);
  const cleanPhone = sanitizeOptionalPhone(opts.phone);
  const cleanCompany = sanitizeContactText(opts.company, 120) ?? '';
  const expectedVerConfig =
    opts.expectedFormVersion === undefined || opts.expectedFormVersion === null
      ? ''
      : opts.expectedFormVersion || '__MISSING__';

  const result = await runtime.orgless(async (db) => {
    try {
      const { rows } = await sql<{ result: SqlSubmitResult | null }>`
        WITH _cfg AS MATERIALIZED (
          SELECT pg_catalog.set_config('ludy_email.expected_form_version', ${expectedVerConfig}, true) AS _v,
                 pg_catalog.set_config('ludy_email.signup_phone', ${cleanPhone}, true) AS _p,
                 pg_catalog.set_config('ludy_email.signup_company', ${cleanCompany}, true) AS _c
        )
        SELECT ludy_email.signup_form_submit(
          ${opts.slug},
          ${emailNorm},
          ${cleanName},
          ${tokenHash},
          ${opts.metaSha256}
        ) AS result
        FROM _cfg
      `.execute(db);
      return rows[0]?.result ?? null;
    } catch (error: unknown) {
      // Catch inside orgless before Runtime.orgless wraps SQLSTATE 54000/22023/P0001 into an INTERNAL DomainError.
      const err = error as { code?: string; message?: string };
      if (err.message?.includes('SIGNUP_FORM_VERSION_CHANGED')) {
        throw new DomainError(
          'SIGNUP_FORM_VERSION_CHANGED',
          409,
          'Nội dung đồng ý hoặc cấu hình biểu mẫu vừa được cập nhật, vui lòng kiểm tra lại và gửi lại',
        );
      }
      if (err.code === '54000') throw new DomainError('RATE_LIMITED', 429, 'Bạn gửi quá nhiều yêu cầu, hãy thử lại sau');
      if (err.code === '22023') throw new DomainError('VALIDATION', 422, 'Thông tin đăng ký không hợp lệ');
      throw error;
    }
  });
  if (!result) return null;

  if (result.sendConfirmation && result.messageId && result.orgName && result.topicName) {
    if (opts.mailer) {
      const confirmUrl = new URL(`/-/f/confirm/${encodeURIComponent(rawToken)}`, opts.publicUrl).toString();
      const rendered = formatSignupConfirmMailBody({
        orgName: result.orgName,
        topicName: result.topicName,
        preferenceText: result.preferenceText ?? result.topicName,
        formTitle: result.formTitle,
        confirmUrl,
      });
      const delivery = await deliver(
        opts.mailer,
        {
          to: emailNorm,
          subject: rendered.subject,
          text: rendered.text,
          html: rendered.html,
          ...(result.messageIdHeader ? { messageId: result.messageIdHeader } : {}),
        },
        { label: 'email signup confirm' },
      );
      await runtime
        .execute(
          'email.signup.record_confirm_mail',
          {
            messageId: result.messageId,
            outcome: delivery.status === 'sent' ? 'sent' : 'failed',
            ...(delivery.provider ? { provider: delivery.provider } : {}),
            ...(delivery.providerMessageId ? { providerMessageId: delivery.providerMessageId } : {}),
            ...(delivery.status !== 'sent' ? { errorCode: delivery.status === 'off' ? 'MAILER_OFF' : 'SEND_FAILED' } : {}),
          },
          { actor: { type: 'system', component: 'email.signup' }, orgId: result.orgId },
        )
        .catch(() => {});
    } else {
      await runtime
        .execute(
          'email.signup.record_confirm_mail',
          { messageId: result.messageId, outcome: 'failed', errorCode: 'MAILER_OFF' },
          { actor: { type: 'system', component: 'email.signup' }, orgId: result.orgId },
        )
        .catch(() => {});
    }
  }

  if (!result.doubleOptIn && result.welcomeEligible && result.contactPointId && result.topicId) {
    await runtime
      .execute(
        'email.welcome.enqueue',
        { contactPointId: result.contactPointId, topicId: result.topicId },
        { actor: { type: 'system', component: 'email.signup' }, orgId: result.orgId },
      )
      .catch((err: unknown) => {
        console.error('[email.welcome] enqueue failed on signup submit', err instanceof Error ? err.message : String(err));
      });
  }

  if (result.partyId && result.recordAttribution && runtime.installed('crm') && (await runtime.appOn(result.orgId, 'crm', { fresh: true }))) {
    await runtime
      .execute(
        'crm.attribution.record',
        {
          partyId: result.partyId,
          sourceKind: 'email_campaign',
          sourceRefId: `form:${opts.slug}`,
          ...(opts.utm?.utmSource ? { utmSource: opts.utm.utmSource } : {}),
          ...(opts.utm?.utmMedium ? { utmMedium: opts.utm.utmMedium } : {}),
          ...(opts.utm?.utmCampaign ? { utmCampaign: opts.utm.utmCampaign } : {}),
          ...(opts.utm?.utmContent ? { utmContent: opts.utm.utmContent } : {}),
          ...(opts.utm?.referrerHost ? { referrerHost: opts.utm.referrerHost } : {}),
        },
        { actor: { type: 'system', component: 'email.signup' }, orgId: result.orgId },
      )
      .catch((err: unknown) => {
        console.error('[crm.attribution] record failed on email signup submit', err instanceof Error ? err.message : String(err));
      });
  }

  // Return uniform outcome summary without disclosing whether an address was previously suppressed.
  const publicStatus = result.doubleOptIn ? 'pending_confirmation' : 'subscribed';
  return {
    status: publicStatus,
    doubleOptIn: result.doubleOptIn,
  };
}

export async function emailSignupConfirmView(runtime: Runtime, rawToken: string): Promise<boolean> {
  if (!TOKEN.test(rawToken)) return false;
  const tokenHash = sha256Hex(rawToken);
  return publicPageAllowed(runtime, { module: 'email', kind: 'signup_confirm' }, tokenHash);
}

export async function emailSignupConfirmCommit(
  runtime: Runtime,
  rawToken: string,
): Promise<{ confirmed: boolean; topic_name: string | null; org_name: string | null; redirect_url?: string | null } | null> {
  if (!TOKEN.test(rawToken)) return null;
  const tokenHash = sha256Hex(rawToken);
  if (!(await publicPageAllowed(runtime, { module: 'email', kind: 'signup_confirm' }, tokenHash))) return null;
  const row = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: SqlConfirmResult | null }>`SELECT ludy_email.signup_form_confirm(${tokenHash}) AS result`.execute(db);
    return rows[0]?.result ?? null;
  });
  if (!row) return null;
  if (row.welcomeEligible && row.orgId && row.contactPointId && row.topicId) {
    await runtime
      .execute(
        'email.welcome.enqueue',
        { contactPointId: row.contactPointId, topicId: row.topicId },
        { actor: { type: 'system', component: 'email.signup' }, orgId: row.orgId },
      )
      .catch((err: unknown) => {
        console.error('[email.welcome] enqueue failed on signup confirm', err instanceof Error ? err.message : String(err));
      });
  }
  const safeRedirect = row.redirectUrl ? normalizeEmailSignupRedirectUrl(row.redirectUrl) : null;
  return {
    confirmed: true,
    topic_name: row.topicName,
    org_name: row.orgName,
    ...(safeRedirect ? { redirect_url: safeRedirect } : {}),
  };
}

const ACCENT_STYLES: Record<EmailSignupAccentPreset, { buttonBg: string; buttonHover: string; focusBorder: string }> = {
  brand: { buttonBg: '#0f172a', buttonHover: '#1e293b', focusBorder: '#0f172a' },
  neutral: { buttonBg: '#334155', buttonHover: '#1e293b', focusBorder: '#475569' },
  emerald: { buttonBg: '#047857', buttonHover: '#065f46', focusBorder: '#059669' },
  amber: { buttonBg: '#b45309', buttonHover: '#92400e', focusBorder: '#d97706' },
};

function buildEmbedResizeScript(nonce: string, targetOrigin: string): string {
  return `<script nonce="${escapeHtml(nonce)}">(function(){var target=${safeJsonForInlineScript(targetOrigin)};function notify(){var h=Math.ceil(Math.max(document.documentElement.scrollHeight||0,document.body?document.body.scrollHeight:0));if(h>0&&window.parent&&window.parent!==window){window.parent.postMessage({type:'ludy-signup-resize',height:h},target);}}if(document.readyState==='loading'){document.addEventListener('DOMContentLoaded',notify);}else{notify();}if(typeof ResizeObserver==='function'&&document.body){new ResizeObserver(notify).observe(document.body);}window.addEventListener('load',notify);})();</script>`;
}

function buildSafeRedirectScript(nonce: string, safeUrl: string): string {
  return `<script nonce="${escapeHtml(nonce)}">(function(){var u=${safeJsonForInlineScript(safeUrl)};try{if(window.top&&window.top!==window){window.top.location.assign(u);}else{window.location.assign(u);}}catch(_e){window.location.assign(u);}})();</script>`;
}

function pageShell(
  title: string,
  bodyHtml: string,
  opts?: {
    brand?: string | undefined;
    turnstileSiteKey?: string | null | undefined;
    accentPreset?: EmailSignupAccentPreset | undefined;
    embed?: boolean | undefined;
    extraScripts?: string | undefined;
  },
): string {
  const brand = opts?.brand ?? DEFAULT_BRAND_NAME;
  const accent = ACCENT_STYLES[opts?.accentPreset ?? 'brand'];
  const embed = Boolean(opts?.embed);
  const turnstileScript = opts?.turnstileSiteKey
    ? '<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>'
    : '';
  return `<!doctype html>
<html lang="vi">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex" />
  <title>${escapeHtml(title)} - ${escapeHtml(brand)}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: ${embed ? 'transparent' : '#f8fafc'}; color: #0f172a; margin: 0; padding: ${embed ? '4px' : '32px 16px'}; }
    main { max-width: ${embed ? '100%' : '480px'}; margin: 0 auto; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; padding: ${embed ? '20px' : '28px'}; box-shadow: ${embed ? 'none' : '0 1px 3px rgba(15,23,42,.06)'}; box-sizing: border-box; }
    h1 { font-size: ${embed ? '18px' : '20px'}; margin: 0 0 8px; }
    .meta { font-size: 13px; color: #475569; margin: 0 0 16px; }
    .desc { font-size: 14px; color: #334155; margin: 0 0 18px; line-height: 1.5; }
    label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 6px; }
    input[type="email"], input[type="text"], input[type="tel"] { width: 100%; box-sizing: border-box; min-height: 44px; padding: 10px 12px; border: 1px solid #cbd5e1; border-radius: 8px; font-size: 16px; margin-bottom: 14px; }
    input:focus { outline: 2px solid ${accent.focusBorder}; outline-offset: 1px; border-color: ${accent.focusBorder}; }
    .consent { font-size: 13px; color: #334155; background: #f1f5f9; padding: 12px; border-radius: 8px; margin-bottom: 16px; line-height: 1.5; }
    .error { background: #fef2f2; color: #b91c1c; border: 1px solid #fecaca; padding: 10px 12px; border-radius: 8px; font-size: 13px; margin-bottom: 14px; }
    .notice { background: #f1f5f9; color: #334155; border: 1px solid #cbd5e1; padding: 12px 14px; border-radius: 8px; font-size: 13px; line-height: 1.5; margin-bottom: 14px; }
    .ok { background: #f0fdf4; color: #166534; border: 1px solid #bbf7d0; padding: 12px 14px; border-radius: 8px; font-size: 14px; line-height: 1.5; }
    .redirect-link { margin: 12px 0 0; font-size: 13px; }
    .redirect-link a { color: ${accent.buttonBg}; font-weight: 600; }
    button { width: 100%; padding: 11px 16px; background: ${accent.buttonBg}; color: #ffffff; border: 0; border-radius: 8px; font-size: 14px; font-weight: 600; cursor: pointer; min-height: 44px; }
    button:hover { background: ${accent.buttonHover}; }
    button:focus-visible, .redirect-link a:focus-visible { outline: 2px solid ${accent.focusBorder}; outline-offset: 2px; }
  </style>
  ${turnstileScript}
</head>
<body${embed ? ' data-embed="1"' : ''}>
  <main>
    ${bodyHtml}
  </main>
  ${opts?.extraScripts ?? ''}
</body>
</html>`;
}

export function renderSignupFormPage(opts: {
  form: EmailSignupFormPublicView;
  brand?: string | undefined;
  turnstileSiteKey?: string | null | undefined;
  submitted?: { status: string; doubleOptIn: boolean } | undefined;
  errorMessage?: string | undefined;
  staleForm?: boolean | undefined;
  embed?: boolean | undefined;
  scriptNonce?: string | null | undefined;
  utm?: PublicUtmFields | undefined;
}): string {
  const f = opts.form;
  const embed = Boolean(opts.embed);
  const origins = embed ? validatedEmbedOrigins(f.embedAllowedOrigins) : [];
  const resizeTargetOrigin = origins.length === 1 ? origins[0]! : '*';
  const resizeScript = embed && opts.scriptNonce && SCRIPT_NONCE.test(opts.scriptNonce)
    ? buildEmbedResizeScript(opts.scriptNonce, resizeTargetOrigin)
    : '';
  const header = `<h1>${escapeHtml(f.title)}</h1><p class="meta">${escapeHtml(f.orgName)} · Chủ đề: ${escapeHtml(f.topicName)}</p>`;
  const desc = f.description ? `<p class="desc">${escapeHtml(f.description)}</p>` : '';
  if (opts.submitted) {
    const msg = opts.submitted.doubleOptIn
      ? 'Đã ghi nhận yêu cầu. Nếu địa chỉ hợp lệ và chưa bị chặn, chúng tôi đã gửi liên kết xác nhận hai bước tới hộp thư của bạn.'
      : 'Đăng ký nhận email thành công.';
    const safeRedirect = !opts.submitted.doubleOptIn && f.redirectUrl ? normalizeEmailSignupRedirectUrl(f.redirectUrl) : null;
    const redirectLinkHtml = safeRedirect
      ? `<p class="redirect-link"><a href="${escapeHtml(safeRedirect)}" target="_top" rel="noopener noreferrer">Tiếp tục</a></p>`
      : '';
    const redirectScript = safeRedirect && opts.scriptNonce && SCRIPT_NONCE.test(opts.scriptNonce)
      ? buildSafeRedirectScript(opts.scriptNonce, safeRedirect)
      : '';
    return pageShell(f.title, `${header}<div class="ok" role="status">${escapeHtml(msg)}</div>${redirectLinkHtml}`, {
      brand: opts.brand,
      accentPreset: f.accentPreset,
      embed,
      extraScripts: `${resizeScript}${redirectScript}`,
    });
  }
  const staleNotice = opts.staleForm
    ? `<div class="notice" role="status">Nội dung đồng ý hoặc cấu hình biểu mẫu vừa được cập nhật kể từ khi bạn mở trang. Vui lòng kiểm tra lại và gửi lại.<br />Form consent text or settings changed since you opened this page. Please review and submit again.</div>`
    : '';
  const err = opts.errorMessage ? `<div class="error" role="alert">${escapeHtml(opts.errorMessage)}</div>` : '';
  const turnstileBox = opts.turnstileSiteKey ? `<div class="cf-turnstile" data-sitekey="${escapeHtml(opts.turnstileSiteKey)}" style="margin-bottom:14px"></div>` : '';
  const phoneField = f.collectPhone
    ? `<label for="phone">Số điện thoại (không bắt buộc)</label><input id="phone" name="phone" type="tel" maxlength="40" autocomplete="tel" placeholder="0901 234 567" />`
    : '';
  const companyField = f.collectCompany
    ? `<label for="company">Công ty / Cửa hàng (không bắt buộc)</label><input id="company" name="company" type="text" maxlength="120" autocomplete="organization" placeholder="Công ty TNHH ABC" />`
    : '';
  const submitLabel = f.buttonLabel?.trim() || (f.doubleOptIn ? 'Đăng ký và nhận email xác nhận' : 'Đăng ký nhận email');
  const formAction = `/-/f/${encodeURIComponent(f.slug)}${embed ? '?embed=1' : ''}`;
  const formVersion = computeSignupFormVersion(f);
  const utmHiddenInputs = opts.utm
    ? [
        opts.utm.utmSource ? `<input type="hidden" name="utm_source" value="${escapeHtml(opts.utm.utmSource)}" />` : '',
        opts.utm.utmMedium ? `<input type="hidden" name="utm_medium" value="${escapeHtml(opts.utm.utmMedium)}" />` : '',
        opts.utm.utmCampaign ? `<input type="hidden" name="utm_campaign" value="${escapeHtml(opts.utm.utmCampaign)}" />` : '',
        opts.utm.utmContent ? `<input type="hidden" name="utm_content" value="${escapeHtml(opts.utm.utmContent)}" />` : '',
        opts.utm.referrerHost ? `<input type="hidden" name="referrer_host" value="${escapeHtml(opts.utm.referrerHost)}" />` : '',
      ]
        .filter(Boolean)
        .join('\n      ')
    : '';
  const formHtml = `
    <form method="post" action="${escapeHtml(formAction)}">
      <input type="hidden" name="formVersion" value="${escapeHtml(formVersion)}" />
      ${utmHiddenInputs}
      <label for="email">Địa chỉ email</label>
      <input id="email" name="email" type="email" required maxlength="254" autocomplete="email" placeholder="ten@example.com" />
      <label for="name">Họ và tên (không bắt buộc)</label>
      <input id="name" name="name" type="text" maxlength="200" autocomplete="name" placeholder="Nguyễn Văn A" />
      ${phoneField}
      ${companyField}
      <div class="consent">${escapeHtml(f.consentText)}</div>
      ${turnstileBox}
      <button type="submit">${escapeHtml(submitLabel)}</button>
    </form>`;
  return pageShell(f.title, `${header}${desc}${staleNotice}${err}${formHtml}`, {
    brand: opts.brand,
    turnstileSiteKey: opts.turnstileSiteKey ?? null,
    accentPreset: f.accentPreset,
    embed,
    extraScripts: resizeScript,
  });
}

export function renderSignupConfirmPromptPage(opts: { token: string; brand?: string | undefined }): string {
  const body = `
    <h1>Xác nhận đăng ký nhận email</h1>
    <p class="desc">Nhấn nút dưới đây để xác nhận bạn đồng ý nhận email tiếp thị.</p>
    <form method="post" action="/-/f/confirm/${escapeHtml(encodeURIComponent(opts.token))}">
      <button type="submit">Xác nhận đăng ký</button>
    </form>`;
  return pageShell('Xác nhận đăng ký', body, { brand: opts.brand });
}

export function renderSignupConfirmResultPage(opts: {
  confirmed: boolean;
  topicName: string | null;
  orgName: string | null;
  brand?: string | undefined;
  redirectUrl?: string | null | undefined;
  scriptNonce?: string | null | undefined;
}): string {
  const safeRedirect = opts.confirmed && opts.redirectUrl ? normalizeEmailSignupRedirectUrl(opts.redirectUrl) : null;
  const redirectLinkHtml = safeRedirect
    ? `<p class="redirect-link"><a href="${escapeHtml(safeRedirect)}" target="_top" rel="noopener noreferrer">Tiếp tục</a></p>`
    : '';
  const redirectScript = safeRedirect && opts.scriptNonce && SCRIPT_NONCE.test(opts.scriptNonce)
    ? buildSafeRedirectScript(opts.scriptNonce, safeRedirect)
    : '';
  const body = opts.confirmed
    ? `<h1>Đã xác nhận đăng ký</h1><div class="ok" role="status">Bạn đã xác nhận đăng ký nhận email từ <strong>${escapeHtml(opts.orgName ?? '')}</strong> cho chủ đề <strong>${escapeHtml(opts.topicName ?? '')}</strong>.</div>${redirectLinkHtml}`
    : `<h1>Không thể xác nhận</h1><div class="error" role="alert">Liên kết xác nhận không hợp lệ, đã hết hạn hoặc địa chỉ không còn được phép nhận thư.</div>`;
  return pageShell('Xác nhận đăng ký', body, { brand: opts.brand, extraScripts: redirectScript });
}
