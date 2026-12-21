// SPDX-License-Identifier: AGPL-3.0-only
// eSign Slice 15a (#7353, Refs #3318): normalized per-org Folders, Envelope-Folder mapping,
// and per-user Starred envelopes.
//
// None of these commands mutate ludy_sign.envelope, so completed/sealed envelopes can be filed
// or starred without tripping ludy_sign.envelope_guard().
import { sql } from 'kysely';
import { z } from 'zod';
import type { MemberRole } from '@ludy/db';
import {
  SIGN_FOLDER_NAME_MAX,
  tableWrite,
  zSignEnvelopeFolderSetInput,
  zSignEnvelopeStarSetInput,
  zSignFolderCreateInput,
  zSignFolderDeleteInput,
  zSignFolderRenameInput,
  type SignEnvelopeFolderSetResult,
  type SignEnvelopeStarSetResult,
  type SignFolderCreateResult,
  type SignFolderDeleteResult,
  type SignFolderListResult,
  type SignFolderRenameResult,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { applyEnvelopeVisibilityFilter, assertCanAccessEnvelopeRow } from './hr-visibility.ts';
import { signManifest } from './manifest.ts';
import {
  applyMeetingMinutesVisibilityFilter,
  assertCanAccessMeetingMinutesEnvelopeRow,
  assertCanActOnMeetingMinutesEnvelope,
} from './meeting-visibility.ts';
import type { SignCommandList, SignQueryList } from './shared.ts';

const FOLDER_WRITE_ROLES: readonly MemberRole[] = ['owner', 'admin', 'member'];
const FOLDER_READ_ROLES: readonly MemberRole[] = ['owner', 'admin', 'member', 'viewer'];

const SIGN_FOLDER_WRITE = tableWrite(signManifest.tables, 'ludy_sign', 'folder', [
  'org_id',
  'name',
  'color',
  'created_by',
  'created_at',
  'updated_at',
]);

const SIGN_FOLDER_DELETE_WRITE = tableWrite(signManifest.tables, 'ludy_sign', 'folder', ['org_id']);

const SIGN_ENVELOPE_FOLDER_WRITE = tableWrite(signManifest.tables, 'ludy_sign', 'envelope_folder', [
  'org_id',
  'envelope_id',
  'folder_id',
  'assigned_by',
  'created_at',
]);

const SIGN_ENVELOPE_STAR_WRITE = tableWrite(signManifest.tables, 'ludy_sign', 'envelope_star', [
  'org_id',
  'user_id',
  'envelope_id',
  'created_at',
]);

function requireUserActor(ctx: Pick<CommandContext, 'actor'>): string {
  if (ctx.actor.type !== 'user') {
    throw new DomainError('SIGN_FORBIDDEN', 403, 'Workspace user context required');
  }
  return ctx.actor.userId;
}

function assertNonAgentReader(ctx: Pick<QueryContext, 'actor'>): void {
  if (ctx.actor.type !== 'user' && ctx.actor.type !== 'system') {
    throw new DomainError('SIGN_FORBIDDEN', 403, 'Workspace user or system context required');
  }
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && (err as { code?: unknown }).code === '23505';
}

function isForeignKeyViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && (err as { code?: unknown }).code === '23503';
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

/**
 * Normalizes NFC, strips bidi/format and control characters, collapses whitespace, and enforces 1..80 chars.
 */
export function normalizeSignFolderName(raw: string): string {
  const cleaned = raw
    .normalize('NFC')
    .replace(/\p{Cf}+/gu, '')
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (cleaned.length === 0) {
    throw new DomainError('SIGN_FOLDER_NAME_INVALID', 422, 'Folder name must not be empty');
  }
  if (cleaned.length > SIGN_FOLDER_NAME_MAX) {
    throw new DomainError(
      'SIGN_FOLDER_NAME_INVALID',
      422,
      `Folder name must be at most ${SIGN_FOLDER_NAME_MAX} characters`,
    );
  }
  return cleaned;
}

/**
 * Computes Vietnamese-safe 1-2 character initials from a recipient display name.
 */
export function computeRecipientInitials(rawName: string): string {
  const normalized = rawName.normalize('NFC').trim();
  if (normalized.length === 0) return '?';
  const tokens = normalized
    .split(/\s+/u)
    .map((t) => t.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''))
    .filter((t) => t.length > 0);
  if (tokens.length === 0) {
    const first = Array.from(normalized)[0];
    return first ? first.toLocaleUpperCase('vi-VN') : '?';
  }
  if (tokens.length === 1) {
    return Array.from(tokens[0] as string)
      .slice(0, 2)
      .join('')
      .toLocaleUpperCase('vi-VN');
  }
  const firstChar = Array.from(tokens[0] as string)[0] ?? '';
  const lastChar = Array.from(tokens[tokens.length - 1] as string)[0] ?? '';
  return `${firstChar}${lastChar}`.toLocaleUpperCase('vi-VN') || '?';
}

