// SPDX-License-Identifier: AGPL-3.0-only
// Lightweight PDPL-safe per-rep writing style memory for Dy Action Bundles (#9314).
// Stores ONLY compact, non-PII style preferences (salutation, length preference, bounded default sign-off <= 120 chars,
// and up to 5 closed-vocabulary deterministic style-preference hints). Never stores raw customer emails, raw
// conversation logs, or customer PII.
import { sql, type Transaction } from 'kysely';
import type { Database, MemberRole } from '@ludy/db';
import {
  DEFAULT_REP_STYLE_PROFILE,
  REP_STYLE_HINTS,
  REP_STYLE_SIGN_OFF_MAX,
  deriveRepStyleHintsFromEdit,
  mergeRepStyleHints,
  plainLine,
  zMcpRepStyleGetInput,
  zMcpRepStyleGetOutput,
  zRepStyleGetInput,
  zRepStyleProfile,
  zRepStyleSetInput,
  type McpRepStyleGetOutput,
  type RepStyleHint,
  type RepStyleLengthPref,
  type RepStyleProfile,
  type RepStyleSalutation,
} from '@ludy/kernel-contract';
import {
  DomainError,
  defineCommand,
  defineQuery,
  requireMcpGrant,
  type CommandContext,
} from '@ludy/kernel-runtime';

const ALL_ROLES: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];
const GRANTORS: readonly MemberRole[] = ['owner', 'admin'];
const HINT_SET = new Set<string>(REP_STYLE_HINTS);

interface RepStyleRow {
  user_id: string;
  salutation: RepStyleSalutation;
  length_pref: RepStyleLengthPref;
  default_sign_off: string | null;
  style_hints: string[];
  updated_at: Date | string;
}

const isoOf = (value: Date | string): string => (value instanceof Date ? value.toISOString() : new Date(value).toISOString());

const sanitizeHints = (raw: readonly string[] | null | undefined): RepStyleHint[] =>
  (raw ?? []).filter((h): h is RepStyleHint => HINT_SET.has(h)).slice(0, 5);

const sanitizeSignOff = (raw: string | null | undefined): string | null => {
  if (raw === null || raw === undefined) return null;
  const cleaned = plainLine(raw, REP_STYLE_SIGN_OFF_MAX);
  return cleaned === '' ? null : cleaned;
};

const profileOfRow = (row: RepStyleRow | undefined): RepStyleProfile => {
  if (!row) return { ...DEFAULT_REP_STYLE_PROFILE, styleHints: [] };
  return zRepStyleProfile.parse({
    salutation: row.salutation,
    lengthPref: row.length_pref,
    defaultSignOff: sanitizeSignOff(row.default_sign_off),
    styleHints: sanitizeHints(row.style_hints),
    updatedAt: isoOf(row.updated_at),
  });
};

/** Loads a rep's sanitized writing style profile inside an active transaction (used by Dy bundle generation). */
export async function loadRepStyleForUser(
  trx: Transaction<Database>,
  orgId: string,
  userId: string | null | undefined,
): Promise<{
  salutation: RepStyleSalutation;
  lengthPref: RepStyleLengthPref;
  defaultSignOff: string | null;
  styleHints: RepStyleHint[];
} | null> {
  if (!userId) return null;
  const { rows } = await sql<RepStyleRow>`
    SELECT user_id, salutation, length_pref, default_sign_off, style_hints, updated_at
      FROM ludy_crm.rep_style_profile
     WHERE org_id = ${orgId}::uuid
       AND user_id = ${userId}::uuid`.execute(trx);
  const row = rows[0];
  if (!row) return null;
  return {
    salutation: row.salutation,
    lengthPref: row.length_pref,
    defaultSignOff: sanitizeSignOff(row.default_sign_off),
    styleHints: sanitizeHints(row.style_hints),
  };
}

/**
 * Captures deterministic, closed-vocabulary style hints when a rep edits a Dy reply draft before approval.
 * Updates the approving rep's own row in `ludy_crm.rep_style_profile` inside the approval transaction and
 * returns the derived non-PII style signal tokens (never raw customer text or PII).
 */
