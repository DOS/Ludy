// SPDX-License-Identifier: AGPL-3.0-only
// Orgless HTTP edge helper for Projects Client Portals Slice 1 (Refs #5893, parent #2603, ADR-0062, ADR-0053).
// Takes a 43-char 256-bit capability token in POST JSON body, enforces publicPageAllowed (org_app_on + billing entitlement),
// hashes token with SHA-256 -> ludy_projects.portal_link_view, validates against strict zProjectPortalPublicView schema,
// and returns uniform null (mapped to opaque 404) for invalid/revoked/expired/off/unentitled tokens.
import { sql } from 'kysely';
import { z } from 'zod';
import {
  PROJECT_PORTAL_TOKEN_PATTERN,
  zProjectPortalPublicView,
  type ProjectPortalPublicView,
} from '@ludy/kernel-contract';
import { sha256Hex, type Runtime } from '@ludy/kernel-runtime';
import { publicPageAllowed } from './public-page-gate.ts';

export const PORTAL_PUBLIC_VIEWS_PER_MINUTE = 60;

const zPortalViewInput = z.strictObject({
  token: z.string().regex(PROJECT_PORTAL_TOKEN_PATTERN),
});

export async function portalView(runtime: Runtime, body: unknown): Promise<ProjectPortalPublicView | null> {
  const input = zPortalViewInput.safeParse(body);
  if (!input.success) return null;
  if (!(await publicPageAllowed(runtime, { module: 'projects', kind: 'portal_link' }, input.data.token))) {
    return null;
  }
  const tokenHash = sha256Hex(input.data.token);
  const page = await runtime.orgless(async (db) => {
    const { rows } = await sql<{ page: unknown }>`
      SELECT page FROM ludy_projects.portal_link_view(${tokenHash})`.execute(db);
    return rows[0]?.page ?? null;
  });
  if (page === null) return null;
  const parsed = zProjectPortalPublicView.safeParse(page);
  return parsed.success ? parsed.data : null;
}