const signFolderList = defineQuery({
  name: 'sign.folder.list',
  input: z.strictObject({}),
  access: FOLDER_READ_ROLES,
  handler: async (ctx): Promise<SignFolderListResult> => {
    assertNonAgentReader(ctx);
    const visibleEnvelopesCte = () =>
      applyMeetingMinutesVisibilityFilter(
        applyEnvelopeVisibilityFilter(
          ctx.trx.selectFrom('ludy_sign.envelope').select(['id']).where('org_id', '=', ctx.orgId),
          ctx,
        ),
        ctx,
      );

    const starredUnion =
      ctx.actor.type === 'user'
        ? sql`
            UNION ALL
            SELECT
              'starred'::text AS bucket,
              NULL::text AS folder_id,
              pg_catalog.count(*)::text AS cnt
            FROM ludy_sign.envelope_star AS es
            INNER JOIN visible_env AS ve
              ON ve.id = es.envelope_id
            WHERE es.org_id = ${ctx.orgId}::uuid
              AND es.user_id = ${ctx.actor.userId}::uuid
          `
        : sql``;

    const [folders, countResult] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_sign.folder')
        .select(['id', 'name', 'color', 'created_at', 'updated_at'])
        .where('org_id', '=', ctx.orgId)
        .orderBy(sql`pg_catalog.lower(name)`, 'asc')
        .orderBy('id', 'asc')
        .execute(),
      sql<{ bucket: 'folder' | 'unfiled' | 'starred'; folder_id: string | null; cnt: string }>`
        WITH visible_env AS (${visibleEnvelopesCte()})
        SELECT
          'folder'::text AS bucket,
          ef.folder_id::text AS folder_id,
          pg_catalog.count(*)::text AS cnt
        FROM ludy_sign.envelope_folder AS ef
        INNER JOIN visible_env AS ve
          ON ve.id = ef.envelope_id
        WHERE ef.org_id = ${ctx.orgId}::uuid
        GROUP BY ef.folder_id
        UNION ALL
        SELECT
          'unfiled'::text AS bucket,
          NULL::text AS folder_id,
          pg_catalog.count(*)::text AS cnt
        FROM visible_env AS ve
        LEFT JOIN ludy_sign.envelope_folder AS ef
          ON ef.envelope_id = ve.id
         AND ef.org_id = ${ctx.orgId}::uuid
        WHERE ef.envelope_id IS NULL
        ${starredUnion}
      `.execute(ctx.trx),
    ]);

    const countByFolder = new Map<string, number>();
    let unfiledCount = 0;
    let starredCount = 0;
    for (const row of countResult.rows) {
      if (row.bucket === 'folder' && row.folder_id !== null) {
        countByFolder.set(row.folder_id, Number(row.cnt));
      } else if (row.bucket === 'unfiled') {
        unfiledCount = Number(row.cnt);
      } else if (row.bucket === 'starred') {
        starredCount = Number(row.cnt);
      }
    }

    return {
      items: folders.map((f) => ({
        id: f.id,
        name: f.name,
        color: f.color,
        envelopeCount: countByFolder.get(f.id) ?? 0,
        createdAt: toIso(f.created_at),
        updatedAt: toIso(f.updated_at),
      })),
      unfiledCount,
      starredCount,
    };
  },
});

