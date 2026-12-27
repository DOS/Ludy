// SPDX-License-Identifier: AGPL-3.0-only
// Public edge handler for Digital Gift Card & Prepaid Store Credit Balance Viewer (/-/gift#<token>, #12629, Wave H3):
// - The SPA reads the opaque 43-char 256-bit base64url token strictly from window.location.hash and posts it
//   in a JSON body (never in URL query/path) to POST /api/gift-card/view.
// - Runs ludy_crm.gift_card_link_view(text) on ludy_app after ADR-0053 publicPageAllowed; any bad, expired,
//   revoked, voided, erased, off-org, or unentitled token returns null (uniform opaque 404).
// - Zero customer PII (no phone, email, address, party name, or internal notes) and zero internal UUIDs.
import { sql } from 'kysely';
import { z } from 'zod';
import {
  GIFT_CARD_TOKEN_PATTERN,
  zGiftCardPublicView,
  type GiftCardPublicView,
} from '@ludy/kernel-contract';
import type { Runtime } from '@ludy/kernel-runtime';
import { publicPageAllowed } from './public-page-gate.ts';

export const GIFT_CARD_VIEWS_PER_MINUTE = 60;
export const GIFT_CARD_TOKEN_VIEWS_PER_MINUTE = 30;

const zView = z.strictObject({
  token: z.string().regex(GIFT_CARD_TOKEN_PATTERN),
});

export function extractGiftCardToken(body: unknown): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const raw = (body as { token?: unknown }).token;
  return typeof raw === 'string' && GIFT_CARD_TOKEN_PATTERN.test(raw) ? raw : null;
}

// null: a malformed body, or a token that names no live non-erased gift card link (uniform opaque 404).
export async function giftCardView(runtime: Runtime, body: unknown): Promise<GiftCardPublicView | null> {
  const input = zView.safeParse(body);
  if (!input.success) return null;
  if (!(await publicPageAllowed(runtime, { module: 'crm', kind: 'gift_card_link' }, input.data.token))) return null;
  const raw = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ page: unknown }>`
      SELECT ludy_crm.gift_card_link_view(${input.data.token}) AS page
    `.execute(db);
    return rows[0]?.page ?? null;
  });
  if (!raw) return null;
  const parsed = zGiftCardPublicView.safeParse(raw);
  return parsed.success ? parsed.data : null;
}
