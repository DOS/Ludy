// SPDX-License-Identifier: AGPL-3.0-only
// Public one-click unsubscribe (RFC 8058) and topic preference page (/-/u/:token) (#543, Email plan 3.8 & 3.11).
// Verifies HMAC-SHA256 tokens using the dedicated unsubscribe key ring, gates org access via publicPageAllowed
// (ludy_email.public_page_org + billing entitlement), executes non-PII unsubscribe_view / unsubscribe_apply definers,
// and returns the exact same generic page for forged, tampered, expired, revoked, or inactive-org tokens.
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import { DomainError, type Runtime } from '@ludy/kernel-runtime';
import { DEFAULT_BRAND_NAME } from './config.ts';
import { verifyUnsubscribeToken, type UnsubscribeKeyRing, type VerifiedUnsubscribeToken } from './email-unsubscribe-tokens.ts';
import { publicPageAllowed } from './public-page-gate.ts';

export const EMAIL_UNSUBSCRIBE_VIEWS_PER_MINUTE = 120;
export const EMAIL_UNSUBSCRIBE_POSTS_PER_MINUTE = 30;
export const UNSUBSCRIBE_PREFS_MAX_BODY = 32 * 1024;

export const EMAIL_UNSUBSCRIBE_PAGE_CSP = [
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

export const EMAIL_UNSUBSCRIBE_HEADERS = {
  'content-security-policy': EMAIL_UNSUBSCRIBE_PAGE_CSP,
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-robots-tag': 'noindex',
} as const;

export type UnsubscribeAction = 'one_click' | 'unsubscribe_all' | 'preferences';

export interface EmailUnsubscribeTopicItem {
  id: string;
  name: string;
  preferenceText: string;
  subscribed: boolean;
}

export interface EmailUnsubscribeViewData {
  orgName: string;
  topicId: string;
  topicName: string;
  unsubscribedAll: boolean;
  canResubscribe: boolean;
  topics: EmailUnsubscribeTopicItem[];
}

export interface EmailUnsubscribeApplyResult extends EmailUnsubscribeViewData {
  action: UnsubscribeAction;
}

function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function emailUnsubscribeView(
  runtime: Runtime,
  rawToken: string,
  keyRing: UnsubscribeKeyRing,
  nowMs?: number,
): Promise<{ verified: VerifiedUnsubscribeToken; state: EmailUnsubscribeViewData } | null> {
  const verified = verifyUnsubscribeToken(rawToken, keyRing, nowMs);
  if (!verified) return null;
  const gateKey = `${verified.orgId}:${verified.mailId}`;
  if (!(await publicPageAllowed(runtime, { module: 'email', kind: 'unsubscribe' }, gateKey))) return null;
  const state = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ result: EmailUnsubscribeViewData | null }>`
      SELECT ludy_email.unsubscribe_view(
        ${verified.orgId}::uuid,
        ${verified.contactPointId}::uuid,
        ${verified.topicId}::uuid,
        ${verified.mailId}::uuid,
        ${verified.tokenSha256}
      ) AS result
    `.execute(db);
    return rows[0]?.result ?? null;
  });
  if (!state) return null;
  return { verified, state };
}

export async function emailUnsubscribeApply(
  runtime: Runtime,
  opts: {
    rawToken: string;
    keyRing: UnsubscribeKeyRing;
    action: UnsubscribeAction;
    optInTopicIds?: readonly string[] | undefined;
    optOutTopicIds?: readonly string[] | undefined;
    expectedPrefsVersion?: string | undefined;
    nowMs?: number | undefined;
  },
): Promise<EmailUnsubscribeApplyResult | null> {
  const verified = verifyUnsubscribeToken(opts.rawToken, opts.keyRing, opts.nowMs);
  if (!verified) return null;
  const gateKey = `${verified.orgId}:${verified.mailId}`;
  if (!(await publicPageAllowed(runtime, { module: 'email', kind: 'unsubscribe' }, gateKey))) return null;
  const optIn = [...new Set((opts.optInTopicIds ?? []).filter((id) => UUID_RE.test(id)).map((id) => id.toLowerCase()))];
  const optOut = [...new Set((opts.optOutTopicIds ?? []).filter((id) => UUID_RE.test(id)).map((id) => id.toLowerCase()))];
  const expectedVerConfig =
    opts.expectedPrefsVersion === undefined || opts.expectedPrefsVersion === null
      ? ''
      : opts.expectedPrefsVersion || '__MISSING__';
  return runtime.orgless((db) =>
    db.transaction().execute(async (trx) => {
      await sql`
        SELECT pg_catalog.set_config('ludy_email.expected_prefs_version', ${expectedVerConfig}, true)
      `.execute(trx);
      try {
        const { rows } = await sql<{ result: EmailUnsubscribeApplyResult | null }>`
          SELECT ludy_email.unsubscribe_apply(
            ${verified.orgId}::uuid,
            ${verified.contactPointId}::uuid,
            ${verified.topicId}::uuid,
            ${verified.mailId}::uuid,
            ${verified.tokenSha256},
            ${opts.action},
            ${optIn}::uuid[],
            ${optOut}::uuid[]
          ) AS result
        `.execute(trx);
        return rows[0]?.result ?? null;
      } catch (error: unknown) {
        const err = error as { message?: string };
        if (err.message?.includes('PREFS_VERSION_CHANGED')) {
          throw new DomainError(
            'PREFS_VERSION_CHANGED',
            409,
            'Tùy chọn chủ đề vừa được cập nhật, vui lòng kiểm tra lại và lưu lại',
          );
        }
        throw error;
      }
    }),
  );
}