const signFolderCreate = defineCommand({
  name: 'sign.folder.create',
  input: zSignFolderCreateInput,
  risk: 'R1',
  sideEffect: 'none',
  access: FOLDER_WRITE_ROLES,
  writes: [SIGN_FOLDER_WRITE],
  handler: async (ctx, input): Promise<SignFolderCreateResult> => {
    const userId = requireUserActor(ctx);
    const name = normalizeSignFolderName(input.name);
    const color = input.color ?? null;

    let created;
    try {
      created = await ctx.trx
        .insertInto('ludy_sign.folder')
        .values({
          org_id: ctx.orgId,
          name,
          color,
          created_by: userId,
          created_at: ctx.now,
          updated_at: ctx.now,
        })
        .returning(['id', 'name', 'color', 'created_at', 'updated_at'])
        .executeTakeFirstOrThrow();
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new DomainError('SIGN_FOLDER_DUPLICATE', 409, 'A folder with this name already exists');
      }
      throw err;
    }

    ctx.audit({
      folderId: created.id,
      color: created.color,
    });

    return {
      id: created.id,
      name: created.name,
      color: created.color,
      createdAt: toIso(created.created_at),
      updatedAt: toIso(created.updated_at),
    };
  },
});

const signFolderRename = defineCommand({
  name: 'sign.folder.rename',
  input: zSignFolderRenameInput,
  risk: 'R1',
  sideEffect: 'none',
  access: FOLDER_WRITE_ROLES,
  writes: [SIGN_FOLDER_WRITE],
  handler: async (ctx, input): Promise<SignFolderRenameResult> => {
    requireUserActor(ctx);
    const name = normalizeSignFolderName(input.name);

    const existing = await ctx.trx
      .selectFrom('ludy_sign.folder')
      .select(['id', 'color'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.folderId)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) {
      throw new DomainError('SIGN_FOLDER_NOT_FOUND', 404, 'Folder not found');
    }

    const nextColor = input.color !== undefined ? input.color : existing.color;

    let updated;
    try {
      updated = await ctx.trx
        .updateTable('ludy_sign.folder')
        .set({
          name,
          color: nextColor,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .returning(['id', 'name', 'color', 'updated_at'])
        .executeTakeFirstOrThrow();
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new DomainError('SIGN_FOLDER_DUPLICATE', 409, 'A folder with this name already exists');
      }
      throw err;
    }

    ctx.audit({
      folderId: updated.id,
      color: updated.color,
    });

    return {
      id: updated.id,
      name: updated.name,
      color: updated.color,
      updatedAt: toIso(updated.updated_at),
    };
  },
});

const signFolderDelete = defineCommand({
  name: 'sign.folder.delete',
  input: zSignFolderDeleteInput,
  risk: 'R1',
  sideEffect: 'none',
  access: FOLDER_WRITE_ROLES,
  writes: [SIGN_FOLDER_DELETE_WRITE, SIGN_ENVELOPE_FOLDER_WRITE],
  handler: async (ctx, input): Promise<SignFolderDeleteResult> => {
    requireUserActor(ctx);

    const deleted = await ctx.trx
      .deleteFrom('ludy_sign.folder')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.folderId)
      .returning(['id'])
      .executeTakeFirst();

    if (!deleted) {
      throw new DomainError('SIGN_FOLDER_NOT_FOUND', 404, 'Folder not found');
    }

    ctx.audit({
      folderId: deleted.id,
    });

    return {
      folderId: deleted.id,
      deleted: true,
    };
  },
});

