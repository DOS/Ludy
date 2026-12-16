// SPDX-License-Identifier: AGPL-3.0-only
// Per-(org_id, project_id, member_id) revocable .ics / webcal:// subscription feed (#9409, Refs #9407).
// Tokens are 256-bit base64url strings returned only once on create/rotate and stored strictly as SHA-256 hashes.
// Defaults to privacy_masked = true (ADR-0037) and gates reads/mutations via loadProject READERS access.
import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import {
  tableWrite,
  zProjectCalendarFeedGetInput,
  zProjectCalendarFeedRevokeInput,
  zProjectCalendarFeedRotateInput,
  zProjectCalendarFeedUpsertInput,
  type ProjectCalendarFeedRevokeResult,
  type ProjectCalendarFeedRotateResult,
  type ProjectCalendarFeedUpsertResult,
  type ProjectCalendarFeedView,
} from '@ludy/kernel-contract';
import { defineCommand, defineQuery, sha256Hex } from '@ludy/kernel-runtime';
import { projectsManifest } from './manifest.ts';
import { READERS, loadProject, userOf } from './shared.ts';

const TABLES = projectsManifest.tables;

const projectTarget = (input: { projectId: string }) => ({ type: 'projects.project', id: input.projectId });

export const newProjectCalendarFeedToken = (): string => randomBytes(32).toString('base64url');
export const projectCalendarFeedTokenHash = (token: string): string => sha256Hex(token);

interface FeedRow {
  id: string;
  project_id: string;
  privacy_masked: boolean;
  include_milestones: boolean;
  include_tasks: boolean;
  created_at: Date | string;
  updated_at: Date | string;
}