function pageShell(title: string, bodyHtml: string, brand = DEFAULT_BRAND_NAME): string {
  return `<!doctype html>
<html lang="vi">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="noindex" />
  <title>${escapeHtml(title)} - ${escapeHtml(brand)}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f8fafc; color: #0f172a; margin: 0; padding: 32px 16px; }
    main { max-width: 520px; margin: 0 auto; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 28px; box-shadow: 0 1px 3px rgba(15,23,42,.06); }
    h1 { font-size: 20px; margin: 0 0 8px; }
    h2 { font-size: 16px; margin: 20px 0 8px; }
    .meta { font-size: 13px; color: #475569; margin: 0 0 16px; }
    .desc { font-size: 14px; color: #334155; margin: 0 0 16px; line-height: 1.5; }
    .ok { background: #f0fdf4; color: #166534; border: 1px solid #bbf7d0; padding: 12px 14px; border-radius: 8px; font-size: 14px; line-height: 1.5; margin-bottom: 16px; }
    .notice { background: #f1f5f9; color: #334155; border: 1px solid #cbd5e1; padding: 12px 14px; border-radius: 8px; font-size: 14px; line-height: 1.5; margin-bottom: 16px; }
    fieldset { border: 1px solid #e2e8f0; border-radius: 8px; padding: 12px 14px; margin: 0 0 16px; }
    legend { font-size: 14px; font-weight: 600; padding: 0 6px; }
    .topic { display: flex; align-items: flex-start; gap: 12px; min-height: 44px; padding: 8px 4px; cursor: pointer; font-size: 15px; line-height: 1.4; }
    input[type="checkbox"] { width: 22px; height: 22px; min-width: 22px; min-height: 22px; margin: 2px 0 0; accent-color: #0f172a; font-size: 16px; }
    .topic-pref { display: block; font-size: 13px; color: #475569; margin-top: 2px; }
    button { width: 100%; padding: 11px 16px; background: #0f172a; color: #ffffff; border: 0; border-radius: 8px; font-size: 15px; font-weight: 600; cursor: pointer; min-height: 44px; margin-bottom: 10px; }
    button:hover { background: #1e293b; }
    button:focus-visible, input:focus-visible { outline: 2px solid #0284c7; outline-offset: 2px; }
    button.secondary { background: #ffffff; color: #0f172a; border: 1px solid #cbd5e1; }
    button.secondary:hover { background: #f1f5f9; }
    hr { border: 0; border-top: 1px solid #e2e8f0; margin: 20px 0; }
  </style>
</head>
<body>
  <main>
    ${bodyHtml}
  </main>
</body>
</html>`;
}

// Returned for every forged, tampered, expired, revoked, or inactive-org token (zero enumeration).
export function renderGenericUnsubscribePage(brand?: string | undefined): string {
  const body = `
    <h1>Quản lý nhận email / Email preferences</h1>
    <div class="notice" role="status">
      Liên kết hủy đăng ký này không còn hiệu lực hoặc đã hết hạn. Nếu bạn vừa gửi yêu cầu hủy nhận thư, hệ thống không thay đổi thêm dữ liệu nào khác.<br />
      This unsubscribe link is invalid or no longer active. No additional changes were made.
    </div>`;
  return pageShell('Quản lý nhận email', body, brand);
}

export function computePreferencesVersion(topics: readonly EmailUnsubscribeTopicItem[]): string {
  const hash = createHash('sha256');
  const sorted = [...topics].sort((a, b) => a.id.localeCompare(b.id));
  for (const t of sorted) {
    hash.update(t.id).update('\0').update(t.name).update('\0').update(t.preferenceText).update('\n');
  }
  return hash.digest('hex').slice(0, 32);
}

