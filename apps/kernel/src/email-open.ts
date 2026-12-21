// SPDX-License-Identifier: AGPL-3.0-only
// Public Email opt-in campaign open-count pixel endpoint (GET /-/o/:token, #9082, Email V1 D-2).
// Verifies HMAC-SHA256 tokens using the dedicated click/unsubscribe key ring (zero PII), gates org access via
// publicPageAllowed (ludy_email.public_page_org + billing entitlement), filters automated bots/scanners via
// isAutomated(userAgent), and increments ludy_email.campaign.open_count only when marketing_setting.open_tracking_enabled
// is true while always serving an identical 1x1 transparent GIF with strict security headers.
import { sql } from 'kysely';
import type { Runtime } from '@ludy/kernel-runtime';
import { verifyCampaignOpenToken, type UnsubscribeKeyRing } from './email-unsubscribe-tokens.ts';
import { isAutomated } from './public-edge.ts';
import { publicPageAllowed } from './public-page-gate.ts';

export const EMAIL_OPEN_PIXELS_PER_MINUTE = 480;

// Minimal valid 43-byte 1x1 transparent GIF89a image.
export const EMAIL_OPEN_PIXEL_GIF = new Uint8Array(
  Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'),
);

export const EMAIL_OPEN_CSP = [
  "default-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

export const EMAIL_OPEN_HEADERS = {
  'content-type': 'image/gif',
  'content-security-policy': EMAIL_OPEN_CSP,
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-robots-tag': 'noindex',
} as const;

export async function recordCampaignOpen(
  runtime: Runtime,
  rawToken: string,
  keyRing: UnsubscribeKeyRing,
  nowMs?: number,
  userAgent?: string,
): Promise<boolean> {
  const verified = verifyCampaignOpenToken(rawToken, keyRing, nowMs);
  if (!verified) return false;
  if (isAutomated(userAgent)) return false;
  const gateKey = `${verified.orgId}:${verified.campaignId}`;
  if (!(await publicPageAllowed(runtime, { module: 'email', kind: 'campaign_open' }, gateKey))) return false;
  const recorded = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ recorded: boolean }>`
      SELECT ludy_email.campaign_open_record(
        ${verified.orgId}::uuid,
        ${verified.campaignId}::uuid,
        ${verified.revision}::integer
      ) AS recorded`.execute(db);
    return rows[0]?.recorded === true;
  });
  return recorded;
}

function escapeHtmlAttr(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

export function appendCampaignOpenPixelHtml(html: string, pixelUrl: string): string {
  const tag = `<img src="${escapeHtmlAttr(pixelUrl)}" width="1" height="1" alt="" style="display:block;width:1px;height:1px;border:0;opacity:0;" />`;
  if (/<\/body>/i.test(html)) {
    return html.replace(/<\/body>/i, `${tag}</body>`);
  }
  return `${html}${tag}`;
}