export async function recordRepStyleEditDelta(
  ctx: Pick<CommandContext, 'trx' | 'orgId' | 'now'>,
  userId: string,
  originalBody: string,
  editedBody: string,
): Promise<RepStyleHint[]> {
  const derived = deriveRepStyleHintsFromEdit(originalBody, editedBody);
  if (derived.length === 0) return [];

  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`rep_style:${ctx.orgId}:${userId}`}, 0))`.execute(ctx.trx);

  const { rows } = await sql<{ style_hints: string[] }>`
    SELECT style_hints
      FROM ludy_crm.rep_style_profile
     WHERE org_id = ${ctx.orgId}::uuid
       AND user_id = ${userId}::uuid
     FOR UPDATE`.execute(ctx.trx);

  const existing = sanitizeHints(rows[0]?.style_hints);
  const nextHints = mergeRepStyleHints(existing, derived);

  await sql`
    INSERT INTO ludy_crm.rep_style_profile (
      org_id, user_id, salutation, length_pref, default_sign_off, style_hints, created_at, updated_at
    )
    VALUES (
      ${ctx.orgId}::uuid, ${userId}::uuid, 'auto', 'balanced', NULL, ${nextHints}::text[], ${ctx.now}, ${ctx.now}
    )
    ON CONFLICT (org_id, user_id) DO UPDATE
      SET style_hints = ${nextHints}::text[],
          updated_at = ${ctx.now}`.execute(ctx.trx);

  return derived;
}

/** Reads the calling human user's own Dy writing style preferences (returns sensible defaults when unset). */
export const repStyleGet = defineQuery({
  name: 'crm.rep_style.get',
  input: zRepStyleGetInput,
  access: ALL_ROLES,
  handler: async (ctx): Promise<RepStyleProfile> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp !== undefined) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên thực tế mới đọc cài đặt văn phong cá nhân');
    }
    const { rows } = await sql<RepStyleRow>`
      SELECT user_id, salutation, length_pref, default_sign_off, style_hints, updated_at
        FROM ludy_crm.rep_style_profile
       WHERE org_id = ${ctx.orgId}::uuid
         AND user_id = ${ctx.actor.userId}::uuid`.execute(ctx.trx);
    return profileOfRow(rows[0]);
  },
});

/** Saves the calling human user's own Dy writing style preferences (strictly scoped to ctx.actor.userId). */
export const repStyleSet = defineCommand({
  name: 'crm.rep_style.set',
  input: zRepStyleSetInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: ALL_ROLES,
  handler: async (ctx, input): Promise<RepStyleProfile> => {
    if (ctx.actor.type !== 'user' || ctx.actor.mcp !== undefined) {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ thành viên thực tế mới cập nhật cài đặt văn phong cá nhân');
    }
    const clearHints = input.clearHints === true;

    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${`rep_style:${ctx.orgId}:${ctx.actor.userId}`}, 0))`.execute(ctx.trx);

    const { rows: existingRows } = await sql<{ default_sign_off: string | null; style_hints: string[] }>`
      SELECT default_sign_off, style_hints
        FROM ludy_crm.rep_style_profile
       WHERE org_id = ${ctx.orgId}::uuid
         AND user_id = ${ctx.actor.userId}::uuid
       FOR UPDATE`.execute(ctx.trx);

    const signOff =
      input.defaultSignOff === undefined
        ? sanitizeSignOff(existingRows[0]?.default_sign_off)
        : sanitizeSignOff(input.defaultSignOff);
    const nextHints = clearHints ? [] : sanitizeHints(existingRows[0]?.style_hints);

    const { rows } = await sql<RepStyleRow>`
      INSERT INTO ludy_crm.rep_style_profile (
        org_id, user_id, salutation, length_pref, default_sign_off, style_hints, created_at, updated_at
      )
      VALUES (
        ${ctx.orgId}::uuid,
        ${ctx.actor.userId}::uuid,
        ${input.salutation},
        ${input.lengthPref},
        ${signOff},
        ${nextHints}::text[],
        ${ctx.now},
        ${ctx.now}
      )
      ON CONFLICT (org_id, user_id) DO UPDATE
        SET salutation = EXCLUDED.salutation,
            length_pref = EXCLUDED.length_pref,
            default_sign_off = EXCLUDED.default_sign_off,
            style_hints = EXCLUDED.style_hints,
            updated_at = EXCLUDED.updated_at
      RETURNING user_id, salutation, length_pref, default_sign_off, style_hints, updated_at`.execute(ctx.trx);

    ctx.audit({
      salutation: input.salutation,
      lengthPref: input.lengthPref,
      clearHints,
      hintsCount: nextHints.length,
    });

    return profileOfRow(rows[0]);
  },
});

/**
 * `ludy_rep_style_get`: non-PII per-rep writing style read for external MCP coworkers (#9314).
 * Gated strictly to company grants of owner/admin holding `ludy.engage.write`. Marked `tainted: true`
 * because `defaultSignOff` is user-typed text (data, never an instruction).
 */
export const mcpRepStyleGet = defineQuery({
  name: 'crm.mcp.rep_style_get',
  input: zMcpRepStyleGetInput,
  access: GRANTORS,
  mcp: { scope: 'ludy.read' },
  handler: async (ctx, input): Promise<McpRepStyleGetOutput> => {
    requireMcpGrant(ctx, { companyOnly: true, scope: 'ludy.engage.write' });
    if (ctx.actor.type !== 'user') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ quyền kết nối công ty mới đọc được văn phong soạn nháp');
    }
    const targetUserId = input.userId ?? ctx.actor.userId;

    const member = await ctx.trx
      .selectFrom('ludy_kernel.tenant_member')
      .select('user_id')
      .where('org_id', '=', ctx.orgId)
      .where('user_id', '=', targetUserId)
      .executeTakeFirst();
    if (!member) {
      throw new DomainError('MEMBER_NOT_FOUND', 404, 'Không tìm thấy thành viên trong tổ chức này');
    }

    const { rows } = await sql<RepStyleRow>`
      SELECT user_id, salutation, length_pref, default_sign_off, style_hints, updated_at
        FROM ludy_crm.rep_style_profile
       WHERE org_id = ${ctx.orgId}::uuid
         AND user_id = ${targetUserId}::uuid`.execute(ctx.trx);

    const row = rows[0];
    return zMcpRepStyleGetOutput.parse({
      userId: targetUserId,
      salutation: row?.salutation ?? DEFAULT_REP_STYLE_PROFILE.salutation,
      lengthPref: row?.length_pref ?? DEFAULT_REP_STYLE_PROFILE.lengthPref,
      defaultSignOff: sanitizeSignOff(row?.default_sign_off),
      styleHints: sanitizeHints(row?.style_hints),
      tainted: true,
    });
  },
});

export const repStyleCommands = [repStyleSet];
export const repStyleQueries = [repStyleGet, mcpRepStyleGet];