export function renderUnsubscribePage(opts: {
  token: string;
  state: EmailUnsubscribeViewData;
  updatedAction?: UnsubscribeAction | undefined;
  stalePreferences?: boolean | undefined;
  brand?: string | undefined;
}): string {
  const { state } = opts;
  const actionUrl = `/-/u/${escapeHtml(encodeURIComponent(opts.token))}`;
  let statusBanner = '';
  if (opts.stalePreferences) {
    statusBanner = `<div class="notice" role="status">Tùy chọn chủ đề đã được cập nhật kể từ khi bạn mở trang. Vui lòng kiểm tra và lưu lại.<br />Topic options changed since you opened this page. Please review your selections and save again.</div>`;
  } else if (opts.updatedAction === 'one_click') {
    statusBanner = `<div class="ok" role="status">Bạn đã hủy đăng ký chủ đề <strong>${escapeHtml(state.topicName)}</strong>. You have unsubscribed from this topic.</div>`;
  } else if (opts.updatedAction === 'unsubscribe_all') {
    statusBanner = `<div class="ok" role="status">Bạn đã ngừng nhận toàn bộ email tiếp thị từ <strong>${escapeHtml(state.orgName)}</strong>. You have unsubscribed from all marketing emails.</div>`;
  } else if (opts.updatedAction === 'preferences') {
    statusBanner = `<div class="ok" role="status">Đã cập nhật tùy chọn nhận email của bạn. Your email preferences have been saved.</div>`;
  }

  const blockedNotice = !state.canResubscribe
    ? `<div class="notice" role="status">Địa chỉ này hiện đang tạm dừng toàn bộ email tiếp thị. Để đăng ký lại, vui lòng sử dụng biểu mẫu đăng ký xác nhận hai bước của tổ chức.<br />Marketing emails are currently paused for this address. To re-subscribe, use the organization's double opt-in signup form.</div>`
    : '';

  const oneClickForm = `
    <form method="post" action="${actionUrl}">
      <input type="hidden" name="action" value="one_click" />
      <button type="submit">Hủy đăng ký chủ đề "${escapeHtml(state.topicName)}" / Unsubscribe from this topic</button>
    </form>`;

  const topicRows = state.topics
    .map(
      (topic) => `
      <label class="topic">
        <input type="checkbox" name="topics" value="${escapeHtml(topic.id)}"${topic.subscribed ? ' checked' : ''}${!state.canResubscribe ? ' disabled' : ''} />
        <span>
          <strong>${escapeHtml(topic.name)}</strong>
          <span class="topic-pref">${escapeHtml(topic.preferenceText)}</span>
        </span>
      </label>`,
    )
    .join('');

  const prefsVersion = computePreferencesVersion(state.topics);
  const shownTopics = state.topics.map((topic) => topic.id).join(',');
  const prefsForm =
    state.topics.length > 0 && state.canResubscribe
      ? `
      <hr />
      <h2>Tùy chọn theo chủ đề / Topic preferences</h2>
      <form method="post" action="${actionUrl}">
        <input type="hidden" name="action" value="preferences" />
        <input type="hidden" name="prefsVersion" value="${escapeHtml(prefsVersion)}" />
        <input type="hidden" name="shownTopics" value="${escapeHtml(shownTopics)}" />
        <fieldset>
          <legend>Chọn các chủ đề bạn muốn nhận / Select topics you want to receive</legend>
          ${topicRows}
        </fieldset>
        <button type="submit">Lưu tùy chọn / Save preferences</button>
      </form>`
      : '';

  const allForm = `
    <hr />
    <form method="post" action="${actionUrl}">
      <input type="hidden" name="action" value="unsubscribe_all" />
      <button type="submit" class="secondary">Ngừng nhận tất cả email tiếp thị / Unsubscribe from all marketing emails</button>
    </form>`;

  const body = `
    <h1>Quản lý nhận email / Email preferences</h1>
    <p class="meta">${escapeHtml(state.orgName)}</p>
    <p class="desc">Chủ đề của thư này: <strong>${escapeHtml(state.topicName)}</strong>. Bạn có thể hủy đăng ký nhanh hoặc điều chỉnh các chủ đề bên dưới mà không cần đăng nhập.<br />Topic for this email: <strong>${escapeHtml(state.topicName)}</strong>. Unsubscribe immediately or manage your topic preferences below without signing in.</p>
    ${statusBanner}
    ${blockedNotice}
    ${oneClickForm}
    ${prefsForm}
    ${allForm}`;

  return pageShell('Quản lý nhận email', body, opts.brand);
}