function toFeedView(row: FeedRow): ProjectCalendarFeedView {
  return {
    id: row.id,
    projectId: row.project_id,
    privacyMasked: row.privacy_masked,
    includeMilestones: row.include_milestones,
    includeTasks: row.include_tasks,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

async function lockMemberProjectFeed(ctx: { trx: Parameters<typeof loadProject>[0]; orgId: string }, projectId: string, userId: string): Promise<void> {
  const lockKey = `ludy_projects.project_calendar_feed:${ctx.orgId}:${projectId}:${userId}`;
  await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${lockKey}, 0))`.execute(ctx.trx);
}

export const projectCalendarFeedGet = defineQuery({
  name: 'projects.calendar_feed.get',
  input: zProjectCalendarFeedGetInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectCalendarFeedView | null> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    const row = await ctx.trx
      .selectFrom('ludy_projects.project_calendar_feed')
      .select([
        'id',
        'project_id',
        'privacy_masked',
        'include_milestones',
        'include_tasks',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('member_id', '=', userId)
      .where('revoked_at', 'is', null)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .executeTakeFirst();
    return row ? toFeedView(row) : null;
  },
});

export const projectCalendarFeedUpsert = defineCommand({
  name: 'projects.calendar_feed.upsert',
  input: zProjectCalendarFeedUpsertInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: READERS,
  noIdempotency: true,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_calendar_feed', [
      'org_id',
      'project_id',
      'member_id',
      'token_sha256',
      'privacy_masked',
      'include_milestones',
      'include_tasks',
      'created_at',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectCalendarFeedUpsertResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    await lockMemberProjectFeed(ctx, project.id, userId);

    const existing = await ctx.trx
      .selectFrom('ludy_projects.project_calendar_feed')
      .select([
        'id',
        'project_id',
        'privacy_masked',
        'include_milestones',
        'include_tasks',
        'created_at',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('member_id', '=', userId)
      .where('revoked_at', 'is', null)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .executeTakeFirst();

    if (existing) {
      const nextPrivacy = input.privacyMasked ?? existing.privacy_masked;
      const nextMilestones = input.includeMilestones ?? existing.include_milestones;
      const nextTasks = input.includeTasks ?? existing.include_tasks;
      const updated = await ctx.trx
        .updateTable('ludy_projects.project_calendar_feed')
        .set({
          privacy_masked: nextPrivacy,
          include_milestones: nextMilestones,
          include_tasks: nextTasks,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', existing.id)
        .where('revoked_at', 'is', null)
        .returning([
          'id',
          'project_id',
          'privacy_masked',
          'include_milestones',
          'include_tasks',
          'created_at',
          'updated_at',
        ])
        .executeTakeFirstOrThrow();

      ctx.audit({
        projectId: project.id,
        calendarFeedId: updated.id,
        created: false,
        privacyMasked: updated.privacy_masked,
        includeMilestones: updated.include_milestones,
        includeTasks: updated.include_tasks,
      });
      return { feed: toFeedView(updated), token: null };
    }

    const token = newProjectCalendarFeedToken();
    const privacyMasked = input.privacyMasked ?? true;
    const includeMilestones = input.includeMilestones ?? true;
    const includeTasks = input.includeTasks ?? true;
    const inserted = await ctx.trx
      .insertInto('ludy_projects.project_calendar_feed')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        member_id: userId,
        token_sha256: projectCalendarFeedTokenHash(token),
        privacy_masked: privacyMasked,
        include_milestones: includeMilestones,
        include_tasks: includeTasks,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning([
        'id',
        'project_id',
        'privacy_masked',
        'include_milestones',
        'include_tasks',
        'created_at',
        'updated_at',
      ])
      .executeTakeFirstOrThrow();

    ctx.audit({
      projectId: project.id,
      calendarFeedId: inserted.id,
      created: true,
      privacyMasked: inserted.privacy_masked,
      includeMilestones: inserted.include_milestones,
      includeTasks: inserted.include_tasks,
    });
    return { feed: toFeedView(inserted), token };
  },
});

export const projectCalendarFeedRotate = defineCommand({
  name: 'projects.calendar_feed.rotate',
  input: zProjectCalendarFeedRotateInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: READERS,
  noIdempotency: true,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_calendar_feed', [
      'org_id',
      'project_id',
      'member_id',
      'token_sha256',
      'privacy_masked',
      'include_milestones',
      'include_tasks',
      'revoked_at',
      'created_at',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectCalendarFeedRotateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    await lockMemberProjectFeed(ctx, project.id, userId);

    const previous = await ctx.trx
      .selectFrom('ludy_projects.project_calendar_feed')
      .select(['id', 'privacy_masked', 'include_milestones', 'include_tasks'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('member_id', '=', userId)
      .where('revoked_at', 'is', null)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .executeTakeFirst();

    if (previous) {
      await ctx.trx
        .updateTable('ludy_projects.project_calendar_feed')
        .set({ revoked_at: ctx.now, updated_at: ctx.now })
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('member_id', '=', userId)
        .where('revoked_at', 'is', null)
        .execute();
    }

    const token = newProjectCalendarFeedToken();
    const privacyMasked = input.privacyMasked ?? previous?.privacy_masked ?? true;
    const includeMilestones = input.includeMilestones ?? previous?.include_milestones ?? true;
    const includeTasks = input.includeTasks ?? previous?.include_tasks ?? true;
    const inserted = await ctx.trx
      .insertInto('ludy_projects.project_calendar_feed')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        member_id: userId,
        token_sha256: projectCalendarFeedTokenHash(token),
        privacy_masked: privacyMasked,
        include_milestones: includeMilestones,
        include_tasks: includeTasks,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning([
        'id',
        'project_id',
        'privacy_masked',
        'include_milestones',
        'include_tasks',
        'created_at',
        'updated_at',
      ])
      .executeTakeFirstOrThrow();

    ctx.audit({
      projectId: project.id,
      calendarFeedId: inserted.id,
      rotated: previous !== undefined,
      privacyMasked: inserted.privacy_masked,
      includeMilestones: inserted.include_milestones,
      includeTasks: inserted.include_tasks,
    });
    return { feed: toFeedView(inserted), token };
  },
});

export const projectCalendarFeedRevoke = defineCommand({
  name: 'projects.calendar_feed.revoke',
  runsWhenOff: 'revokes a project calendar feed link so a leaked subscription URL can still be killed while Projects is off',
  input: zProjectCalendarFeedRevokeInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: READERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_calendar_feed', ['revoked_at', 'updated_at']),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectCalendarFeedRevokeResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    await lockMemberProjectFeed(ctx, project.id, userId);

    const revokedRows = await ctx.trx
      .updateTable('ludy_projects.project_calendar_feed')
      .set({ revoked_at: ctx.now, updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('member_id', '=', userId)
      .where('revoked_at', 'is', null)
      .returning('id')
      .execute();

    const revoked = revokedRows.length > 0;
    ctx.audit({ projectId: project.id, revoked });
    return { revoked };
  },
});

export const projectCalendarFeedCommands = [
  projectCalendarFeedUpsert,
  projectCalendarFeedRotate,
  projectCalendarFeedRevoke,
];

export const projectCalendarFeedQueries = [projectCalendarFeedGet];