const signEnvelopeFolderSet = defineCommand({
  name: 'sign.envelope.folder_set',
  input: zSignEnvelopeFolderSetInput,
  risk: 'R1',
  sideEffect: 'none',
  access: FOLDER_WRITE_ROLES,
  writes: [SIGN_ENVELOPE_FOLDER_WRITE],
  handler: async (ctx, input): Promise<SignEnvelopeFolderSetResult> => {
    const userId = requireUserActor(ctx);

    const env = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select(['id', 'source_kind', 'source_id', 'created_by', 'status', 'retained_org_visible', 'retained_reader_ids'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .forShare()
      .executeTakeFirst();

    if (!env) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    }

    assertCanAccessEnvelopeRow(ctx, env);
    await assertCanAccessMeetingMinutesEnvelopeRow(ctx, env);
    assertCanActOnMeetingMinutesEnvelope(ctx, env, userId);

    if (input.folderId === null) {
      await ctx.trx
        .deleteFrom('ludy_sign.envelope_folder')
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', env.id)
        .execute();

      ctx.audit({
        envelopeId: env.id,
        folderId: null,
      });

      return {
        envelopeId: env.id,
        folderId: null,
        folderName: null,
      };
    }

    const folder = await ctx.trx
      .selectFrom('ludy_sign.folder')
      .select(['id', 'name'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.folderId)
      .forShare()
      .executeTakeFirst();

    if (!folder) {
      throw new DomainError('SIGN_FOLDER_NOT_FOUND', 404, 'Folder not found');
    }

    await ctx.trx
      .insertInto('ludy_sign.envelope_folder')
      .values({
        org_id: ctx.orgId,
        envelope_id: env.id,
        folder_id: folder.id,
        assigned_by: userId,
        created_at: ctx.now,
      })
      .onConflict((oc) =>
        oc.columns(['org_id', 'envelope_id']).doUpdateSet({
          folder_id: folder.id,
          assigned_by: userId,
          created_at: ctx.now,
        }),
      )
      .execute();

    ctx.audit({
      envelopeId: env.id,
      folderId: folder.id,
    });

    return {
      envelopeId: env.id,
      folderId: folder.id,
      folderName: folder.name,
    };
  },
});

const signEnvelopeStarSet = defineCommand({
  name: 'sign.envelope.star_set',
  input: zSignEnvelopeStarSetInput,
  risk: 'R1',
  sideEffect: 'none',
  access: FOLDER_READ_ROLES,
  writes: [SIGN_ENVELOPE_STAR_WRITE],
  handler: async (ctx, input): Promise<SignEnvelopeStarSetResult> => {
    const userId = requireUserActor(ctx);

    // Plain SELECT (not FOR SHARE) so viewers pass ludy_sign.envelope FOR SELECT RLS;
    // concurrent draft deletion races are mapped from PG 23503 to 404 SIGN_ENVELOPE_NOT_FOUND.
    const env = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .select(['id', 'source_kind', 'source_id', 'created_by', 'status', 'retained_org_visible', 'retained_reader_ids'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .executeTakeFirst();

    if (!env) {
      throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    }

    assertCanAccessEnvelopeRow(ctx, env);
    await assertCanAccessMeetingMinutesEnvelopeRow(ctx, env);

    if (input.starred) {
      try {
        await ctx.trx
          .insertInto('ludy_sign.envelope_star')
          .values({
            org_id: ctx.orgId,
            user_id: userId,
            envelope_id: env.id,
            created_at: ctx.now,
          })
          .onConflict((oc) => oc.columns(['org_id', 'user_id', 'envelope_id']).doNothing())
          .execute();
      } catch (err) {
        if (isForeignKeyViolation(err)) {
          throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
        }
        throw err;
      }
    } else {
      await ctx.trx
        .deleteFrom('ludy_sign.envelope_star')
        .where('org_id', '=', ctx.orgId)
        .where('user_id', '=', userId)
        .where('envelope_id', '=', env.id)
        .execute();
    }

    ctx.audit({
      envelopeId: env.id,
      starred: input.starred,
    });

    return {
      envelopeId: env.id,
      starred: input.starred,
    };
  },
});

export const signFolderCommands: SignCommandList = [
  signFolderCreate,
  signFolderRename,
  signFolderDelete,
  signEnvelopeFolderSet,
  signEnvelopeStarSet,
];

export const signFolderQueries: SignQueryList = [signFolderList];
