// SPDX-License-Identifier: AGPL-3.0-only
// Public hosted email signup forms (/-/f/:form) and double opt-in confirmation (/-/f/confirm/:token) (#542, email plan 3.6 & 3.12).
// Both endpoints check org_app_on and billing entitlement via publicPageAllowed before querying or mutating org data, returning opaque 404 when disabled.
import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'kysely';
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

export function emailSignupPageCsp(turnstile: boolean): string {
  return [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    ...(turnstile ? ['script-src https://challenges.cloudflare.com', 'frame-src https://challenges.cloudflare.com'] : []),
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
}

interface SqlSubmitResult {
  orgId: string;
  formId: string;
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

export async function emailSignupFormSubmit(
  runtime: Runtime,
  opts: {
    slug: string;
    email: string;
    name: string | null;
    metaSha256: string;
    expectedFormVersion?: string | null | undefined;
    mailer?: MailProvider | undefined;
    publicUrl: string;
    systemRuntime?: Runtime | undefined;
  },
): Promise<{ status: string; doubleOptIn: boolean } | null> {
  const sysRuntime = opts.systemRuntime ?? runtime;
  if (!SLUG.test(opts.slug)) return null;
  if (!(await publicPageAllowed(runtime, { module: 'email', kind: 'signup_form' }, opts.slug))) return null;
  const emailNorm = normalizeContactEmail(opts.email);
  if (!emailNorm) {
    throw new DomainError('INVALID_EMAIL', 422, 'Địa chỉ email không hợp lệ');
  }

  const rawToken = randomBytes(32).toString('base64url');
  const tokenHash = sha256Hex(rawToken);
  const cleanName = sanitizeContactText(opts.name, 200);
  const expectedVerConfig =
    opts.expectedFormVersion === undefined || opts.expectedFormVersion === null
      ? ''
      : opts.expectedFormVersion || '__MISSING__';

  const result = await runtime.orgless(async (db) => {
    try {
      const { rows } = await sql<{ result: SqlSubmitResult | null }>`
        WITH _cfg AS MATERIALIZED (
          SELECT pg_catalog.set_config('ludy_email.expected_form_version', ${expectedVerConfig}, true) AS _v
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
      await sysRuntime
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
      await sysRuntime
        .execute(
          'email.signup.record_confirm_mail',
          { messageId: result.messageId, outcome: 'failed', errorCode: 'MAILER_OFF' },
          { actor: { type: 'system', component: 'email.signup' }, orgId: result.orgId },
        )
        .catch(() => {});
    }
  }

  if (!result.doubleOptIn && result.orgId && result.contactPointId && result.topicId) {
    if (result.welcomeEligible) {
      await sysRuntime
        .execute(
          'email.welcome.enqueue',
          { contactPointId: result.contactPointId, topicId: result.topicId },
          { actor: { type: 'system', component: 'email.signup' }, orgId: result.orgId },
        )
        .catch((err: unknown) => {
          console.error('[email.welcome] enqueue failed on signup submit', err instanceof Error ? err.message : String(err));
        });
    }
    await sysRuntime
      .execute(
        'email.sequence.enroll_for_topic',
        { contactPointId: result.contactPointId, topicId: result.topicId },
        { actor: { type: 'system', component: 'email.signup' }, orgId: result.orgId },
      )
      .catch((err: unknown) => {
        console.error('[email.sequence] enroll failed on signup submit', err instanceof Error ? err.message : String(err));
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
  systemRuntime: Runtime = runtime,
): Promise<{ confirmed: boolean; topic_name: string | null; org_name: string | null } | null> {
  if (!TOKEN.test(rawToken)) return null;
  const tokenHash = sha256Hex(rawToken);
  if (!(await publicPageAllowed(runtime, { module: 'email', kind: 'signup_confirm' }, tokenHash))) return null;
  const row = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: SqlConfirmResult | null }>`SELECT ludy_email.signup_form_confirm(${tokenHash}) AS result`.execute(db);
    return rows[0]?.result ?? null;
  });
  if (!row) return null;
  if (row.orgId && row.contactPointId && row.topicId) {
    if (row.welcomeEligible) {
      await systemRuntime
        .execute(
          'email.welcome.enqueue',
          { contactPointId: row.contactPointId, topicId: row.topicId },
          { actor: { type: 'system', component: 'email.signup' }, orgId: row.orgId },
        )
        .catch((err: unknown) => {
          console.error('[email.welcome] enqueue failed on signup confirm', err instanceof Error ? err.message : String(err));
        });
    }
    await systemRuntime
      .execute(
        'email.sequence.enroll_for_topic',
        { contactPointId: row.contactPointId, topicId: row.topicId },
        { actor: { type: 'system', component: 'email.signup' }, orgId: row.orgId },
      )
      .catch((err: unknown) => {
        console.error('[email.sequence] enroll failed on signup confirm', err instanceof Error ? err.message : String(err));
      });
  }
  return {
    confirmed: true,
    topic_name: row.topicName,
    org_name: row.orgName,
  };
}

function pageShell(title: string, bodyHtml: string, brand = DEFAULT_BRAND_NAME, turnstileSiteKey: string | null = null): string {
  const turnstileScript = turnstileSiteKey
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
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f8fafc; color: #0f172a; margin: 0; padding: 32px 16px; }
    main { max-width: 480px; margin: 0 auto; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 28px; box-shadow: 0 1px 3px rgba(15,23,42,.06); }
    h1 { font-size: 20px; margin: 0 0 8px; }
    .meta { font-size: 13px; color: #475569; margin: 0 0 16px; }
    .desc { font-size: 14px; color: #334155; margin: 0 0 18px; line-height: 1.5; }
    label { display: block; font-size: 13px; font-weight: 600; margin-bottom: 6px; }
    input[type="email"], input[type="text"] { width: 100%; box-sizing: border-box; min-height: 44px; padding: 10px 12px; border: 1px solid #cbd5e1; border-radius: 8px; font-size: 16px; margin-bottom: 14px; }
    .consent { font-size: 13px; color: #334155; background: #f1f5f9; padding: 12px; border-radius: 8px; margin-bottom: 16px; line-height: 1.5; }
    .error { background: #fef2f2; color: #b91c1c; border: 1px solid #fecaca; padding: 10px 12px; border-radius: 8px; font-size: 13px; margin-bottom: 14px; }
    .notice { background: #f1f5f9; color: #334155; border: 1px solid #cbd5e1; padding: 12px 14px; border-radius: 8px; font-size: 13px; line-height: 1.5; margin-bottom: 14px; }
    .ok { background: #f0fdf4; color: #166534; border: 1px solid #bbf7d0; padding: 12px 14px; border-radius: 8px; font-size: 14px; line-height: 1.5; }
    button { width: 100%; padding: 11px 16px; background: #0f172a; color: #ffffff; border: 0; border-radius: 8px; font-size: 14px; font-weight: 600; cursor: pointer; min-height: 44px; }
    button:hover { background: #1e293b; }
  </style>
  ${turnstileScript}
</head>
<body>
  <main>
    ${bodyHtml}
  </main>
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
}): string {
  const f = opts.form;
  const header = `<h1>${escapeHtml(f.title)}</h1><p class="meta">${escapeHtml(f.orgName)} · Chủ đề: ${escapeHtml(f.topicName)}</p>`;
  const desc = f.description ? `<p class="desc">${escapeHtml(f.description)}</p>` : '';
  if (opts.submitted) {
    const msg = opts.submitted.doubleOptIn
      ? 'Đã ghi nhận yêu cầu. Nếu địa chỉ hợp lệ và chưa bị chặn, chúng tôi đã gửi liên kết xác nhận hai bước tới hộp thư của bạn.'
      : 'Đăng ký nhận email thành công.';
    return pageShell(f.title, `${header}<div class="ok" role="status">${escapeHtml(msg)}</div>`, opts.brand);
  }
  const staleNotice = opts.staleForm
    ? `<div class="notice" role="status">Nội dung đồng ý hoặc cấu hình biểu mẫu vừa được cập nhật kể từ khi bạn mở trang. Vui lòng kiểm tra lại và gửi lại.<br />Form consent text or settings changed since you opened this page. Please review and submit again.</div>`
    : '';
  const err = opts.errorMessage ? `<div class="error" role="alert">${escapeHtml(opts.errorMessage)}</div>` : '';
  const turnstileBox = opts.turnstileSiteKey ? `<div class="cf-turnstile" data-sitekey="${escapeHtml(opts.turnstileSiteKey)}" style="margin-bottom:14px"></div>` : '';
  const formVersion = computeSignupFormVersion(f);
  const formHtml = `
    <form method="post" action="/-/f/${escapeHtml(encodeURIComponent(f.slug))}">
      <input type="hidden" name="formVersion" value="${escapeHtml(formVersion)}" />
      <label for="email">Địa chỉ email</label>
      <input id="email" name="email" type="email" required maxlength="254" autocomplete="email" placeholder="ten@example.com" />
      <label for="name">Họ và tên (không bắt buộc)</label>
      <input id="name" name="name" type="text" maxlength="200" autocomplete="name" placeholder="Nguyễn Văn A" />
      <div class="consent">${escapeHtml(f.consentText)}</div>
      ${turnstileBox}
      <button type="submit">${f.doubleOptIn ? 'Đăng ký và nhận email xác nhận' : 'Đăng ký nhận email'}</button>
    </form>`;
  return pageShell(f.title, `${header}${desc}${staleNotice}${err}${formHtml}`, opts.brand, opts.turnstileSiteKey ?? null);
}

export function renderSignupConfirmPromptPage(opts: { token: string; brand?: string | undefined }): string {
  const body = `
    <h1>Xác nhận đăng ký nhận email</h1>
    <p class="desc">Nhấn nút dưới đây để xác nhận bạn đồng ý nhận email tiếp thị.</p>
    <form method="post" action="/-/f/confirm/${escapeHtml(encodeURIComponent(opts.token))}">
      <button type="submit">Xác nhận đăng ký</button>
    </form>`;
  return pageShell('Xác nhận đăng ký', body, opts.brand);
}

export function renderSignupConfirmResultPage(opts: { confirmed: boolean; topicName: string | null; orgName: string | null; brand?: string | undefined }): string {
  const body = opts.confirmed
    ? `<h1>Đã xác nhận đăng ký</h1><div class="ok" role="status">Bạn đã xác nhận đăng ký nhận email từ <strong>${escapeHtml(opts.orgName ?? '')}</strong> cho chủ đề <strong>${escapeHtml(opts.topicName ?? '')}</strong>.</div>`
    : `<h1>Không thể xác nhận</h1><div class="error" role="alert">Liên kết xác nhận không hợp lệ, đã hết hạn hoặc địa chỉ không còn được phép nhận thư.</div>`;
  return pageShell('Xác nhận đăng ký', body, opts.brand);
}
